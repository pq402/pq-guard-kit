// Notifications with the real vault program and the real page, against `npm run local`. The push service is a stand-in on this computer. The page is
// tried in Chromium without a window, 375 px wide, if there is one. Its own subscribe() would ask Google, so that one call is replaced. The worker, the
// content policy, the permission and the notification itself are the browser's. SHOTS names a folder for its pictures, and
// PHONE_CHROMIUM another browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { browser as fakeBrowser, fakePush } from './fake-push.mjs';
import { savedWallet } from '../local/shop.mjs';
import { loadNetwork, make, payFor } from '../src/agent.mjs';
import { APART, makeLink } from '../src/link.mjs';
import { connect, sleep, toBase64 } from '../src/net.mjs';
import { backupCode, ownerDevice, ownerFrom } from '../src/owner.mjs';
import { signPhone } from '../src/phone.mjs';
import { pageFiles } from '../site/files.mjs';
import { createPush, newPushKey, publicPushKey } from '../site/push.mjs';
import { createService, LIMITS } from '../site/service.mjs';
import { memoryStore } from '../site/stores.mjs';

const base = Number(process.env.PHONE_PORT ?? 21955), root = join(import.meta.dirname, '..'), site = `http://127.0.0.1:${base}`, local = loadNetwork(), tmp = mkdtempSync(join(tmpdir(), 'guard-phone-')), shots = process.env.SHOTS, closers = [];
const privateKey = newPushKey(), pushKey = publicPushKey(privateKey), network = { name: local.name, rpc: local.rpc, genesis: local.genesis, program: local.program, site, pushKey }, chain = connect(network), kept = new Set(), memory = memoryStore(), dear = `${local.shop}/expensive`;
const store = { ...memory, putNew: async (k, ...x) => { const free = await memory.putNew(k, ...x); if (free) kept.add(k); return free; }, drop: async (k) => { kept.delete(k); return memory.drop(k); } }, devices = () => [...kept].filter((k) => k.startsWith('phone/')).length;
let push, notified = 0;
const vaultOf = async (name) => {
  const seed = randomBytes(32), key = ownerFrom(seed), dir = join(tmp, name), setup = ownerDevice({ site: local.site, network: local, key });
  const me = await make({ dir, say() {}, showLink: (link) => void setup.setUp(link, { payment: 10_000_000n, day: 30_000_000n, days: 5 }) });
  return { me: { ...me, network: { ...me.network, site } }, plain: me, seed, key, dir, device: ownerDevice({ site, network, key }) };
};
before(async () => {
  push = await fakePush({ port: base + 1, publicKey: pushKey, sub: site }); closers.push(() => push.close());
  const wallet = await savedWallet(join(root, process.env.GUARD_LOCAL ?? '.local', 'site-wallet.json')), service = createService({ network, wallet, store, site, limits: LIMITS, push: createPush({ privateKey, site }) }), { files, headers } = await pageFiles(network);
  const types = { html: 'text/html', js: 'text/javascript', json: 'application/json' };
  const server = createServer(async (q, a) => {
    const { pathname } = new URL(q.url, site), name = pathname === '/' ? 'index.html' : pathname.slice(1); let body = ''; for await (const p of q) body += p;
    if (q.method === 'GET' && Object.hasOwn(files, name)) return void a.writeHead(200, { ...headers, 'content-type': types[name.split('.').pop()] }).end(files[name]);
    if (pathname === '/notify') notified++;
    const r = await service(new Request(site + pathname, { method: q.method, headers: q.headers.origin ? { origin: q.headers.origin } : {}, ...(q.method !== 'GET' && { body }) }), '198.51.100.1'); a.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text());
  });
  await new Promise((r, x) => server.once('error', x).listen(base, '127.0.0.1', r)); closers.push(() => { server.close(); server.closeAllConnections(); });
});
after(async () => { for (const c of closers.reverse()) await c(); rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

test('the agent files a real request, the phone hears of it once, the owner approves, the seller delivers', async () => {
  const w = await vaultOf('a'), phone = push.add(fakeBrowser('web.push.apple.com')), at = await chain.clock(), vault = await w.device.address();
  const r = await fetch(`${site}/phone`, { method: 'POST', body: JSON.stringify({ on: true, at: String(at), publicKey: toBase64(w.key.publicKey), signature: toBase64(signPhone(w.key, { network, site, vault, on: true, at, subscription: phone.subscription })), subscription: phone.subscription }) }); assert.deepEqual(await r.json(), { on: true });
  assert.equal((await payFor(w.me, `${local.shop}/report`, { ask: true })).delivered, true); assert.equal(push.got.length, 0, 'a payment inside the limits makes no phone buzz');
  const one = await payFor(w.me, dear, { ask: true }), asked = notified, two = await payFor(w.me, dear); assert.deepEqual([one.waiting, one.told, two.told, push.got.length, asked, notified], [true, true, true, 1, 1, 1]);
  const [q] = await w.device.requests(), { text } = push.got[0]; assert.ok(text.includes(`${site}/#request=${q.address}`)); assert.ok(!text.includes(q.recipient) && !text.includes('0.5'));
  await w.device.approve(q.body); assert.equal((await payFor(w.me, dear)).delivered, true);
  assert.equal((await (await fetch(`${site}/notify`, { method: 'POST', body: JSON.stringify({ request: q.address }) })).json()).told, false, 'paid already'); assert.deepEqual(push.refused, []);
});
test('with two computers there is no page, so nothing is sent anywhere', async () => {
  const w = await vaultOf('f'), me = { ...w.me, network: { ...w.me.network, site: APART } }, real = globalThis.fetch, asked = []; globalThis.fetch = (url, ...x) => { asked.push(String(url)); return real(url, ...x); };
  try { const r = await payFor(me, dear, { ask: true }), again = await payFor(me, dear); assert.deepEqual([r.waiting, r.told, r.link, again.waiting, again.told], [true, false, undefined, true, false]); } finally { globalThis.fetch = real; }
  assert.ok(asked.length > 5); assert.deepEqual(asked.filter((x) => /notify/.test(x)), []);
});
test('without a phone, without the service and with a page that has no notifications, asking works as before', async () => {
  const w = await vaultOf('b'), n = push.got.length, first = await payFor(w.me, dear, { ask: true }); assert.deepEqual([first.waiting, first.told, push.got.length], [true, false, n]);
  await w.device.approve((await w.device.requests())[0].body); assert.equal((await payFor(w.me, dear)).delivered, true);
  const [x, y] = await Promise.all([vaultOf('d'), vaultOf('e')]), none = await payFor(x.plain, dear, { ask: true }); assert.deepEqual([none.waiting, none.told], [true, false]); await x.device.approve((await x.device.requests())[0].body); assert.equal((await payFor(x.plain, dear)).delivered, true);
  const away = { ...y.me, network: { ...y.me.network, site: 'http://127.0.0.1:1' } }, at = Date.now(); for (let i = 0; i < 5; i++) assert.equal((await payFor(away, dear, { ask: true })).waiting, true); assert.ok(Date.now() - at < 30_000);
});

/** The whole Chromium, started without a window. The smaller "headless shell" that the other tests use refuses every notification. */
function chromium() {
  if (process.env.PHONE_CHROMIUM) return process.env.PHONE_CHROMIUM;
  const dir = join(homedir(), 'Library/Caches/ms-playwright'), inside = ['chrome-mac-arm64', 'chrome-mac-x64'].map((x) => `${x}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`);
  for (const d of existsSync(dir) ? readdirSync(dir).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse() : []) for (const x of inside) if (existsSync(join(dir, d, x))) return join(dir, d, x);
  return null;
}
const program = chromium();
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
test('in a browser: turn it on, a message arrives with the page closed, its link opens the request, approve, turn it off', { skip: !program && 'no Chromium that can show notifications', timeout: 150_000 }, async () => {
  const w = await vaultOf('c'), phone = push.add(fakeBrowser()), wrong = [], start = push.got.length, others = devices();
  // Only this computer can be reached, whatever the browser wants.
  const process_ = spawn(program, ['--headless=new', '--disable-features=NativeNotifications,SystemNotifications', '--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  closers.push(() => new Promise((r) => { process_.once('exit', r); process_.kill('SIGKILL'); }));
  const address = await new Promise((done) => { let out = ''; process_.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); });
  const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(); let id = 0, registration;
  await new Promise((d) => { ws.onopen = d; });
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') wrong.push(m.params.exceptionDetails.exception?.description); if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') wrong.push(m.params.entry.text); if (m.method === 'ServiceWorker.workerRegistrationUpdated') registration = m.params.registrations.find((r) => !r.isDeleted)?.registrationId ?? registration; };
  const call = (method, params = {}) => new Promise((done, fail) => { waiting.set(++id, (m) => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : done(m.result))); ws.send(JSON.stringify({ id, method, params })); });
  for (const d of ['Runtime', 'Log', 'Page', 'ServiceWorker']) await call(`${d}.enable`);
  await call('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  const run = async (expression) => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); return r.exceptionDetails ? `threw ${r.exceptionDetails.exception?.description}` : r.result?.value; };
  const until = async (expression, seconds = 20) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) if (await run(expression) === true) return; assert.fail(`${expression} | ${await run('document.body.innerText')} | ${wrong}`); };
  const go = async (url) => { await call('Page.navigate', { url: 'about:blank' }); await call('Page.navigate', { url }); }, up = (x) => `document.getElementById('${x}')?.offsetParent != null`, text = (x) => run(`document.getElementById('${x}').textContent`), says = (re, x = 'phoneSays') => until(`${re}.test(document.getElementById('${x}')?.textContent)`);
  const press = async (x) => { await sleep(800); await run(`document.getElementById('${x}').click()`); };
  const shot = async (name) => { assert.equal(await run('document.documentElement.scrollWidth'), 375); if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from((await call('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64')); };
  const as = (userAgent) => call('Emulation.setUserAgentOverride', { userAgent }), permission = (setting) => (setting === 'granted' ? call('Browser.grantPermissions', { permissions: ['notifications'], origin: site }) : call('Browser.setPermission', { permission: { name: 'notifications' }, setting, origin: site }));
  const key = `localStorage.setItem('pq402-guard-kit/owner', '${backupCode(w.seed)}'); localStorage.setItem('pq402-guard-kit/owner/agent', '${toBase64(w.me.key.hash)}')`;
  // Stands in for the browser's talk with its maker's push service.
  const { endpoint, p256dh, auth } = phone.subscription;
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `{ const sub = { endpoint: ${JSON.stringify(endpoint)}, toJSON: () => ({ endpoint: ${JSON.stringify(endpoint)}, keys: ${JSON.stringify({ p256dh, auth })} }), unsubscribe: async () => { localStorage.removeItem('fake'); return true; } };
    if (globalThis.PushManager) { PushManager.prototype.subscribe = async (o) => { if (o.applicationServerKey !== ${JSON.stringify(pushKey)} || o.userVisibleOnly !== true) throw new Error('wrong options'); localStorage.setItem('fake', '1'); return sub; }; PushManager.prototype.getSubscription = async () => { const there = localStorage.getItem('fake') ? sub : null; await globalThis.slow?.shift(); return there; }; } }` });

  // An iPhone's own browser: no button, but what to do. Also at the first link, before a key is made.
  await as(IPHONE); await go(site); await until("document.readyState === 'complete' && document.getElementById('none').offsetParent !== null"); await run(key); await go(site); await until(up('stop')); await says('/tap Share, then "Add to Home Screen".*backup code/'); assert.equal(await run(up('phoneButton')), false); await shot('iphone');
  await run('localStorage.clear()'); await go(makeLink(site, randomBytes(32), randomBytes(32))); await until(up('limits')); await says('/copy the link from your agent.s computer, tap Share/', 'phoneFirst'); await shot('iphone-link'); await run(key);
  // A page whose notifications the owner has blocked.
  await as(ANDROID); await permission('denied'); await go(site); await until(up('stop')); await says('/blocked on this device/'); assert.equal(await run(up('phoneButton')), false); await shot('blocked');
  await permission('granted'); await go(site); await until(up('stop')); await until(up('phoneButton')); assert.equal(await text('phoneButton'), 'Notify me on this device'); await shot('off');
  // The policy lets our worker in and no other script.
  assert.match(await run("navigator.serviceWorker.register('/push-worker.js')"), /TrustedScriptURL|Trusted/); wrong.length = 0;
  await press('phoneButton'); await says('/^Notifications are on/', 'message'); assert.equal(await text('phoneButton'), 'Turn notifications off'); await shot('on'); assert.deepEqual(wrong, []); assert.equal(devices(), others + 1);

  // The page looks again whenever it comes back to the front. A tap in that moment does what the button says, and a slow look that is over later does not undo it.
  const comesBack = "(() => { let go; window.slow = [new Promise((r) => { go = r; })]; window.go = go; document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); })()", held = 'window.slow.length === 0';
  await sleep(800); await run(comesBack); await until(held); assert.equal(await text('phoneButton'), 'Turn notifications off');
  await run("document.getElementById('phoneButton').click()"); await run('window.go()'); await until("/^Notifications are/.test(document.getElementById('message').textContent)"); assert.match(await text('message'), /^Notifications are off/);
  await sleep(1000); assert.equal(await text('phoneButton'), 'Notify me on this device'); assert.equal(devices(), others);
  await press('phoneButton'); await says('/^Notifications are on/', 'message'); assert.equal(devices(), others + 1);
  await sleep(800); await run(comesBack); await until(held); await run("document.getElementById('phoneButton').click()"); await says('/^Notifications are off/', 'message'); await run('window.go()'); await sleep(1000);
  assert.equal(await text('phoneButton'), 'Notify me on this device'); assert.equal(devices(), others); await press('phoneButton'); await says('/^Notifications are on/', 'message');

  // The page is closed. The agent asks, and what the push service got goes to the browser's worker.
  await call('Page.navigate', { url: 'about:blank' });
  const asked = await payFor(w.me, dear, { ask: true }); assert.equal(asked.told, true); assert.equal(push.got.length, start + 1);
  const [q] = await w.device.requests(); assert.ok(registration);
  await call('ServiceWorker.deliverPushMessage', { origin: site, registrationId: registration, data: push.got.at(-1).text });
  // The notifications can be read only from a page of the site.
  await go(`${site}/network.json`); await until("location.pathname === '/network.json'");
  const list = "navigator.serviceWorker.getRegistration('/').then((r) => r.getNotifications()).then((l) => l.map((n) => [n.title, n.body, n.data]))"; let shown; for (let i = 0; i < 50 && !(shown = await run(list))?.length; i++) await sleep(100);
  assert.deepEqual(shown, [['Your agent asks for a payment', 'Open your vault to look.', q.address]]);
  // What a tap opens.
  await go(JSON.parse(push.got.at(-1).text).notification.navigate); await until(up('asked')); assert.deepEqual([await text('askSum'), await text('askTo'), await run('location.hash')], ['0.5 SOL', q.recipient, '']); await shot('request');
  await press('approve'); await until("/^Paid 0.5 SOL/.test(document.getElementById('message').textContent)", 40); assert.equal((await payFor(w.me, dear)).delivered, true);
  await go(`${site}/#request=${q.address}`); await until("/not open any more/.test(document.getElementById('message').textContent)");
  // Renewed without a word if the last time is more than a day ago, and off again.
  await run("{ const x = JSON.parse(localStorage.getItem('pq402-guard-kit/owner/phone')); localStorage.setItem('pq402-guard-kit/owner/phone', JSON.stringify({ ...x, at: 1 })); }"); await go(site); await until("JSON.parse(localStorage.getItem('pq402-guard-kit/owner/phone')).at > 1");
  await until(up('phoneButton')); await press('phoneButton'); await says('/^Notifications are off/', 'message'); assert.equal(await text('phoneButton'), 'Notify me on this device');
  assert.equal(devices(), others); assert.equal(push.got.length, start + 1); assert.deepEqual(wrong, []);
  // The page on this computer has no key for notifications.
  await go(local.site); await until("document.readyState === 'complete' && document.getElementById('none').offsetParent !== null"); await run(key); await go(local.site); await until(up('stop')); await says('/^This website sends no notifications/'); assert.equal(await run(up('phoneButton')), false); assert.deepEqual(wrong, []); await shot('no-key');
});
