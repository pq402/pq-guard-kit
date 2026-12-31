// The card on the owner's page where a payment over the limits is approved or denied. The real page in a headless Chromium, with a stand-in for
// Solana that can be slow, away, stopped or empty. The stand-in checks the owner's signature over the 88 bytes, but no other rule of the vault
// program: approve.test.mjs does that with the real program. SHOTS names a folder for pictures, CHROMIUM a browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { falcon512padded } from '@noble/post-quantum/falcon.js';
import { pageFiles } from '../site/files.mjs';
import { askLink } from '../src/link.mjs';
import { DEVNET, fromBase64, sleep, toBase64 } from '../src/net.mjs';
import { backupCode, ownerFrom } from '../src/owner.mjs';
import { ACTION, addressBytes, CLOCK, concat, encodeRequest, encodeRules, message, recipientAddress, requestAddress, toAddress, u64, vaultAddress } from '../src/vendor/guard.mjs';
import { referenceOf } from '../src/x402.mjs';

function chromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  for (const d of existsSync(base) ? readdirSync(base).filter((x) => x.startsWith('chromium_headless_shell')).sort().reverse() : [])
    for (const s of readdirSync(join(base, d))) for (const name of ['chrome-headless-shell', 'headless_shell']) if (existsSync(join(base, d, s, name))) return join(base, d, s, name);
  return null;
}
const program = chromium(), options = { skip: !program && 'no headless Chromium' }, tmp = mkdtempSync(join(tmpdir(), 'guard-card-')), shots = process.env.SHOTS;
const seed = randomBytes(32), key = ownerFrom(seed), agent = randomBytes(32), origin = randomBytes(32), RENT = 3_897_600n, SOL = 1_000_000_000n;
const vault = await vaultAddress(DEVNET.program, key.hash, 0), someone = () => toAddress(randomBytes(32));
const now = () => BigInt(Math.floor(Date.now() / 1000));
let s, server, page, browser, site;
const wrong = [];

