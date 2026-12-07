// NextUp Erinnerungen – Cloudflare Worker
// Läuft jede Minute, liest deine Liste (nextup.json) und deine Geräte (push.json) aus deiner privaten GitHub-Ablage
// und schickt fällige Erinnerungen als Mitteilung. Was schon verschickt ist, steht in push-state.json.
// Einstellungen im Worker: Variable REPO (z. B. deinname/nextup-daten) und Secret GITHUB_TOKEN (dein NextUp-Schlüssel).

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env, Date.now())); },
  async fetch() { return new Response('NextUp Erinnerungen sind aktiv.', { headers: { 'content-type': 'text/plain; charset=utf-8' } }); },
};

const MIN = 60000, DAY = 86400000;
const enc = new TextEncoder();

export async function run(env, now) {
  if (!env.REPO || !env.GITHUB_TOKEN) { console.log('REPO oder GITHUB_TOKEN fehlt.'); return; }
  const gh = (path, init = {}) => fetch(`https://api.github.com/repos/${env.REPO}/contents/${path}`, {
    ...init, headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'nextup-erinnerungen', ...(init.headers || {}) },
  });
  const read = async path => {
    const res = await gh(path);
    if (!res.ok) return { sha: null, data: null, text: null };
    const j = await res.json();
    let text = null, data = null;
    try { text = new TextDecoder().decode(b64decode(j.content || '')); data = JSON.parse(text); } catch { data = null; }
    return { sha: j.sha, data, text };
  };
  const [list, pushF, stateF] = await Promise.all([read('nextup.json'), read('push.json'), read('push-state.json')]);
  const data = list.data, push = pushF.data;
  if (!data || !push || !push.publicKey || !push.privateKey || !Array.isArray(push.devices) || !push.devices.length) return;
  if (push.sender === 'github') return; // In NextUp ist der Versand über GitHub gewählt.
  const state = stateF.data && typeof stateF.data === 'object' ? stateF.data : {};
  state.sent = state.sent && typeof state.sent === 'object' ? state.sent : {};

  const messages = dueMessages(data, push, state, now);
  if (!messages.length) return;

  const gone = new Set();
  for (const m of messages) {
    for (const d of push.devices) {
      if (gone.has(d.endpoint)) continue;
      try {
        const res = await sendPush(d, JSON.stringify({ ...m, url: push.app || '' }), push, now);
        if (res.status === 404 || res.status === 410) gone.add(d.endpoint);
        else if (!res.ok) console.log('Senden fehlgeschlagen', res.status, await res.text());
      } catch (e) { console.log('Senden fehlgeschlagen', String(e)); }
    }
  }
  for (const [k, at] of Object.entries(state.sent)) if (!(now - at < 60 * DAY)) delete state.sent[k];

  const put = (path, obj, sha, message) => gh(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: b64encode(enc.encode(JSON.stringify(obj, null, 1) + '\n')), ...(sha ? { sha } : {}) }) });
  const r = await put('push-state.json', state, stateF.sha, 'NextUp: Erinnerungen verschickt');
  if (!r.ok) console.log('push-state.json nicht gespeichert', r.status);
  if (gone.size) {
    const fresh = await read('push.json');
    if (fresh.data && Array.isArray(fresh.data.devices)) {
      fresh.data.devices = fresh.data.devices.filter(d => !gone.has(d.endpoint));
      await put('push.json', fresh.data, fresh.sha, 'NextUp: abgemeldetes Gerät entfernt');
    }
  }
}

