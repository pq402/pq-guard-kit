// A payment over the limits, or to a seller that is not on the owner's list, that the owner approves. Runs against `npm run local`, with the real vault program and the real page.
// The page is tried in a headless Chromium, 375 px wide, if there is one. SHOTS names a folder for its pictures.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { attempt, getTestSol, loadNetwork, make, open, payFor } from '../src/agent.mjs';
import { connect, sleep, toBase64, walletFrom } from '../src/net.mjs';
import { backupCode, ownerDevice, ownerFrom, whyAsked } from '../src/owner.mjs';
import { checkApprovedPayment, checkVaultPayment } from '../src/x402.mjs';

const network = loadNetwork(), chain = connect(network), tmp = mkdtempSync(join(tmpdir(), 'guard-approve-')), shots = process.env.SHOTS, closers = [];
const limits = { payment: 10_000_000n, day: 30_000_000n, days: 5 }, PRICE = 500_000_000n, dear = `${network.shop}/expensive`;
const root = join(import.meta.dirname, '..');
const vaultOf = async (name) => {
  const seed = randomBytes(32), key = ownerFrom(seed), device = ownerDevice({ site: network.site, network, key }), dir = join(tmp, name);
  const me = await make({ dir, say() {}, showLink: (link) => void device.setUp(link, limits) });
  return { me, device, seed, dir };
};
const records = (me) => readdirSync(me.files.path).filter((f) => f.startsWith('payment-')), counter = async (v) => (await chain.vault(v.me.vault)).counter;
let a, b;
before(async () => { [a, b] = await Promise.all([vaultOf('a'), vaultOf('b')]); });
after(async () => { await Promise.all(closers.map((c) => c())); rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('without asking, a payment over the limits is refused as before', async () => {
  await assert.rejects(payFor(a.me, dear), (e) => e.name === 'NotPaid' && /over the owner's limit per payment/.test(e.message));
  assert.deepEqual([records(a.me).length, (await a.device.requests()).length], [0, 0]);
});
test('a payment inside the limits never bothers the owner', async () => {
  assert.equal((await payFor(a.me, `${network.shop}/report`, { ask: true })).delivered, true);
  assert.equal((await a.device.requests()).length, 0);
});
let r;
test('asks once, and nothing moves while the owner has not answered', async () => {
  const before_ = await chain.balance(a.me.vault);
  const one = await payFor(a.me, dear, { ask: true }), two = await payFor(a.me, dear, { ask: true }), again = await payFor(await open(a.dir), dear);
  for (const x of [one, two, again]) assert.deepEqual([x.paid, x.waiting, x.amount], [false, true, String(PRICE)]);
  const list = await a.device.requests(); [r] = list;
  assert.deepEqual([list.length, r.amount, r.recipient, await chain.balance(a.me.vault)], [1, PRICE, one.payTo, before_]);
  await assert.rejects(payFor(a.me, dear, { ask: true, forget: true }), /cannot be forgotten yet/);
  assert.equal(records(a.me).length, 1);
});
test('the owner of another vault does not see it, and cannot approve it', async () => {
  assert.equal((await b.device.requests()).length, 0);
  const n = await counter(b);
  await assert.rejects(b.device.approve(r.body));
  assert.equal(await counter(b), n);
});
test('nothing is signed while the vault is stopped', async () => {
  await a.device.stop(); const n = await counter(a);
  await assert.rejects(a.device.approve(r.body), /stopped. Nothing was signed/);
  assert.equal(await counter(a), n); await a.device.resume();
});
test('after the approval the seller delivers, the limits are as before, and it cannot be approved twice', async () => {
  const [v, seller] = [await chain.vault(a.me.vault), await chain.balance(r.recipient)];
  await a.device.approve(r.body);
  const paid = await payFor(a.me, dear);
  assert.deepEqual([paid.paid, paid.delivered, paid.approved, paid.earlier, records(a.me).length], [true, true, true, false, 0]); assert.match(paid.body, /half a SOL/);
  const now = await chain.vault(a.me.vault);
  assert.deepEqual([v.balance - now.balance, await chain.balance(r.recipient) - seller, now.window, now.rules], [PRICE, PRICE, v.window, v.rules]);
  await assert.rejects(a.device.approve(r.body), /paid already. Nothing was signed/);
  await assert.rejects(payFor(a.me, dear), /over the owner's limit/);
});
test("the seller's check takes only this payment", async () => {
  const w = await vaultOf('c'), { payTo } = await payFor(w.me, dear, { ask: true }), saved = w.me.files.read(records(w.me)[0]), { fields, approval } = saved.show.payload;
  const [q] = await w.device.requests(); await w.device.approve(q.body);
  const { signature } = await chain.approvalOf(q.address), tx = await chain.transaction(signature), terms = { program: network.program, payTo, amount: String(PRICE), resource: dear, fields };
  const check = async (t, p = approval) => (await checkApprovedPayment(tx, signature, { ...terms, ...t }, p));
  assert.equal((await check({})).paid, true);
  assert.equal((await check({}, { ...approval, id: '1' })).paid, false);
  assert.equal((await check({}, { ...approval, until: String(BigInt(approval.until) + 1n) })).paid, false);
  assert.equal((await check({}, {})).paid, false);
  assert.equal((await check({ fields: { ...fields, nonce: 'x' } })).paid, false);
  assert.equal((await check({ amount: '1', fields: { ...fields, amount: '1' } })).paid, false);
  assert.equal((await check({ resource: `${dear}x` })).paid, false);
  assert.equal((await check({ fields: { ...fields, vault: a.me.vault } })).paid, false);
  assert.equal(checkVaultPayment(tx, signature, terms).paid, false);
});
/** The same wallet, with a server that shows a later clock, or something else in place of an answer. */
const with_ = (me, more) => ({ ...me, chain: { ...me.chain, ...more } });
test('a request that ran out is dropped, and a server that shows too little does not count as "not approved"', async () => {
  await payFor(b.me, dear, { ask: true });
  const gone = { request: async (x) => ({ clock: (await chain.request(x)).clock + 4000n, request: null }) };
  await assert.rejects(payFor(with_(b.me, { ...gone, approvalOf: async () => ({ signature: null, whole: false }) }), dear), { name: 'Unclear' });
  assert.equal(records(b.me).length, 1);
  await assert.rejects(payFor(with_(b.me, { request: async (x) => { const q = await chain.request(x); return { ...q, clock: q.clock + 4000n }; } }), dear), (e) => e.name === 'NotPaid' && /did not approve it in time/.test(e.message));
  assert.equal(records(b.me).length, 0);
});
test('if the request got lost on the way, asking again files the same one', async () => {
  const w = await vaultOf('d');
  await assert.rejects(payFor(with_(w.me, { land: async () => { throw Object.assign(new Error('lost'), { unknown: true }); } }), dear, { ask: true }), { name: 'Unclear' });
  assert.equal((await w.device.requests()).length, 0);
  const before_ = w.me.files.read(records(w.me)[0]).ask.address;
  assert.equal((await payFor(w.me, dear)).waiting, true);
  assert.deepEqual((await w.device.requests()).map((x) => x.address), [before_]);
});
test('the tool for agents says that it waits, then delivers', async () => {
  const w = await vaultOf('e'), client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'src/cli.mjs'), 'mcp', '--dir', w.dir], env: process.env })); closers.push(() => client.close());
  const call = async (more) => { const x = await client.callTool({ name: 'vault_pay', arguments: { url: dear, ...more } }, undefined, { timeout: 90_000 }); return JSON.parse(x.content[0].text); };
  assert.equal((await call()).outcome, 'not_paid');
  const asked = await call({ askOwner: true }); assert.equal(asked.outcome, 'waiting_for_owner'); assert.match(asked.approvalLink, /#ask=/);
  await w.device.approve((await w.device.requests())[0].body);
  assert.equal((await call()).outcome, 'paid');
  await w.device.setOnlyListed(true); const other = await call({ url: `${network.shop}/report`, askOwner: true }); assert.deepEqual([other.outcome, other.reason], ['waiting_for_owner', "the seller is not on the owner's list"]);
});
test("a seller that is not on the owner's list is refused, or asked for if the caller wants that, and an approval lists nobody", async () => {
  const w = await vaultOf('g'), cheap = `${network.shop}/report`, payer = await walletFrom(randomBytes(32)); await getTestSol(chain, payer.address, 100_000_000n, () => {});
  await w.device.setOnlyListed(true); const { rules } = await chain.vault(w.me.vault);
  await assert.rejects(payFor(w.me, cheap), (e) => e.name === 'NotPaid' && /only to the sellers on a list/.test(e.message)); assert.equal((await w.device.requests()).length, 0);
  const asked = await payFor(w.me, cheap, { ask: true }); assert.deepEqual([asked.waiting, asked.unlisted], [true, true]);
  const [q] = await w.device.requests(), what = await w.device.about(q); assert.equal(q.address, asked.request);
  assert.deepEqual([what.unlisted, what.over, what.ended, what.paidBefore, what.running], [true, false, false, false, true]); assert.match(whyAsked(what), /not on your list/); assert.doesNotMatch(whyAsked(what), /limits/);
  // The owner's own record of an address is no payment to it.
  await w.device.setSeller(payer, q.recipient, true); assert.deepEqual([(await w.device.about(q)).unlisted, (await w.device.about(q)).paidBefore], [false, false]); await w.device.setSeller(payer, q.recipient, false);
  await w.device.approve(q.body); assert.equal((await payFor(w.me, cheap)).delivered, true);
  assert.deepEqual([await w.device.sellers(), (await chain.vault(w.me.vault)).rules], [[], rules]); assert.equal((await attempt(w.me, q.recipient, 5_000_000n)).refused.code, 7122);
  await w.device.setOnlyListed(false); assert.equal((await payFor(w.me, cheap)).delivered, true); await w.device.setOnlyListed(true); assert.equal((await w.device.about(q)).paidBefore, true);
  const both = await payFor(w.me, dear, { ask: true }), more = await w.device.about((await w.device.requests())[0]); assert.deepEqual([both.unlisted, more.unlisted, more.over], [true, true, true]); assert.match(whyAsked(more), /not on your list, and the amount is over your limits/);
});
test("with the owner's commands: the amount is typed again, and the page or --direct carries it", async () => {
  const w = await vaultOf('h'), ownerDir = join(tmp, 'h-owner'); mkdirSync(ownerDir); writeFileSync(join(ownerDir, 'owner.json'), JSON.stringify({ network: 'local', seed: toBase64(w.seed), agent: toBase64(w.me.key.hash) }));
  const owner = (args, typed) => new Promise((done) => { let out = ''; const p = spawn(process.execPath, [join(root, 'src/cli.mjs'), 'owner', ...args, '--owner-dir', ownerDir]), hear = (d) => { out += d; if (typed !== undefined && out.includes('in SOL: ')) { p.stdin.write(`${typed}\n`); typed = undefined; } }; p.stdout.on('data', hear); p.stderr.on('data', hear); p.once('close', (code) => done({ code, out })); });
  assert.match((await owner(['requests'])).out, /asks for nothing/);
  for (const more of [[], ['--direct']]) {
    // The first one leaves too little for a second.
    if (more.length) await getTestSol(chain, w.me.vault, 1_000_000_000n, () => {});
    await payFor(w.me, dear, { ask: true }); const [q] = await w.device.requests(), list = await owner(['requests']), n = await counter(w); assert.equal(list.code, 0, list.out);
    for (const x of [q.address, q.recipient, '0.5 SOL', 'over your limits']) assert.ok(list.out.includes(x), list.out);
    const no = await owner(['approve', q.address, ...more], '5'); assert.equal(no.code, 1); assert.match(no.out, /not the amount of this request. Nothing was signed/); assert.equal(await counter(w), n);
    if (!more.length) { await w.device.stop(); const off = await owner(['approve', q.address]); assert.equal(off.code, 1); assert.match(off.out, /stopped. Nothing was signed/); assert.match((await owner(['requests'])).out, /The vault is stopped, so none of these/); await w.device.resume(); }
    const yes = await owner(['approve', q.address, ...more], '0.5'); assert.equal(yes.code, 0, yes.out); assert.ok(yes.out.includes(`Paid 0.5 SOL, to ${q.recipient}`)); assert.equal((await payFor(w.me, dear)).delivered, true);
  }
  assert.equal((await owner(['requests', '--direct'])).code, 1);
});

function chromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  for (const d of existsSync(base) ? readdirSync(base).filter((x) => x.startsWith('chromium_headless_shell')).sort().reverse() : [])
    for (const s of readdirSync(join(base, d))) for (const name of ['chrome-headless-shell', 'headless_shell']) if (existsSync(join(base, d, s, name))) return join(base, d, s, name);
  return null;
}
const program = chromium();
test('on the phone: the command line asks, the owner denies one and approves one', { skip: !program && 'no headless Chromium' }, async () => {
  const w = await vaultOf('f'), wrong = [];
  const browser = spawn(program, ['--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] }); closers.push(() => new Promise((done) => { browser.once('exit', done); browser.kill('SIGKILL'); }));
  const address = await new Promise((done) => { let out = ''; browser.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); });
  const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(); let id = 0;
  await new Promise((d) => { ws.onopen = d; });
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { waiting.get(m.id)(m.result); waiting.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') wrong.push(m.params.exceptionDetails.exception?.description); if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') wrong.push(m.params.entry.text); };
  const call = (method, params = {}) => new Promise((done) => { waiting.set(++id, done); ws.send(JSON.stringify({ id, method, params })); });
  for (const d of ['Runtime', 'Log', 'Page']) await call(`${d}.enable`);
  await call('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  const run = async (expression) => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
  const until = async (expression, seconds = 20) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) if (await run(expression)) return; assert.fail(`${expression} | ${await run('document.body.innerText')}`); };
  const go = async (url) => { await call('Page.navigate', { url: 'about:blank' }); await call('Page.navigate', { url }); }, text = (x) => run(`document.getElementById('${x}').textContent`), up = (x) => `document.getElementById('${x}').offsetParent !== null`;
  const press = async (x) => { await sleep(800); await run(`document.getElementById('${x}').click()`); };
  const shot = async (name) => { assert.equal(await run('document.documentElement.scrollWidth'), 375); if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from((await call('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64')); };
  const cli = () => { let out = ''; const p = execFile(process.execPath, [join(root, 'src/cli.mjs'), 'pay', dear, '--ask', '--dir', w.dir], () => {}); p.stdin.end(); p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); closers.push(() => p.kill()); return { all: () => out, said: async (re) => { for (let i = 0; i < 300 && !re.test(out); i++) await sleep(100); assert.match(out, re); return re.exec(out); }, stop: () => p.kill() }; };

  assert.equal((await payFor(w.me, `${network.shop}/report`)).delivered, true);
  await go(network.site); await until("document.readyState === 'complete'");
  await run(`localStorage.setItem('pq402-guard-kit/owner', '${backupCode(w.seed)}'); localStorage.setItem('pq402-guard-kit/owner/agent', '${toBase64(w.me.key.hash)}')`);
  await go(network.site); await until(up('stop')); assert.equal(await run(up('asked')), false);
  // The page is open already, and the request comes up by itself.
  const pay = cli(); await pay.said(/Waiting for the owner/); await until(up('asked')); const [q] = await w.device.requests();
  assert.deepEqual([await text('askSum'), await text('askTo'), await text('askWho'), await run(up('askFor'))], ['0.5 SOL', q.recipient, 'To an address that your agent paid before:', false]);
  assert.match(await text('askWhy'), /^This is over your limits, so it needs you/); await shot('1-request');
  const n = await counter(w); await press('deny'); await until(`!(${up('asked')})`); assert.match(await text('message'), /Denied. Nothing was signed/); await sleep(7000);
  assert.deepEqual([await run(up('asked')), await counter(w)], [false, n]); await shot('2-denied');
  // The owner changes their mind, in a browser that has not denied it. The link brings the agent's word on what it is for.
  await run("localStorage.removeItem('pq402-guard-kit/owner/denied')"); const [, link] = await pay.said(/(http\S+#ask=\S+)/);
  await go(link); await until(`${up('askFor')}`); assert.match(await text('askFor'), /expensive. Nobody has checked that/); await shot('3-from-link');
  await press('approve'); await until("/^Paid 0.5 SOL/.test(document.getElementById('message').textContent)", 40); assert.match(await text('message'), /with your Falcon-512 key, and the vault program on Solana checked/); await shot('4-paid');
  await pay.said(/\nThe owner approved this payment, and it is paid: 0\.5 SOL from the vault\. Transaction \w+\n[^]*You paid half a SOL/); assert.doesNotMatch(pay.all(), /earlier/);
  assert.equal(await run(up('asked')), false);
  // A seller that is not on the list: the card says that, and not that it is over the limits.
  await w.device.setOnlyListed(true); await go(network.site); await until(up('stop')); assert.match(await text('facts'), /Can payonly the sellers on your list/);
  await payFor(w.me, `${network.shop}/report`, { ask: true }); await until(up('asked'));
  assert.equal(await text('askSum'), '0.005 SOL'); assert.match(await text('askWhy'), /^This seller is not on your list, so it needs you\. Approving does not put the seller on the list/); assert.doesNotMatch(await text('asked'), /over your limits/); await shot('5-not-listed');
  await press('approve'); await until("/^Paid 0.005 SOL/.test(document.getElementById('message').textContent)", 40); assert.equal((await payFor(w.me, `${network.shop}/report`)).delivered, true);
  assert.deepEqual(wrong, []);
});
