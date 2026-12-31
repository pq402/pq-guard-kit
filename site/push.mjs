// Web Push without a library: the message is encrypted for one browser (RFC 8291, RFC 8188), and the site says who it is (VAPID, RFC 8292).
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';

const un64 = (s) => Buffer.from(s, 'base64url');
/**
 * The push services of the browsers. A subscription comes from outside, so nothing is ever sent to any other host.
 * Chrome and most browsers on Android; Firefox; Safari and web apps on iPhone, as Apple documents it; Edge on Windows.
 */
const HOSTS = [/^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];

/** Returns { endpoint, p256dh, auth } and nothing else that came along, or null. */
export function subscriptionFrom(given) {
  const { endpoint, p256dh, auth } = given ?? {};
  if (typeof endpoint !== 'string' || endpoint.length > 1000 || !URL.canParse(endpoint) || !/^[\w-]{87}$/.test(p256dh) || !/^[\w-]{22}$/.test(auth)) return null;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.href !== endpoint || !HOSTS.some((h) => h.test(url.hostname))) return null;
  try { const probe = createECDH('prime256v1'); probe.generateKeys(); probe.computeSecret(un64(p256dh)); } catch { return null; }
  return { endpoint, p256dh, auth };
}

const hkdf = (secret, salt, info, length) => Buffer.from(hkdfSync('sha256', secret, salt, info, length));
/** `fixed` gives the salt and the sender's private key, for the RFC's own example only. */
export function encrypt(text, { p256dh, auth }, fixed) {
  const sender = createECDH('prime256v1'), receiver = un64(p256dh), salt = fixed?.salt ?? randomBytes(16);
  if (fixed) sender.setPrivateKey(fixed.privateKey); else sender.generateKeys();
  const mine = sender.getPublicKey(), secret = hkdf(sender.computeSecret(receiver), un64(auth), Buffer.concat([Buffer.from('WebPush: info\0'), receiver, mine]), 32);
  const cipher = createCipheriv('aes-128-gcm', hkdf(secret, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(secret, salt, 'Content-Encoding: nonce\0', 12));
  // 4096 is the record size. The 2 marks the last record, and here there is one only.
  return Buffer.concat([salt, Buffer.from([0, 0, 16, 0, mine.length]), mine, cipher.update(text), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

/** The public half, for the page. Throws if this is not a private key as newPushKey() makes it. */
export function publicPushKey(privateKey) {
  if (!/^[\w-]{43}$/.test(privateKey ?? '')) throw new Error('PUSH_KEY cannot be read');
  const pair = createECDH('prime256v1');
  pair.setPrivateKey(un64(privateKey));
  return pair.getPublicKey('base64url');
}
export function newPushKey() { const pair = createECDH('prime256v1'); pair.generateKeys(); return pair.getPrivateKey().toString('base64url').padStart(43, 'A'); }

const HOUR = 3600;
/** `site` is what a push service sees as the sender's address. */
export function createPush({ privateKey, site, now = Date.now }) {
  const publicKey = publicPushKey(privateKey), point = un64(publicKey), tokens = new Map();
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: privateKey, x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  /** Good for 12 hours, and used for 6. Apple refuses more than 24, and asks not to make a new one more than once an hour. */
  const token = (origin) => {
    const seconds = Math.floor(now() / 1000), before = tokens.get(origin);
    if (before && before.at > seconds - 6 * HOUR && before.at <= seconds) return before.token;
    const part = (x) => Buffer.from(JSON.stringify(x)).toString('base64url'), body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: origin, exp: seconds + 12 * HOUR, sub: site })}`;
    const made = `${body}.${sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    if (tokens.size > 100) tokens.clear();
    tokens.set(origin, { token: made, at: seconds });
    return made;
  };
  return {
    publicKey,
    /** 'sent', 'gone' if this browser will never take one again, or 'failed'. `seconds` is how long the push service may keep it for a phone that is off. */
    async send(subscription, text, seconds) {
      // Checked again, also what comes out of the store.
      const to = subscriptionFrom(subscription);
      if (!to) return 'gone';
      const { origin, hostname } = new URL(to.endpoint);
      try {
        const response = await fetch(to.endpoint, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000), body: encrypt(text, to),
          headers: { authorization: `vapid t=${token(origin)}, k=${publicKey}`, 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(seconds), urgency: 'high', topic: 'request' } });
        void response.body?.cancel().catch(() => {});
        if (response.status === 404 || response.status === 410) return 'gone';
        if (response.ok) return 'sent';
        // For the person who runs the site. The rest of the address belongs to one phone, so it is left out.
        console.error(`The push service ${hostname} answered ${response.status}`);
      } catch { console.error(`The push service ${hostname} does not answer`); }
      return 'failed';
    },
  };
}
