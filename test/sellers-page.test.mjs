// "Who your agent can pay" on the owner's page, against `npm run local`, which has to be running in another window. The program that decides is
// the real vault program. The first half asks the page's service directly. The second half needs a headless Chromium, 375 px wide, and is skipped without one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { attempt, getTestSol, loadNetwork, make, payFor } from '../src/agent.mjs';
import { connect, fingerprint, fromBase64, sleep, toBase64, transfer, walletFrom } from '../src/net.mjs';
import { backupCode, ownerDevice, ownerFrom } from '../src/owner.mjs';
import { owner as signs, recipientAddress, SYSTEM } from '../src/vendor/guard.mjs';
import { createService } from '../site/service.mjs';
import { memoryStore } from '../site/stores.mjs';

const network = loadNetwork(), chain = connect(network), seed = randomBytes(32), key = ownerFrom(seed), tmp = mkdtempSync(join(tmpdir(), 'guard-sellers-')), shots = process.env.SHOTS;
const limits = { payment: 10_000_000n, day: 100_000_000n, days: 5 }, fresh = async () => (await walletFrom(randomBytes(32))).address, device = ownerDevice({ site: network.site, network, key });
let me, feeWallet, service, one, two, unknown;
/** Everything but the setting and the owner's counter. */
const rest = async () => { const { counter: _, balance: _b, rules: { listedOnly: _l, ...rules }, ...v } = await chain.vault(me.vault); return { ...v, rules }; };
before(async () => {
  await chain.check();
  me = await make({ dir: join(tmp, 'agent'), say() {}, showLink: (link) => device.setUp(link, limits) });
  feeWallet = await walletFrom(randomBytes(32)); await getTestSol(chain, feeWallet.address, 100_000_000n, () => {});
  service = createService({ network, wallet: feeWallet, store: memoryStore() });
  [one, two, unknown] = [await fresh(), await fresh(), await fresh()];
  for (const [to, amount] of [[one, 5_000_000n], [two, 3_000_000n]]) assert.equal((await attempt(me, to, amount)).refused, null);
});