// Welche Mitteilungen sind jetzt dran? Merkt sie in state, damit nichts doppelt kommt.
export function dueMessages(data, push, state, now) {
  const settings = data.settings || {}, notify = settings.notify || {};
  const lead = Number.isFinite(+notify.lead) ? +notify.lead : 60;
  const tz = (push.devices.find(d => d && d.tz) || {}).tz || 'Europe/Berlin';
  const dayKey = ms => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  const clock = ms => new Intl.DateTimeFormat('de-DE', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(ms);
  const when = ms => {
    const d = dayKey(ms);
    const day = d === dayKey(now) ? 'heute' : d === dayKey(now + DAY) ? 'morgen'
      : new Intl.DateTimeFormat('de-DE', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'numeric' }).format(ms);
    return `${day} um ${clock(ms)}`;
  };
  const dur = min => min < 60 ? `${Math.max(5, Math.round(min / 5) * 5)} Min.` : `${String(Math.round(min / 30) / 2).replace('.', ',')} Std.`;
  const open = (Array.isArray(data.tasks) ? data.tasks : []).filter(t => t && !t.completedAt && t.deadline && Number.isFinite(Date.parse(t.deadline)));
  const out = [];

  if (lead > 0) {
    for (const t of open) {
      const dl = Date.parse(t.deadline), key = `${t.id}@${t.deadline}`;
      if (state.sent[key] || (t.startAt && Date.parse(t.startAt) > now)) continue;
      if (now >= dl - lead * MIN && now < dl) {
        const rest = Math.max(0, (+t.estimateMin || 0) * (1 - (+t.progress || 0) / 100));
        out.push({ title: t.title, body: `Fällig ${when(dl)}${rest >= 1 ? ` · noch ca. ${dur(rest)} Arbeit` : ''}`, tag: `dl-${t.id}` });
        state.sent[key] = now;
      }
    }
  }

  if (notify.morning !== false) {
    const [hh, mm] = String(settings.windowStart || '07:00').split(':').map(Number);
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now).map(x => [x.type, x.value]));
    const nowMin = +p.hour * 60 + +p.minute, start = (hh || 0) * 60 + (mm || 0), today = dayKey(now);
    if (state.morning !== today && nowMin >= start && nowMin < start + 60) {
      const late = open.filter(t => Date.parse(t.deadline) < now);
      const due = open.filter(t => Date.parse(t.deadline) >= now && dayKey(Date.parse(t.deadline)) === today);
      const list = late.concat(due).sort((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline));
      if (list.length) {
        const parts = [];
        if (due.length) parts.push(due.length === 1 ? '1 Aufgabe heute fällig' : `${due.length} Aufgaben heute fällig`);
        if (late.length) parts.push(`${late.length} überfällig`);
        out.push({ title: 'Guten Morgen', body: `${parts.join(', ')}: ${list.slice(0, 3).map(t => t.title).join(', ')}${list.length > 3 ? ' …' : ''}`, tag: 'morning' });
      }
      state.morning = today;
    }
  }

  if (push.testAt && push.testAt !== state.testAt) {
    out.push({ title: 'NextUp', body: 'Benachrichtigungen funktionieren. So kommen deine Erinnerungen an.', tag: 'test' });
    state.testAt = push.testAt;
  }
  return out;
}

/* ---------- Web Push (RFC 8291 Verschlüsselung, RFC 8292 VAPID) mit WebCrypto ---------- */
function b64decode(s) {
  const t = String(s).replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - t.length % 4) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
function b64encode(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); }
const b64url = bytes => b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

async function vapidHeader(endpoint, push, now) {
  const pub = b64decode(push.publicKey);
  const jwk = { kty: 'EC', crv: 'P-256', d: push.privateKey, x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)), ext: true };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: push.subject || 'https://github.com' })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`)));
  return `vapid t=${head}.${body}.${b64url(sig)}, k=${push.publicKey}`;
}

export async function encryptPayload(device, payload, salt, serverKeys) {
  const uaPublic = b64decode(device.keys.p256dh), auth = b64decode(device.keys.auth);
  const server = serverKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', server.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, server.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  salt = salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

async function sendPush(device, payload, push, now) {
  const body = await encryptPayload(device, payload);
  return fetch(device.endpoint, {
    method: 'POST', body,
    headers: { Authorization: await vapidHeader(device.endpoint, push, now), TTL: String(6 * 3600), Urgency: 'high',
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
  });
}
