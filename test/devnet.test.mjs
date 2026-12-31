// The way to Devnet, without Devnet: a small JSON-RPC server on this computer stands in for it. Needs no network and no `npm run local`.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { decode, fakeDevnet, LOADER, programAccounts, PROGRAM_DATA, sha } from './fake-devnet.mjs';
import { FOR_FEES, getTestSol, loadNetwork, make, open, payFor, status } from '../src/agent.mjs';
import { checkProgram, connect, DEVNET, fingerprint, must, toBase64, transfer, walletFrom } from '../src/net.mjs';
import { makeCode, makeLink } from '../src/link.mjs';
import { backupCode, ownerDevice, ownerFrom } from '../src/owner.mjs';
import { addKey, addressBytes, create, keyAddress, newKey, SYSTEM } from '../src/vendor/guard.mjs';
import { encodeHeader, HEADER, NETWORK } from '../src/x402.mjs';
import { startShop } from '../local/shop.mjs';
import { serveSite } from '../site/server.mjs';

const root = join(import.meta.dirname, '..'), tmp = mkdtempSync(join(tmpdir(), 'guard-devnet-'));
const code = gunzipSync(readFileSync(join(import.meta.dirname, 'fixtures/devnet-program.gz')));
const names = { GUARD_LOCAL: `.local-test-l${process.pid}`, GUARD_DEVNET: `.local-test-d${process.pid}` };
Object.assign(process.env, names);
delete process.env.GUARD_NETWORK; delete process.env.GUARD_DIR; delete process.env.GUARD_RPC;
const closers = [], children = new Set();
after(() => {
  for (const c of children) c.kill('SIGKILL');
  for (const c of closers) c();
  rmSync(tmp, { recursive: true, force: true });
  for (const n of Object.values(names)) rmSync(join(root, n), { recursive: true, force: true });
  // The pages that serveSite() started have no way to be closed.
  setTimeout(() => process.exit(), 500).unref();
});

const start = async (options) => { const f = await fakeDevnet(options); closers.push(f.close); return f; };
const to = (f) => connect({ rpc: f.url, genesis: DEVNET.genesis, program: DEVNET.program });
const running = (name, value) => { const dir = join(root, names[name === 'local' ? 'GUARD_LOCAL' : 'GUARD_DEVNET']); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'network.json'), JSON.stringify(value)); };
const nothing = (name) => rmSync(join(root, names[name === 'local' ? 'GUARD_LOCAL' : 'GUARD_DEVNET']), { recursive: true, force: true });
const networkOf = (f, more) => ({ name: 'devnet', rpc: f.url, genesis: DEVNET.genesis, program: DEVNET.program, site: 'http://127.0.0.1:19799', shop: 'http://127.0.0.1:19798', ...more });
/** Only the page's own answer about its network, which `make` asks for first. */
const pageOf = async (f) => { const s = createServer((_q, a) => a.end(JSON.stringify(networkOf(f)))); await new Promise((d) => s.listen(0, '127.0.0.1', d)); closers.push(() => { s.close(); s.closeAllConnections(); }); return `http://127.0.0.1:${s.address().port}`; };
/** Runs the command line. After `limit` it is stopped, and `cut` is true. */
const cli = (args, { limit = 15_000, env = {}, file = 'src/cli.mjs' } = {}) => new Promise((done) => {
  const p = execFile(process.execPath, [join(root, file), ...args], { env: { ...process.env, ...env }, timeout: limit, killSignal: 'SIGKILL' }, (e, o, x) => { children.delete(p); done({ code: e ? e.code : 0, cut: Boolean(e?.killed), out: o + x }); });
  children.add(p); p.stdin.end();
});
const wallet = () => walletFrom(randomBytes(32));

describe('checkProgram', { concurrency: true }, () => {
  const verdict = async (accounts) => checkProgram(to(await start({ accounts })), DEVNET);
  test('the fixture is the published file', () => { assert.equal(code.length, DEVNET.bytes); assert.equal(sha(code), DEVNET.sha256); });
  test('accepts the published bytes that nobody can change', () => verdict(programAccounts(code)));
  test('accepts zeros after the file', () => verdict(programAccounts(Buffer.concat([code, Buffer.alloc(10_240)]))));
  test('refuses while somebody can still change it', () => assert.rejects(verdict(programAccounts(code, { authority: true })), /can still be changed/));
  for (const [where, at] of [['first', 0], ['middle', 188_508], ['last', code.length - 1]]) {
    test(`refuses if the ${where} byte is another`, () => { const c = Buffer.from(code); c[at] ^= 1; return assert.rejects(verdict(programAccounts(c)), /is not the published one/); });
  }
  test('refuses a file that is one byte short', () => assert.rejects(verdict(programAccounts(code.subarray(0, -1))), /is not the published one/));
  test('refuses anything but zeros after the file', () => assert.rejects(verdict(programAccounts(Buffer.concat([code, Buffer.alloc(100), Buffer.from([1])]))), /is not the published one/));
  test('refuses another loader', () => assert.rejects(verdict(programAccounts(code, { owner: 'BPFLoader2111111111111111111111111111111111' })), /is not on this network/));
  test('refuses if the code account has another owner', () => { const a = programAccounts(code); a[PROGRAM_DATA].owner = SYSTEM; return assert.rejects(verdict(a), /is not on this network/); });
  test('refuses if the program is missing', () => assert.rejects(verdict({}), /is not on this network/));
  test('refuses a closed program, whose code account is gone', () => { const a = programAccounts(code); delete a[PROGRAM_DATA]; return assert.rejects(verdict(a), /is not on this network/); });
  test('refuses an account that is not a program', () => { const a = programAccounts(code); a[DEVNET.program] = { ...a[DEVNET.program], owner: LOADER, data: Buffer.alloc(36) }; return assert.rejects(verdict(a), /is not on this network/); });
});

describe('check', { concurrency: true }, () => {
  const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
  test('accepts Devnet', async () => to(await start()).check());
  test('refuses Mainnet, also if the network file names it', async () => {
    const f = await start({ genesis: MAINNET });
    await assert.rejects(to(f).check(), /Mainnet, with real money/);
    await assert.rejects(connect({ rpc: f.url, genesis: MAINNET, program: DEVNET.program }).check(), /Mainnet, with real money/);
  });
  test('refuses Testnet and an unknown network', async () => { for (const genesis of ['4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY', '11111111111111111111111111111112', '']) await assert.rejects(to(await start({ genesis })).check(), /another Solana network/); });
  test('`npm run devnet` starts nothing on Mainnet', async () => {
    const f = await start({ genesis: MAINNET }), r = await cli([], { file: 'local/devnet.mjs', env: { GUARD_RPC: f.url, GUARD_PORT: '19787' } });
    assert.equal(r.code, 1); assert.match(r.out, /Mainnet, with real money/); assert.equal(f.count('requestAirdrop') + f.count('sendTransaction'), 0);
  });
});

describe('HTTP 429', { concurrency: true }, () => {
  const busy = (f, times, headers = {}) => { let n = 0; f.hook = ({ reply }) => { if (n++ >= times) return false; reply({ error: { code: 429, message: 'Too many requests' } }, 429, headers); return true; }; };
  const gap = (f, i = 1) => f.calls[i].at - f.calls[i - 1].at;
  test('waits and asks again, longer each time', async () => {
    const f = await start(); busy(f, 3);
    await to(f).check();
    assert.equal(f.calls.length, 4);
    [500, 1000, 2000].forEach((least, i) => assert.ok(gap(f, i + 1) >= least - 20 && gap(f, i + 1) < least + 1500, `wait ${i}: ${gap(f, i + 1)} ms`));
  });
  test('gives up in bounded time, as offline', async () => {
    const f = await start(), began = Date.now(); busy(f, Infinity);
    await assert.rejects(to(f).check(), (e) => e.offline === true && /busy/.test(e.cause.message));
    assert.equal(f.calls.length, 6); assert.ok(Date.now() - began < 25_000, `${Date.now() - began} ms`);
  });
  test('waits as long as retry-after says', async () => { const f = await start(); busy(f, 1, { 'retry-after': '3' }); await to(f).check(); assert.ok(gap(f) >= 2980 && gap(f) < 5000, `${gap(f)} ms`); });
  test('but not longer than ten seconds', async () => { const f = await start(); busy(f, 1, { 'retry-after': '3600' }); await to(f).check(); assert.ok(gap(f) >= 9980 && gap(f) < 13_000, `${gap(f)} ms`); });
  test('a retry-after that is a date or nonsense counts as none', async () => { for (const v of ['Wed, 21 Oct 2037 07:28:00 GMT', 'soon', '-5']) { const f = await start(); busy(f, 1, { 'retry-after': v }); await to(f).check(); assert.ok(gap(f) >= 480 && gap(f) < 2500, `${v}: ${gap(f)} ms`); } });
  test('does not ask the faucet twice', async () => { const f = await start(), w = await wallet(); busy(f, Infinity); await assert.rejects(to(f).call('requestAirdrop', w.address, 1)); assert.equal(f.count('requestAirdrop'), 1); });
  test('a server that is away is offline at once', async () => { const f = await start(), c = to(f); f.close(); const began = Date.now(); await assert.rejects(c.check(), { offline: true }); assert.ok(Date.now() - began < 2000); });
  // Time is not waited for here but added up: each wait of the kit returns at once, and its length is counted.
  test('land gives up in bounded time if the server stays busy after the transaction was sent', async () => {
    const script = `
      let total = 0; const real = globalThis.setTimeout;
      globalThis.setTimeout = (f, ms, ...a) => { total += ms ?? 0; return real(f, 0, ...a); };
      const now = Date.now; Date.now = () => now() + total;
      globalThis.fetch = async (_u, o) => (JSON.parse(o.body).method === 'sendTransaction' ? Response.json({ result: 'x' }) : new Response('', { status: 429 }));
      const { connect } = await import(${JSON.stringify(join(root, 'src/net.mjs'))});
      const e = await connect({ rpc: 'http://x' }).land({ wire: '', signature: 's', lastValidBlockHeight: 1 }).catch((e) => e);
      console.log(JSON.stringify({ unknown: e.unknown, minutes: total / 60000 }));`;
    const out = await new Promise((r) => execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 30_000 }, (_e, o, x) => r(o || x)));
    const { unknown, minutes } = JSON.parse(out);
    assert.equal(unknown, true); assert.ok(minutes <= 10, `it would wait ${minutes.toFixed(0)} minutes`);
  });
});