describe("a list change that the site's wallet carries", () => {
  const signed = async (to, status, signer = key) => {
    const v = await device.read(), where = { genesis: network.genesis, program: network.program, vault: v.address, origin: v.origin };
    return signs.setRecipient(signer, where, { counter: v.counter, until: await chain.clock() + 180n }, SYSTEM, to, status);
  };
  const ask = async (i, change = {}) => (await service(new Request('http://x/carry', { method: 'POST', body: JSON.stringify({ action: 'setRecipient', accounts: i.accounts.slice(1, 4).map((a) => a.address), data: toBase64(i.data), ...change }) }))).json();
  const cost = async (work) => { const had = await chain.balance(feeWallet.address), r = await work(); return [r, had - await chain.balance(feeWallet.address)]; };

  test('costs two signatures and nothing else, fits, and names the wallet in no instruction', async () => {
    for (const status of [1, 0]) {
      const [r, paid] = await cost(async () => ask(await signed(one, status))); assert.ok(r.signature, r.error); assert.equal(paid, 10_000n);
      assert.equal((await chain.recipient(me.vault, one)).status, status);
      const { transaction: { message: m }, meta } = await chain.transaction(r.signature), raw = await chain.call('getTransaction', r.signature, { commitment: 'confirmed', encoding: 'base64', maxSupportedTransactionVersion: 0 });
      assert.equal(fromBase64(raw.transaction[0]).length, 1155); assert.equal(m.accountKeys[0], feeWallet.address); assert.equal(m.header.numRequiredSignatures, 2);
      assert.ok(m.instructions.every((i) => !i.accounts.includes(0) && i.programIdIndex !== 0)); assert.deepEqual(meta.innerInstructions, [], 'the program called nothing, so it moved nothing');
      const spare = m.accountKeys[m.instructions[1].accounts[0]]; assert.equal(await chain.account(spare), null); assert.deepEqual([meta.preBalances[1], meta.postBalances[1]], [0, 0]);
    }
  });
  test('a new address is refused before anything is sent, also if somebody has paid for its record', async () => {
    const i = await signed(unknown, 1), [r, paid] = await cost(() => ask(i)); assert.match(r.error, /no record of this address yet/); assert.equal(paid, 0n);
    const record = await recipientAddress(network.program, me.vault, unknown), rich = await walletFrom(randomBytes(32)); await getTestSol(chain, rich.address, 100_000_000n, () => {});
    assert.equal((await chain.land(await chain.prepare(rich, [transfer(rich.address, record, await chain.rent(288))]))).err, null);
    const [again, more] = await cost(() => ask(i)); assert.match(again.error, /no record/); assert.equal(more, 0n);
    await assert.rejects(device.setSeller(null, unknown, true), /no record of this address yet.*Nothing was signed/);
  });
  test('every other shape costs the wallet nothing', async () => {
    const good = await signed(one, 1), at = good.accounts.map((a) => a.address), changed = (n) => { const d = good.data.slice(); d[n] ^= 1; return toBase64(d); }, no = /does not carry/;
    const theirs = await recipientAddress(network.program, me.vault, two), wallet = feeWallet.address;
    const cases = [[{ accounts: at }, no], [{ accounts: [wallet, at[1], at[2], at[3], SYSTEM] }, no], [{ accounts: [at[1], at[2], wallet] }, no], [{ accounts: [wallet, at[2], at[3]] }, no], [{ accounts: [at[1], wallet, at[3]] }, no], [{ accounts: [at[1], at[2], theirs] }, no],
      [{ accounts: [at[1], at[3], at[3]] }, /does not hold the key/], [{ action: 'resume' }, no], [{ data: toBase64(good.data.slice(0, -1)) }, no], [{ data: toBase64(new Uint8Array([...good.data, 0])) }, no], [{ data: changed(0) }, no], [{ data: changed(300) }, /not by the right key/]];
    for (const [change, why] of cases) { const [r, paid] = await cost(() => ask(good, change)); assert.match(r.error ?? 'carried', why, JSON.stringify(change).slice(0, 200)); assert.equal(paid, 0n); }
    const block = await signed(one, 2), [r, paid] = await cost(() => ask(block)); assert.match(r.error, no); assert.equal(paid, 0n);
    const [agent, none] = await cost(async () => ask(await signed(one, 1, me.key))); assert.ok(agent.error); assert.equal(none, 0n, "the agent's key lists nobody");
    assert.ok((await ask(good)).signature); const [twice, nothing] = await cost(() => ask(good)); assert.match(twice.error, /used already/); assert.equal(nothing, 0n);
    await device.setSeller(null, one, false);
  });
  test('the same change sent many times at once costs fees only', async () => {
    const i = await signed(one, 0), [r, paid] = await cost(() => Promise.all(Array.from({ length: 5 }, () => ask(i)))); assert.equal(r.filter((x) => x.signature).length, 1); assert.ok(paid <= 50_000n && paid % 10_000n === 0n, String(paid));
  });
});

function chromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  for (const d of existsSync(base) ? readdirSync(base).filter((x) => x.startsWith('chromium_headless_shell')).sort().reverse() : [])
    for (const s of readdirSync(join(base, d))) for (const name of ['chrome-headless-shell', 'headless_shell']) if (existsSync(join(base, d, s, name))) return join(base, d, s, name);
  return null;
}
describe('the view, in a real browser', { skip: !chromium() && 'no headless Chromium' }, () => {
  let browser, call, n = 0; const wrong = [];
  const run = async (expression) => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  const until = async (expression, seconds = 100) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) if (await run(expression).catch(() => false)) return; throw new Error(`Not reached: ${expression}. The page says: ${await run('document.body.innerText')}`); };
  const shown = (id) => `document.getElementById('${id}').offsetParent !== null`, text = (id) => run(`document.getElementById('${id}').textContent`), press = (id) => run(`document.getElementById('${id}').click()`);
  const says = (pattern) => until(`${pattern}.test(document.getElementById('message').textContent)`), boxOf = (to) => run(`[...document.querySelectorAll('#known label')].find((l) => l.textContent.includes('${to}')).querySelector('input').id`);
  const key_ = async (name, code, extra = {}) => { for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: name, code: name === ' ' ? 'Space' : name, windowsVirtualKeyCode: code, ...(type === 'keyDown' && extra) }); };
  async function fits(name) {
    const r = await run(`({ width: document.documentElement.scrollWidth, small: [...document.querySelectorAll('button,input')].filter((x) => x.offsetParent && x.getBoundingClientRect().height < 44).map((x) => x.id), zoom: [...document.querySelectorAll('input')].filter((x) => parseFloat(getComputedStyle(x).fontSize) < 16).length })`);
    assert.deepEqual(r, { width: 375, small: [], zoom: 0 }, name);
    if (shots) writeFileSync(join(shots, `${++n}-${name}.png`), Buffer.from((await call('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64'));
  }
  const openView = async () => { await until(shown('openSellers')); await press('openSellers'); await until(shown('sellers')); };
  before(async () => {
    browser = spawn(chromium(), ['--remote-debugging-port=0', `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', 'about:blank'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const address = await new Promise((done, fail) => { let out = ''; browser.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); browser.once('exit', () => fail(new Error(out))); });
    const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(); let id = 0;
    await new Promise((r) => { ws.onopen = r; });
    ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') wrong.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text); if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') wrong.push(m.params.entry.text); };
    call = (method, params = {}) => new Promise((done, fail) => { waiting.set(++id, (m) => (m.error ? fail(new Error(m.error.message)) : done(m.result))); ws.send(JSON.stringify({ id, method, params })); });
    for (const d of ['Runtime', 'Log', 'Page', 'Accessibility']) await call(`${d}.enable`);
    await call('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
    // As after a restore: this browser has the owner's key and does not know the agent's.
    await call('Page.navigate', { url: `${network.site}/network.json` }); await until(`location.pathname === '/network.json'`);
    await run(`localStorage.setItem('pq402-guard-kit/owner', '${backupCode(seed)}')`); await call('Page.navigate', { url: `${network.site}/` });
  });
  after(async () => { if (!browser) return; const gone = new Promise((r) => browser.once('exit', r)); browser.kill('SIGKILL'); await gone; try { process.kill(-browser.pid, 'SIGKILL'); } catch { /* All of it is gone. */ } });

  test('shows who was paid, and does not turn on with nobody ticked', async () => {
    await openView(); await fits('list');
    const rows = await run(`[...document.querySelectorAll('#known label')].map((l) => l.innerText)`); assert.equal(rows.length, 2); assert.ok(rows[0].includes(one) && /Paid 0\.005 SOL/.test(rows[0])); assert.ok(rows[1].includes(two));
    assert.match(await text('outcome'), /can pay anybody/); await press('signSellers'); await says('/nothing to sign/');
    const was = (await device.read()).counter; await press('only'); assert.match(await text('outcome'), /pay nobody/); await press('signSellers'); await says('/Tick at least one address first/'); await fits('nobody-ticked'); assert.equal((await device.read()).counter, was);
  });
  test('ticks one and turns it on for a stopped vault, which stays stopped with the same limits', async () => {
    await device.stop(); const was = await rest();
    await call('Page.reload'); await until(shown('resume')); await openView();
    await press(await boxOf(one)); await press('only'); assert.equal(await text('signSellers'), 'Sign 2 changes'); assert.match(await text('outcome'), /only the one ticked address.*limits stay at 0\.01 SOL for one payment and 0\.1 SOL in 24 hours.*does not start it/); await fits('two-changes');
    // The device does not know the agent's key. It asks before it signs anything.
    const { counter } = await device.read(); await press('signSellers'); await says("/^Type the agent's key first.*Nothing was signed/"); await run(`document.getElementById('sellersAgent').value = '1111-2222-3333-4444'`); await press('signSellers'); await says('/^You typed another agent key/'); assert.equal((await device.read()).counter, counter); await fits('agent-key');
    await run(`document.getElementById('sellersAgent').value = '${fingerprint(me.key.hash)}'`); await press('signSellers'); await says('/^Signed\\. .*only the one ticked address/'); await fits('signed');
    assert.equal((await device.read()).rules.listedOnly, true); assert.deepEqual(await rest(), was); assert.equal(await run('document.activeElement.id'), 'title');
    await device.resume(); assert.equal((await attempt(me, one, 1_000_000n)).refused, null); assert.equal((await attempt(me, two, 1_000_000n)).refused.code, 7122);
  });
  test('with the keyboard alone, and with a name for every box', async () => {
    await call('Page.reload'); await openView(); const id = await boxOf(two); await run(`document.getElementById('only').focus()`);
    for (let i = 0; i < 5 && await run('document.activeElement.id') !== id; i++) await key_('Tab', 9);
    await key_(' ', 32, { text: ' ' }); assert.equal(await run(`document.getElementById('${id}').checked`), true); await fits('keyboard');
    for (let i = 0; i < 5 && await run('document.activeElement.id') !== 'signSellers'; i++) await key_('Tab', 9);
    await key_('Enter', 13, { text: '\r' }); await says('/^Signed\\. .*only the 2 ticked addresses/'); assert.equal((await attempt(me, two, 1_000_000n)).refused, null);
    const { nodes } = await call('Accessibility.getFullAXTree'), names = nodes.filter((x) => x.role?.value === 'checkbox' && !x.ignored).map((x) => x.name.value);
    assert.equal(names.length, 3); assert.match(names[0], /^Pay only these sellers/); for (const to of [one, two]) assert.ok(names.some((x) => x.includes(to)), to); assert.ok(names.every((x) => !x.includes('✓')));
    assert.ok(nodes.some((x) => x.role?.value === 'group' && x.name?.value === 'Addresses that your vault has paid or listed'));
  });
  test('a vault that was stopped meanwhile is not started, and a list that was emptied meanwhile is not turned on', async () => {
    await press('only'); await press(await boxOf(two)); await device.stop(); await press('signSellers'); await says('/^1 of 2 changes are done\\. The next one is not: The vault has changed since you looked at it/'); assert.equal(await text('signSellers'), 'Sign 1 change'); assert.deepEqual(await device.sellers(), [one]); await fits('half-done'); assert.deepEqual([(await device.read()).rules.running, (await device.read()).rules.listedOnly], [false, true]);
    await press('sellersBack'); await until(shown('resume')); await openView(); await press('only'); await press('signSellers'); await says('/^Signed\\. .*can pay anybody.*does not start it/'); assert.equal((await device.read()).rules.running, false);
    await press('only'); for (const to of [one, two]) await device.setSeller(null, to, false);
    const was = (await device.read()).counter; await press('signSellers'); await says('/No address is on your list any more/'); assert.equal((await device.read()).counter, was);
    await device.resume(); await press('sellersBack'); await until(shown('stop'));
  });
  test('takes the last one off only after saying what that does, and the page then does not claim that the agent can pay', async () => {
    await openView(); await press(await boxOf(one)); await press('only'); await press('signSellers'); await says('/^Signed\\. .*only the one/');
    await press(await boxOf(one)); assert.equal(await text('signSellers'), 'Sign 1 change and block every payment'); assert.match(await text('outcome'), /After you sign:.*pay nobody/); await fits('last-one-off');
    await press('signSellers'); await says('/^Signed\\. .*pay nobody/'); assert.equal((await attempt(me, one, 1_000_000n)).refused.code, 7122);
    await press('sellersBack'); await until(shown('stop')); await says('/no address is ticked, so your agent can pay nobody/'); await fits('vault-nobody');
    assert.deepEqual(wrong, [], 'errors in the browser, also about the content security policy');
  });
  /** The page's own questions to Solana go through this. `change(method, result)` gives another result, as a server does that is behind. */
  const behind = (change) => run(`(() => { window.its ??= window.fetch; const change = ${change}; window.fetch = async (url, init) => { const r = await window.its(url, init); let method; try { method = JSON.parse(init.body).method; } catch { return r; } if (!method) return r; const x = await r.json(); return new Response(JSON.stringify({ ...x, result: change(method, x.result) })); }; })()`), upToDate = () => run('window.fetch = window.its');
  /** Nobody listed, the switch off, the vault running, and the page loaded anew with the view open. */
  const anew = async () => { await device.resume(); for (const to of await device.sellers()) await device.setSeller(null, to, false); await device.setOnlyListed(false, fingerprint(me.key.hash)); await call('Page.navigate', { url: 'about:blank' }); await call('Page.navigate', { url: `${network.site}/` }); await openView(); };
  test('an address that another device listed meanwhile is not let in with the switch, because the owner has not seen its tick', async () => {
    await anew(); await press(await boxOf(one)); await press('only'); await device.setSeller(null, two, true); const { counter } = await device.read();
    assert.match(await text('outcome'), /only the one ticked address/);
    await press('signSellers'); await says('/^1 of 2 changes are done\\. The next one is not: Your list has other addresses than the ones ticked here/'); assert.equal((await device.read()).counter, counter + 1n); assert.equal((await device.read()).rules.listedOnly, false);
    await press('sellersBack'); await until(shown('stop')); await openView(); assert.equal(await run(`document.getElementById('${await boxOf(two)}').checked`), true);
    for (const to of [one, two]) await press(await boxOf(to)); await press('signSellers'); await says('/^Signed\\. .*can pay anybody/'); assert.deepEqual(await device.sellers(), []);
  });
  test('a Solana server that is behind: the page signs what was asked for, and does not show the old list as the new one', async () => {
    // What the server showed before: nobody listed. It goes on showing that for a while after the change.
    await anew(); await press('sellersBack'); await until(shown('stop')); await run('window.old = 0'); await behind(`(m, r) => { if (m === 'getProgramAccounts') { if (!window.old) { window.old = 1; window.first = r; return r; } if (window.old++ < 4) return window.first; } return r; }`);
    await openView(); await press(await boxOf(two)); await press('signSellers'); await says('/^Signed\\./'); await upToDate();
    assert.deepEqual([await run(`document.getElementById('${await boxOf(two)}').checked`), await device.sellers()], [true, [two]]);
    // Taken off again at once. The server still shows the record as it was before it was listed, which must not count as done.
    await behind(`(m, r) => { if (m === 'getAccountInfo' && r.value?.data && atob(r.value.data[0]).startsWith('PQGTO__1') && !window.signed) { const d = atob(r.value.data[0]); return { ...r, value: { ...r.value, data: [btoa(d.slice(0, 8) + String.fromCharCode(0) + d.slice(9)), 'base64'] } }; } return r; }`);
    await press(await boxOf(two)); await press('signSellers'); await says('/^Signed\\./'); await upToDate(); assert.deepEqual(await device.sellers(), []);
  });
  test('the switch: a rule that a server behind still shows is not taken for the new one', async () => {
    await anew(); const seen = await device.read(), old = await device.setOnlyListed(true, fingerprint(me.key.hash)); assert.equal(old.rules.listedOnly, true); const now = await device.setOnlyListed(false, fingerprint(me.key.hash));
    // A second later a server answers with the state in between, which is older than what the owner looks at.
    const { chain: c } = device, its = c.vault; c.vault = async () => ({ ...(await its(me.vault)), rules: old.rules, counter: old.counter });
    try { await assert.rejects(device.setOnlyListed(true, fingerprint(me.key.hash), now), /has changed since you looked at it/); } finally { c.vault = its; }
    assert.ok(seen); assert.equal((await device.setOnlyListed(false, undefined, seen)).already, true);
  });
  test('stopped, or with the end date passed, the page does not say that the agent can pay', async () => {
    await anew(); await device.stop(); await press('sellersBack'); await until(shown('resume')); await openView(); assert.match(await text('outcome'), /^Once the vault runs again, your agent can pay anybody/);
    await device.resume(); await press('sellersBack'); await until(shown('stop'));
    const later = Buffer.alloc(8); later.writeBigInt64LE((await device.read()).rules.end + 5n);
    await behind(`(m, r) => { if (m === 'getAccountInfo' && r.value?.owner === 'Sysvar1111111111111111111111111111111111111') { const d = atob(r.value.data[0]); return { ...r, value: { ...r.value, data: [btoa(d.slice(0, 32) + atob('${later.toString('base64')}') + d.slice(40)), 'base64'] } }; } return r; }`);
    await openView(); assert.match(await text('outcome'), /^Once the vault has a new end date, your agent can pay anybody/); await upToDate(); await press('sellersBack'); await until(shown('stop'));
  });
  test('a server without the search that shows only a part of the history: no list is shown, and the switch is not signed', async () => {
    const part = () => run(`(() => { window.its ??= window.fetch; window.fetch = async (url, init) => { let q; try { q = JSON.parse(init.body); } catch { return window.its(url, init); } if (q.method === 'getProgramAccounts') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } })); const r = await window.its(url, init); if (q.method !== 'getSignaturesForAddress') return r; const x = await r.json(); return new Response(JSON.stringify({ ...x, result: x.result.slice(0, 2) })); }; })()`);
    await anew(); await device.setSeller(null, one, true); await press('sellersBack'); await until(shown('stop')); await openView(); await press('only'); const { counter } = await device.read(); await part();
    await press('signSellers'); await says('/does not show enough of the history of this vault/'); assert.equal((await device.read()).counter, counter);
    await press('sellersBack'); await until(shown('stop')); await press('openSellers'); await says('/does not show enough of the history of this vault/'); assert.equal(await run(shown('sellers')), false); await upToDate();
  });
  test('a listed vault is named as one, can be taken off and ticked again, and the own vault never gets on the list', async () => {
    const theirs = ownerDevice({ site: network.site, network, key: ownerFrom(randomBytes(32)) }), other = await make({ dir: join(tmp, 'other'), say() {}, showLink: (link) => theirs.setUp(link, limits) });
    // The tests before leave the switch off.
    await anew(); await press('sellersBack'); await until(shown('stop')); await device.setSeller(feeWallet, other.vault, true); await device.setOnlyListed(true, fingerprint(me.key.hash)); await openView(); const label = await run(`document.getElementById('${await boxOf(other.vault)}').parentElement.innerText`); assert.match(label, /A vault of this program, not an ordinary wallet\. An approval cannot pay it/); await fits('a-vault');
    assert.equal(await run("[...document.querySelectorAll('#known label')].filter((l) => /A vault/.test(l.textContent)).length"), 1); assert.match(await text('sellersSigns'), /Falcon-512/); assert.match(await run('document.body.innerText'), /A post-quantum wallet for your AI agent/);
    await press(await boxOf(other.vault)); await press('signSellers'); await says('/^Signed\\. .*pay nobody/'); assert.deepEqual(await device.sellers(), []);
    await press(await boxOf(other.vault)); await press('signSellers'); await says('/^Signed\\. .*only the one/'); assert.deepEqual(await device.sellers(), [other.vault]);
    const had = await chain.balance(other.vault); assert.equal((await attempt(me, other.vault, 1_000_000n)).refused, null); assert.equal(await chain.balance(other.vault) - had, 1_000_000n);
    const { counter } = await device.read(); await assert.rejects(device.setSeller(null, me.vault, true), /your own vault/); assert.equal((await device.read()).counter, counter);
  });
  test('a request that comes in while this view is open waits until the owner is back at the vault', async () => {
    await run("document.getElementById('only').focus()"); const said = await text('message'); assert.equal((await payFor(me, `${network.shop}/report`, { ask: true })).waiting, true); await sleep(8000);
    assert.deepEqual([await run(shown('sellers')), await run(shown('asked')), await run('document.activeElement.id'), await text('message')], [true, false, 'only', said]);
    await press('sellersBack'); await until(shown('asked')); assert.match(await text('askWhy'), /^This seller is not on your list/); assert.ok(await run("document.getElementById('stop').getBoundingClientRect().top < document.getElementById('openSellers').getBoundingClientRect().top")); await fits('request-after'); assert.deepEqual(wrong, []);
  });
});
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
