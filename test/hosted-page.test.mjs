// The hosted page in a real browser without a window, 375 px wide like a small phone. Skipped if no headless Chromium is found.
// CHROMIUM can name one. The browser is started here with an empty profile and stopped at the end.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { fakeDevnet, programAccounts } from './fake-devnet.mjs';
import { fakeHost, fakeStore } from './hosted-host.mjs';
import { make } from '../src/agent.mjs';
import { sleep, walletFrom } from '../src/net.mjs';

function chromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  for (const d of existsSync(base) ? readdirSync(base).filter((x) => x.startsWith('chromium_headless_shell')).sort().reverse() : [])
    for (const s of readdirSync(join(base, d))) for (const name of ['chrome-headless-shell', 'headless_shell']) if (existsSync(join(base, d, s, name))) return join(base, d, s, name);
  return null;
}
const program = chromium(), tmp = mkdtempSync(join(tmpdir(), 'guard-page-')), shots = process.env.SHOTS;
let chain, store, host, browser, page, wallet;
const wrong = [], asked = [];

/** Tabs over the browser's own protocol. `another` opens one more in the same browser. */
async function open_() {
  browser = spawn(program, ['--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', 'about:blank'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise((done, fail) => { let out = ''; browser.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); browser.once('exit', () => fail(new Error(out))); });
  const [first] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page');
  return tabOf(first, async () => tabOf(await (await fetch(`http://${address}/json/new?about:blank`, { method: 'PUT' })).json()));
}
async function tabOf(tab, another) {
  const ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map();
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') wrong.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') wrong.push(`${m.params.entry.text} ${m.params.entry.url ?? ''}`);
    if (m.method === 'Network.requestWillBeSent') asked.push(m.params.request.url);
  };
  const call = (method, params = {}) => new Promise((done, fail) => { waiting.set(++id, (m) => (m.error ? fail(new Error(m.error.message)) : done(m.result))); ws.send(JSON.stringify({ id, method, params })); });
  for (const d of ['Runtime', 'Log', 'Network', 'Page']) await call(`${d}.enable`);
  await call('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
  const run = async (expression) => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  const until = async (expression, seconds = 10) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) if (await run(expression).catch(() => false)) return; throw new Error(`Not reached: ${expression}. The page says: ${await run('document.body.innerText')}`); };
  let n = 0;
  return { run, until, another, go: (url) => call('Page.navigate', { url }),
    async fits(name) {
      const r = await run(`({ width: document.documentElement.scrollWidth, small: [...document.querySelectorAll('button,input')].filter((x) => x.offsetParent && x.getBoundingClientRect().height < 44).map((x) => x.id), zoom: [...document.querySelectorAll('input')].filter((x) => parseFloat(getComputedStyle(x).fontSize) < 16).length })`);
      assert.deepEqual(r, { width: 375, small: [], zoom: 0 }, name);
      if (shots) writeFileSync(join(shots, `${++n}-${name}.png`), Buffer.from((await call('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64'));
    } };
}
const shown = (id) => `document.getElementById('${id}').offsetParent !== null`, press = (id) => page.run(`document.getElementById('${id}').click()`);
const says = (pattern, seconds) => page.until(`${pattern}.test(document.getElementById('message').textContent)`, seconds), role = () => page.run(`document.getElementById('message').getAttribute('role')`);
const noFees = ({ method, reply }) => { if (method !== 'simulateTransaction') return false; reply({ result: { value: { err: 'InsufficientFundsForFee' } } }); return true; };

before(async () => {
  if (!program) return;
  for (const name of ['GUARD_NETWORK', 'GUARD_DIR']) delete process.env[name];
  const seed = randomBytes(32); wallet = await walletFrom(seed);
  Object.assign(process.env, { FEE_WALLET: JSON.stringify([...seed]), KV_REST_API_URL: 'https://store.test', KV_REST_API_TOKEN: 'store-token' });
  chain = await fakeDevnet({ accounts: programAccounts(gunzipSync(readFileSync(join(import.meta.dirname, 'fixtures/devnet-program.gz')))) }); process.env.GUARD_RPC = chain.url;
  store = fakeStore(); host = await fakeHost({ dir: join(tmp, 'site'), port: 19835, rpc: chain.url, feeWallet: wallet.address }); page = await open_();
});
after(async () => {
  if (browser) { const gone = new Promise((r) => browser.once('exit', r)); browser.kill('SIGKILL'); await gone; try { process.kill(-browser.pid, 'SIGKILL'); } catch { /* All of it is gone. */ } }
  host?.close(); store?.close(); chain?.close(); rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('the owner types the address, puts the link in, signs, stops, and is told the way without the page', { skip: !program && 'no headless Chromium', timeout: 30_000 }, async () => {
  const paste = async (link) => { await page.run(`document.getElementById('pasted').value = ${JSON.stringify(link)}; document.querySelector('#paste button').click()`); };
  await page.go(`${host.site}/`); await page.until(shown('paste')); await page.fits('no-key');
  assert.equal(await page.run(`document.getElementById('newCommand').textContent`), `node src/cli.mjs new --site ${host.site}`);
  assert.equal(await page.run(`getComputedStyle(document.querySelector('#paste button')).backgroundColor`), 'rgb(194, 65, 12)', 'the content policy lets the styles in');
  let shownLink, vault; const got = new Promise((r) => { shownLink = r; });
  const made = make({ dir: join(tmp, 'agent'), site: host.site, say() {}, showLink: shownLink }), link = await got;
  await paste(link.replace(host.site, 'https://vault.example.net')); await says('/This link is for another page/'); assert.equal(await page.run(shown('limits')), false); assert.equal(await role(), 'alert'); await page.fits('wrong-page');
  await paste(link); await page.until(shown('limits')); await page.fits('limits');
  // Some phones offer only a comma. While the link is still open, the way without the page is no help, because setup has none.
  await page.run(`document.getElementById('payment').value = '0,002'`); chain.hook = noFees;
  await press('sign'); await says('/network fees is empty/', 20); assert.doesNotMatch(await page.run(`document.getElementById('message').textContent`), /--direct/); chain.hook = null;
  await press('sign'); await page.until(shown('backup'), 20); vault = (await made).vault;
  assert.equal(await page.run('document.activeElement.id'), 'title', 'the keyboard goes on from the top');
  assert.equal(await page.run(`document.getElementById('host').textContent`), new URL(host.site).host); assert.equal(await page.run('location.hash'), '', 'the secret is out of the address'); await page.fits('backup');
  await press('saved'); await page.until(shown('vault')); await page.fits('vault');
  assert.match(await page.run(`document.getElementById('vault').innerText`), new RegExp(`owner restore --site ${host.site}[^]*owner stop --direct`)); assert.match(await page.run(`document.getElementById('facts').innerText`), new RegExp(vault));
  // The wallet for fees is empty: the page has to name the way without it.
  const quiet = wrong.length;
  assert.match(await page.run(`document.getElementById('facts').innerText`), /Per payment\s+0\.002 SOL[^]*Can pay\s+anybody/); chain.hook = noFees;
  await press('stop'); await says('/network fees is empty.*may still be running.*--direct/'); await page.fits('no-fees'); chain.hook = null;
  await press('stop'); await says('/^Stopped/'); assert.equal(await role(), 'status'); await page.fits('stopped');
  assert.equal(wrong.length, quiet); assert.deepEqual(wrong, [], 'errors in the browser, also about the content security policy');
  const origins = new Set(asked.filter((u) => u.startsWith('http')).map((u) => new URL(u).origin)); assert.deepEqual([...origins].sort(), [host.site, chain.url].sort(), 'the page asks its own site and Solana, nobody else');
  assert.ok(!host.seen.some((r) => JSON.stringify(r).includes('setup=')));
});
test('an action that worked is not called failed, and a first look that failed can be tried again', { skip: !program && 'no headless Chromium', timeout: 30_000 }, async () => {
  let landed = false; const away = (x) => { x.reply({ error: { code: -32603, message: 'Internal error' } }); return true; };
  chain.hook = (x) => { if (x.method === 'sendTransaction') landed = true; return landed && x.method === 'getMinimumBalanceForRentExemption' ? away(x) : false; };
  await press('resume'); await says('/^Your agent can pay again. That is done, so do not repeat it/', 20); assert.equal(await role(), 'status');
  chain.hook = (x) => (x.method === 'getAccountInfo' ? away(x) : false);
  await page.go(`${host.site}/`); await page.until(shown('again')); await says('/^This page could not finish loading/'); assert.equal(await role(), 'alert'); await page.fits('try-again');
  chain.hook = null; await press('again'); await says('/^Your agent can pay, within/'); assert.equal(await page.run(shown('again')), false); assert.equal(await page.run(shown('stop')), true);
});
test('under another name of the same site, the page makes no key', { skip: !program && 'no headless Chromium', timeout: 10_000 }, async () => {
  await page.go(host.site.replace('127.0.0.1', 'localhost')); await says('/This page belongs at/'); assert.equal(await page.run('localStorage.length'), 0);
});
test('two tabs: the second cannot replace the key, the code is shown until it is written down, and an old view is renewed', { skip: !program && 'no headless Chromium', timeout: 60_000 }, async () => {
  const on = (tab, id) => tab.run(`document.getElementById('${id}').click()`), hears = (tab, pattern) => tab.until(`${pattern}.test(document.getElementById('message').textContent)`, 20), key = () => page.run(`localStorage.getItem('pq402-guard-kit/owner')`);
  await page.go(`${host.site}/network.json`); await page.until(`location.pathname === '/network.json'`); await page.run('localStorage.clear()');
  let shownLink; const got = new Promise((r) => { shownLink = r; }), made = make({ dir: join(tmp, 'agent-2'), site: host.site, say() {}, showLink: shownLink }), link = await got, second = await page.another();
  for (const tab of [page, second]) { await tab.go(link); await tab.until(shown('limits')); }
  await press('sign'); await page.until(shown('backup'), 20); await made; const mine = await key(); assert.equal(mine.length, 80);
  await on(second, 'sign'); await hears(second, '/That key was not replaced/'); assert.equal(await key(), mine);
  // Loaded again before the code was written down.
  await page.go(`${host.site}/`); await page.until(shown('backup')); assert.equal(await page.run(`document.getElementById('codeOut').textContent`), mine); await press('saved'); await page.until(shown('vault'));
  await second.go(`${host.site}/`); await second.until(shown('vault'));
  // One tab stops and the other one starts again, each time with an old view in the other tab.
  const back = (tab) => tab.run(`document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))`);
  await press('stop'); await says('/^Stopped/', 20); await back(second); await hears(second, '/^Stopped/');
  await on(second, 'resume'); await hears(second, '/^Your agent can pay, within/'); assert.equal(await page.run(shown('stop')), false); await back(page); await says('/^Your agent can pay, within/', 20); assert.equal(await page.run(shown('stop')), true);
  chain.hook = ({ method, reply }) => { if (method !== 'getAccountInfo') return false; reply({ error: { code: -32603, message: 'Internal error' } }); return true; };
  try { await back(page); await says('/can be old/'); assert.equal(await page.run(`document.getElementById('stop').disabled`), false); } finally { chain.hook = null; }
});
