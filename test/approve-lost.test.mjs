// A payment that the owner approves, when an answer is lost, a server is behind, or time runs out. Runs against `npm run local`, through a
// go-between that can misbehave. The page's tests need a headless Chromium.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const root = join(import.meta.dirname, '..'), real = JSON.parse(readFileSync(join(root, process.env.GUARD_LOCAL ?? '.local', 'network.json'), 'utf8'));
const mode = {}, closers = [], CLOCK = 'SysvarC1ock11111111111111111111111111111111', sleep_ = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = async (handler) => { const s = createServer(handler); await new Promise((r) => s.listen(0, '127.0.0.1', r)); closers.push(() => { s.close(); s.closeAllConnections(); }); return `http://127.0.0.1:${s.address().port}`; };
const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; };
let listed = 0;
const rpc = await listen(async (q, s) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' };
  if (q.method === 'OPTIONS') return s.writeHead(204, cors).end();
  let body = ''; for await (const p of q) body += p;
  const { method, params } = JSON.parse(body), out = (o) => s.writeHead(200, cors).end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...o }));
  if (mode.fail?.(method, params)) return out({ error: { code: -32000, message: 'Something is wrong with this server' } });
  if (mode.slow?.[method]) await sleep_(mode.slow[method]);
  const r = await (await fetch(real.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
  // Time that has passed, by the clock that this server shows.
  const later = (account) => { const d = Buffer.from(account.data[0], 'base64'); d.writeBigInt64LE(d.readBigInt64LE(32) + BigInt(mode.later), 32); account.data[0] = d.toString('base64'); };
  if (mode.later && method === 'getAccountInfo' && params[0] === CLOCK) later(r.result.value);
  if (method === 'getMultipleAccounts') params[0].forEach((a, i) => { if (mode.later && a === CLOCK) later(r.result.value[i]); if (a === mode.cleared) r.result.value[i] = null; });
  if (mode.hidden && method === 'getTransaction' && mode.hidden.includes(params[0])) r.result = null;
  if (mode.unlisted && method === 'getSignaturesForAddress') r.result = r.result.filter((x) => !mode.unlisted.includes(x.signature));
  out(r); if (method === 'getProgramAccounts') listed++;
});
const localName = `.local-test-${process.pid}`, local = join(root, localName), tmp = mkdtempSync(join(tmpdir(), 'guard-approve-lost-'));
mkdirSync(local);
process.env.GUARD_LOCAL = localName;
const { make, payFor } = await import('../src/agent.mjs'), { connect, must, sleep, toBase64, walletFrom } = await import('../src/net.mjs');
const { backupCode, bySite, ownerDevice, ownerFrom } = await import('../src/owner.mjs'), g = await import('../src/vendor/guard.mjs');
const { askLink } = await import('../src/link.mjs'), { encodeHeader, HEADER, NETWORK } = await import('../src/x402.mjs'), { serveSite } = await import('../site/server.mjs');

const chain = connect(real), limits = { payment: 10_000_000n, day: 30_000_000n, days: 5 }, PRICE = 50_000_000n;
let network, S, payTo, w;
const vaultOf = async (name) => {
  const seed = randomBytes(32), key = ownerFrom(seed), device = ownerDevice({ site: network.site, network, key });
  const me = await make({ dir: join(tmp, name), say() {}, showLink: (link) => void device.setUp(link, limits) });
  return { me, device, seed, key, saved: () => readdirSync(me.files.path).filter((f) => f.startsWith('payment-')).map((f) => me.files.read(f)) };
};
/** A request that this folder does not know, such as one of another agent's program with the same key. */
const file = async (v, amount, { seconds = 1800n, to = payTo } = {}) => {
  const { me } = v, now = await chain.vault(me.vault), body = g.encodeRequest({ recipient: to, amount, until: await chain.clock() + seconds, reason: randomBytes(32), id: randomBytes(8).readBigUInt64LE() >> 1n });
  await must(chain, me.wallet, [await g.agent.request(me.key, { genesis: real.genesis, program: real.program, vault: me.vault, origin: now.origin }, me.wallet.address, body)]);
  return { body, address: await g.requestAddress(real.program, me.vault, body) };
};
const isPaid = async (address) => (await chain.request(address)).request?.paid === true;
beforeEach(() => { for (const k in mode) delete mode[k]; });
before(async () => {
  payTo = (await walletFrom(randomBytes(32))).address;
  network = { ...real, rpc };
  network.site = await serveSite({ port: await freePort(), network: { name: 'local', rpc, genesis: real.genesis, program: real.program }, walletFile: join(tmp, 'site.json') });
  writeFileSync(join(local, 'network.json'), JSON.stringify(network));
  S = await listen((q, s) => {
    if (q.headers['payment-signature']) return s.writeHead(200).end('content');
    s.writeHead(402, { [HEADER.required]: encodeHeader({ x402Version: 2, resource: { url: S + q.url }, accepts: [{ scheme: 'exact', network: NETWORK, asset: 'SOL', amount: String(PRICE), payTo, extra: { program: real.program } }] }) }).end();
  });
  w = await vaultOf('w');
});
after(async () => { for (const c of closers) c(); await sleep_(500); rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); rmSync(local, { recursive: true, force: true }); setTimeout(() => process.exit(), 500).unref(); });

