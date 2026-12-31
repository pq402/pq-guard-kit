// Send, receive and activity. Runs against `npm run local`, with the real vault program and the real page. The page is tried in a headless
// Chromium, 375 px wide, if there is one. SHOTS names a folder for its pictures.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { topUp } from '../local/shop.mjs';
import { loadNetwork, make, payFor } from '../src/agent.mjs';
import { eventsIn, history } from '../src/history.mjs';
import { connect, must, sleep, toBase64, transfer, walletFrom } from '../src/net.mjs';
import { backupCode, bySite, ownerDevice, ownerFrom } from '../src/owner.mjs';
import { addressFrom, canTake, outcome, planSend, send } from '../src/send.mjs';
import { deposit, recipientAddress } from '../src/vendor/guard.mjs';

const network = loadNetwork(), chain = connect(network), tmp = mkdtempSync(join(tmpdir(), 'guard-wallet-')), shots = process.env.SHOTS, closers = [];
const limits = { payment: 10_000_000n, day: 30_000_000n, days: 5 }, REPORT = 5_000_000n, carry = bySite(network.site);
const vaultOf = async (name) => {
  const seed = randomBytes(32), key = ownerFrom(seed), device = ownerDevice({ site: network.site, network, key }), dir = join(tmp, name);
  const me = await make({ dir, say() {}, showLink: (link) => void device.setUp(link, limits) });
  return { me, device, seed, key, dir, vault: me.vault };
};
const wallet = () => walletFrom(randomBytes(32)), memory = () => { let kept = null; return { get: () => kept, set: (x) => { kept = JSON.parse(JSON.stringify(x)); }, clear: () => { kept = null; } }; };
const sendFrom = (v, to, amount, store = memory(), how = carry) => send({ network, site: network.site, key: v.key, vault: v.vault, plan: { to, amount }, store, carry: how });
const read = (v, more) => history({ url: network.rpc, program: network.program, vault: v.vault, pause: 0, ...more }), kinds = ({ list }) => list.map((e) => e.kind);
let a, b, giver;
before(async () => { giver = await wallet(); await topUp(chain, giver.address, 5_000_000_000); [a, b] = await Promise.all([vaultOf('a'), vaultOf('b')]); });
after(() => { for (const c of closers) c(); rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('an ordinary transfer to the address of the vault is money that the agent can pay with and the owner can send', async () => {
  const { most } = await canTake(chain, a.vault), rules = (await chain.vault(a.vault)).rules;
  await must(chain, giver, [transfer(giver.address, a.vault, 700_000_000n)]);
  assert.equal((await canTake(chain, a.vault)).most, most + 700_000_000n);
  // Also while the vault is stopped, and the smallest amount there is.
  await a.device.stop(); await must(chain, giver, [transfer(giver.address, a.vault, 1n)]);
  assert.equal((await canTake(chain, a.vault)).most, most + 700_000_001n); await a.device.resume();
  assert.deepEqual((await chain.vault(a.vault)).rules, rules);
  // More than was there before the transfer goes out, so it is the transferred money that moves.
  const to = (await wallet()).address, sum = most + 600_000_000n, r = await sendFrom(a, to, sum);
  assert.deepEqual([r.state, await chain.balance(to)], ['sent', sum]);
  assert.equal((await payFor(a.me, `${network.shop}/report`)).delivered, true);
});
test('a key, a backup code or a link is not an address, and is never repeated', () => {
  const good = network.program, key58 = '5KZ7'.repeat(22), code = backupCode(randomBytes(32));
  assert.equal(addressFrom(` ${good}\n`), good);
  for (const bad of [code, code.replaceAll('-', ''), code.slice(0, 35), randomBytes(32).toString('hex'), key58, `[${[...randomBytes(64)]}]`, 'abandon ability able about above absent absorb abstract absurd abuse access accident', `${network.site}/#setup=abc`, `solana:${good}`, `https://explorer.solana.com/address/${good}`, good.slice(0, -9), `${good}1`, '0'.repeat(44), 'l'.repeat(40), ''])
    assert.throws(() => addressFrom(bad), (e) => !bad || !e.message.includes(bad.slice(0, 12)));
  assert.throws(() => addressFrom(code), /looks like a backup code/); assert.throws(() => addressFrom(`${network.site}/#x`), /looks like a link/); assert.throws(() => addressFrom(key58), /looks like a secret key/);
});
test('what is refused before signing is what the program refuses', async () => {
  const empty = (await wallet()).address, used = giver.address, { most } = await canTake(chain, b.vault), least = await chain.rent(0), n = (await chain.vault(b.vault)).counter;
  const plan = (to, amount, more) => planSend(chain, { vault: b.vault, to, amount, ...more });
  // A record of the vault program, the vault itself, another vault, the clock, the program.
  const derived = await recipientAddress(network.program, b.vault, used);
  const bad = [[derived, 1_000_000n, /belongs to a program/], [b.vault, 1_000_000n, /own address/], [a.vault, 1_000_000n, /belongs to a program/], ['SysvarC1ock11111111111111111111111111111111', 1_000_000n, /not an ordinary wallet/], [network.program, 1_000_000n, /vault program/], [empty, least - 1n, /Send at least 0\.00089088 SOL/], [used, most + 1n, /at most right now/], [used, 0n, /more than zero/]];
  for (const [to, amount, why] of bad) {
    await assert.rejects(plan(to, amount), (e) => why.test(e.message) && /Nothing was signed$/.test(e.message));
    const { signature } = await b.device.withdraw(to, amount).then(() => ({ signature: true }), () => ({})); assert.equal(signature, undefined, `the program pays ${to}`);
  }
  await assert.rejects(plan(used, 1n, { feeWallet: used }), /network fees/);
  assert.equal((await chain.vault(b.vault)).counter, n);
  assert.deepEqual(await plan(empty, least), { to: empty, amount: least, empty: true, stays: await chain.rent(432) });
  assert.deepEqual([(await plan(used, 1n)).empty, (await plan(used, null)).amount], [false, most]);
});
test('everything that can be taken goes out, and the vault stays', async () => {
  const v = await vaultOf('c'), to = (await wallet()).address, { most } = await canTake(chain, v.vault), rules = (await chain.vault(v.vault)).rules, store = memory();
  assert.equal((await sendFrom(v, to, most, store)).state, 'sent');
  assert.deepEqual([await chain.balance(to), (await canTake(chain, v.vault)).most, (await chain.vault(v.vault)).rules, store.get()], [most, 0n, rules, null]);
  await assert.rejects(planSend(chain, { vault: v.vault, to, amount: null }), /nothing in the vault/);
});
/** The same chain, some time later. */
const later = (seconds) => ({ ...chain, now: async (v) => { const x = await chain.now(v); return { ...x, clock: x.clock + seconds }; } });
test('if the agent pays at the same moment, the send stops, nothing else is sent, and the end is final only when it is', async () => {
  const to = (await wallet()).address, store = memory(), { most } = await canTake(chain, a.vault);
  // The agent pays after the check, just before the site carries the send.
  const slow = async (...x) => { await payFor(a.me, `${network.shop}/report`); return carry(...x); };
  const r = await sendFrom(a, to, most, store, slow);
  assert.deepEqual([r.state, await chain.balance(to)], ['open', 0n]); assert.match(r.reason, /does not hold that much/);
  const kept = store.get(); assert.deepEqual([kept.to, kept.amount], [to, String(most)]);
  await assert.rejects(sendFrom(a, to, 1_000_000n, store), /last send is not settled yet. Nothing was signed/);
  assert.equal(await outcome(chain, kept), 'open'); assert.equal(await outcome(later(100n), kept), 'open'); assert.equal(await outcome(later(4000n), kept), 'not');
  // That was no false alarm: with new money in the vault, anybody who saw the signature could still have sent it. Another owner's action ends it.
  await must(chain, giver, [transfer(giver.address, a.vault, REPORT)]); await a.device.stop();
  assert.equal(await outcome(chain, kept), 'not'); await a.device.resume();
  // A server that does not show the history can't say how it ended, and that is no "not".
  assert.equal(await outcome({ ...chain, call: async () => [] }, kept), 'unknown'); assert.equal(await outcome({ ...chain, transaction: async () => null }, kept), 'unknown');
});
test('a signature that the site held back can go through later, and then it was sent, once', async () => {
  const to = (await wallet()).address, store = memory(); let held;
  const r = await sendFrom(a, to, 20_000_000n, store, async (...x) => { held = x; return { error: 'The website does not answer', siteDown: true }; });
  assert.deepEqual([r.state, r.reason], ['open', 'The website does not answer']);
  await carry(...held); assert.equal(await outcome(chain, store.get()), 'sent'); assert.equal(await chain.balance(to), 20_000_000n);
  assert.equal(await outcome(later(4000n), store.get()), 'sent', 'also after its time');
  // An answer that got lost although it went through.
  const s = memory(); assert.equal((await sendFrom(a, to, 1_000_000n, s, async (...x) => { await carry(...x); return { error: 'lost' }; })).state, 'sent'); assert.equal(s.get(), null);
  // Something else took the number: not sent, and known for sure.
  const t = memory(); await sendFrom(a, to, 2_000_000n, t, async () => ({ error: 'held back' })); await a.device.setLimits({ day: 31_000_000n });
  assert.equal(await outcome(chain, t.get()), 'not'); assert.equal(await chain.balance(to), 21_000_000n);
});
test('two tabs: a send is judged by its own record, and another one in the store is neither mistaken for it nor forgotten', async () => {
  const to = (await wallet()).address, other = (await wallet()).address, store = memory(), first = memory(); let held;
  // The other tab's send, which goes through. Its record gets into the store while this one is on its way, and this one is held back.
  await sendFrom(a, other, 3_000_000n, first, async (...x) => { held = x; return { error: 'held back' }; });
  const r = await sendFrom(a, to, 1_000_000n, store, async () => { store.set(first.get()); await carry(...held); return { error: 'lost' }; });
  assert.deepEqual([r.state, await chain.balance(to), await chain.balance(other)], ['not', 0n, 3_000_000n]);
  // The other tab found the end first and forgot the record. This one still says what is true.
  const gone = memory(), s = await sendFrom(a, to, 1_000_000n, gone, async (...x) => { await carry(...x); gone.clear(); return { error: 'lost' }; });
  assert.deepEqual([s.state, await chain.balance(to)], ['sent', 1_000_000n]);
  // The same without an end: the page has to hear that it is open, not that nothing was signed.
  const open = memory(), u = await sendFrom(a, to, 1_000_000n, open, async () => { open.clear(); return { error: 'held back' }; });
  assert.deepEqual([u.state, u.record.to, u.record.amount], ['open', to, '1000000']); await a.device.setLimits({ day: 32_000_000n });
});
test('a store that keeps nothing means that nothing leaves this device', async () => {
  let carried = 0; const n = (await chain.vault(a.vault)).counter;
  await assert.rejects(sendFrom(a, giver.address, 1_000_000n, { get: () => null, clear() {}, set() { throw new Error('This browser does not store anything'); } }, async () => { carried++; return {}; }), /does not store/);
  assert.deepEqual([carried, (await chain.vault(a.vault)).counter], [0, n]);
});
test('activity: what happened, newest first, with amounts', async () => {
  const v = await vaultOf('d'), to = (await wallet()).address, before_ = await read(v);
  assert.deepEqual(kinds(before_).slice(-2).sort(), ['limits', 'received']); assert.equal(before_.failed, false);
  await payFor(v.me, `${network.shop}/report`); await payFor(v.me, `${network.shop}/expensive`, { ask: true });
  const [q] = await v.device.requests(); await must(chain, giver, [transfer(giver.address, v.vault, 600_000_000n)]); await v.device.approve(q.body);
  await v.device.setLimits({ payment: 9_000_000n }); assert.equal((await sendFrom(v, to, 3_000_000n)).state, 'sent');
  await must(chain, giver, [transfer(giver.address, v.vault, 5n)]); await must(chain, giver, [deposit(network.program, giver.address, v.vault, 4_000_000n)]); await v.device.stop();
  const all = await read(v), [stop, put, sent, rules, ok, came, paid] = all.list;
  assert.deepEqual(kinds(all).slice(0, 7), ['stopped', 'received', 'sent', 'limits', 'approved', 'received', 'paid']);
  assert.deepEqual([put.amount, put.who, sent.amount, sent.who, rules.rules.maxPayment, ok.amount, ok.who, came.amount, came.who, paid.amount, paid.who], [4_000_000n, giver.address, 3_000_000n, to, 9_000_000n, 500_000_000n, q.recipient, 600_000_000n, giver.address, REPORT, q.recipient]);
  assert.deepEqual([all.crumbs, all.failed, all.cut], [1, false, false]); assert.ok(Math.abs(stop.time - Date.now() / 1000) < 60);
  assert.equal((await read(v, { want: 2 })).list.length, 2); assert.equal((await read(v, { most: 2 })).cut, true);
  const tx = await chain.transaction(paid.signature); assert.deepEqual(eventsIn(tx, network.program, a.vault), []); assert.deepEqual(eventsIn({ ...tx, meta: { ...tx.meta, err: {} } }, network.program, v.vault), []);
});
/** Passes on what it is asked, until `allow` is used up. Then it refuses like a public server that is asked too often. */
async function gate(refuses) {
  const seen = [], cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' };
  const server = createServer(async (q, s) => {
    if (q.method === 'OPTIONS') return s.writeHead(204, cors).end();
    let body = ''; for await (const p of q) body += p;
    const { method } = JSON.parse(body); seen.push(method);
    if (refuses(method, seen)) return s.writeHead(429, cors).end('{}');
    s.writeHead(200, cors).end(await (await fetch(network.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); closers.push(() => { server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}
test('activity: a server that refuses gets no second question, and what was read is kept', async () => {
  let open = 3; const g = await gate((method) => method === 'getTransaction' && open-- <= 0), known = new Map(), first = await read(a, { url: g.url, known });
  assert.deepEqual([first.failed, known.size, g.seen.length], [true, 3, 5]); assert.ok(first.list.length > 0);
  open = 99; const asked = g.seen.length, second = await read(a, { url: g.url, known });
  assert.equal(second.failed, false); assert.ok(second.list.length > first.list.length); const full = g.seen.length - asked;
  await read(a, { url: g.url, known }); assert.equal(g.seen.length - asked - full, 1, 'one question if nothing is new');
  assert.equal((await read(a, { url: 'http://127.0.0.1:9' })).failed, true);
});

test('activity: a server that has dropped older things does not make a short list look complete', async () => {
  let keep = 2; const server = createServer(async (q, r) => {
    let body = ''; for await (const p of q) body += p;
    const answer = await (await fetch(network.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
    if (JSON.parse(body).method === 'getSignaturesForAddress') answer.result = answer.result.slice(0, keep);
    r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(answer));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${server.address().port}`;
  try { const short = await read(a, { url }); assert.deepEqual([short.failed, short.cut], [false, true]); keep = 0; const none = await read(a, { url }); assert.deepEqual([none.list.length, none.failed, none.cut], [0, false, true]); } finally { server.close(); server.closeAllConnections(); }
});

function chromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  for (const d of existsSync(base) ? readdirSync(base).filter((x) => x.startsWith('chromium_headless_shell')).sort().reverse() : [])
    for (const s of readdirSync(join(base, d))) for (const name of ['chrome-headless-shell', 'headless_shell']) if (existsSync(join(base, d, s, name))) return join(base, d, s, name);
  return null;
}
const program = chromium();
test('on the phone', { skip: !program && 'no headless Chromium' }, async (t) => {
  const v = await vaultOf('f'), wrong = [], asked = [], to = (await wallet()).address;
  await payFor(v.me, `${network.shop}/report`);
  const browser = spawn(program, ['--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] }); closers.push(() => browser.kill('SIGKILL'));
  const address = await new Promise((done) => { let out = ''; browser.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); });
  const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((x) => x.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(); let id = 0, hook = null;
  await new Promise((d) => { ws.onopen = d; }); closers.push(() => ws.close());
  const call = (method, params = {}) => new Promise((done) => { waiting.set(++id, done); ws.send(JSON.stringify({ id, method, params })); });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { waiting.get(m.id)(m.result); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') wrong.push(m.params.exceptionDetails.exception?.description);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') wrong.push(m.params.entry.text);
    // Every request of the page passes here, so that the test can count them, hold them back or refuse them.
    if (m.method === 'Fetch.requestPaused') { const { requestId, request } = m.params, method = /"method":"(\w+)"/.exec(request.postData ?? '')?.[1] ?? new URL(request.url).pathname; if (request.method !== 'OPTIONS') asked.push(method); void Promise.resolve(hook?.(method, request)).then((answer) => { if (answer) void call('Fetch.fulfillRequest', { requestId, responseCode: answer.status, responseHeaders: [{ name: 'access-control-allow-origin', value: '*' }], body: Buffer.from(answer.body ?? '{}').toString('base64') }); else void call('Fetch.continueRequest', { requestId }); }); }
  };
  for (const d of ['Runtime', 'Log', 'Page', 'Fetch']) await call(`${d}.enable`);
  await call('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
  const run = async (expression, more) => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...more })).result?.value;
  const until = async (expression, seconds = 20) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(80)) if (await run(expression)) return; assert.fail(`${expression} | ${await run('document.body.innerText')}`); };
  const text = (x) => run(`document.getElementById('${x}').textContent`), up = (x) => `document.getElementById('${x}').offsetParent !== null`, says = (re, s) => until(`${re}.test(document.getElementById('message').textContent)`, s);
  const press = (x) => run(`document.getElementById('${x}').click()`), focus = () => run('document.activeElement.id'), idle = () => until("![...document.querySelectorAll('button')].some((b) => b.disabled)");
  const fill = (x, value) => run(`document.getElementById('${x}').value = ${JSON.stringify(value)}`), go = async () => { await call('Page.navigate', { url: 'about:blank' }); await call('Page.navigate', { url: network.site }); };
  const paste = (x, value) => run(`(() => { const data = new DataTransfer(); data.setData('text/plain', ${JSON.stringify(value)}); return document.getElementById('${x}').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true, bubbles: true })); })()`);
  let n = 0;
  const shot = async (name) => {
    assert.deepEqual(await run("({ width: document.documentElement.scrollWidth, small: [...document.querySelectorAll('button,input')].filter((x) => x.offsetParent && x.getBoundingClientRect().height < 44).map((x) => x.id) })"), { width: 375, small: [] }, name);
    if (shots) writeFileSync(join(shots, `${++n}-${name}.png`), Buffer.from((await call('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64'));
  };
  const sendIt = async (amount, address_ = to) => { await press('send'); await until(up('sendForm')); await idle(); await fill('sendAmount', amount); await fill('sendTo', address_); await run("document.querySelector('#sendForm button:not([type])').click()"); await until(up('confirm')); await idle(); await sleep(750); };
  await call('Page.navigate', { url: network.site }); await until("document.readyState === 'complete'");
  await run(`localStorage.setItem('pq402-guard-kit/owner', '${backupCode(v.seed)}'); localStorage.setItem('pq402-guard-kit/owner/agent', '${toBase64(v.me.key.hash)}')`);

  await t.test('the first view does not wait for the activity and asks nothing for it', async () => {
    asked.length = 0; await go(); await until(up('stop')); await idle(); await sleep(1000);
    assert.equal(asked.filter((x) => /getSignaturesForAddress|getTransaction/.test(x)).length, 0);
    // Stop is on the first screen, or nearer to it than what is new.
    assert.ok(await run("document.getElementById('stop').getBoundingClientRect().top < document.getElementById('send').getBoundingClientRect().top"));
    await run("document.getElementById('activity').scrollIntoView()"); await until("document.querySelectorAll('#events li').length >= 3");
    const list = await run("document.getElementById('events').innerText"); assert.match(list, /^Paid by your agent\s+−0\.005 SOL\s+to \w{5}\.\.\.\w{5}\s+\d{4}-\d\d-\d\d \d\d:\d\d UTC/); assert.match(list, /Received\s+\+/); assert.match(list, /Limits set\s+0\.01 SOL per payment, 0\.03 SOL in 24 hours/);
    await shot('vault');
  });
  await t.test('a Solana server that forgot the first things: the list says that it is not whole', async () => {
    let keep = 1; hook = async (method, request) => { if (method !== 'getSignaturesForAddress') return null; const r = await (await fetch(network.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: request.postData })).json(); return { status: 200, body: JSON.stringify({ ...r, result: r.result.slice(0, keep) }) }; };
    const again = async () => { await go(); await until(up('stop')); await idle(); await run("document.getElementById('activity').scrollIntoView()"); await until("!/Loading/.test(document.getElementById('eventsNote').textContent)"); };
    await again(); assert.deepEqual([await run("document.querySelectorAll('#events li').length"), await text('eventsNote')], [1, 'Older things are not listed.']);
    keep = 0; await again(); assert.equal(await text('eventsNote'), 'Older things are not listed.'); hook = null;
    await again(); assert.equal(await text('eventsNote'), '');
  });
  await t.test('receive', async () => {
    await press('receive'); await until(up('receiving')); await idle(); assert.equal(await focus(), 'receivingTitle');
    assert.equal(await text('receiveAddress'), v.vault); assert.match(await text('receiving'), /Devnet test SOL only.*real SOL sent to this address would be lost/s); assert.ok((await run("document.querySelector('#qr path').getAttribute('d')")).length > 1000); await shot('receive');
    // Without the right to copy, the address gets selected. With it, it is on the clipboard.
    await run("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('no'); } } })"); await press('copy'); await says('/is selected/'); assert.equal(await run('getSelection().toString().replace(/\\s/g, "")'), v.vault);
    await run("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (x) => { window.copied = x; } } })"); await press('copy'); await says('/is copied/'); assert.equal(await run('window.copied'), v.vault);
    await must(chain, giver, [transfer(giver.address, v.vault, 50_000_000n)]); await press('walletBack'); await until(up('vault')); await idle();
  });
  await t.test('a secret in the wrong field is refused, taken away and not shown', async () => {
    await press('send'); await until(up('sendForm')); await idle(); assert.equal(await focus(), 'sendFormTitle'); await shot('send');
    const code = backupCode(v.seed);
    for (const [bad, why] of [[code, '/backup code/'], [`${network.site}/#setup=${'a'.repeat(40)}`, '/looks like a link/'], ['5KZ7'.repeat(22), '/secret key/']]) {
      assert.equal(await paste('sendTo', bad), false, 'the paste is stopped'); await says(why); assert.equal(await paste('sendAmount', bad), false);
      await fill('sendAmount', '0.01'); await fill('sendTo', bad); await run("document.querySelector('#sendForm button:not([type])').click()"); await says(why); await idle();
      assert.ok(!(await run("document.body.innerText + [...document.querySelectorAll('input')].map((x) => x.value).join() + location.href")).includes(bad.slice(-17)));
      assert.equal(await run(up('confirm')), false);
    }
    await shot('refused'); await press('walletBack'); await until(up('vault')); await idle();
  });
  await t.test('send: two steps, and a double tap signs nothing', async () => {
    const had = await chain.balance(to), counter = (await chain.vault(v.vault)).counter;
    await press('send'); await until(up('sendForm')); await idle(); await fill('sendAmount', '0,02'); await fill('sendTo', to); await run("document.querySelector('#sendForm button:not([type])').click()"); await until(up('confirm')); await press('confirmSend'); await sleep(800); await idle();
    assert.deepEqual([(await chain.vault(v.vault)).counter, await text('confirmSum'), await text('confirmTo'), await run(up('confirmEmpty')), await focus()], [counter, '0.02 SOL', to, true, 'confirmTitle']);
    assert.match(await text('confirm'), /only as safe as the receiving wallet's own key/); assert.equal(await run(up('stopHere')), true); await shot('confirm');
    await press('confirmSend'); await says('/^Sent 0\\.02 SOL to/', 40); assert.equal(await chain.balance(to) - had, 20_000_000n); assert.equal(await run(up('vault')), true); await idle();
    await run("document.getElementById('activity').scrollIntoView()"); await until("/^Sent by you\\s+−0\\.02 SOL/.test(document.getElementById('events').innerText)"); await shot('sent');
  });
  await t.test('an answer that got lost: no second send, also after a reload, until the end is known', async () => {
    let held; hook = (method, request) => (method === '/carry' ? (held = request.postData, { status: 502 }) : null);
    await sendIt('0.03'); const had = await chain.balance(to); await press('confirmSend'); await until(up('unsettled'), 40); await idle(); hook = null;
    assert.match(await text('unsettledWhy'), /Do not send it again/); assert.equal(await text('unsettledTo'), to); await shot('not-settled');
    await go(); await until(up('sendOpen')); await idle(); assert.match(await text('sendOpen'), /0\.03 SOL.*not settled/); await press('send'); await until(up('unsettled')); await idle(); assert.equal(await run(up('sendForm')), false);
    // Now it arrives after all, and the page finds that out by itself.
    await fetch(`${network.site}/carry`, { method: 'POST', body: held }); await says('/^Sent 0\\.03 SOL to/', 30); assert.equal(await chain.balance(to) - had, 30_000_000n); assert.equal(await run(up('sendOpen')), false); await idle();
  });
  await t.test('two tabs: a send that the other tab began is never forgotten, and the page shows the one that is open', async () => {
    const place = `pq402-guard-kit/owner/sending/${v.vault}`, kept = () => run(`localStorage.getItem('${place}')`), put = (x) => run(`localStorage.setItem('${place}', ${JSON.stringify(x)})`), other = (await wallet()).address;
    const lose = async (amount) => { let held; hook = (method, request) => (method === '/carry' ? (held = request.postData, { status: 502, body: '{"error":"lost"}' }) : null); await sendIt(amount); await press('confirmSend'); await until(up('unsettled'), 40); await idle(); hook = null; return held; };
    // This tab asks how its send ended. Before the answer is there, the other tab has found out and begun the next one.
    const first = await lose('0.011'), next = JSON.stringify({ ...JSON.parse(await kept()), to: other, amount: '12000000', data: toBase64(randomBytes(691)), counter: String((await chain.vault(v.vault)).counter + 1n), until: String(await chain.clock() + 180n) }); let go_, asks;
    const late = new Promise((r) => { go_ = r; }), began = new Promise((r) => { asks = r; });
    hook = async (method) => { if (method === 'getSignaturesForAddress') { asks(); await late; } return null; };
    await run("Object.defineProperty(document, 'hidden', { configurable: true, value: true })"); await fetch(`${network.site}/carry`, { method: 'POST', body: first }); await press('unsettledLook'); await began; await put(next); await run('delete document.hidden'); go_(); await says('/^Sent 0\\.011 SOL to/', 40); await idle(); hook = null;
    assert.equal(await kept(), next, 'the open send of the other tab is still on record'); assert.match(await text('sendOpen'), /0\.012 SOL.*not settled/);
    // The other tab's record takes the place of the one on screen: the page shows that one, and the button for the old one does not touch it.
    await run(`localStorage.removeItem('${place}')`); const second = await lose('0.013'); await fetch(`${network.site}/carry`, { method: 'POST', body: second });
    hook = (method) => (method === 'getSignaturesForAddress' ? { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":[]}' } : null); await until(up('unsettledDone'), 20); await idle(); hook = null;
    const third = JSON.stringify({ ...JSON.parse(next), counter: String((await chain.vault(v.vault)).counter) }); await put(third); await press('unsettledDone'); await until(up('vault'), 20); await idle();
    assert.equal(await kept(), third); assert.match(await text('sendOpen'), /0\.012 SOL/);
    await press('send'); await until(up('unsettled')); await idle(); assert.equal(await text('unsettledSum'), '0.012 SOL'); await put(JSON.stringify({ ...JSON.parse(third), amount: '14000000', data: toBase64(randomBytes(691)) }));
    await until("document.getElementById('unsettledSum').textContent === '0.014 SOL'", 15); await idle();
    await run(`localStorage.removeItem('${place}')`); await press('unsettledLook'); await until(up('vault'), 20); await idle();
  });
  /** A send that the website holds back, and a request of the agent that comes in meanwhile. Both need the same number of the vault. */
  const both = async (amount) => {
    let held; hook = (method, request) => (method === '/carry' && /"withdraw"/.test(request.postData) ? (held = request.postData, { status: 502 }) : null);
    await must(chain, giver, [transfer(giver.address, v.vault, 600_000_000n)]); await sendIt(amount); await press('confirmSend'); await until(up('unsettled'), 40); await idle(); hook = null;
    assert.equal((await payFor(v.me, `${network.shop}/expensive`, { ask: true })).waiting, true); await press('walletBack'); await until(up('vault')); await idle(); await until(up('asked')); await sleep(800);
    assert.match(await text('sendOpen'), /not settled yet\. Do not send it again/); return () => fetch(`${network.site}/carry`, { method: 'POST', body: held }).then((r) => r.json());
  };
  await t.test('an approval takes the number of an open send: the page says that the send is over, and it is', async () => {
    const had = await chain.balance(to), arrives = await both('0.01'); await press('approve'); await says('/^Paid 0\\.5 SOL/', 40); await until("/^Your send of 0\\.01 SOL to \\S+ did not go through and can't any more\\. Nothing left the vault for it/.test(document.getElementById('sendOpen').textContent)"); await idle();
    assert.match(await text('message'), /^Paid 0\.5 SOL/, 'what is said about the approval stays'); await shot('send-ended-by-approval'); assert.ok((await arrives()).error); assert.equal(await chain.balance(to), had);
    assert.equal((await payFor(v.me, `${network.shop}/expensive`)).delivered, true);
    await run("document.getElementById('activity').scrollIntoView()"); await until("/^Approved by you\\s+−0\\.5 SOL/.test(document.getElementById('events').innerText)"); await press('send'); await until(up('sendForm')); await idle(); await press('walletBack'); await until(up('vault')); await idle(); assert.equal(await run(up('sendOpen')), false);
  });
  await t.test('an open send takes the number of an approval: the send is called sent, and the approval unused and not paid', async () => {
    const had = await chain.balance(to), arrives = await both('0.015'), { counter } = await chain.vault(v.vault);
    hook = (method, request) => (method === '/carry' && /"approve"/.test(request.postData) ? (async () => { await arrives(); while ((await chain.vault(v.vault)).counter === counter) await sleep(200); return null; })() : null);
    await press('approve'); await says('/^Something else that you signed got to Solana first, so this approval was not used and never will be. Nothing was paid/', 40); hook = null; await idle();
    await until("/^Your send of 0\\.015 SOL to \\S+ went through/.test(document.getElementById('sendOpen').textContent)"); assert.equal(await chain.balance(to) - had, 15_000_000n); assert.equal((await v.device.requests()).length, 1);
    const left_ = `${Number((await chain.vault(v.vault)).balance - await chain.rent(432)) / 1e9} SOL`; await until(`document.getElementById('facts').innerText.includes(${JSON.stringify(left_)})`); await until("/^Something else that you signed/.test(document.getElementById('message').textContent)"); await shot('approval-unused');
    await sleep(800); await press('approve'); await says('/^Paid 0\\.5 SOL/', 40); await idle(); assert.equal((await payFor(v.me, `${network.shop}/expensive`)).delivered, true); assert.equal(await chain.balance(to) - had, 15_000_000n);
  });
  await t.test('new limits also end an open send', async () => {
    let n_ = 0; hook = (method, request) => (method === '/carry' && /"withdraw"/.test(request.postData) ? (n_++, { status: 502 }) : null); await sendIt('0.01'); await press('confirmSend'); await until(up('unsettled'), 40); await idle(); hook = null; await press('walletBack'); await until(up('vault')); await idle();
    await press('change'); await until(up('limits')); assert.equal(await run(up('stopHere')), true); await fill('day', '0.032'); await press('sign'); await until(`${up('vault')} && /0.032 SOL/.test(document.getElementById('facts').textContent)`, 40); await until("/did not go through and can't any more/.test(document.getElementById('sendOpen').textContent)"); assert.equal(n_, 1);
    assert.match(await text('message'), /^Your agent can pay/); await idle();
  });
  await t.test('everything, with the vault stopped from the same place', async () => {
    await press('send'); await until(up('sendForm')); await idle(); await press('stopHere'); await says('/^Stopped/', 40); await idle();
    const { most } = await canTake(chain, v.vault), had = await chain.balance(to); await press('send'); await until(up('sendForm')); await idle(); assert.equal(await run(up('stopHere')), false);
    await press('sendAll'); await says('/^That is everything/'); await idle(); await fill('sendTo', to); await run("document.querySelector('#sendForm button:not([type])').click()"); await until(up('confirm')); await idle(); await sleep(750); await press('confirmSend'); await says('/^Sent /', 40); await idle();
    assert.deepEqual([await chain.balance(to) - had, (await canTake(chain, v.vault)).most], [most, 0n]);
  });
  assert.deepEqual(wrong.filter((x) => !/502/.test(x)), []);
  await t.test('a public server that refuses: the vault and its buttons stay, the list says so and comes back', async () => {
    hook = (method) => (/getSignaturesForAddress|getTransaction/.test(method) ? { status: 429 } : null);
    await go(); await until(up('resume')); await idle(); await run("document.getElementById('activity').scrollIntoView()"); await until(up('eventsAgain')); assert.match(await text('eventsNote'), /does not show this list right now. The vault itself is not affected/); assert.match(await text('message'), /^Stopped/); await shot('no-activity');
    hook = null; await press('eventsAgain'); await until("document.querySelectorAll('#events li').length >= 8"); assert.equal(await run(up('eventsAgain')), false); await shot('activity');
  });
  // Only what the test refused on purpose.
  assert.deepEqual(wrong.filter((x) => !/502|429/.test(x)), []);
});
