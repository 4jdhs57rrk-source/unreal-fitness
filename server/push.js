// Push-Nachrichten nach den offenen Standards: Verschlüsselung (RFC 8291) und Absenderkennung VAPID (RFC 8292).
const text = new TextEncoder();
export const encode = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** Fingerabdruck des geheimen Schlüssels, an dem der Server einen Spieler wiedererkennt */
export const fingerprint = async (token) => encode(await crypto.subtle.digest('SHA-256', text.encode(token)));
export const decode = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const CURVE = { name: 'ECDH', namedCurve: 'P-256' }, SIGN = { name: 'ECDSA', namedCurve: 'P-256' };

async function hkdf(salt, secret, info, bytes) {
  const k = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}

/** Verschlüsselt eine Nachricht so, dass nur das Gerät mit diesem Abo sie lesen kann. fixed: feste Werte für Tests */
export async function encrypt(message, { p256dh, auth }, fixed = {}) {
  const device = decode(p256dh), salt = fixed.salt || crypto.getRandomValues(new Uint8Array(16));
  const own = fixed.keys || await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', own.publicKey));
  const theirs = await crypto.subtle.importKey('raw', device, CURVE, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, own.privateKey, 256));
  const secret = await hkdf(decode(auth), shared, join(text.encode('WebPush: info\0'), device, pub), 32);
  const key = await crypto.subtle.importKey('raw', await hkdf(salt, secret, text.encode('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
  const iv = await hkdf(salt, secret, text.encode('Content-Encoding: nonce\0'), 12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, join(text.encode(message), [2])));
  return join(salt, [0, 0, 16, 0, pub.length], pub, sealed);
}

/** Neues Schlüsselpaar, mit dem sich dieser Server bei Apple, Google und Mozilla ausweist */
export async function newServerKeys() {
  const pair = await crypto.subtle.generateKey(SIGN, true, ['sign', 'verify']);
  return { pub: encode(await crypto.subtle.exportKey('raw', pair.publicKey)), jwk: await crypto.subtle.exportKey('jwk', pair.privateKey) };
}
async function signature(keys, endpoint, contact) {
  const part = (o) => encode(text.encode(JSON.stringify(o)));
  const body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact })}`;
  const key = await crypto.subtle.importKey('jwk', keys.jwk, SIGN, false, ['sign']);
  return `${body}.${encode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, text.encode(body)))}`;
}

/** Schickt eine Nachricht an ein Gerät. Ergebnis: 'ok', 'gone' (Abo gibt es nicht mehr) oder 'failed' */
export async function push(sub, message, keys, contact, ttl) {
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${await signature(keys, sub.endpoint, contact)}, k=${keys.pub}`,
        'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: 'high',
      },
      body: await encrypt(JSON.stringify(message), sub),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok ? 'ok' : res.status === 404 || res.status === 410 ? 'gone' : 'failed';
  } catch { return 'failed'; }
}

const SERVICES = [/^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
/** Nur bekannte Push-Dienste, damit der Server keine beliebigen Adressen aufruft. testOrigin ist nur lokal gesetzt. */
export function validSub(sub, testOrigin) {
  try {
    const url = new URL(sub.endpoint);
    if (sub.endpoint.length > 1000 || decode(sub.p256dh).length !== 65 || decode(sub.auth).length !== 16) return false;
    return (testOrigin && url.origin === testOrigin) || (url.protocol === 'https:' && !url.port && SERVICES.some((s) => s.test(url.hostname)));
  } catch { return false; }
}