const lost = (me) => ({ ...me, chain: { ...me.chain, land: async () => { throw Object.assign(new Error('lost'), { unknown: true }); } } });
test('a request that never got to Solana does not stay saved forever', async () => {
  await assert.rejects(payFor(lost(w.me), `${S}/lost`, { ask: true }), { name: 'Unclear' });
  mode.later = 4000;
  await assert.rejects(payFor(w.me, `${S}/lost`), (e) => e.name === 'NotPaid' && /did not approve it in time/.test(e.message));
  assert.equal(w.saved().length, 0);
});
test('the owner did something else meanwhile, so nobody can say. Then --forget is a way out, once the request has run out', async () => {
  await assert.rejects(payFor(lost(w.me), `${S}/forget`, { ask: true }), { name: 'Unclear' });
  await w.device.stop(); await w.device.resume();
  mode.later = 4000;
  await assert.rejects(payFor(w.me, `${S}/forget`), (e) => e.name === 'Unclear' && /--forget/.test(e.message));
  assert.equal(w.saved().length, 1);
  await assert.rejects(payFor(w.me, `${S}/forget`, { forget: true }), (e) => e.name === 'NotPaid' && /over the owner's limit/.test(e.message));
  assert.equal(w.saved().length, 0);
});
test('an approved payment is never called "not paid" because a server shows half of its history', async () => {
  const url = `${S}/half`; await payFor(w.me, url, { ask: true });
  const [{ ask: { address } }] = w.saved(), [q] = await w.device.requests();
  await w.device.approve(q.body);
  const { signature } = await chain.approvalOf(address);
  // Its record was cleared after the end, and this server does not have the transaction, or not even its name.
  for (const behind of [{ hidden: [signature] }, { unlisted: [signature] }]) {
    Object.assign(mode, { later: 4000, cleared: address, ...behind });
    await assert.rejects(payFor(w.me, url), { name: 'Unclear' });
    for (const k in mode) delete mode[k];
    assert.equal(w.saved().length, 1);
  }
  const r = await payFor(w.me, url); assert.deepEqual([r.delivered, r.transaction], [true, signature]);
});
test('the whole history of a request that ran out and was cleared says that nobody approved it', async () => {
  const { address } = await file(w, PRICE, { seconds: 6n });
  while ((await chain.clock()) <= (await chain.request(address)).request.until) await sleep(500);
  assert.equal((await chain.approvalOf(address)).whole, false);
  await must(chain, w.me.wallet, [g.clearRequest(real.program, address, w.me.wallet.address)]);
  assert.deepEqual(await chain.approvalOf(address), { signature: null, whole: true });
});
test('a request that ran out does not keep the agent from asking for something else', async () => {
  await payFor(w.me, `${S}/first`, { ask: true });
  await assert.rejects(payFor(w.me, `${S}/second`, { ask: true }), /One at a time/);
  mode.later = 2000;
  const r = await payFor(w.me, `${S}/second`, { ask: true });
  assert.equal(r.waiting, true);
  mode.later = 6000;
  for (const x of ['first', 'second']) await assert.rejects(payFor(w.me, `${S}/${x}`), { name: 'NotPaid' });
  assert.equal(w.saved().length, 0);
});
test('a request that Solana would refuse is not saved, and nothing is called unclear', async () => {
  let n = 0; const stopped = { ...w.me, chain: { ...w.me.chain, trial: async (x) => (n++ ? { InstructionError: [1, { Custom: 7118 }] } : w.me.chain.trial(x)) } };
  await assert.rejects(payFor(stopped, `${S}/refused`, { ask: true }), (e) => e.name === 'NotPaid' && /The vault is stopped/.test(e.message));
  assert.equal(w.saved().length, 0);
});
test("the owner's device does not take a server that fails after the approval for a payment that failed", async () => {
  const device = (after_) => ownerDevice({ site: network.site, network, key: w.key, carry: async (...x) => { const r = await bySite(network.site)(...x); after_(r); return r; } });
  const one = await file(w, 20_000_000n), two = await file(w, 20_000_000n);
  await device(() => { mode.fail = (method) => method === 'getMultipleAccounts'; setTimeout(() => { delete mode.fail; }, 1500); }).approve(one.body);
  while (mode.fail) await sleep(100);
  assert.equal(await isPaid(one.address), true);
  await assert.rejects(device(() => { mode.fail = (method) => ['getMultipleAccounts', 'getTransaction'].includes(method); }).approve(two.body), /not known whether this payment went through/);
  assert.equal(await isPaid(two.address), true);
});

function chromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  for (const d of existsSync(base) ? readdirSync(base).filter((x) => x.startsWith('chromium_headless_shell')).sort().reverse() : [])
    for (const s of readdirSync(join(base, d))) for (const name of ['chrome-headless-shell', 'headless_shell']) if (existsSync(join(base, d, s, name))) return join(base, d, s, name);
  return null;
}
const program = chromium(), skip = !program && 'no headless Chromium';
/** The owner's page, in a browser of its own, with this vault's key. */
async function pageOf(v, name) {
  const browser = spawn(program, ['--remote-debugging-port=0', `--user-data-dir=${join(tmp, `profile-${name}`)}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] }); closers.push(() => browser.kill('SIGKILL'));
  const address = await new Promise((done) => { let out = ''; browser.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); });
  const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(); let id = 0;
  await new Promise((d) => { ws.onopen = d; });
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { waiting.get(m.id)(m.result); waiting.delete(m.id); } };
  const call = (method, params = {}) => new Promise((done) => { waiting.set(++id, done); ws.send(JSON.stringify({ id, method, params })); });
  await call('Page.enable');
  const run = async (expression) => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
  const until = async (expression, seconds = 20) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) if (await run(expression)) return; assert.fail(`${expression} | ${await run('document.body.innerText')}`); };
  const go = async (url) => { await call('Page.navigate', { url: 'about:blank' }); await call('Page.navigate', { url }); };
  await go(network.site); await until("document.readyState === 'complete'");
  await run(`localStorage.setItem('pq402-guard-kit/owner', '${backupCode(v.seed)}'); localStorage.setItem('pq402-guard-kit/owner/agent', '${toBase64(v.me.key.hash)}')`);
  return { run, until, go, text: (x) => run(`document.getElementById('${x}').textContent`) };
}
const up = (x) => `document.getElementById('${x}').offsetParent !== null`, click = (x) => `document.getElementById('${x}').click()`;

test('page: what is approved is what the card shows, also when the next request comes and Solana is slow', { skip }, async () => {
  const v = await vaultOf('p1'), page = await pageOf(v, 'p1'), a = await file(v, 11_000_000n);
  await page.go(network.site); await page.until(`${up('asked')} && document.getElementById('askSum').textContent === '0.011 SOL'`);
  const b = await file(v, 99_000_000n);
  // Another device of the owner approves the first one.
  await v.device.approve(a.body);
  mode.slow = { getAccountInfo: 2500 };
  await sleep(300);
  // One tap, 2 seconds after the page can know that the first one is paid. Everything that it wants to say about the second one takes longer.
  for (const n = listed; listed === n;) await sleep(50);
  await sleep(4500);
  const seen = await page.run(`(() => { const card = ${up('asked')} ? document.getElementById('askSum').textContent : 'nothing'; if (card !== '0.099 SOL') ${click('approve')}; return card; })()`);
  delete mode.slow; await sleep(9000);
  // The page says for half a minute that the first one was paid, before it shows the second one.
  assert.equal(await isPaid(b.address), false, `the card showed ${seen}, and 0.099 SOL was paid`);
  await page.until(`${up('asked')} && document.getElementById('askSum').textContent === '0.099 SOL'`, 45);
});
test('page: the stop button does not wait for the list of requests', { skip }, async () => {
  const page = await pageOf(w, 'p2');
  mode.slow = { getProgramAccounts: 9000 };
  await page.go(network.site); await page.until(`${up('stop')} && !document.getElementById('stop').disabled`, 5);
});
test('page: a link whose request cannot be looked up, or is not the one that is shown', { skip }, async () => {
  const v = await vaultOf('p3'), page = await pageOf(v, 'p3'), r = await payFor(v.me, `${S}/link`, { ask: true });
  mode.fail = (method) => method === 'getProgramAccounts';
  await page.go(r.link); await page.until(up('stop')); await sleep(1500);
  assert.doesNotMatch(await page.text('message'), /not open any more/);
  delete mode.fail; await page.until(up('askFor')); assert.match(await page.text('askFor'), /link. Nobody has checked that/);
  const [q] = await v.device.requests(); await v.device.approve(q.body);
  await page.go('about:blank'); await page.go(r.link); await page.until("/not open any more/.test(document.getElementById('message').textContent)");
  await file(v, 12_000_000n);
  await page.go(r.link); await page.until(up('asked'));
  assert.match(await page.text('askFor'), /not the request from the link/);
});
test('page: after an approval whose outcome is not known, a second request like it brings a warning', { skip }, async () => {
  const v = await vaultOf('p4'), page = await pageOf(v, 'p4'); await file(v, 13_000_000n, { seconds: 900n });
  await page.go(network.site); await page.until(up('asked')); await sleep(800);
  await page.run(`window.realFetch = window.fetch; window.fetch = (u, i) => (String(u).endsWith('/carry') ? Promise.reject(new TypeError('cut off')) : window.realFetch(u, i)); ${click('approve')}`);
  await page.until("/not final/.test(document.getElementById('message').textContent)");
  assert.doesNotMatch(await page.text('message'), /--direct/, 'there is no such command for an approval');
  await file(v, 13_000_000n); await sleep(800); await page.run(click('deny')); await page.until(`${up('asked')} && ${up('askWarn')}`, 15);
  assert.match(await page.text('askWarn'), /same amount to the same address/);
});
