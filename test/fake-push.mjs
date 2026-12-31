// Stands in for the push services of the browsers, on this computer. It checks what a real one checks (the site's token, the headers, the size) and
// opens the message with the browser's key, which a real one cannot. Nothing in the tests ever reaches a real push service.
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';

export const PUSH_HOSTS = ['fcm.googleapis.com', 'jmt17.google.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'wns2-by3p.notify.windows.com'];
const mac = (key, ...parts) => { const h = createHmac('sha256', key); for (const p of parts) h.update(p); return h.digest(); };
/** RFC 8291, 3.4, written out with HMAC, as in the RFC's own pseudocode. */
export function open(body, { privateKey, auth }) {
  const me = createECDH('prime256v1'); me.setPrivateKey(privateKey);
  const salt = body.subarray(0, 16), size = body.readUInt32BE(16), length = body[20], sender = body.subarray(21, 21 + length), sealed = body.subarray(21 + length);
  assert.equal(size, 4096); assert.equal(length, 65); assert.ok(body.length <= 4096);
  const ikm = mac(mac(auth, me.computeSecret(sender)), 'WebPush: info\0', me.getPublicKey(), sender, Buffer.from([1])), prk = mac(salt, ikm);
  const d = createDecipheriv('aes-128-gcm', mac(prk, 'Content-Encoding: aes128gcm\0', Buffer.from([1])).subarray(0, 16), mac(prk, 'Content-Encoding: nonce\0', Buffer.from([1])).subarray(0, 12));
  d.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  assert.equal(text.at(-1), 2);
  return text.subarray(0, -1).toString('utf8');
}
/** What a browser makes when a page subscribes. */
export function browser(host = 'fcm.googleapis.com') {
  const pair = createECDH('prime256v1'); pair.generateKeys();
  const auth = randomBytes(16), subscription = { endpoint: `https://${host}/send/${randomBytes(12).toString('hex')}`, p256dh: pair.getPublicKey('base64url'), auth: auth.toString('base64url') };
  return { subscription, privateKey: pair.getPrivateKey(), auth };
}

/** `publicKey` is the site's key. `answer(url)` gives another status than 201. */
export async function fakePush({ port, publicKey, sub }) {
  const real = globalThis.fetch, browsers = new Map(), fake = { got: [], status: null, refused: [], address: `http://127.0.0.1:${port}`, add: (b) => { browsers.set(b.subscription.endpoint, b); return b; } };
  const point = Buffer.from(publicKey, 'base64url'), key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  const server = createServer(async (q, a) => {
    const parts = []; for await (const p of q) parts.push(p);
    const endpoint = q.headers['x-endpoint'], status = fake.status?.(endpoint);
    if (status) return a.writeHead(status, { location: 'http://127.0.0.1:1/' }).end('no');
    try {
      const [, t, k] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(q.headers.authorization), [head, claims, signature] = t.split('.'), said = JSON.parse(Buffer.from(claims, 'base64url'));
      assert.equal(k, publicKey); assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url')), { typ: 'JWT', alg: 'ES256' });
      assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
      const left = said.exp - Date.now() / 1000; assert.ok(left > 0 && left <= 86_400); assert.equal(said.aud, new URL(endpoint).origin); assert.equal(said.sub, sub);
      assert.equal(q.method, 'POST'); assert.equal(q.headers['content-encoding'], 'aes128gcm'); assert.equal(q.headers.urgency, 'high'); assert.match(q.headers.topic, /^[\w-]{1,32}$/); assert.match(q.headers.ttl, /^\d+$/);
      fake.got.push({ endpoint, text: open(Buffer.concat(parts), browsers.get(endpoint)), ttl: Number(q.headers.ttl), size: Buffer.concat(parts).length });
      a.writeHead(201).end();
    } catch (error) { fake.refused.push(error); a.writeHead(400).end(); }
  });
  await new Promise((r, x) => server.once('error', x).listen(port, '127.0.0.1', r));
  // Every request that this process sends goes through here. The known hosts lead to this server, and nothing else leaves the computer.
  globalThis.fetch = (url, init) => {
    const { hostname } = new URL(url);
    if (PUSH_HOSTS.includes(hostname)) return real(fake.address, { ...init, headers: { ...init.headers, 'x-endpoint': String(url) } });
    if (hostname !== '127.0.0.1' && hostname !== 'store.test') throw new Error(`A test wanted to reach ${hostname}`);
    return real(url, init);
  };
  fake.close = () => { globalThis.fetch = real; server.close(); server.closeAllConnections(); };
  return fake;
}