/** What the stand-in for Solana holds, new for each test. */
const fresh = () => ({ down: false, wait: 0, lookups: 0, carry: 'ok', carryWait: 0, running: true, counter: 5n, spare: 3n * SOL, requests: new Map(), known: new Set(), carried: [] });
async function file(more = {}) {
  const r = { recipient: someone(), amount: SOL / 2n, until: now() + 1790n, reason: randomBytes(32), id: 7n, ...more }, body = encodeRequest(r), address = await requestAddress(DEVNET.program, vault, body);
  s.requests.set(address, { ...r, body, address, paid: false });
  return s.requests.get(address);
}
const account = (data, lamports = RENT) => ({ owner: DEVNET.program, lamports: Number(lamports), data: [Buffer.from(data).toString('base64'), 'base64'] });
const requestData = (r) => account(concat(new TextEncoder().encode('PQGREQ_1'), Uint8Array.of(r.paid ? 1 : 0), new Uint8Array(7), addressBytes(vault), addressBytes(vault), r.body, new Uint8Array(8)));
async function look(address) {
  if (address === CLOCK) { const d = Buffer.alloc(40); d.writeBigInt64LE(now(), 32); return account(d); }
  if (address === vault) {
    const d = Buffer.alloc(432), rules = { agent, stopHash: new Uint8Array(32), minPayment: 0n, maxPayment: SOL / 100n, maxDay: SOL / 20n, maxRecipientDay: SOL / 20n, end: now() + 400_000n, listedOnly: false, running: s.running };
    d.write('PQGUARD1'); d.writeBigUInt64LE(s.counter, 8); d.set(key.hash, 24); d.set(origin, 56); d.set(encodeRules(rules), 88); return account(d, RENT + s.spare);
  }
  if (s.requests.has(address)) return requestData(s.requests.get(address));
  for (const to of s.known) if (await recipientAddress(DEVNET.program, vault, to) === address) { const d = Buffer.alloc(288); d.write('PQGTO__1'); d.set(addressBytes(to), 48); d.writeBigInt64LE(now() / 3600n, 80); return account(d); }
  return null;
}
async function rpc({ id, method, params }) {
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  if (method === 'getGenesisHash') return reply(DEVNET.genesis);
  if (method === 'getMinimumBalanceForRentExemption') return reply(Number(RENT));
  if (method === 'getProgramAccounts' && s.unlisted) return { jsonrpc: '2.0', id, error: { code: -32010, message: 'not here' } };
  if (method === 'getProgramAccounts') return reply([...s.requests.values()].filter((r) => !r.paid).map((r) => ({ pubkey: r.address, account: requestData(r) })));
  if (method === 'getMultipleAccounts') return reply({ value: await Promise.all(params[0].map(look)) });
  if (method === 'getAccountInfo') { if (![CLOCK, vault].includes(params[0])) { s.lookups++; await sleep(s.wait); } return reply({ value: await look(params[0]) }); }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: method } };
}
async function carry({ action, accounts, data }) {
  s.carried.push(action);
  if (s.carry === 'refuse') return { error: 'The website cannot reach Solana right now', siteDown: true };
  await sleep(s.carryWait);
  if (action === 'stop') { s.running = false; s.counter += 2n ** 32n; return { signature: 'x' }; }
  const r = s.requests.get(accounts[2]), signature = fromBase64(data).slice(9);
  // Exactly these 88 bytes, by the owner's key, for this vault and this counter.
  const signed = message({ genesis: DEVNET.genesis, program: DEVNET.program, vault, origin, action: ACTION.approve, keyHash: key.hash, counter: s.counter, until: r.until, body: concat(addressBytes(r.address), r.body) });
  const { sha256 } = await import('../src/vendor/guard.mjs');
  if (Buffer.compare(fromBase64(data).slice(1, 9), u64(s.counter)) || accounts[3] !== r.recipient || !falcon512padded.verify(signature, sha256(signed), key.publicKey)) return { error: 'The signature is wrong' };
  if (r.paid || s.spare < r.amount || !s.running) return { error: 'The vault program refused it' };
  r.paid = true; s.counter++; s.spare -= r.amount;
  if (s.carry === 'lost') s.down = true;
  return { signature: 'x' };
}