describe('land', { concurrency: true }, () => {
  const ready = async (amount = 1000n) => { const f = await start(), w = await wallet(), there = await wallet(); f.add(w.address, 1e9); f.add(there.address, 1e6); const chain = to(f); return { f, chain, there: there.address, tx: await chain.prepare(w, [transfer(w.address, there.address, amount)]) }; };
  test('sends a lost transaction again, the same bytes, and reports it once', async () => {
    const { f, chain, there, tx } = await ready(), wires = [];
    f.hook = ({ method, params, reply }) => { if (method !== 'sendTransaction') return false; wires.push(params[0]); if (wires.length > 1) return false; reply({ result: tx.signature }); return true; };
    assert.deepEqual(await chain.land(tx), { signature: tx.signature, err: null });
    assert.equal(wires.length, 2); assert.ok(wires.every((x) => x === tx.wire));
    assert.equal(f.balance(there), 1e6 + 1000, 'it moved the money once');
  });
  test('the first answer lost, the transaction not: found, and not sent a second time', async () => {
    const { f, chain, there, tx } = await ready(); let cut = false;
    f.hook = ({ method, response }) => { if (method !== 'getSignatureStatuses' || cut) return false; cut = true; response.destroy(); return true; };
    assert.equal((await chain.land(tx)).err, null); assert.equal(f.sent.length, 1); assert.equal(f.balance(there), 1e6 + 1000);
  });
  test('reports the error of a transaction that failed on chain', async () => { const { chain, tx } = await ready(5_000_000_000n); assert.deepEqual(await chain.land(tx), { signature: tx.signature, err: { InstructionError: [1, { Custom: 1 }] } }); });
  test('waits past "processed", which can still be undone', async () => {
    const { f, chain, tx } = await ready(); let asked = 0;
    f.hook = ({ method, reply }) => { if (method !== 'getSignatureStatuses' || ++asked > 2) return false; reply({ result: { value: [{ err: null, confirmationStatus: 'processed' }] } }); return true; };
    assert.equal((await chain.land(tx)).err, null); assert.equal(asked, 3);
  });
  test('no result once the time of the transaction is over: unknown', async () => {
    const { f, chain, tx } = await ready();
    f.hook = ({ method, reply }) => { if (method !== 'sendTransaction') return false; f.height = 1000; reply({ result: 'x' }); return true; };
    await assert.rejects(chain.land(tx), (e) => e.unknown === true && e.signature === tx.signature && /may have gone through/.test(e.message));
  });
  test('one server error while waiting does not hide a transaction that went through', async () => {
    const { f, chain, tx } = await ready(); let once = false;
    f.hook = ({ method, reply }) => { if (method !== 'getSignatureStatuses' || once) return false; once = true; reply({ error: { code: -32603, message: 'Internal error' } }); return true; };
    const r = await chain.land(tx).catch((e) => e);
    assert.ok(r.err === null || r.unknown === true, `it says "${r.message}", as if nothing had been sent`);
  });
});

test('transfer is a transfer of the System Program', async () => {
  const from = await wallet(), there = await wallet(), i = transfer(from.address, there.address, 10_000_000n);
  assert.equal(i.programAddress, SYSTEM); assert.equal(Buffer.from(i.data).toString('hex'), '02000000' + '8096980000000000');
  assert.deepEqual(i.accounts, [{ address: from.address, role: 3 }, { address: there.address, role: 1 }]);
  assert.equal(Buffer.from(transfer(from.address, there.address, 2n ** 64n - 1n).data).toString('hex'), '02000000' + 'ff'.repeat(8));
  // As Solana reads it, out of the signed bytes: the sender signs and pays, both can be written to, the programs cannot.
  const f = await start(); f.add(from.address, 1e9);
  const tx = decode((await to(f).prepare(from, [i])).wire), ix = tx.instructions.at(-1);
  assert.equal(ix.program, SYSTEM); assert.deepEqual(ix.accounts, [from.address, there.address]); assert.deepEqual(ix.data, Buffer.from(i.data));
  assert.equal(tx.header.numSignerAccounts, 1); assert.equal(tx.header.numReadonlyNonSignerAccounts, 2); assert.equal(tx.keys.indexOf(there.address), 1);
});

describe('loadNetwork and folders', () => {
  const [local, devnet] = [{ name: 'local', genesis: 'L' }, { name: 'devnet', genesis: 'D' }];
  test('reads one file for each network', () => {
    running('local', local); running('devnet', devnet);
    assert.deepEqual(loadNetwork('local'), local); assert.deepEqual(loadNetwork('devnet'), devnet); assert.deepEqual(loadNetwork(), local);
    process.env.GUARD_NETWORK = 'devnet'; try { assert.deepEqual(loadNetwork(), devnet); } finally { delete process.env.GUARD_NETWORK; }
    nothing('local'); assert.throws(() => loadNetwork('local'), /npm run local$/); assert.deepEqual(loadNetwork('devnet'), devnet);
    nothing('devnet'); assert.throws(() => loadNetwork('devnet'), /npm run devnet$/);
  });
  test('refuses Mainnet and names it does not know', () => { for (const name of ['mainnet', 'mainnet-beta', 'testnet', '', 'Devnet', '../devnet', 'constructor']) assert.throws(() => loadNetwork(name), /There is no network .*Mainnet, with real money, is not supported/); });
  test('a folder of one network cannot be used with the other', async () => {
    const f = await start(), l = await start({ genesis: '11111111111111111111111111111112' });
    running('devnet', networkOf(f)); running('local', { ...networkOf(l), name: 'local', genesis: l.genesis });
    const dir = join(tmp, 'mixed'); mkdirSync(dir);
    const saved = { network: 'devnet', genesis: DEVNET.genesis, program: DEVNET.program, vault: 'v', publicKey: '', secretKey: '', wallet: toBase64(randomBytes(32)) };
    const save = (x) => writeFileSync(join(dir, 'agent.json'), JSON.stringify({ ...saved, ...x }));
    save(); assert.equal((await open(dir)).network.name, 'devnet');
    process.env.GUARD_NETWORK = 'local'; try { await assert.rejects(make({ dir, say() {}, showLink() {} }), /belongs to the network "devnet", not "local"/); } finally { delete process.env.GUARD_NETWORK; }
    save({ network: 'local' }); await assert.rejects(open(dir), /on another network/);
    save({ program: SYSTEM }); await assert.rejects(open(dir), /on another network/);
    assert.equal(l.count('requestAirdrop') + l.count('sendTransaction') + f.count('sendTransaction'), 0);
    nothing('local'); nothing('devnet');
  });
});

