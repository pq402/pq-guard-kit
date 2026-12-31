// The way to Devnet, without Devnet: a small JSON-RPC server on this computer stands in for it. Needs no network and no `npm run local`.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { decode, fakeDevnet, LOADER, programAccounts, PROGRAM_DATA, sha } from './fake-devnet.mjs';
import { FOR_FEES, getTestSol, loadNetwork, make, open, payFor, status } from '../src/agent.mjs';
import { checkProgram, connect, DEVNET, fingerprint, toBase64, transfer, walletFrom } from '../src/net.mjs';
import { ownerDevice, ownerFrom } from '../src/owner.mjs';
import { addressBytes, SYSTEM } from '../src/vendor/guard.mjs';
import { encodeHeader, HEADER, NETWORK } from '../src/x402.mjs';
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