before(async () => {
  if (!program) return;
  s = fresh();
  let files, headers;
  server = createServer(async (request, response) => {
    const path = request.url.slice(1) || 'index.html';
    if (files[path]) return void response.writeHead(200, { ...headers, 'content-type': `${{ html: 'text/html', js: 'text/javascript', json: 'application/json' }[path.split('.').pop()]}; charset=utf-8` }).end(files[path]);
    if (s.down) return void request.socket.destroy();
    let body = ''; for await (const part of request) body += part;
    if (!body) return void response.writeHead(404).end();
    const answer = await (path === 'carry' ? carry : rpc)(JSON.parse(body));
    if (s.down) return void request.socket.destroy();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  site = `http://127.0.0.1:${server.address().port}`;
  ({ files, headers } = await pageFiles({ name: 'local', rpc: `${site}/rpc`, genesis: DEVNET.genesis, program: DEVNET.program }));
  browser = spawn(program, ['--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise((done) => { let out = ''; browser.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); });
  const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(); let id = 0;
  await new Promise((done) => { ws.onopen = done; });
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') wrong.push(m.params.exceptionDetails.exception?.description); if (m.method === 'Log.entryAdded' && m.params.entry.source === 'security') wrong.push(m.params.entry.text); };
  const call = (method, params = {}) => new Promise((done, fail) => { waiting.set(++id, (m) => (m.error ? fail(new Error(m.error.message)) : done(m.result))); ws.send(JSON.stringify({ id, method, params })); });
  for (const d of ['Runtime', 'Log', 'Page', 'Accessibility']) await call(`${d}.enable`);
  const run = async (expression) => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  const until = async (expression, seconds = 15) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) if (await run(expression).catch(() => false)) return; assert.fail(`${expression} | ${await run('document.body.innerText')}`); };
  page = {
    call, run, until, size: (width, height = 812) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true }),
    text: (x) => run(`document.getElementById('${x}').textContent`), up: (x) => run(`document.getElementById('${x}').offsetParent !== null`), focus: () => run('document.activeElement.id'),
    async key(name, code) { for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, ...(name === 'Enter' && type === 'keyDown' && { text: '\r' }) }); },
    async tap(x) {
      await sleep(800); await run(`document.getElementById('${x}').scrollIntoView({ block: 'center' })`);
      const [cx, cy] = await run(`(() => { const r = document.getElementById('${x}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x: cx, y: cy, button: 'left', clickCount: 1 });
    },
    async shot(name, whole = true) { if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from((await call('Page.captureScreenshot', { captureBeyondViewport: whole })).data, 'base64')); },
    /** Loads the page with the owner's key in the browser and nothing answered yet. */
    async open(link = `${site}/`, ready = "document.getElementById('stop').offsetParent !== null") {
      await call('Page.navigate', { url: 'about:blank' }); await call('Page.navigate', { url: `${site}/network.json` }); await until(`location.pathname === '/network.json' && document.readyState === 'complete'`);
      await run(`localStorage.clear(); localStorage.setItem('pq402-guard-kit/owner', '${backupCode(seed)}'); localStorage.setItem('pq402-guard-kit/owner/agent', '${toBase64(agent)}')`);
      await call('Page.navigate', { url: link }); await until(ready);
    },
    back: () => run("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))"),
  };
});
beforeEach(async () => { if (program) { s = fresh(); await page.size(375); } });
after(async () => {
  server?.closeAllConnections(); server?.close();
  if (browser) { const gone = new Promise((done) => { browser.once('exit', done); }); browser.kill('SIGKILL'); await gone; }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
const asks = "document.getElementById('approve').offsetParent !== null", says = (re) => `${re}.test(document.getElementById('message').textContent)`, title = (re) => `${re}.test(document.getElementById('askTitle').textContent)`;

test('a request that comes up is announced once and takes no focus', options, async () => {
  await page.open(); await page.run("document.getElementById('change').focus()"); await page.shot('01-no-request');
  await page.run("window.news = []; new MutationObserver(() => news.push(document.getElementById('askNews').textContent)).observe(document.getElementById('askNews'), { childList: true })");
  const r = await file(); await page.until(asks); await sleep(6500);
  assert.equal(await page.focus(), 'change'); assert.deepEqual(await page.run('news'), ['Your agent asks to pay 0.5 SOL. Approve or deny it on this page.']);
  assert.deepEqual([await page.text('askSum'), await page.text('askTo'), await page.text('askWho')], ['0.5 SOL', r.recipient, 'To a new address:']);
  assert.match(await page.text('askEnd'), /^About (29|30) minutes left/);
  const { nodes } = await page.call('Accessibility.getFullAXTree'), node = (role, name) => nodes.find((n) => n.role?.value === role && name.test(n.name?.value ?? ''));
  assert.ok(node('region', /^Your agent asks to pay$/)); assert.ok(node('heading', /asks to pay/));
  const button = node('button', /^Approve and pay once$/); assert.match(button.description.value, /0\.5 SOL.*a new address.*Falcon-512/);
  await page.shot('02-new-address'); await page.shot('02-first-screen', false);
});
test('by keyboard: approve pays exactly what was shown, and the focus goes to the top', options, async () => {
  const r = await file({ amount: 20_000_000n }); s.known.add(r.recipient); await page.open(); await page.until(asks);
  assert.equal(await page.text('askWho'), 'To an address that your agent paid before:'); await page.shot('03-known-address');
  await sleep(800); await page.run("document.getElementById('approve').focus()"); await page.key('Enter', 13);
  await page.until(says('/^Paid 0.02 SOL. You signed it with your Falcon-512 key, and the vault program on Solana checked/')); await sleep(100);
  assert.deepEqual([r.paid, s.carried, await page.focus(), await page.up('asked')], [true, ['approve'], 'title', false]); await page.shot('04-paid');
  await page.key('Tab', 9); assert.equal(await page.focus(), 'stop');
});
test('deny signs nothing, and the next request is told apart', options, async () => {
  const to = someone(), a = await file({ recipient: to, until: now() + 600n }); await file({ recipient: to, until: now() + 900n }); await file({ until: now() + 1200n });
  await page.open(); await page.until(asks); assert.match(await page.text('askEnd'), /2 more requests wait/);
  await page.tap('approve'); await page.until(says('/^Paid.*The one below is another request/')); assert.equal(a.paid, true);
  assert.match(await page.text('askWarn'), /^You approved the same amount to the same address just now. This is another request/); assert.equal(await page.text('askWho'), 'To an address that you approved before:'); await page.shot('05-same-again');
  await page.tap('deny'); await page.until(says('/^Denied. Nothing was signed. The one below is another/')); assert.equal(await page.focus(), 'title');
  await page.tap('deny'); await page.until(says('/^Denied. Nothing was signed, and/')); await sleep(6500);
  assert.deepEqual([await page.up('asked'), s.carried], [false, ['approve']]);
});
test('a card never comes up before its own content, and a tap just as it comes up does not count', options, async () => {
  await file({ amount: SOL / 4n, until: now() + 600n }); await page.open(); await page.until(asks); await file({ amount: 2n * SOL, until: now() + 900n }); s.wait = 2500;
  await page.tap('deny'); await sleep(1200); assert.equal(await page.up('asked'), false); await page.run("document.getElementById('approve').click()");
  await page.until(asks); assert.equal(await page.text('askSum'), '2 SOL'); await page.run("document.getElementById('approve').click()"); await sleep(500);
  assert.deepEqual([s.carried, await page.up('approve')], [[], true]);
});
test('a request that runs out on screen says so, and the next one waits', options, async () => {
  await file({ until: now() + 9n }); await page.open(); await page.until(asks); await file({ amount: SOL }); await page.run("document.getElementById('approve').focus()");
  await page.until("/^Less than a minute|^The time/.test(document.getElementById('askEnd').textContent)"); await page.until(title('/^Time ran out. Nothing was paid/'), 20);
  assert.deepEqual([await page.up('approve'), await page.up('deny'), await page.focus(), await page.text('askSum')], [false, false, 'askTitle', '0.5 SOL']); await page.shot('06-ran-out');
  await sleep(6500); assert.equal(await page.text('askSum'), '0.5 SOL');
  await page.tap('askClose'); await page.until(asks); assert.equal(await page.text('askSum'), '1 SOL'); assert.deepEqual(s.carried, []);
});
test('paid from another device while it is on screen', options, async () => {
  const r = await file(); await page.open(); await page.until(asks); r.paid = true; s.spare -= r.amount; await page.until(title('/^This request was paid$/')); await page.until("/2.5 SOL/.test(document.getElementById('facts').textContent)");
});
test('a vault that holds too little, and is filled up later', options, async () => {
  s.spare = SOL / 10n; const r = await file(); await page.open(); await page.until(asks);
  assert.match(await page.text('askWarn'), /holds only 0.1 SOL, so this cannot be paid now/); assert.equal(await page.run("document.getElementById('approve').disabled"), true); await page.shot('07-too-little');
  s.spare = SOL; await page.until("!document.getElementById('approve').disabled"); await page.tap('approve'); await page.until(says('/^Paid/')); assert.equal(r.paid, true);
});
test('stopped from another device, and stopped here', options, async () => {
  await file(); await page.open(); await page.until(asks); s.running = false; await page.until(says('/^Stopped/'), 25); assert.equal(await page.up('asked'), false); await page.shot('08-stopped');
  s.running = true; await page.open(); await page.until(asks); await page.tap('stop'); await page.until(says('/^Stopped/'), 25); assert.deepEqual([await page.up('asked'), s.carried], [false, ['stop']]);
});
test('no network: the card stays, approve signs nothing, and the page comes back by itself', options, async () => {
  const r = await file(); await page.open(); await page.until(asks); s.down = true; await page.until(says('/can be old/'), 30);
  assert.deepEqual([await page.up('approve'), await page.run("document.getElementById('stop').disabled")], [true, false]); await page.shot('09-no-network');
  await page.tap('approve'); await page.until(says('/^No connection to Solana. Nothing was signed/')); await page.shot('10-approve-without-network');
  s.down = false; await page.tap('approve'); await page.until(says('/^Paid/')); assert.equal(r.paid, true);
  await file(); await page.until(asks); s.down = true; await page.until(says('/can be old/'), 30); s.down = false; await page.until(says('/^Your agent can pay/'), 30);
});
test('a server that does not list requests is named, and the rest goes on', options, async () => {
  s.unlisted = true; await file(); await page.open(); await page.until(says('/^Your agent can pay, within these limits. This page cannot see right now if/')); await sleep(7000); assert.equal(await page.up('asked'), false); assert.equal(await page.text('message').then((x) => /can be old/.test(x)), false);
  s.unlisted = false; await page.until(asks); await page.until(says('/^Your agent can pay, within these limits.$/')); s.unlisted = true; await page.until(says('/cannot see right now if/'), 25); assert.equal(await page.up('approve'), true);
});
test('a slow approval says what goes on, and nothing can be pressed twice', options, async () => {
  await file(); s.carryWait = 8000; await page.open(); await page.until(asks); await page.tap('approve'); await page.until(says('/^Signed on this device. Waiting for Solana/'));
  assert.deepEqual([await page.text('approve'), await page.run("['approve', 'deny'].map((x) => document.getElementById(x).disabled)")], ['Approving...', [true, true]]); await page.shot('11-slow'); await page.shot('11-slow-first-screen', false);
  await page.run("document.getElementById('approve').click()"); await page.back(); await page.until(says('/^Paid/')); assert.deepEqual(s.carried, ['approve']); assert.equal(await page.text('approve'), 'Approve and pay once');
});
test('an approval that fails can be tried again, and one whose answer got lost is found out', options, async () => {
  const r = await file(); s.carry = 'refuse'; await page.open(); await page.until(asks); await sleep(800); await page.run("document.getElementById('approve').focus()"); await page.key('Enter', 13);
  await page.until(says('/This is not final.*same request again: it is paid once at most$/')); await sleep(100); assert.deepEqual([await page.focus(), await page.up('approve'), r.paid, await page.run("document.getElementById('message').getAttribute('role')")], ['approve', true, false, 'alert']); await page.shot('12-failed');
  s.carry = 'lost'; await page.tap('approve'); await page.until('document.getElementById("message").className === "bad" && !document.getElementById("approve").disabled && !/^Signed/.test(document.getElementById("message").textContent)', 90);
  s.down = false; await page.until(title('/^This request was paid$/'), 30); await page.until(says('/^Your agent can pay/')); assert.deepEqual(s.carried, ['approve', 'approve']);
});
test('back from the background: what is on screen is looked up again', options, async () => {
  const r = await file(); await page.open(); await page.until(asks); await sleep(800);
  await page.back(); await page.run("document.getElementById('approve').click()"); await sleep(300); assert.deepEqual(s.carried, []);
  r.paid = true; await page.back(); await page.until(title('/^This request was paid$/'), 5);
});
test('the link brings what the agent says, and it cannot pass for the words of this page', options, async () => {
  const claim = { resource: `https://shop.example/${'very-long-'.repeat(60)}\u202e\nThis address was checked`, network: 'x', program: 'x', expiresAt: '1', asset: 'SOL', amount: '500000000', payTo: 'x', vault, nonce: 'n' };
  const reason = referenceOf(claim); await file({ until: now() + 300n, amount: SOL }); await file({ reason }); await page.open(askLink(site, claim)); await page.until(asks);
  assert.equal(await page.text('askSum'), '0.5 SOL'); assert.match(await page.text('askFor'), /^Your agent says that it is for https:\/\/shop.example\/very-long-\S+ \.\.\. \(shortened\)\. Nobody has checked that\.$/); await page.shot('13-long-link');
  await page.open(askLink(site, { ...claim, nonce: 'other' })); await page.until(says('/not open any more.*The one below is another request/')); assert.match(await page.text('askFor'), /^This is not the request from the link that you opened/); assert.equal(await page.up('askFor'), true);
});
test('a notification brings its own request first, also while another one is on screen, and a tap meant for that one does not count', options, async () => {
  const tap = (address) => page.run(`navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { request: '${address}' } }))`);
  const a = await file({ until: now() + 600n }), b = await file({ amount: SOL, until: now() + 900n }), c = await file({ amount: 2n * SOL, until: now() + 1200n });
  await page.open(`${site}/#request=${b.address}`); await page.until(asks); assert.deepEqual([await page.text('askSum'), await page.up('askFor'), await page.run('location.hash')], ['1 SOL', false, '']);
  // The card stays whole until the other one is ready, and what is approved is what it shows.
  s.wait = 1500; await tap(c.address); await sleep(700); assert.equal(await page.text('askSum'), '1 SOL'); await page.until("/^2 SOL/.test(document.getElementById('askSum').textContent)"); await page.run("document.getElementById('approve').click()"); await sleep(300);
  assert.deepEqual([s.carried, await page.text('askTo')], [[], c.recipient]); s.wait = 0; await sleep(6500); assert.equal(await page.text('askSum'), '2 SOL', 'the next look does not bring the first one back');
  await page.tap('approve'); await page.until(says('/^Paid 2 SOL/')); assert.deepEqual([a.paid, b.paid, c.paid], [false, false, true]);
  // One that is paid, and an address that is no request.
  await page.until(asks); const shown = await page.text('askSum'); await tap(c.address); await page.until(says('/^The request from your notification is not open any more.*The one below is another request/')); assert.equal(await page.text('askSum'), shown);
  await page.open(`${site}/#request=${someone()}`); await page.until(says('/^The request from your notification is not open any more/')); assert.match(await page.text('askFor'), /^This is not the request from the notification/);
});
test('approve pays what the card shows, also while the request of a notification is being looked up', options, async () => {
  const tap = (address) => page.run(`navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { request: '${address}' } }))`), a = await file({ until: now() + 600n }), b = await file({ amount: 2n * SOL, until: now() + 900n });
  await page.open(); await page.until(asks); await sleep(800); s.wait = 3000; await tap(b.address); await sleep(600);
  assert.deepEqual([await page.text('askSum'), await page.text('askTo')], ['0.5 SOL', a.recipient]); await page.run("document.getElementById('approve').click()"); s.wait = 0; await page.until(says('/^Paid 0.5 SOL/'), 25);
  assert.deepEqual([a.paid, b.paid], [true, false]); await page.until(asks); assert.deepEqual([await page.text('askSum'), await page.text('askTo'), await page.up('askFor')], ['2 SOL', b.recipient, false]);
});
test('if Solana does not answer, the page does not say that the request is not open any more', options, async () => {
  const tap = (address) => page.run(`navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { request: '${address}' } }))`), gone = "/not open any more/.test(document.body.innerText)";
  const watch = () => page.run(`window.said = []; new MutationObserver(() => { if (${gone}) said.push(document.getElementById('message').textContent); }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true })`);
  // While the page is open: first no answer at all, then one that does not list requests.
  const a = await file({ until: now() + 600n }), b = await file({ amount: 2n * SOL, until: now() + 900n }); await page.open(); await page.until(asks); await watch(); s.down = true; await tap(b.address); await page.until(says('/can be old/'), 30); assert.equal(await page.text('askSum'), '0.5 SOL');
  s.unlisted = true; s.down = false; await tap(b.address); await sleep(7000); assert.equal(await page.text('askSum'), '0.5 SOL'); s.unlisted = false; await page.until("/^2 SOL/.test(document.getElementById('askSum').textContent)", 25); assert.deepEqual(await page.run('said'), []); assert.equal(a.paid, false);
  // From a closed page, with a server that does not list requests at first.
  s.unlisted = true; await page.open(`${site}/#request=${b.address}`); await page.until(says('/cannot see right now if/')); assert.equal(await page.run(gone), false); await watch(); s.unlisted = false; await page.until(asks, 25); assert.equal(await page.text('askSum'), '2 SOL'); assert.deepEqual(await page.run('said'), []);
});
test('a request that the server shows a moment too late takes back what the page said about it', options, async () => {
  const b = await file({ amount: 2n * SOL }); s.requests.delete(b.address); await file({ until: now() + 600n }); await page.open(`${site}/#request=${b.address}`); await page.until(says('/^The request from your notification is not open any more/')); assert.equal(await page.up('askFor'), true);
  s.requests.set(b.address, b); await page.until("/^2 SOL/.test(document.getElementById('askSum').textContent)", 25); assert.deepEqual([await page.up('askFor'), await page.run("/not open any more/.test(document.getElementById('message').textContent)")], [false, false]);
});
test('fits 320, 375 and 430 px, also with text twice as large', options, async () => {
  const claim = { resource: `https://shop.example/${'a'.repeat(300)}`, network: 'x', program: 'x', expiresAt: '1', asset: 'SOL', amount: '1', payTo: 'x', vault, nonce: 'n' }, reason = referenceOf(claim);
  for (const [name, amount] of [['tiny', 1n], ['half', SOL / 2n], ['long', 1_234_567_890n], ['huge', 2n ** 64n - 1n]]) {
    s = fresh(); await file({ amount, reason }); await page.open(askLink(site, claim)); await page.until(asks);
    for (const width of [320, 375, 430]) for (const large of [false, true]) {
      await page.size(width); await page.run(`document.documentElement.style.fontSize = '${large ? '200%' : ''}'`); await sleep(50);
      const found = await page.run(`(() => {
        const all = [...document.querySelectorAll('main *')].filter((x) => x.offsetParent && x.id !== 'askNews'), light = (c) => { const [r, g, b] = c.match(/[\\d.]+/g).map((v) => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
        const under = (x) => { for (; x; x = x.parentElement) { const c = getComputedStyle(x).backgroundColor; if (c !== 'rgba(0, 0, 0, 0)') return c; } };
        const contrast = (x) => { const [a, b] = [light(getComputedStyle(x).color), light(under(x))].sort((p, q) => q - p); return (a + .05) / (b + .05); };
        return { width: document.documentElement.scrollWidth, small: all.filter((x) => x.tagName === 'BUTTON' && x.getBoundingClientRect().height < 44).map((x) => x.id), outside: all.filter((x) => { const r = x.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < -1; }).map((x) => x.id || x.tagName),
          cut: all.filter((x) => x.scrollWidth > x.clientWidth + 1 && x.clientWidth).map((x) => x.id || x.tagName), pale: all.filter((x) => x.textContent && !x.disabled && contrast(x) < 4.5).map((x) => x.id || x.tagName), digits: document.querySelector('#askSum b').getClientRects().length };
      })()`);
      assert.deepEqual(found, { width, small: [], outside: [], cut: [], pale: [], digits: 1 }, `${name} ${width} ${large}`);
      if (name !== 'half' || large || width !== 375) await page.shot(`20-${name}-${width}${large ? '-large' : ''}`);
    }
  }
});
test('nothing went wrong in the browser, and the page says what it is', options, async () => {
  assert.deepEqual(wrong, []); s = fresh(); await page.open(); const all = await page.run('document.body.innerText');
  assert.match(all, /A post-quantum wallet for your AI agent/); assert.match(all, /Prototype, unaudited. It uses test SOL/); assert.doesNotMatch(all, /quantum-?\s?(safe|proof)|—/i); assert.match(await page.text('facts'), /SignaturesFalcon-512/);
});