describe('make on Devnet', () => {
  const FEE = 10_000_000, CUT = 'the window was closed here';
  const cut = () => { throw new Error(CUT); };
  const transfers = (f, there) => f.sent.map(decode).flatMap((t) => t.instructions).filter((i) => i.program === SYSTEM && i.accounts[1] === there);
  test("funds the page's wallet once, not again after a restart, and ends with a vault that works", async () => {
    const f = await start({ accounts: programAccounts(code) }), walletFile = join(tmp, 'site.json'), dir = join(tmp, 'agent'), links = [];
    const site = await serveSite({ port: 19790, network: networkOf(f), walletFile, needs: 0 });
    assert.equal(f.count('requestAirdrop'), 0, 'the page asks the faucet for nothing');
    const feeWallet = (await walletFrom(Uint8Array.from(JSON.parse(readFileSync(walletFile, 'utf8'))))).address;
    running('devnet', networkOf(f, { site, feeWallet })); process.env.GUARD_NETWORK = 'devnet';
    try {
      await assert.rejects(make({ dir, say() {}, showLink: (l) => { links.push(l); cut(); } }), { message: CUT });
      assert.equal(f.balance(feeWallet), FEE); assert.equal(transfers(f, feeWallet).length, 1);
      await assert.rejects(make({ dir, say() {}, showLink: (l) => { links.push(l); cut(); } }), { message: CUT });
      const device = ownerDevice({ site, network: networkOf(f), key: ownerFrom(randomBytes(32)) }); let setup;
      const me = await make({ dir, say() {}, showLink: (l) => { links.push(l); setup = device.setUp(l, { payment: 1_000_000n, day: 2_000_000n, days: 3 }); } });
      await setup;
      assert.equal(new Set(links).size, 1, 'the same link each time'); assert.equal(transfers(f, feeWallet).length, 1); assert.equal(f.count('requestAirdrop'), 1);
      const spent = FEE - f.balance(feeWallet); assert.ok(spent > 0 && spent <= 10_000, `the page paid ${spent} lamports for the owner's signature`);
      assert.equal(BigInt(f.balance(me.wallet.address)), FOR_FEES - 5000n); assert.ok(f.balance(me.vault) > 8e8);
      // A second vault, for another agent, finds the page's wallet funded.
      await assert.rejects(make({ dir: join(tmp, 'second'), say() {}, showLink: cut }), { message: CUT });
      assert.equal(transfers(f, feeWallet).length, 1);
    } finally { delete process.env.GUARD_NETWORK; nothing('devnet'); }
  });
  test('without a wallet of the page, as on the local network, nothing is sent to one', async () => {
    const f = await start(); running('devnet', networkOf(f, { site: await pageOf(f) })); process.env.GUARD_NETWORK = 'devnet';
    try { await assert.rejects(make({ dir: join(tmp, 'none'), say() {}, showLink: cut }), { message: CUT }); assert.equal(f.count('sendTransaction'), 0); } finally { delete process.env.GUARD_NETWORK; nothing('devnet'); }
  });
  test('somebody who sent exactly enough is not asked for more after a restart', async () => {
    const f = await start({ faucet: false }), feeWallet = (await wallet()).address, dir = join(tmp, 'exact');
    running('devnet', networkOf(f, { site: await pageOf(f), feeWallet })); process.env.GUARD_NETWORK = 'devnet';
    const rent = (n) => (n + 128) * 6960, need = 2 * rent(5168) + rent(432) + Number(FOR_FEES) + 100_000_000 + FEE;
    try {
      const first = make({ dir, say: (t) => { const a = /^ {2}(\w{32,44})$/m.exec(t); if (a) f.add(a[1], need); }, showLink: cut });
      await assert.rejects(first, { message: CUT });
      let asked = false;
      await assert.rejects(make({ dir, say: (t) => { if (/faucet/.test(t)) { asked = true; cut(); } }, showLink: cut }), { message: CUT });
      assert.equal(asked, false, 'it asks for test SOL again and waits');
    } finally { delete process.env.GUARD_NETWORK; nothing('devnet'); }
  });
});

