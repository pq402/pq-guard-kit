// Notifications without a network: the encryption, the signature, the worker, and the hosted function with stand-ins for the host, its store, Solana
// and the push services. The stand-in for Solana holds accounts that this file writes. The real vault program is in phone.test.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import vm from 'node:vm';
import { fakeDevnet } from './fake-devnet.mjs';
import { browser, fakePush, open } from './fake-push.mjs';
import { fakeHost, fakeStore } from './hosted-host.mjs';
import { DEVNET, toBase64, walletFrom } from '../src/net.mjs';
import { ownerFrom } from '../src/owner.mjs';
import { phoneSigned, readRequestLink, signPhone } from '../src/phone.mjs';
import { addressBytes, encodeRequest, encodeRules, message, requestAddress, toAddress, vaultAddress } from '../src/vendor/guard.mjs';
import { hostedFiles } from '../site/build.mjs';
import { messageFor, PHONE_LIMITS } from '../site/phones.mjs';
import { createPush, encrypt, newPushKey, publicPushKey, subscriptionFrom } from '../site/push.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'guard-push-')), root = join(import.meta.dirname, '..'), un64 = (s) => Buffer.from(s, 'base64url');
after(() => rmSync(tmp, { recursive: true, force: true }));

describe('the message on its way', () => {
  test('the example of RFC 8291, section 5, comes out byte by byte', () => {
    // TEST KEYS. They are printed in the public RFC and are used nowhere else.
    const to = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }, text = 'When I grow up, I want to be a watermelon';
    const body = encrypt(text, to, { salt: un64('DGv6ra1nlYgDCS1FRnbzlw'), privateKey: un64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') });
    assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
    assert.equal(open(body, { privateKey: un64('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'), auth: un64(to.auth) }), text);
  });
  test('each message has a new key and salt, and only its browser can open it', () => {
    const a = browser(), b = browser(), one = encrypt('x', a.subscription), two = encrypt('x', a.subscription);
    assert.notDeepEqual(one.subarray(0, 86), two.subarray(0, 86)); assert.equal(open(one, a), 'x'); assert.throws(() => open(one, b)); one[90] ^= 1; assert.throws(() => open(one, a));
  });
  test('only the push services of browsers, over https, and nothing that came along', () => {
    const good = browser().subscription, from = (endpoint) => subscriptionFrom({ ...good, endpoint });
    for (const x of ['https://fcm.googleapis.com/fcm/send/a:b', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/Qx', 'https://wns2-by3p.notify.windows.com/w/?token=x']) assert.ok(from(x), x);
    for (const x of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://localhost/x', 'https://push.apple.com.evil.example/x', 'https://evilpush.apple.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'https://fcm.googleapis.com@evil.example/x',
      'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com./x', 'https://fcm.googleapis.com\\@evil.example/', 'https://FCM.googleapis.com/x', ' https://fcm.googleapis.com/x', 'file:///etc/passwd', `https://fcm.googleapis.com/${'x'.repeat(1000)}`, '', 5, null]) assert.equal(from(x), null, String(x));
    assert.equal(subscriptionFrom({ ...good, auth: 'x' }), null); assert.equal(subscriptionFrom({ ...good, p256dh: `B${'A'.repeat(86)}` }), null, 'not a point on the curve'); assert.equal(subscriptionFrom(null), null);
    assert.deepEqual(Object.keys(subscriptionFrom({ ...good, name: 'Ann' })), ['endpoint', 'p256dh', 'auth']);
  });
  test('the words on a locked phone have no amount and no address', () => {
    const { notification } = JSON.parse(messageFor('https://vault.example.com', DEVNET.program)); assert.equal(`${notification.title}. ${notification.body}`, 'Your agent asks for a payment. Open your vault to look.');
    assert.equal(notification.navigate, `https://vault.example.com/#request=${DEVNET.program}`); assert.equal(readRequestLink(notification.navigate), DEVNET.program); assert.equal(readRequestLink('https://x/#request=<b>'), null);
  });
  test('the key for it is made in a file that is not replaced', () => {
    const file = join(tmp, 'push-key'), run = () => execFileSync(process.execPath, [join(root, 'site/build.mjs'), '--new-push-key', file], { encoding: 'utf8', stdio: 'pipe' }), out = run(), key = readFileSync(file, 'utf8');
    assert.ok(out.startsWith(publicPushKey(key))); assert.ok(!out.includes(key)); assert.equal(statSync(file).mode & 0o777, 0o600); assert.throws(run); assert.equal(readFileSync(file, 'utf8'), key); assert.throws(() => publicPushKey(undefined), /cannot be read/);
  });
});

describe("the owner's signature", () => {
  const key = ownerFrom(randomBytes(32)), what = { network: DEVNET, site: 'https://a.example.com', vault: DEVNET.program, on: true, at: 5n, subscription: browser().subscription };
  test('is for one site, vault, time, device and direction', () => {
    const s = signPhone(key, what), other = toAddress(new Uint8Array(32).fill(9)); assert.equal(phoneSigned(key.publicKey, s, what), true);
    for (const change of [{ site: 'https://b.example.com' }, { vault: other }, { on: false }, { at: 6n }, { subscription: browser().subscription }, { network: { ...DEVNET, genesis: other } }, { network: { ...DEVNET, program: other } }]) assert.equal(phoneSigned(key.publicKey, s, { ...what, ...change }), false, JSON.stringify(Object.keys(change)));
    assert.equal(phoneSigned(ownerFrom(randomBytes(32)).publicKey, s, what), false); assert.equal(phoneSigned(new Uint8Array(897), s, what), false); assert.equal(phoneSigned(key.publicKey, new Uint8Array(666), what), false);
  });
  test('starts with other bytes than every vault instruction', () => {
    const vault = Buffer.from(message({ action: 5, genesis: DEVNET.genesis, program: DEVNET.program, vault: DEVNET.program, origin: new Uint8Array(32), keyHash: key.hash, counter: 0n, until: 0n, body: new Uint8Array(0) })).subarray(0, 24).toString('latin1');
    const ours = /START = text\.encode\('([^']+)'\)/.exec(readFileSync(join(root, 'src/phone.mjs'), 'utf8'))[1]; assert.equal(ours.length, 24); assert.notEqual(ours, vault); assert.ok(vault.startsWith('pq402-guard/v1\0'));
  });
});

describe('the worker in the browser', () => {
  const site = 'https://vault.example.com', address = DEVNET.program;
  const worker = (windows = []) => {
    const on = {}, did = { shown: [], opened: [], focused: 0, posted: [] };
    const clients = { matchAll: async () => windows.map((url) => ({ url, focus: async () => { did.focused++; }, postMessage: (x) => did.posted.push({ ...x }) })), openWindow: async (url) => { did.opened.push(url); } };
    vm.runInNewContext(readFileSync(join(root, 'site/push-worker.js'), 'utf8'), { URL, self: { location: new URL(site), clients, skipWaiting() {}, registration: { showNotification: async (title, o) => { did.shown.push({ title, ...o }); } }, addEventListener: (name, f) => { on[name] = f; } } });
    const send = async (name, event) => { let work; on[name]({ ...event, waitUntil: (p) => { work = p; } }); await work; };
    return { did, push: (text) => send('push', { data: text === undefined ? null : { json: () => JSON.parse(text) } }), tap: (data) => send('notificationclick', { notification: { data, close() {} } }) };
  };
  test('shows its own words whatever arrives, and always shows something', async () => {
    const w = worker(); await w.push(messageFor(site, address)); await w.push(JSON.stringify({ notification: { title: 'Type your backup code at evil.example', body: 'x', navigate: 'https://evil.example/' } })); await w.push('{'); await w.push(undefined);
    assert.deepEqual(w.did.shown.map((x) => [x.title, x.body, x.data]), [address, '', '', ''].map((x) => ['Your agent asks for a payment', 'Open your vault to look.', x]));
  });
  test('a tap opens this page only', async () => {
    const w = worker(['https://evil.example/', `${site}/#setup=x`]); await w.tap(address); await w.tap('https://evil.example/'); await w.tap('//evil.example'); await w.tap(undefined);
    assert.deepEqual(w.did.opened, [`/#request=${address}`, '/', '/', '/']); assert.equal(w.did.focused, 0);
    const o = worker([`${site}/`]); await o.tap(address); assert.deepEqual([o.did.opened, o.did.focused, o.did.posted], [[], 1, [{ request: address }]]);
  });
});

describe('the hosted function', () => {
  const privateKey = newPushKey(), pushKey = publicPushKey(privateKey), port = 21951, site = `http://127.0.0.1:${port}`, feeSeed = randomBytes(32), agentKey = new Uint8Array(32).fill(3);
  const network = { genesis: DEVNET.genesis, program: DEVNET.program };
  let chain, store, push, host, wallet, ahead = 0, n = 0; const real = Date.now;
  const clock = () => BigInt(Math.floor(Date.now() / 1000));
  before(async () => {
    Date.now = () => real() + ahead;
    wallet = await walletFrom(feeSeed); Object.assign(process.env, { FEE_WALLET: JSON.stringify([...feeSeed]), KV_REST_API_URL: 'https://store.test', KV_REST_API_TOKEN: 'store-token', PUSH_KEY: privateKey });
    chain = await fakeDevnet({ port: 21946 }); store = fakeStore(() => Date.now()); push = await fakePush({ port: 21953, publicKey: pushKey, sub: site });
    host = await fakeHost({ dir: join(tmp, 'site'), port, rpc: chain.url, feeWallet: wallet.address, pushKey });
  });
  beforeEach(() => { ahead = 0; store.kept.clear(); push.got.length = 0; push.status = null; host.ip = `198.51.100.${++n}`; });
  after(() => { Date.now = real; host?.close(); push?.close(); store?.close(); chain?.close(); });
  const post = async (path, body, headers = {}) => { const r = await fetch(site + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };

  async function owner({ running = true } = {}) {
    const key = ownerFrom(randomBytes(32)), vault = await vaultAddress(DEVNET.program, key.hash, 0), data = Buffer.alloc(432); data.write('PQGUARD1'); data.set(key.hash, 24);
    data.set(encodeRules({ agent: agentKey, stopHash: new Uint8Array(32), minPayment: 0n, maxPayment: 1n, maxDay: 1n, maxRecipientDay: 1n, end: 9_999_999_999n, running }), 88); chain.accounts.set(vault, { owner: DEVNET.program, lamports: 9e9, data });
    let id = 0n;
    const sub = (b, { on = true, at = clock(), by = key, ...change } = {}) => post('/phone', { on, at: String(at), publicKey: toBase64(by.publicKey), signature: toBase64(signPhone(by, { network, site, vault, on, at, subscription: b.subscription })), subscription: b.subscription, ...change });
    /** A request on the stand-in for Solana, as the vault program would have written it. */
    const files = async ({ until = clock() + 1800n, paid = false, from = DEVNET.program, wrong = false } = {}) => {
      const body = encodeRequest({ recipient: wallet.address, amount: 123_456_789n, until, reason: new Uint8Array(32), id: ++id }), d = Buffer.alloc(176); d.write('PQGREQ_1'); d[8] = paid ? 1 : 0; d.set(addressBytes(vault), 16); d.set(addressBytes(wallet.address), 48); d.set(body, 80);
      const address = wrong ? toAddress(randomBytes(32)) : await requestAddress(DEVNET.program, vault, body); chain.accounts.set(address, { owner: from, lamports: 1, data: d }); return address;
    };
    return { key, vault, sub, files };
  }
  const notify = (request) => post('/notify', { request });

  test('a device is put on the list, and a request on Solana reaches it once, whoever asks and from whichever copy', async () => {
    const o = await owner(), b = push.add(browser('web.push.apple.com')), other = await owner(); assert.deepEqual(await o.sub(b), { status: 200, on: true });
    const r = await o.files(); assert.equal((await notify(r)).told, true); for (let i = 0; i < 5; i++) assert.equal((await notify(r)).told, true);
    assert.equal(push.got.length, 1); assert.deepEqual(push.refused, []); const [{ text, ttl, size, endpoint }] = push.got;
    assert.equal(text, messageFor(site, r)); assert.equal(endpoint, b.subscription.endpoint); assert.ok(ttl > 1700 && ttl <= 1802); assert.ok(size < 4096); assert.ok(!text.includes('123') && !text.includes(wallet.address) && !text.includes(o.vault));
    assert.equal((await notify(await other.files())).told, false); assert.equal(push.got.length, 1, 'a request to another vault does not reach it');
  });
  test('what is not an open request to a running vault makes no phone buzz', async () => {
    const o = await owner(), b = push.add(browser()); await o.sub(b); const now = clock();
    for (const [name, r] of [['nothing there', toAddress(randomBytes(32))], ['paid', await o.files({ paid: true })], ['run out', await o.files({ until: now - 5n })], ['too far ahead', await o.files({ until: now + 172_900n })], ['of another program', await o.files({ from: wallet.address })], ['at the wrong address', await o.files({ wrong: true })], ['a vault, not a request', o.vault], ['no address', 'x'], ['no text', 5]]) assert.equal((await notify(r)).told, false, name);
    chain.accounts.get(o.vault).data[88 + 105] = 0; assert.equal((await notify(await o.files())).told, false, 'stopped'); assert.equal(push.got.length, 0);
    for (const x of ['null', '{', '[]', '""']) assert.ok([200, 400].includes((await post('/notify', x)).status)); assert.equal((await post('/notify', 'x'.repeat(9000))).status, 413);
  });
  test('never more than four in any 60 minutes and twelve in a day, and another vault is not affected', async () => {
    const o = await owner(), b = push.add(browser()), other = await owner(), c = push.add(browser('updates.push.services.mozilla.com')); await o.sub(b); await other.sub(c);
    const some = async (count) => { let told = 0; for (let i = 0; i < count; i++) { host.ip = `203.0.113.${++n % 250}`; if ((await notify(await o.files())).told) told++; } return told; };
    try {
      // Late in one hour, so that a count that begins anew at the full hour would let eight through.
      ahead = 7_200_000 - (real() % 3_600_000) - 60_000; const start = ahead;
      assert.equal(await some(2), 2); ahead += 120_000; assert.equal(await some(6), 2); ahead = start + 3_500_000; assert.equal(await some(2), 0);
      assert.equal((await notify(await other.files())).told, true); ahead = start + 3_610_000; assert.equal(await some(6), 2);
      // From midnight on, for a whole day.
      ahead = 2 * 86_400_000 - (real() % 86_400_000) + 60_000; const day = []; for (let i = 0; i < 8; i++, ahead += 3_700_000) day.push(await some(6)); assert.deepEqual(day, [4, 4, 4, 0, 0, 0, 0, 0]); ahead += 86_400_000; assert.equal(await some(6), 4);
    } finally { ahead = 0; }
    assert.deepEqual(push.refused, []);
  });
  test('only the owner of the vault, only now, and only a vault that is there', async () => {
    const o = await owner(), b = push.add(browser()), thief = ownerFrom(randomBytes(32)), old = clock() - 400n;
    assert.match((await o.sub(b, { publicKey: toBase64(thief.publicKey) })).error, /not signed by the owner/); assert.match((await o.sub(b, { at: old })).error, /too long ago/); assert.match((await o.sub(b, { at: clock() + 400n })).error, /too long ago/); assert.match((await o.sub(b, { subscription: browser().subscription })).error, /not signed/);
    // A key of their own is a key for a vault of their own, and that is not there.
    const their = await vaultAddress(DEVNET.program, thief.hash, 0), at = clock(); assert.match((await post('/phone', { on: true, at: String(at), publicKey: toBase64(thief.publicKey), signature: toBase64(signPhone(thief, { network, site, vault: their, on: true, at, subscription: b.subscription })), subscription: b.subscription })).error, /no vault yet/);
    for (const change of [{ on: 1 }, { signature: 5 }, { signature: '%' }, { publicKey: null }, { publicKey: 'AAAA' }]) assert.ok((await o.sub(b, change)).error, JSON.stringify(change));
    for (const at of ['x', 5.5, '-1', null, '9'.repeat(30)]) assert.ok((await post('/phone', { on: true, at, publicKey: '', signature: '', subscription: b.subscription })).error, String(at));
    assert.match((await o.sub(b, { subscription: { ...b.subscription, endpoint: 'https://169.254.169.254/' } })).error, /does not know the push service/); assert.equal((await fetch(`${site}/phone`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).status, 403);
    assert.equal([...store.kept.keys()].filter((k) => k.includes('/phone/')).filter((k) => !k.includes('tries')).length, 0, 'nothing was kept'); await notify(await o.files()); assert.equal(push.got.length, 0);
  });
  test('"told" is true only once a push service took the message, also for somebody who asks meanwhile, and after a copy that ended halfway', async () => {
    const o = await owner(), b = push.add(browser()), one = await o.files(), two = await o.files(); await o.sub(b); const its = globalThis.fetch; let go, asks, answer = 500;
    const late = new Promise((r) => { go = r; }), began = new Promise((r) => { asks = r; }), log = console.error; console.error = () => {}; push.status = () => (answer === 201 ? null : answer);
    try {
      globalThis.fetch = async (url, init) => { if (String(url).includes('fcm.googleapis.com')) { asks(); await late; } return its(url, init); };
      const first = notify(one); await began; const second = await notify(one); go(); assert.deepEqual([second, await first], [{ status: 200, told: false, again: true }, { status: 200, told: false, again: true }]);
      answer = 201; assert.equal((await notify(one)).told, true); assert.equal((await notify(one)).told, true); assert.equal(push.got.length, 1);
      // The function ended after it took the request and before it sent anything.
      globalThis.fetch = async (url, init) => { if (String(url).includes('fcm.googleapis.com')) return new Promise(() => {}); return its(url, init); };
      void notify(two).catch(() => {}); for (let i = 0; i < 100 && ![...store.kept.keys()].filter((k) => k.includes('/told/'))[1]; i++) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 100)); globalThis.fetch = its;
      assert.equal((await notify(two)).told, false); ahead = 70_000; assert.equal((await notify(two)).told, true); assert.equal(push.got.length, 2);
    } finally { globalThis.fetch = its; console.error = log; push.status = null; ahead = 0; }
  });
  test('the store never has the address of a request, which would lead to the vault', async () => {
    const o = await owner(), b = push.add(browser()); await o.sub(b); const r = await o.files(); assert.equal((await notify(r)).told, true); assert.ok(!JSON.stringify([...store.kept]).includes(r));
  });
  test('off means off, and only for that device', async () => {
    const o = await owner(), a = push.add(browser()), b = push.add(browser('web.push.apple.com')); await o.sub(a); await o.sub(b); assert.deepEqual(await o.sub(a, { on: false }), { status: 200, on: false }); await notify(await o.files());
    assert.deepEqual(push.got.map((x) => x.endpoint), [b.subscription.endpoint]); assert.equal((await o.sub(a, { on: false })).on, false, 'twice does no harm');
  });
  test('a dead subscription is forgotten, a push service that is away is tried again, and a redirect is not followed', async () => {
    const o = await owner(), a = push.add(browser()), b = push.add(browser('web.push.apple.com')), said = [], log = console.error; await o.sub(a); await o.sub(b); console.error = (...x) => said.push(x.join(' '));
    const kept = () => [...store.kept].filter(([k]) => /^guard1\/phone\//.test(k)).length;
    try {
      push.status = (e) => (e === a.subscription.endpoint ? 410 : 500); const r = await o.files(); assert.deepEqual(await notify(r), { status: 200, told: false, again: true }); assert.equal(kept(), 1);
      push.status = () => 302; assert.equal((await notify(r)).told, false); push.status = null; assert.equal((await notify(r)).told, true); assert.equal(push.got.length, 1);
      push.status = () => 404; assert.equal((await notify(await o.files())).told, false); assert.equal(kept(), 0);
    } finally { console.error = log; }
    assert.ok(said.length >= 2); assert.ok(!said.join().includes(b.subscription.endpoint.slice(-20)), 'no address of a phone in the log');
  });
  test('five devices at most, the one that was away the longest goes, and the store has nothing but the subscription, with an end', async () => {
    const o = await owner(), all = Array.from({ length: 6 }, () => push.add(browser()));
    try { for (const b of all) { assert.equal((await o.sub(b)).on, true); ahead += 2000; } await o.sub(all[1]); } finally { ahead = 0; }
    const kept = [...store.kept].filter(([k]) => /^guard1\/phone\//.test(k)); assert.equal(kept.length, PHONE_LIMITS.devices); await notify(await o.files()); assert.deepEqual(new Set(push.got.map((x) => x.endpoint)), new Set(all.slice(1).map((b) => b.subscription.endpoint)));
    for (const [k, x] of kept) { assert.deepEqual(Object.keys(JSON.parse(x.value)), ['endpoint', 'p256dh', 'auth', 'at']); assert.ok(x.end - Date.now() <= 60 * 86_400_000 + 20_000); assert.match(k, /^guard1\/phone\/[0-9a-f]{24}\/\d$/); }
    const text = JSON.stringify([...store.kept]); assert.ok(!text.includes(o.vault) && !text.includes(host.ip) && !text.includes(toBase64(o.key.publicKey).slice(0, 40)));
  });
  test('one internet address cannot ask without end', async () => {
    let last; const calls = () => chain.calls.length; for (let i = 0; i <= PHONE_LIMITS.tries; i++) last = await notify(toAddress(randomBytes(32))); assert.deepEqual(last, { status: 200, told: false }); const before_ = calls(); await notify(toAddress(randomBytes(32))); assert.equal(calls(), before_);
  });
  test('with the store or Solana away, it says so and nothing breaks', async () => {
    const o = await owner(), r = await o.files(); store.down = true; try { assert.equal((await notify(r)).status, 503); } finally { store.down = false; }
    chain.hook = ({ method, reply }) => { if (method !== 'getMultipleAccounts') return false; reply({ error: { code: -32603, message: 'x' } }); return true; }; try { assert.equal((await notify(r)).status, 503); } finally { chain.hook = null; }
  });
  test('the page with notifications: its policy, its worker, its app file, and no secret', async () => {
    const r = await fetch(`${site}/push-worker.js`), policy = r.headers.get('content-security-policy'); assert.match(r.headers.get('content-type'), /javascript/); assert.match(policy, /default-src 'none'; script-src 'self';.*trusted-types guard-worker; worker-src 'self'; manifest-src 'self'$/); assert.doesNotMatch(policy, /unsafe|https:/);
    const app = await (await fetch(`${site}/manifest.json`)).json(); assert.deepEqual([app.display, app.start_url, app.scope], ['standalone', '/', '/']); assert.match(await (await fetch(site)).text(), /<link rel="manifest" href="\/manifest.json">/);
    assert.equal(JSON.parse(host.all['public/network.json']).pushKey, pushKey); assert.ok(!JSON.stringify(host.all).includes(privateKey));
  });
  test('without a key for notifications nothing about them is there, and with a wrong one the rest still works', async () => {
    const { all } = await hostedFiles({ site, feeWallet: wallet.address, rpc: chain.url }), settings = JSON.parse(all['vercel.json']); assert.deepEqual(Object.keys(all).sort(), ['api/site.mjs', 'package.json', 'public/index.html', 'public/network.json', 'public/page.js', 'vercel.json']);
    assert.match(JSON.stringify(settings.headers), /trusted-types 'none'/); assert.equal(settings.rewrites.length, 2); assert.equal(all['public/index.html'], readFileSync(join(root, 'site/index.html'), 'utf8')); assert.ok(!all['public/network.json'].includes('pushKey')); await assert.rejects(hostedFiles({ site, feeWallet: wallet.address, pushKey: privateKey }), /public half/);
    const right = process.env.PUSH_KEY, said = [], log = console.error; console.error = (...x) => said.push(x.join(' '));
    try { for (const [i, wrong] of [newPushKey(), 'x', undefined].entries()) { if (wrong === undefined) delete process.env.PUSH_KEY; else process.env.PUSH_KEY = wrong; const f = (await import(`${join(tmp, 'site/api/site.mjs')}?wrong=${i}`)).default, ask = async (path) => { const r = await f.fetch(new Request(site + path, { method: 'POST', body: '{}' })); return [r.status, await r.json()]; };
      assert.equal((await ask('/notify'))[0], 404); assert.match((await ask('/carry'))[1].error, /does not carry/); } } finally { process.env.PUSH_KEY = right; console.error = log; }
    assert.equal(said.length, 3); assert.match(said.join(), /not the key that this site was built for/); assert.ok(!said.join().includes(right));
  });
  test('a token is used again for hours and never lives a day', async () => {
    const seen = new Set(), its = globalThis.fetch; let time = real(); globalThis.fetch = async (_u, { headers }) => { seen.add(headers.authorization); return new Response(null, { status: 201 }); };
    try { const p = createPush({ privateKey, site, now: () => time }), s = browser().subscription; for (let i = 0; i < 6; i++) { assert.equal(await p.send(s, 'x', 60), 'sent'); time += 3_500_000; } assert.equal(seen.size, 1); time += 3_600_000; await p.send(s, 'x', 60); assert.equal(seen.size, 2); assert.equal(await p.send({ ...s, endpoint: 'https://evil.example/' }, 'x', 60), 'gone'); assert.equal(seen.size, 2); } finally { globalThis.fetch = its; }
  });
});