describe('the commands on Devnet', () => {
  const LINK = `http://127.0.0.1:19799/#setup=${'A'.repeat(43)}.${'A'.repeat(43)}`;
  test('`new --network devnet` with nothing running says what to type, and makes nothing', async () => {
    nothing('devnet'); const dir = join(tmp, 'early'), r = await cli(['new', '--network', 'devnet', '--dir', dir]);
    assert.equal(r.code, 1); assert.equal(r.out.trim(), 'Nothing is running yet. In another window, type: npm run devnet'); assert.throws(() => readFileSync(join(dir, 'agent.json')));
  });
  test('`new` refuses --owner-dir, which it does not use', async () => { const r = await cli(['new', '--owner-dir', join(tmp, 'mine')]); assert.equal(r.code, 1); assert.match(r.out, /for the owner's commands only/); });
  test('`new` in a folder that has a vault names that folder in the command it shows', async () => {
    const f = await start(), dir = join(tmp, 'has-one'); running('devnet', networkOf(f)); process.env.GUARD_NETWORK = 'devnet';
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'agent.json'), JSON.stringify({ network: 'devnet', done: true }));
    try { await assert.rejects(make({ dir, say: () => {}, showLink: () => {} }), (e) => e.message.endsWith(`status --dir "${dir}"`)); } finally { delete process.env.GUARD_NETWORK; nothing('devnet'); }
  });
  test("an owner's command without a key goes by the network that runs here", async () => {
    nothing('local'); running('devnet', networkOf(await start()));
    const r = await cli(['owner', 'status', '--owner-dir', join(tmp, 'no-key')]); nothing('devnet');
    assert.equal(r.code, 1); assert.match(r.out, /No owner's key in .*owner restore --network devnet/s);
    const none = await cli(['owner', 'status', '--owner-dir', join(tmp, 'no-key')]); assert.match(none.out, /Nothing is running yet/);
  });
  test('a wait for test SOL asks for enough for many signatures, and goes on with enough for one', async () => {
    const has = [0n, 0n, 895_880n], said = [];
    await getTestSol({ balance: async () => has.shift(), call: async () => { throw new Error('refused'); } }, 'X', 895_880n, (t) => said.push(t), 10_000_000n);
    assert.match(said[0], /At least 0\.01 SOL is needed/); assert.equal(has.length, 0);
  });
  test('`new --network mainnet` is refused', async () => { const r = await cli(['new', '--network', 'mainnet', '--dir', join(tmp, 'early')]); assert.equal(r.code, 1); assert.match(r.out, /Mainnet, with real money, is not supported/); });
  test('`new` notices that the window of `npm run devnet` was closed', async () => {
    const f = await start(); running('devnet', networkOf(f));
    const r = await cli(['new', '--network', 'devnet', '--dir', join(tmp, 'closed')], { limit: 6000 }); nothing('devnet');
    assert.equal(r.cut, false, 'it shows a link to a page that is not there, and waits'); assert.match(r.out, /npm run devnet/);
  });
  test('`owner setup` with a closed page says more than "fetch failed"', async () => {
    const f = await start(); running('devnet', networkOf(f));
    const r = await cli(['owner', 'setup', LINK, '--network', 'devnet', '--owner-dir', join(tmp, 'owner1')]); nothing('devnet');
    assert.equal(r.code, 1); assert.doesNotMatch(r.out, /fetch failed/);
  });
  test('`owner stop` does not send the owner of a vault on Devnet to the local network', async () => {
    const f = await start(), ownerDir = join(tmp, 'owner2'); running('devnet', networkOf(f)); nothing('local');
    await cli(['owner', 'setup', LINK, '--network', 'devnet', '--owner-dir', ownerDir]);
    assert.ok(readFileSync(join(ownerDir, 'owner.json')), 'the key was made for Devnet');
    const r = await cli(['owner', 'stop', '--owner-dir', ownerDir]); nothing('devnet');
    assert.doesNotMatch(r.out, /npm run local/);
  });
  test('an owner\'s key stays with its network, also if the local one is running and named', async () => {
    const f = await start(), l = await start({ genesis: '11111111111111111111111111111112' }), ownerDir = join(tmp, 'owner4');
    running('devnet', networkOf(f)); running('local', { ...networkOf(l), name: 'local', genesis: l.genesis, site: 'http://127.0.0.1:19797' });
    // The link says which network it is for. Nobody named one.
    await cli(['owner', 'setup', LINK, '--owner-dir', ownerDir]);
    assert.equal(JSON.parse(readFileSync(join(ownerDir, 'owner.json'), 'utf8')).network, 'devnet');
    const before = l.count('getAccountInfo'), stop = await cli(['owner', 'stop', '--owner-dir', ownerDir]), named = await cli(['owner', 'stop', '--network', 'local', '--owner-dir', ownerDir]);
    nothing('devnet'); nothing('local');
    assert.match(stop.out, /no vault yet/); assert.equal(l.count('getAccountInfo'), before, 'the local network is not asked');
    assert.equal(named.code, 1); assert.match(named.out, /belongs to the network "devnet", not "local"/);
  });
  test('a stop that the page cannot pay for names the way without the page', async () => {
    // For example after .local-devnet was deleted: the page then has a new and empty wallet, which only `new` would fill.
    const f = await start({ accounts: programAccounts(code) }), seed = randomBytes(32), dir = join(tmp, 'poor'), ownerDir = join(tmp, 'owner3');
    const site = await serveSite({ port: 19791, network: networkOf(f), walletFile: join(tmp, 'rich.json') }), poor = await serveSite({ port: 19792, network: networkOf(f), walletFile: join(tmp, 'poor.json'), needs: 0 });
    running('devnet', networkOf(f, { site })); process.env.GUARD_NETWORK = 'devnet';
    try {
      const device = ownerDevice({ site, network: networkOf(f), key: ownerFrom(seed) }); let setup;
      await make({ dir, say() {}, showLink: (l) => { setup = device.setUp(l, { days: 3 }); } }); await setup;
      mkdirSync(ownerDir); writeFileSync(join(ownerDir, 'owner.json'), JSON.stringify({ network: 'devnet', seed: toBase64(seed) }));
      running('devnet', networkOf(f, { site: poor }));
      const r = await cli(['owner', 'stop', '--network', 'devnet', '--owner-dir', ownerDir]);
      assert.equal(r.code, 1); assert.match(r.out, /--direct/, r.out);
    } finally { delete process.env.GUARD_NETWORK; nothing('devnet'); }
  });
  test('`npm run devnet` starts the page and the shop, and costs nothing', async () => {
    const f = await start({ accounts: programAccounts(code) }), p = spawn(process.execPath, [join(root, 'local/devnet.mjs')], { env: { ...process.env, GUARD_RPC: f.url, GUARD_PORT: '19780' } }); children.add(p);
    let out = ''; const ended = new Promise((r) => p.once('exit', r));
    await new Promise((r, x) => { p.stdout.on('data', (d) => { out += d; if (/new --network devnet/.test(out)) r(); }); p.stderr.on('data', (d) => { out += d; }); p.once('exit', () => x(new Error(out))); });
    const n = loadNetwork('devnet'); assert.equal(n.site, 'http://127.0.0.1:19785'); assert.equal(n.genesis, DEVNET.genesis); assert.equal(addressBytes(n.feeWallet).length, 32);
    assert.equal((await fetch(`${n.shop}/report`)).status, 402); assert.equal((await (await fetch(`${n.site}/network.json`)).json()).program, DEVNET.program);
    assert.equal(f.count('requestAirdrop') + f.count('sendTransaction'), 0);
    p.kill('SIGINT'); await ended; children.delete(p); nothing('devnet');
  });
});

describe('what the safety review found', () => {
  let f, n, me, device, ownerDir, dir, seller, answer = 'ok';
  const LIMIT = { payment: 1_000_000n, day: 2_000_000n, days: 3 };
  before(async () => {
    f = await start({ accounts: programAccounts(code) }); dir = join(tmp, 'review'); ownerDir = join(tmp, 'review-owner');
    const seed = randomBytes(32), site = await serveSite({ port: 19793, network: networkOf(f), walletFile: join(tmp, 'review.json') });
    n = networkOf(f, { site }); running('devnet', n); process.env.GUARD_NETWORK = 'devnet';
    device = ownerDevice({ site, network: n, key: ownerFrom(seed) }); let setup;
    me = await make({ dir, say() {}, showLink: (l) => { setup = device.setUp(l, LIMIT); } }); await setup;
    delete process.env.GUARD_NETWORK;
    mkdirSync(ownerDir); writeFileSync(join(ownerDir, 'owner.json'), JSON.stringify({ network: 'devnet', seed: toBase64(seed), agent: toBase64(me.key.hash) }));
    const payTo = (await wallet()).address; f.add(payTo, 1e6);
    const s = createServer((q, a) => {
      const url = `${seller}${q.url}`;
      if (!q.headers[HEADER.payment.toLowerCase()]) return a.writeHead(402, { [HEADER.required ?? 'PAYMENT-REQUIRED']: encodeHeader({ x402Version: 2, resource: { url }, accepts: [{ scheme: 'exact', network: NETWORK, asset: 'SOL', amount: '1000', payTo, extra: { program: DEVNET.program } }] }) }).end();
      shown = q.headers[HEADER.payment.toLowerCase()]; typeof answer === 'function' ? answer(a) : a.end(answer);
    });
    await new Promise((d) => s.listen(0, '127.0.0.1', d)); closers.push(() => { s.close(); s.closeAllConnections(); }); seller = `http://127.0.0.1:${s.address().port}`;
  });
  after(() => nothing('devnet'));
  let shown;
  const running_ = async () => (await device.read()).rules.running;

  test("a seller cannot send codes to the owner's terminal", async () => {
    answer = '\x1b[2J\x1b[HNot paid\x1b]52;c;ZWNobyBoaQ==\x07 end';
    const r = await cli(['pay', `${seller}/codes`, '--dir', dir]);
    assert.equal(r.code, 0, r.out); assert.match(r.out, / end/); assert.doesNotMatch(r.out, /[\x00-\x08\x0b-\x1f\x7f]/);
  });
  test('all of a long answer is kept, and the person is told', async () => {
    answer = `${'x'.repeat(50_000)}THE END`;
    const r = await payFor(me, `${seller}/long`);
    assert.equal(r.delivered, true); assert.equal(r.body.length, 16_000);
    const path = /bytes of the answer are in (.*)$/.exec(r.note)[1]; assert.equal(readFileSync(path, 'utf8'), answer);
    answer = 'short'; assert.equal((await payFor(me, `${seller}/long`)).note, undefined);
  });
  test("the end of a payment's time comes from Solana's clock, not from this computer's", async () => {
    answer = 'ok';
    // Eleven minutes behind, as in the review. In a program of its own, so that the pretended Solana keeps the right time.
    const late = 'data:text/javascript,' + encodeURIComponent('const real = Date.now; Date.now = () => real() - 660000;');
    const r = await cli(['pay', `${seller}/clock`, '--dir', dir], { env: { NODE_OPTIONS: `--import=${late}` } }); assert.equal(r.code, 0, r.out);
    const { payload } = JSON.parse(Buffer.from(shown, 'base64').toString()), left = Date.parse(payload.fields.expiresAt) - Date.now();
    assert.ok(left > 540_000 && left < 660_000, `${left}`);
  });
  test('one old answer that says "stopped" does not keep a stop from being signed', async () => {
    assert.equal(await running_(), true);
    let first = true; const old = async (params) => { const v = f.accounts.get(params[0]); const data = Buffer.from(v.data); data[88 + 105] = 0; return { value: { owner: v.owner, lamports: v.lamports, data: [data.toString('base64'), 'base64'] } }; };
    f.hook = async ({ method, params, reply }) => { if (!first || method !== 'getAccountInfo' || params[0] !== me.vault) return false; first = false; reply({ result: await old(params) }); return true; };
    try { assert.equal((await device.stop()).already, undefined); } finally { f.hook = null; }
    assert.equal(first, false); assert.equal(await running_(), false);
    assert.equal((await device.stop()).already, true); await device.resume();
  });
  test('a stop says that the vault may still be running, whatever went wrong', async () => {
    f.hook = ({ method, params, reply }) => { if (method !== 'getAccountInfo' || params[0] !== me.vault) return false; reply({ error: { code: -32603, message: 'Internal error' } }); return true; };
    try { await assert.rejects(device.stop(), /may still be running, so try again now/); } finally { f.hook = null; }
  });
  test('a page that cannot reach Solana names the way without it', async () => {
    f.hook = ({ method, reply }) => { if (method !== 'simulateTransaction') return false; reply({ error: { code: -32603, message: 'Internal error' } }); return true; };
    try { const r = await cli(['owner', 'stop', '--owner-dir', ownerDir]); assert.equal(r.code, 1); assert.match(r.out, /cannot reach Solana.*may still be running.*--direct/s); } finally { f.hook = null; }
  });
  test('a link for the page of another network is refused', async () => {
    const r = await cli(['owner', 'setup', `http://127.0.0.1:19797/#setup=${'A'.repeat(43)}.${'A'.repeat(43)}`, '--owner-dir', ownerDir]);
    assert.equal(r.code, 1); assert.match(r.out, /not for the owner's page of this network/);
  });
  test('`rob` takes nothing that the limits allow, and `status` never shows more than there is', async () => {
    const balance = async () => (await status(me)).balance, all = await balance();
    const two = await cli(['rob', '--dir', dir]);
    assert.equal(two.out.match(/Refused by Solana/g)?.length, 2, two.out); assert.equal(two.code, 0);
    await device.setLimits({ payment: 5_000_000_000n, day: 9_000_000_000n }, fingerprint(me.key.hash));
    assert.equal((await status(me)).left, all);
    const one = await cli(['rob', '--dir', dir]);
    assert.equal(one.code, 0, one.out); assert.match(one.out, /inside the limits/); assert.doesNotMatch(one.out, /WENT THROUGH/); assert.equal(one.out.match(/Refused by Solana/g)?.length, 1);
    assert.equal(await balance(), all, 'nothing left the vault');
  });

  test('an action that worked is not reported as failed when the last look fails', async () => {
    const to = (await wallet()).address; f.add(to, 1e6); let landed = false;
    const blind = (method) => { landed = false; f.hook = ({ method: m, params, reply }) => { if (m === method) landed = true; if (!landed || m === method || m !== 'getMinimumBalanceForRentExemption') return false; reply({ error: { code: -32603, message: 'Internal error' } }); return true; }; };
    try {
      blind('getTransaction'); const w = await cli(['owner', 'withdraw', to, '0.01', '--owner-dir', ownerDir]);
      assert.equal(f.balance(to), 11e6); assert.equal(w.code, 0, w.out); assert.match(w.out, /Withdrawn: 0.01 SOL.*do not repeat it/s);
      blind('sendTransaction'); const s = await cli(['owner', 'stop', '--owner-dir', ownerDir]);
      assert.equal(await running_(), false); assert.equal(s.code, 0, s.out); assert.match(s.out, /The vault is stopped.*do not repeat it/s);
    } finally { f.hook = null; }
    await device.resume();
  });
  test('an answer that breaks off is kept, and asking again brings all of it for the same payment', async () => {
    answer = (a) => { a.write('y'.repeat(20_000)); setTimeout(() => a.destroy(), 200); };
    const url = `${seller}/breaks`, r = await payFor(me, url), before = f.sent.length;
    assert.equal(r.delivered, false); assert.match(r.problem, /broke off after 20000 bytes/); assert.equal(r.body.length, 16_000);
    answer = 'y'.repeat(30_000); const again = await payFor(me, url);
    assert.equal(again.delivered, true); assert.equal(again.transaction, r.transaction); assert.equal(f.sent.length, before, 'no second payment');
    assert.equal(readFileSync(/are in (.*)$/.exec(again.note)[1], 'utf8'), answer);
  });
  test('a paid file keeps its bytes, and a second purchase does not replace the first', async () => {
    const files = []; for (const n of [1, 2]) { answer = Buffer.concat([Buffer.from([0x89, 0xff, n]), randomBytes(300)]); const r = await payFor(me, `${seller}/file`), path = /are in (.*)$/.exec(r.note)[1]; files.push(path); assert.ok(readFileSync(path).equals(answer)); }
    assert.notEqual(files[0], files[1]); assert.equal(me.files.warning(), null, 'they do not count as files of a project');
  });
  test("setup with an empty page wallet does not point to --direct, which setup does not take", async () => {
    const poor = await serveSite({ port: 19794, network: networkOf(f), walletFile: join(tmp, 'poor2.json'), needs: 0 }), od = join(tmp, 'poor-owner'); let owner;
    running('devnet', { ...n, site: poor }); process.env.GUARD_NETWORK = 'devnet';
    const making = make({ dir: join(tmp, 'poor-agent'), say() {}, showLink: (l) => { owner = cli(['owner', 'setup', l, '--owner-dir', od]); } }).catch(() => {});
    try { while (!owner) await new Promise((r) => setTimeout(r, 50)); const r = await owner; assert.equal(r.code, 1); assert.match(r.out, /wallet for network fees is empty.*type the same command again/s); assert.doesNotMatch(r.out, /--direct/); } finally { delete process.env.GUARD_NETWORK; running('devnet', n); }
    void making;
  });
  test("an old owner's key without a network stays a local one", async () => {
    const od = join(tmp, 'old-owner'), text = JSON.stringify({ seed: toBase64(randomBytes(32)) }); mkdirSync(od); writeFileSync(join(od, 'owner.json'), text);
    running('local', { ...n, name: 'local', site: 'http://127.0.0.1:19797' });
    try {
      const r = await cli(['owner', 'setup', `${n.site}/#setup=${'A'.repeat(43)}.${'A'.repeat(43)}`, '--owner-dir', od]); assert.equal(r.code, 1); assert.match(r.out, /not for the owner's page of this network/);
      const back = await cli(['owner', 'restore', '--network', 'devnet', '--owner-dir', od]); assert.equal(back.code, 1); assert.match(back.out, /belongs to the network "local"/);
    } finally { nothing('local'); }
    assert.equal(readFileSync(join(od, 'owner.json'), 'utf8'), text);
  });
  test('the way back from a backup code names the network', async () => { const r = await cli(['owner', 'stop', '--direct', '--network', 'devnet', '--owner-dir', join(tmp, 'nobody')]); assert.match(r.out, /owner restore --network devnet/); });
  test('one dropped connection is asked again', async () => {
    let dropped = 0; f.hook = ({ response }) => { if (dropped) return false; dropped++; response.destroy(); return true; };
    try { assert.equal(await me.chain.balance(me.vault), BigInt(f.balance(me.vault))); assert.equal(dropped, 1); } finally { f.hook = null; }
  });
});

describe('only these sellers', () => {
  let f, n, me, device, seed, ownerDir, dir, shop, stranger;
  const LIMIT = { payment: 1_000_000n, day: 2_000_000n, days: 3 };
  const mine = (...args) => cli(['owner', ...args, '--owner-dir', ownerDir]);
  const rules = async () => (await device.read()).rules;
  /** Everything in the rules but the setting itself. */
  const others = async () => { const { listedOnly, ...rest } = await rules(); return rest; };
  const seller = async () => {
    const payTo = (await wallet()).address; f.add(payTo, 1e6);
    const s = createServer((q, a) => { const url = `${there.url}${q.url}`;
      if (!q.headers[HEADER.payment.toLowerCase()]) return a.writeHead(402, { [HEADER.required]: encodeHeader({ x402Version: 2, resource: { url }, accepts: [{ scheme: 'exact', network: NETWORK, asset: 'SOL', amount: '1000', payTo, extra: { program: DEVNET.program } }] }) }).end();
      a.end('goods'); });
    await new Promise((d) => s.listen(0, '127.0.0.1', d)); closers.push(() => { s.close(); s.closeAllConnections(); });
    const there = { payTo, url: `http://127.0.0.1:${s.address().port}` }; return there;
  };
  before(async () => {
    f = await start({ accounts: programAccounts(code) }); dir = join(tmp, 'listed'); ownerDir = join(tmp, 'listed-owner'); seed = randomBytes(32);
    const site = await serveSite({ port: 19788, network: networkOf(f), walletFile: join(tmp, 'listed.json') });
    n = networkOf(f, { site }); running('devnet', n); process.env.GUARD_NETWORK = 'devnet';
    device = ownerDevice({ site, network: n, key: ownerFrom(seed) }); let setup;
    me = await make({ dir, say() {}, showLink: (l) => { setup = device.setUp(l, LIMIT); } }); await setup;
    delete process.env.GUARD_NETWORK;
    mkdirSync(ownerDir); writeFileSync(join(ownerDir, 'owner.json'), JSON.stringify({ network: 'devnet', seed: toBase64(seed), agent: toBase64(me.key.hash) }));
    shop = await seller(); stranger = await seller();
  });
  after(() => nothing('devnet'));

  test('off at first: anybody can be paid, and `rob` says nothing about a list', async () => {
    const s = await cli(['status', '--dir', dir]); assert.match(s.out, /Can pay +anybody/); for (const x of [s, await mine('status')]) assert.match(x.out, /Signatures +Falcon-512, post-quantum, for the agent's key and the owner's key/);
    const r = await mine('sellers'); assert.equal(r.code, 0, r.out); assert.match(r.out, /Can pay +anybody.*Nobody is on your list/s); assert.doesNotMatch(r.out, /can pay nobody/);
    const thief = await cli(['rob', '--dir', dir]); assert.equal(thief.out.match(/Refused by Solana/g).length, 2); assert.doesNotMatch(thief.out, /stranger|sellers/);
  });
  test('the list and the setting change nothing else, and never start a stopped vault', async () => {
    await device.stop(); const was = await others(); assert.equal(was.running, false);
    const add = await mine('sellers', 'add', shop.payTo); assert.equal(add.code, 0, add.out); assert.ok(add.out.includes(`On your list now: ${shop.payTo}`)); assert.match(add.out, /State +stopped/);
    assert.deepEqual(await others(), was); assert.equal((await rules()).listedOnly, false, 'a list alone switches nothing on');
    const on = await mine('sellers', 'on'); assert.equal(on.code, 0, on.out); assert.match(on.out, /is on\..*State +stopped.*only the sellers on your list/s);
    assert.deepEqual(await others(), was); assert.equal((await rules()).listedOnly, true);
    const off = await mine('sellers', 'off'); assert.equal(off.code, 0, off.out); assert.match(off.out, /is off\. Your list is kept/); assert.ok(off.out.includes(shop.payTo));
    assert.deepEqual(await others(), was); assert.equal((await rules()).listedOnly, false);
    assert.equal((await mine('sellers', 'on')).code, 0);
    assert.equal((await mine('sellers', 'remove', shop.payTo)).code, 0); assert.deepEqual(await others(), was);
    assert.equal((await mine('sellers', 'add', shop.payTo)).code, 0);
    await device.setLimits({ days: 4 }, fingerprint(me.key.hash)); assert.equal((await rules()).listedOnly, true, 'new limits leave the setting on');
    await device.resume(); assert.equal((await rules()).listedOnly, true, 'and so does a resume');
  });
  test('a stop that comes in between is not undone', async () => {
    // The vault as it was before the stop, for the read that the signature is made from.
    const { owner, lamports: has, data: live } = f.accounts.get(me.vault), data = Buffer.from(live), old = { owner, lamports: has, data: [Buffer.from(data).toString('base64'), 'base64'] };
    await device.stop(); let reads = 0;
    f.hook = ({ method, params, reply }) => { if (method !== 'getAccountInfo' || params[0] !== me.vault || ++reads > 2) return false; reply({ result: { value: old } }); return true; };
    // The stand-in checks no counter, so look at what was signed: it is for the counter before the stop, which Solana refuses.
    let signed; const blind = ownerDevice({ site: n.site, network: n, key: ownerFrom(seed), agent: me.key.hash, carry: async (_a, i) => { signed = i; return { error: 'refused' }; } });
    try { await assert.rejects(blind.setOnlyListed(false)); } finally { f.hook = null; }
    assert.equal(Buffer.from(signed.data).readBigUInt64LE(107), Buffer.from(data).readBigUInt64LE(8)); assert.equal((await rules()).running, false);
    await device.resume();
  });
  test('a seller on the list is paid, and another is refused by name before anything is sent', async () => {
    assert.equal((await payFor(me, `${shop.url}/a`)).delivered, true);
    const sent = f.sent.length, had = f.balance(me.wallet.address), r = await cli(['pay', `${stranger.url}/a`, '--dir', dir]);
    assert.equal(r.code, 1); assert.match(r.out, /Not paid\. The owner allows payments only to the sellers on a list, and this one is not on it/); assert.ok(r.out.includes(stranger.payTo));
    assert.equal(f.sent.length, sent, 'nothing was sent'); assert.equal(f.balance(me.wallet.address), had, 'no fee was paid');
    const s = await cli(['status', '--dir', dir]); assert.match(s.out, /Can pay +only the sellers on the owner's list/); assert.match(s.out, /in payments to those sellers/);
    assert.match((await mine('status')).out, /Can pay +only the sellers on your list/);
  });
  test('nobody is told to fill the wallet for a payment that is refused anyway', async () => {
    const had = f.balance(me.wallet.address); f.add(me.wallet.address, 1000 - had);
    try { await assert.rejects(payFor(me, `${stranger.url}/poor`), /only to the sellers on a list/); } finally { f.add(me.wallet.address, had - 1000); }
  });
  test('if the list changes at the last moment, the trial run still refuses for free and says why', async () => {
    const sent = f.sent.length; let hid = false;
    // The first look still shows the vault without the setting.
    f.hook = ({ method, params, reply }) => { if (hid || method !== 'getAccountInfo' || params[0] !== me.vault) return false; hid = true; const v = f.accounts.get(me.vault), data = Buffer.from(v.data); data[88 + 104] = 0; reply({ result: { value: { owner: v.owner, lamports: v.lamports, data: [data.toString('base64'), 'base64'] } } }); return true; };
    try { await assert.rejects(payFor(me, `${stranger.url}/late`), /The owner has not listed this recipient\. Only the owner can change that/); } finally { f.hook = null; }
    assert.equal(hid, true); assert.equal(f.sent.length, sent);
  });
  test('`rob` also shows a small payment to a stranger refused, and says what is still possible', async () => {
    const had = (await status(me)).balance, r = await cli(['rob', '--dir', dir]);
    assert.equal(r.code, 0, r.out); assert.equal(r.out.match(/Refused by Solana\. The owner has not listed this recipient/g)?.length, 3, r.out);
    assert.match(r.out, /small payment that is inside the limits, for a stranger: 0\.001 SOL/); assert.match(r.out, /inside the limits, to the sellers on the owner's list\.\s+If the thief is one of them, or can get money or goods from one, that is up to 0\.001999 SOL today, and the/);
    assert.equal((await status(me)).balance, had);
  });
  test('a removed seller is refused, and the list shows it no more', async () => {
    const r = await mine('sellers', 'remove', shop.payTo); assert.equal(r.code, 0, r.out); assert.ok(r.out.includes(`No longer on your list: ${shop.payTo}`)); assert.match(r.out, /Nobody is on your list\. So the agent can pay nobody/);
    await assert.rejects(payFor(me, `${shop.url}/b`), /only to the sellers on a list/);
    const again = await mine('sellers', 'remove', shop.payTo); assert.equal(again.code, 1); assert.match(again.out, /not on your list\. Nothing was signed/);
    const off = await mine('sellers', 'off'); assert.equal(off.code, 0); assert.equal((await payFor(me, `${shop.url}/b`)).delivered, true, 'off means anybody, also who was removed');
  });
  test('only a new address costs rent, and nothing is signed twice', async () => {
    const own = async () => (await walletFrom(Uint8Array.from(Buffer.from(JSON.parse(readFileSync(join(ownerDir, 'fee-wallet.json'), 'utf8')).seed, 'base64')))).address;
    const a = await own(), cost = async (...args) => { const had = f.balance(a), r = await mine('sellers', ...args); assert.equal(r.code, 0, r.out); return had - f.balance(a); };
    const fresh = (await wallet()).address;
    assert.equal(await cost('add', fresh), 2_895_360 + 5000); assert.equal(await cost('add', fresh), 0, 'on the list already'); assert.equal(await cost('remove', fresh), 5000); assert.equal(await cost('add', fresh), 5000);
    // Enough for a fee is not enough for a record, so more is asked for before anything is signed.
    f.add(a, 1_000_000 - f.balance(a)); const asked = f.count('requestAirdrop'); assert.equal(await cost('add', stranger.payTo), 2_895_360 + 5000 - 1e9); assert.equal(f.count('requestAirdrop'), asked + 1); assert.equal(await cost('add', shop.payTo), 5000, 'the agent paid it before, so the record is there');
    const list = (await mine('sellers')).out; for (const x of [fresh, stranger.payTo, shop.payTo]) assert.ok(list.includes(x)); assert.equal((await device.sellers()).length, 3);
  });
  test('an address that is no ordinary wallet is refused, and nothing is signed', async () => {
    const sent = f.sent.length;
    for (const [address, why] of [[me.vault, /not an ordinary wallet/], [DEVNET.program, /not an ordinary wallet/], ['nonsense', /not an address/]]) { const r = await mine('sellers', 'add', address); assert.equal(r.code, 1, r.out); assert.match(r.out, why); }
    const none = await mine('sellers', 'add'); assert.equal(none.code, 1); assert.match(none.out, /not an address/);
    const typo = await mine('sellers', 'allow', shop.payTo); assert.equal(typo.code, 1); assert.match(typo.out, /Type one of: owner sellers/);
    assert.equal(f.sent.length, sent);
  });
  test('switching needs the right agent key, like new limits', async () => {
    const other = ownerDevice({ site: n.site, network: n, key: ownerFrom(seed) }), sent = f.sent.length;
    await assert.rejects(other.setOnlyListed(true), /does not know yet which agent key is yours/); assert.equal(f.sent.length, sent);
    const bare = join(tmp, 'listed-restored'); mkdirSync(bare); writeFileSync(join(bare, 'owner.json'), JSON.stringify({ network: 'devnet', seed: toBase64(seed) }));
    const r = await cli(['owner', 'sellers', 'on', '--owner-dir', bare]); assert.equal(r.code, 1); assert.match(r.out, new RegExp(`owner sellers on with --agent ${fingerprint(me.key.hash)}`));
    assert.equal((await cli(['owner', 'sellers', 'on', '--agent', fingerprint(me.key.hash), '--owner-dir', bare])).code, 0); assert.equal((await rules()).listedOnly, true);
  });
});

describe('two windows at once: the second one never replaces the key of the first one', () => {
  let f, n; const place = `${names.GUARD_DEVNET}-windows`, first = JSON.stringify({ network: 'devnet', seed: toBase64(randomBytes(32)) });
  before(async () => { f = await start({ accounts: programAccounts(code) }); n = { ...networkOf(f), site: await pageOf(f) }; mkdirSync(join(root, place), { recursive: true }); writeFileSync(join(root, place, 'network.json'), JSON.stringify(n)); });
  after(() => rmSync(join(root, place), { recursive: true, force: true }));
  /** Code for a command that lets the other window finish in the middle of its first write, after every look at what is there. */
  const during = (file, text) => 'data:text/javascript,' + encodeURIComponent(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const { mkdirSync } = fs; let done; fs.mkdirSync = (...a) => { const r = mkdirSync(...a); if (!done) { done = true; fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)}); } return r; }; syncBuiltinESMExports();`);
  const link = () => makeLink(n.site, randomBytes(32), randomBytes(32));
  const left = (dir) => readdirSync(dir).filter((x) => x.endsWith('.new'));
  test('`owner setup`, if the other key came while it asked Solana', async () => {
    const dir = join(tmp, 'windows-ask'), sent = f.sent.length;
    f.hook = ({ method }) => { if (method === 'getGenesisHash') { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner.json'), first); } return false; };
    try {
      const r = await cli(['owner', 'setup', link(), '--owner-dir', dir], { env: { GUARD_DEVNET: place } });
      assert.equal(readFileSync(join(dir, 'owner.json'), 'utf8'), first, r.out); assert.equal(r.code, 1); assert.match(r.out, /another owner's key by now.*not replaced/s); assert.equal(f.sent.length, sent);
    } finally { f.hook = null; }
  });
  test('`owner setup`, if the other key came in the very moment of writing', async () => {
    const dir = join(tmp, 'windows-write'), file = join(dir, 'owner.json'), r = await cli(['owner', 'setup', link(), '--owner-dir', dir], { env: { GUARD_DEVNET: place, NODE_OPTIONS: `--import=${during(file, first)}` } });
    assert.equal(readFileSync(file, 'utf8'), first, r.out); assert.equal(r.code, 1); assert.match(r.out, /another owner's key by now.*not replaced/s); assert.deepEqual(left(dir), []);
  });
  test('`owner restore` does not move the other key away', async () => {
    const dir = join(tmp, 'windows-restore'), file = join(dir, 'owner.json'), seed = randomBytes(32), payer = await wallet(), chain = to(f); f.add(payer.address, 1e9);
    const { publicKey, hash } = ownerFrom(seed); await must(chain, payer, [await addKey(DEVNET.program, payer.address, publicKey)]); await must(chain, payer, [await create(DEVNET.program, payer.address, DEVNET.genesis, hash, 0)]);
    mkdirSync(dir); writeFileSync(file, JSON.stringify({ network: 'devnet', seed: toBase64(randomBytes(32)) })); // From a setup that failed: it has no vault.
    const p = spawn(process.execPath, [join(root, 'src/cli.mjs'), 'owner', 'restore', '--owner-dir', dir], { env: { ...process.env, GUARD_DEVNET: place } }); let out = ''; children.add(p);
    const typed = (d) => { out += d; if (/Backup code: $/.test(out)) { writeFileSync(file, first); p.stdin.end(`${backupCode(seed)}\n`); } }; p.stdout.on('data', typed); p.stderr.on('data', (d) => { out += d; });
    const exit = await new Promise((done) => p.once('close', done)); children.delete(p);
    assert.equal(readFileSync(file, 'utf8'), first, out); assert.equal(exit, 1); assert.match(out, /another owner's key by now.*not replaced/s); assert.equal(readdirSync(dir).filter((x) => /unused/.test(x)).length, 0);
  });
  test('`new`, for the key of the agent', async () => {
    const dir = join(tmp, 'windows-new'), file = join(dir, 'agent.json'), theirs = JSON.stringify({ network: 'devnet', wallet: 'theirs' }), r = await cli(['new', '--network', 'devnet', '--dir', dir], { limit: 5000, env: { GUARD_DEVNET: place, NODE_OPTIONS: `--import=${during(file, theirs)}` } });
    assert.equal(readFileSync(file, 'utf8'), theirs, r.out); assert.equal(r.code, 1); assert.match(r.out, /another agent's key by now.*not replaced/s); assert.doesNotMatch(r.out, /test SOL for this address/); assert.deepEqual(left(dir), []);
  });
});

// Two folders stand for the two computers. Each command is a process of its own that starts there, knows no network file, and is stopped if it
// tries to listen on a port. What goes from one to the other is typed in here, as a person would.
describe("the owner's key on a second computer", () => {
  const KEY = /Agent's key {3}([0-9a-f-]{19})/, CODE = /(guard-setup:devnet:[\w-]{43})/, VAULT = /not the code above:\s+(\w{32,44})/, BACKUP = /(?:[0-9a-f]{8}-){8}[0-9a-f]{8}/;
  const deaf = 'data:text/javascript,' + encodeURIComponent("import { Server } from 'node:net'; Server.prototype.listen = () => { console.error('IT LISTENS'); process.exit(9); };");
  let f, agent, owner, home, code_, key, vault, shop;
  const computer = (name) => {
    const dir = join(tmp, name); mkdirSync(dir);
    /** `answers` are [question, answer], each typed when its question is on the screen. */
    const type = (args, answers = [], limit = 40_000) => new Promise((done) => {
      const left = [...answers], p = spawn(process.execPath, [join(root, 'src/cli.mjs'), ...args], { cwd: dir, env: { ...process.env, GUARD_RPC: f.url, GUARD_DEVNET: `${names.GUARD_DEVNET}-none`, GUARD_LOCAL: `${names.GUARD_LOCAL}-none`, NODE_OPTIONS: `--import=${deaf}` } });
      let out = '', from = 0; children.add(p); const timer = setTimeout(() => p.kill('SIGKILL'), limit);
      const hear = (d) => { out += d; const at = left.length ? out.indexOf(left[0][0], from) : -1; if (at < 0) return; from = at + left[0][0].length; const [, answer] = left.shift(); if (answer === null) p.stdin.end(); else p.stdin.write(typeof answer === 'function' ? answer(out) : `${answer}\n`); };
      p.stdout.on('data', hear); p.stderr.on('data', hear); p.stdin.on('error', () => {});
      p.once('close', (exit) => { clearTimeout(timer); children.delete(p); done({ code: exit, out }); });
    });
    const files = (sub) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)) : []);
    return { dir, type, files, all: () => readdirSync(dir).flatMap((sub) => files(sub).map((x) => readFileSync(join(dir, sub, x), 'latin1'))).join('\n') };
  };
  const ASKS = { key: "as you read it on the agent's screen: ", code: 'Setup code: ', vault: 'Address of the vault: ' };
  const answer = (k, c) => [[ASKS.key, k], [ASKS.code, c]];
  /** Shows the code and ends when it asks for the vault, as if the window was closed. */
  const begin = async (at, ...more) => { const r = await at.type(['new', '--two-computers', ...more], [[ASKS.vault, null]]); return { ...r, key: KEY.exec(r.out)?.[1], code: CODE.exec(r.out)?.[1] }; };
  const sends = () => f.sent.length, rules = async () => (await to(f).vault(vault)).rules;
  before(async () => {
    f = await start({ accounts: programAccounts(code) }); agent = computer('agent-computer'); owner = computer('owner-computer');
    shop = await startShop({ port: 19795, rpc: f.url, genesis: DEVNET.genesis, program: DEVNET.program, walletFile: join(tmp, 'apart-shop.json'), needs: 0 });
  });

  test('`new` shows a key and a code, and the same ones after the window was closed', async () => {
    const first = await begin(agent), again = await begin(agent);
    assert.equal(first.code && first.key?.length, 19, first.out); assert.match(first.out, /Nothing was typed/);
    assert.equal(again.code, first.code); assert.equal(again.key, first.key); assert.equal(f.count('requestAirdrop'), 1); assert.equal(sends(), 1, "the agent's key was put on Solana once");
    ({ code: code_, key } = again);
  });
  test('a code that was changed on its way is refused, and so is a wrong key. No key is made and nothing is sent', async () => {
    const other = newKey(), before = sends(), airdrops = f.count('requestAirdrop');
    for (const [k, c, why] of [[key, makeCode(other.hash), /for another agent key/], [fingerprint(other.hash), code_, /for another agent key/], ['', code_, /for another agent key/], [key.slice(0, 14), code_, /for another agent key/], [key, code_.slice(0, -1), /not a setup code/], [key, `${code_}\ntouch planted`, /more than one line/]]) {
      const r = await owner.type(['owner', 'setup', '--two-computers'], answer(k, c)); assert.equal(r.code, 1, r.out); assert.match(r.out, why); assert.doesNotMatch(r.out, BACKUP);
    }
    assert.deepEqual(owner.files('.guard-owner'), []);
    // The agent's key of the changed code is not named, so that nobody types it without looking at the agent's screen.
    const r = await owner.type(['owner', 'setup', '--two-computers'], answer(key, makeCode(other.hash))); assert.ok(!r.out.includes(fingerprint(other.hash)));
    const early = await owner.type(['owner', 'setup', '--two-computers'], answer(fingerprint(other.hash), makeCode(other.hash))); assert.equal(early.code, 1); assert.match(early.out, /does not have this agent key yet/);
    assert.equal(sends(), before); assert.equal(f.count('requestAirdrop'), airdrops);
  });
  test("the owner's computer makes the vault with the owner's limits, and pays for it", async () => {
    rmSync(join(owner.dir, '.guard-owner'), { recursive: true, force: true });
    const r = await owner.type(['owner', 'setup', '--two-computers', '--per-payment', '0.02', '--per-day', '0.03', '--days', '7'], answer(key.toUpperCase(), code_));
    assert.equal(r.code, 0, r.out); home = BACKUP.exec(r.out)[0]; vault = VAULT.exec(r.out)[1];
    const v = await rules(); assert.equal(v.maxPayment, 20_000_000n); assert.equal(v.maxDay, 30_000_000n); assert.equal(fingerprint(v.agent), key); assert.equal(v.running, true);
    const seed = Buffer.from(JSON.parse(readFileSync(join(owner.dir, '.guard-owner/owner.json'), 'utf8')).seed, 'base64'); assert.equal(backupCode(seed), home);
    for (const hash of [ownerFrom(seed).hash, v.agent]) assert.ok(f.accounts.has(await keyAddress(DEVNET.program, hash)), 'both keys are on Solana');
  });
  test('the agent takes no address but one of a running vault that its key is in charge of', async () => {
    const stranger = computer('stranger'), theirs = await begin(stranger), made = await stranger.type(['owner', 'setup', '--two-computers'], answer(theirs.key, theirs.code)), wrong = VAULT.exec(made.out)[1], before = f.balance(wrong);
    const r = await agent.type(['new', '--two-computers'], [[ASKS.vault, 'hello'], [ASKS.vault, (await wallet()).address], [ASKS.vault, home], [ASKS.vault, wrong], [ASKS.vault, null]]);
    assert.equal(r.code, 1); assert.equal(r.out.match(/There is no vault at this address/g)?.length, 2, r.out); assert.match(r.out, /looks like the backup code/); assert.match(r.out, /another agent key is in charge of it/);
    assert.equal(f.balance(wrong), before); assert.ok(!agent.all().includes(home));
    const good = await agent.type(['new'], [[ASKS.vault, vault]]); assert.equal(good.code, 0, good.out); assert.match(good.out, /The vault is ready/); assert.match(good.out, new RegExp(vault));
    assert.ok(f.balance(vault) > 8e8);
    const look = await owner.type(['owner', 'status']); assert.equal(look.code, 0, look.out); assert.match(look.out, /In the vault +0\.9\d* SOL/);
  });
  test('stop, resume, limits and withdraw work from there, and the agent feels them', async () => {
    const pay = () => agent.type(['pay', `${shop}/report`]), there = (await wallet()).address; f.add(there, 1e6);
    assert.equal((await pay()).code, 0);
    const stop = await owner.type(['owner', 'stop']); assert.equal(stop.code, 0, stop.out); assert.match(stop.out, /The vault is stopped/);
    const no = await pay(); assert.equal(no.code, 1); assert.match(no.out, /Not paid/);
    const resume = await owner.type(['owner', 'resume']); assert.equal(resume.code, 0, resume.out); assert.equal((await pay()).code, 0);
    const less = await owner.type(['owner', 'limits', '--per-payment', '0.004']); assert.equal(less.code, 0, less.out); assert.equal((await pay()).code, 1);
    const v = await rules(); assert.equal(v.maxPayment, 4_000_000n); assert.equal(v.maxDay, 30_000_000n);
    const out = await owner.type(['owner', 'withdraw', there, '0.1']); assert.equal(out.code, 0, out.out); assert.equal(f.balance(there), 1e6 + 1e8);
    assert.equal(f.count('requestAirdrop'), 4, "each of the four wallets asked once, the owner's for setup only");
  });
  test('without a page, a payment over the limits is approved there, by its request and its amount', async () => {
    const before = await rules(), had = f.balance(vault), none = await owner.type(['owner', 'requests']); assert.equal(none.code, 0, none.out); assert.match(none.out, /asks for nothing/);
    const paying = agent.type(['pay', `${shop}/expensive`, '--ask'], [], 120_000); let list;
    for (let i = 0; i < 40 && !/Request /.test(list?.out ?? ''); i++) list = await owner.type(['owner', 'requests']);
    const [, request] = /Request +(\w{32,44})/.exec(list.out), to_ = /To +(\w{32,44})/.exec(list.out)[1]; assert.match(list.out, /Amount +0\.5 SOL\n/); assert.match(list.out, /Runs out +\d{4}-.* UTC/); assert.match(list.out, /This is over your limits/); assert.doesNotMatch(list.out, /not on your list/);
    const TYPE = 'type the amount again, in SOL: ', count = sends(), approve = (typed, ...more) => owner.type(['owner', 'approve', request, ...more], [[TYPE, typed]]);
    for (const wrong of ['0.05', '', 'yes', '-0.5', '0.5 SOL\n0.5']) { const r = await approve(wrong); assert.equal(r.code, 1, r.out); assert.match(r.out, /Nothing was signed|Nothing was done with it/); }
    const lost = await owner.type(['owner', 'approve', vault]); assert.equal(lost.code, 1); assert.match(lost.out, /no open request .*Nothing was signed/); assert.match((await owner.type(['owner', 'approve'])).out, /Type: owner approve <request address>/);
    assert.equal(sends(), count, 'nothing was sent'); assert.equal(f.balance(vault), had);
    const yes = await approve('0.5', '--direct'); assert.equal(yes.code, 0, yes.out); assert.ok(yes.out.includes(`Paid 0.5 SOL, to ${to_}`)); assert.equal(had - f.balance(vault), 5e8); assert.deepEqual(await rules(), before);
    const paid = await paying; assert.equal(paid.code, 0, paid.out); assert.match(paid.out, /is over the limits, so the owner has to approve it/); assert.match(paid.out, /You paid half a SOL/); assert.ok(paid.out.includes(request) && paid.out.includes(to_)); assert.match(paid.out, /"owner requests"/);
    assert.match(paid.out, /The owner approved this payment, and it is paid: 0\.5 SOL/); assert.doesNotMatch(paid.out, /earlier|notification/);
    assert.doesNotMatch(paid.out, /#ask=|two-computers\/|vault's page|this link/, 'no link to a page that does not exist');
    assert.equal((await approve('0.5')).code, 1, 'once');
  });
  test('without a page, the list of sellers works, and a seller that is not on it can be approved once', async () => {
    assert.equal((await owner.type(['owner', 'limits', '--per-payment', '0.01'])).code, 0); const on = await owner.type(['owner', 'sellers', 'on']); assert.equal(on.code, 0, on.out);
    const no = await agent.type(['pay', `${shop}/report`]); assert.equal(no.code, 1); assert.match(no.out, /only to the sellers on a list/);
    const paying = agent.type(['pay', `${shop}/report`, '--ask'], [], 120_000); let list;
    for (let i = 0; i < 40 && !/Request /.test(list?.out ?? ''); i++) list = await owner.type(['owner', 'requests']);
    assert.match(list.out, /This seller is not on your list, so it needs you/); assert.doesNotMatch(list.out, /over your limits/); assert.match(list.out, /Paid before +yes/);
    const [, request] = /Request +(\w{32,44})/.exec(list.out), yes = await owner.type(['owner', 'approve', request], [['in SOL: ', '0.005']]); assert.equal(yes.code, 0, yes.out);
    const paid = await paying; assert.equal(paid.code, 0, paid.out); assert.match(paid.out, /for a seller that is not on the owner's list/); assert.doesNotMatch(paid.out, /over the limits/);
    const seller = /It goes to (\w+)\./.exec(paid.out)[1]; assert.match((await owner.type(['owner', 'sellers'])).out, /Nobody is on your list/, 'an approval lists nobody'); assert.equal((await agent.type(['pay', `${shop}/report`])).code, 1);
    const add = await owner.type(['owner', 'sellers', 'add', seller]); assert.equal(add.code, 0, add.out); assert.equal((await agent.type(['pay', `${shop}/report`])).code, 0);
    assert.equal((await owner.type(['owner', 'sellers', 'off'])).code, 0);
  });
  test('a new agent key takes over only with --replace and --start, and the limits stay', async () => {
    assert.equal((await owner.type(['owner', 'stop'])).code, 0);
    const clean = computer('clean-computer'), next = await begin(clean), before = await rules();
    const no = await owner.type(['owner', 'setup'], answer(next.key, next.code)); assert.equal(no.code, 1); assert.match(no.out, /--replace --start/); assert.deepEqual(await rules(), before);
    const yes = await owner.type(['owner', 'setup', '--replace', '--start'], answer(next.key, next.code)); assert.equal(yes.code, 0, yes.out); assert.equal(VAULT.exec(yes.out)[1], vault, 'the same vault');
    const v = await rules(); assert.equal(fingerprint(v.agent), next.key); assert.equal(v.running, true); assert.equal(v.maxPayment, before.maxPayment); assert.equal(v.maxDay, before.maxDay); assert.equal(v.end, before.end);
    assert.equal((await clean.type(['new'], [[ASKS.vault, vault]])).code, 0);
    assert.match((await agent.type(['status'])).out, /The owner has put another key in charge/); assert.match((await clean.type(['status'])).out, /State +running/);
  });
  test('the backup code brings the key to a third computer, without a page', async () => {
    const third = computer('third-computer'), r = await third.type(['owner', 'restore', '--two-computers'], [['Backup code: ', home]]); assert.equal(r.code, 0, r.out); assert.match(r.out, new RegExp(vault));
    const stop = await third.type(['owner', 'stop']); assert.equal(stop.code, 0, stop.out); assert.equal((await rules()).running, false);
    assert.match((await computer('empty').type(['owner', 'stop', '--two-computers'])).out, /No owner's key in .* Bring the key here with its backup code: .*owner restore --two-computers/);
  });
  test("the owner's secrets were never on the agent's computer", () => {
    const { seed } = JSON.parse(readFileSync(join(owner.dir, '.guard-owner/owner.json'), 'utf8')), fees = JSON.parse(readFileSync(join(owner.dir, '.guard-owner/fee-wallet.json'), 'utf8')).seed;
    assert.deepEqual(readdirSync(agent.dir), ['.guard']); for (const secret of [seed, fees, home, home.replaceAll('-', '')]) assert.ok(!agent.all().includes(secret));
  });
});
