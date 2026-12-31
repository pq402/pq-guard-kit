// The page on a real address, without the internet: a stand-in for the host, one for its store and one for Devnet, all on this computer.
// The stand-in for Devnet does not check Falcon signatures. Where a wrong one matters, the test gives the answer that the program gives.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { fakeDevnet, programAccounts } from './fake-devnet.mjs';
import { fakeHost, fakeStore } from './hosted-host.mjs';
import { loadNetwork, make, open } from '../src/agent.mjs';
import { mailbox, readLink, siteFrom } from '../src/link.mjs';
import { DEVNET, toBase64, walletFrom } from '../src/net.mjs';
import { backupCode, ownerDevice, ownerFrom } from '../src/owner.mjs';
import { owner as signs } from '../src/vendor/guard.mjs';
import { differences } from '../site/build.mjs';
import { createService, household, LIMITS } from '../site/service.mjs';
import { memoryStore, redisStore } from '../site/stores.mjs';

const root = join(import.meta.dirname, '..'), tmp = mkdtempSync(join(tmpdir(), 'guard-hosted-'));
const code = gunzipSync(readFileSync(join(import.meta.dirname, 'fixtures/devnet-program.gz')));
for (const name of ['GUARD_NETWORK', 'GUARD_DIR', 'GUARD_RPC', 'GUARD_LOCAL', 'GUARD_DEVNET']) delete process.env[name];
// A folder that is not there: nothing may depend on `npm run devnet`.
process.env.GUARD_DEVNET = `.local-test-none${process.pid}`; process.env.GUARD_LOCAL = `.local-test-none${process.pid}`;
const feeSeed = randomBytes(32), feeWallet = await walletFrom(feeSeed);
process.env.FEE_WALLET = JSON.stringify([...feeSeed]); process.env.KV_REST_API_URL = 'https://store.test'; process.env.KV_REST_API_TOKEN = 'store-token';
const cli = (args, input = '') => new Promise((done) => {
  const p = execFile(process.execPath, [join(root, 'src/cli.mjs'), ...args], { env: process.env, timeout: 15_000, killSignal: 'SIGKILL' }, (e, o, x) => done({ code: e ? e.code : 0, out: o + x }));
  p.stdin.end(input);
});

let chain, store, host, me, device, agentDir, link;
const seed = randomBytes(32), asked = [];
before(async () => {
  chain = await fakeDevnet({ accounts: programAccounts(code) }); process.env.GUARD_RPC = chain.url;
  store = fakeStore(); host = await fakeHost({ dir: join(tmp, 'site'), port: 19831, rpc: chain.url, feeWallet: feeWallet.address });
});
after(() => { host?.close(); store?.close(); chain?.close(); rmSync(tmp, { recursive: true, force: true }); });

describe('from the agent to the owner over the hosted page', () => {
  test('a vault is made by naming the page, with nothing else running on this computer', async () => {
    agentDir = join(tmp, 'agent'); let setup;
    const network = await (await fetch(`${host.site}/network.json`)).json(), said = [];
    device = ownerDevice({ site: host.site, network, key: ownerFrom(seed) });
    me = await make({ dir: agentDir, site: `${host.site}/`, say: (t) => said.push(t), showLink: (l) => { link = l; setup = device.setUp(l, { payment: 1_000_000n, day: 2_000_000n, days: 3 }); } });
    await setup;
    assert.ok(link.startsWith(`${host.site}/#setup=`)); assert.equal((await device.read()).rules.running, true);
    assert.equal(chain.balance(feeWallet.address), 10_000_000 - 5000, "`make` filled the page's wallet, and one signature was paid from it");
    assert.ok(host.turn > 3, 'more than one copy of the function was used'); assert.match(said.join('\n'), /has to show the address http/);
  });
  test('the folder remembers the page, and refuses another one', async () => {
    assert.equal((await open(agentDir)).network.site, host.site);
    const r = await cli(['status', '--dir', agentDir]); assert.equal(r.code, 0, r.out); assert.match(r.out, /running/);
    await assert.rejects(make({ dir: agentDir, site: 'https://other.example.com', say() {}, showLink() {} }), /was started with http.*another folder/);
  });
  test("neither the link's secret nor the hash in it ever reaches the host or the store", () => {
    const { secret, agentHash } = readLink(link), all = JSON.stringify(host.seen) + JSON.stringify([...store.kept]);
    for (const bytes of [secret, agentHash]) for (const as of ['hex', 'base64', 'base64url']) assert.ok(!all.includes(Buffer.from(bytes).toString(as).replace(/=+$/, '')), as);
    assert.ok(!all.includes('setup='));
    assert.ok(!JSON.stringify([...store.kept]).includes('203.0.113.7'), "the visitor's address is not kept as it is");
  });
  test('everything in the store has an end, and the message one of 15 minutes', () => {
    const letters = [...store.kept].filter(([k]) => k.includes('/mail/')); assert.equal(letters.length, 1);
    assert.ok(letters[0][1].end - Date.now() <= 900_000); for (const [k, x] of store.kept) assert.ok(x.end !== null && x.end - Date.now() <= 86_400_000, k);
  });
  test('the owner stops and resumes over the page', async () => {
    await device.stop(); assert.equal((await device.read()).rules.running, false); await device.resume(); assert.equal((await device.read()).rules.running, true);
  });
  test('with the page down: the owner restores the key elsewhere and stops the vault with --direct', async () => {
    host.down = true; const dir = join(tmp, 'owner'), at = ['--owner-dir', dir];
    try {
      const r = await cli(['owner', 'restore', '--site', host.site, ...at], `${backupCode(seed)}\n`); assert.equal(r.code, 0, r.out);
      const no = await cli(['owner', 'stop', ...at]); assert.equal(no.code, 1); assert.match(no.out, /may still be running.*--direct/s);
      const yes = await cli(['owner', 'stop', '--direct', ...at]); assert.equal(yes.code, 0, yes.out); assert.equal((await device.read()).rules.running, false);
    } finally { host.down = false; }
    await device.resume();
  });
});

describe('a run that was cut off after the vault was made', () => {
  /** Ends `make` at the moment when the vault is there and its folder says so. */
  const cutOff = async (name, then = () => {}) => {
    const dir = join(tmp, name), owner = ownerDevice({ site: host.site, network: JSON.parse(host.all['public/network.json']), key: ownerFrom(randomBytes(32)) }), sign = (l) => owner.setUp(l, { payment: 1_000_000n, day: 2_000_000n, days: 3 }); let its, first;
    await assert.rejects(make({ dir, site: host.site, say: (t) => { if (/The vault is there/.test(t)) { then(); throw new Error('cut'); } }, showLink: (l) => { its = l; first = sign(l).then(() => null, (e) => e); } }), { message: 'cut' });
    return { dir, owner, failed: await first, again: () => sign(its) };
  };
  test("the next run asks the page for its wallet and fills it, so the owner's signature can be carried", async () => {
    const x = await cutOff('cut-empty', () => chain.accounts.delete(feeWallet.address)); assert.match(x.failed.message, /wallet for network fees is empty/); assert.equal(chain.balance(feeWallet.address), 0);
    const made = make({ dir: x.dir, say() {}, showLink() { throw new Error('a link was shown again'); } });
    for (let i = 0; i < 100 && !chain.balance(feeWallet.address); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(chain.balance(feeWallet.address), 10_000_000); await x.again(); assert.equal((await made).network.site, host.site); assert.equal((await x.owner.read()).rules.running, true);
  });
  test('with the page down, the next run still ends if the owner has signed', async () => {
    const x = await cutOff('cut-down'); assert.equal(x.failed, null); host.down = true;
    try { assert.equal((await make({ dir: x.dir, say() {}, showLink() {} })).vault, await x.owner.address()); } finally { host.down = false; }
  });
});

describe('which page the agent uses', () => {
  const other = async (answer) => { const s = createServer((_q, a) => answer(a)); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return { site: `http://127.0.0.1:${s.address().port}`, close: () => { s.close(); s.closeAllConnections(); } }; };
  const tryIt = (site, dir) => make({ dir: join(tmp, dir), site, say() {}, showLink() { throw new Error('a link was shown'); } });
  test('only an https address alone, or this computer', () => {
    for (const bad of ['http://vault.example.com', 'https://a.example.com/x', 'https://u:p@a.example.com', 'https://a.example.com/?q', 'https://a.example.com/#x', 'vault.example.com', 'javascript:1', '', undefined]) assert.throws(() => siteFrom(bad), /by its address alone/, String(bad));
    assert.equal(siteFrom('https://Vault.example.com/'), 'https://vault.example.com');
  });
  test('the Solana server and the program are the kit\'s own, whatever the page says', async () => {
    const n = loadNetwork(undefined, 'https://vault.example.com'); assert.equal(n.rpc, chain.url); assert.equal(n.program, DEVNET.program);
    for (const name of ['local', 'mainnet']) assert.throws(() => loadNetwork(name, 'https://vault.example.com'), /Devnet only/);
    const p = await other((a) => a.end(JSON.stringify({ program: feeWallet.address, genesis: DEVNET.genesis, site: 'x' })));
    try { await assert.rejects(tryIt(p.site, 'w1'), /does not answer as an owner's page/); } finally { p.close(); }
  });
  test("the owner's commands name the page again, and an old key of this computer keeps its network", async () => {
    const r = await cli(['owner', 'stop', '--direct', '--site', host.site, '--owner-dir', join(tmp, 'nobody')]); assert.equal(r.code, 1); assert.ok(r.out.includes(`owner restore --site ${host.site}`), r.out); assert.doesNotMatch(r.out, /--network/);
    const dir = join(tmp, 'old-owner'); mkdirSync(dir); writeFileSync(join(dir, 'owner.json'), JSON.stringify({ seed: toBase64(randomBytes(32)) }));
    const old = await cli(['owner', 'status', '--site', host.site, '--owner-dir', dir]); assert.equal(old.code, 1); assert.match(old.out, /uses the page on this computer/);
  });
  test('a page that sends on to another address, or that calls itself by another, is refused', async () => {
    const p = await other((a) => a.writeHead(302, { location: `${host.site}/network.json` }).end());
    try { await assert.rejects(tryIt(p.site, 'w2'), /does not answer as/); } finally { p.close(); }
    const q = await other((a) => a.end(host.all['public/network.json']));
    try { await assert.rejects(tryIt(q.site, 'w3'), /does not answer as/); } finally { q.close(); }
  });
});

describe('what the site pays for', () => {
  let clock, network, vault, key, small;
  const limits = { ...LIMITS, vault: 2, address: 3, total: 4, tries: 20 };
  const make_ = (more = {}) => createService({ network, wallet: feeWallet, store: small, limits, site: host.site, landSeconds: 45, now: () => clock, ...more });
  const send = async (service, action, { ip = '198.51.100.1', headers = {}, change = {} } = {}) => {
    const v = await device.read(), where = { genesis: network.genesis, program: network.program, vault: v.address, origin: v.origin }, at = { counter: v.counter, until: BigInt(Math.floor(Date.now() / 1000)) + 180n };
    const i = action === 'stop' ? await signs.stop(key, where, at) : action === 'resume' ? await signs.resume(key, where, at, new Uint8Array(32)) : await signs.withdraw(key, where, at, me.wallet.address, 1n);
    const r = await service(new Request(`${host.site}/carry`, { method: 'POST', headers, body: JSON.stringify({ action, accounts: i.accounts.map((a) => a.address), data: toBase64(i.data), ...change }) }), ip);
    return { status: r.status, ...(await r.json()) };
  };
  before(() => { network = JSON.parse(host.all['public/network.json']); key = ownerFrom(seed); });
  beforeEach(() => { clock = 1_800_000_000_000; small = memoryStore({ now: () => clock }); });
  const sends = () => chain.count('sendTransaction');

  test('a vault: the limit, then a stop still works, then the next day', async () => {
    const s = make_();
    for (let i = 0; i < 2; i++) assert.ok((await send(s, 'withdraw')).signature);
    const n = sends(), no = await send(s, 'withdraw', { ip: '198.51.100.2' });
    assert.match(no.error, /for this vault 2 times today.*from 00:00 UTC/); assert.equal(no.siteDown, true, 'so the page and the commands name --direct'); assert.equal(sends(), n, 'nothing was sent');
    assert.ok((await send(s, 'stop')).signature); clock += 86_400_000; assert.ok((await send(s, 'resume')).signature);
  });
  test('an address, and all of it together', async () => {
    const s = make_({ limits: { ...limits, vault: 100 } });
    for (let i = 0; i < 3; i++) assert.ok((await send(s, 'withdraw')).signature);
    assert.match((await send(s, 'withdraw')).error, /your internet address 3 times/);
    assert.ok((await send(s, 'withdraw', { ip: '198.51.100.3' })).signature);
    const no = await send(s, 'withdraw', { ip: '198.51.100.4' }); assert.match(no.error, /all the network fees/); assert.equal(no.siteDown, true);
    assert.ok((await send(s, 'stop', { ip: '198.51.100.4' })).signature, 'stops are counted apart'); assert.ok((await send(make_({ limits: null }), 'resume')).signature);
  });
  test('a list change has two signatures and counts as two, only for an address with a record, and a stop still works', async () => {
    const s = make_({ limits: { ...limits, vault: 4, address: 100, total: 100 } }), to = me.wallet.address;
    const list = async (status) => { const v = await device.read(), i = await signs.setRecipient(key, { genesis: network.genesis, program: network.program, vault: v.address, origin: v.origin }, { counter: v.counter, until: BigInt(Math.floor(Date.now() / 1000)) + 180n }, feeWallet.address, to, status);
      return (await s(new Request(`${host.site}/carry`, { method: 'POST', body: JSON.stringify({ action: 'setRecipient', accounts: i.accounts.slice(1, 4).map((a) => a.address), data: toBase64(i.data) }) }), '198.51.100.9')).json(); };
    const n = sends(), none = await list(1); assert.match(none.error, /no record of this address yet/); assert.equal(none.siteDown, undefined, '--direct is no help here'); assert.equal(sends(), n);
    await device.setSeller(me.wallet, to, false);
    assert.ok((await list(1)).signature); assert.deepEqual(await device.sellers(), [to]); assert.ok((await list(0)).signature); assert.match((await list(1)).error, /for this vault 4 times today/);
    assert.ok((await send(s, 'stop')).signature); await device.resume();
  });
  test('a wrong signature costs nothing and does not use up the count of a vault', async () => {
    const s = make_(), n = sends();
    chain.hook = ({ method, reply }) => { if (method !== 'simulateTransaction') return false; reply({ result: { value: { err: { InstructionError: [1, { Custom: 7100 }] } } } }); return true; };
    try { for (let i = 0; i < 5; i++) assert.match((await send(s, 'withdraw')).error, /not by the right key/); } finally { chain.hook = null; }
    assert.equal(sends(), n); assert.ok((await send(s, 'withdraw')).signature);
  });
  test('too many tries end before Solana is asked', async () => {
    const s = make_({ limits: { ...limits, tries: 1 } }); await send(s, 'nonsense', { change: { action: 'constructor' } });
    const n = chain.calls.length, r = await send(s, 'withdraw'); assert.match(r.error, /Too many requests/); assert.equal(r.siteDown, true);
    assert.equal(chain.calls.length, n + 1, 'only the test itself looked at the vault');
  });
  test('other requests from the same internet address cannot use up the tries that a stop needs', async () => {
    const s = make_({ limits: { ...limits, tries: 2 } }); for (let i = 0; i < 3; i++) await send(s, 'nonsense', { change: { action: 'x' } });
    assert.match((await send(s, 'withdraw')).error, /Too many requests/); assert.ok((await send(s, 'stop')).signature); await device.resume();
  });
  test("whoever reads the store cannot find a visitor's address by trying all of them", async () => {
    const keys = [], s = make_({ store: { ...small, add: (key, seconds) => { keys.push(key); return small.add(key, seconds); } } }); await send(s, 'nonsense', { change: { action: 'x' } });
    // All that is public about the site: its program and the address of its wallet.
    const open_ = createHash('sha256').update(`pq402-guard-kit/address/${network.program}/${feeWallet.address}`).digest(), guess = createHmac('sha256', open_).update('198.51.100.1').digest('hex').slice(0, 24);
    assert.equal(keys.length, 1); assert.ok(!keys[0].includes(guess)); await send(make_({ store: { ...small, add: async (key) => { keys.push(key); return 1; } } }), 'nonsense', { change: { action: 'x' } }); assert.equal(keys[1], keys[0], 'every copy counts under the same name');
  });
  test('many readers of the mailbox do not end stops while the store is away', async () => {
    const s = make_({ store: { get: async () => null, add: async () => { throw new Error('away'); } } }), url = `${host.site}/mail/${'b'.repeat(40)}/owner`;
    for (let i = 0; i < 10_000; i++) await s(new Request(url), `2001:db8:${(i >> 8).toString(16)}:${(i & 255).toString(16)}::1`);
    assert.ok((await send(s, 'stop')).signature); await device.resume();
  });
  test('without the store nothing is paid for but a stop', async () => {
    const broken = { add: async () => { throw new Error('away'); } }, s = make_({ store: broken }), no = await send(s, 'withdraw');
    assert.equal(no.status, 503); assert.equal(no.siteDown, true); assert.ok((await send(s, 'stop')).signature); await device.resume();
  });
  test('an answer comes in time if Solana is slow, and the owner looks at the chain', async () => {
    chain.hook = ({ method, reply }) => { if (method !== 'getSignatureStatuses') return false; reply({ result: { value: [null] } }); return true; };
    try { const t = Date.now(); assert.ok((await send(make_({ landSeconds: 1 }), 'withdraw')).signature); assert.ok(Date.now() - t < 4000); } finally { chain.hook = null; }
  });
  test("the page on this computer waits 90 seconds for Solana, which is less than the owner's side waits", async () => {
    const real = Date.now, s = make_({ limits: null, landSeconds: null }); let ahead = 0, looks = 0; Date.now = () => real() + ahead;
    // Each look at the transaction takes 30 seconds on this clock. The test before this one can still be looking at its own.
    const earlier = new Set(chain.statuses.keys());
    chain.hook = ({ method, params, reply }) => { if (method !== 'getSignatureStatuses' || earlier.has(params[0][0])) return false; looks++; ahead += 30_000; reply({ result: { value: [null] } }); return true; };
    try {
      const w = await send(s, 'withdraw'); assert.equal(looks, 3); assert.ok(w.error); assert.equal(w.signature, undefined); assert.equal(w.siteDown, undefined, 'it may have gone through, so no other way is named');
      const stop = await send(s, 'stop'); assert.equal(looks, 6); assert.equal(stop.siteDown, true, 'a second stop does no harm');
    } finally { chain.hook = null; Date.now = real; }
    await device.resume();
  });
  test('only what the owner signs, and no other shape', async () => {
    const s = make_();
    for (const change of [{ action: 'close' }, { action: 'pay' }, { data: 'AAAA' }, { data: 5 }, { accounts: [] }, { accounts: 'x' }, { accounts: [feeWallet.address, feeWallet.address, feeWallet.address] }, { accounts: ['a', 'b', 'c'] }]) assert.match((await send(s, 'withdraw', { change })).error, /does not carry/, JSON.stringify(change));
    for (const body of ['', 'null', '[]', '{']) assert.match((await (await s(new Request(`${host.site}/carry`, { method: 'POST', body }), 'a')).json()).error, /does not carry/);
  });
  test('another website cannot use its visitors', async () => { assert.equal((await send(make_(), 'withdraw', { headers: { origin: 'https://evil.example' } })).status, 403); assert.ok((await send(make_(), 'withdraw', { headers: { origin: host.site } })).signature); });
  test('never on Mainnet, also if the settings name a server there', async () => {
    chain.genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'; const n = sends();
    try { assert.equal((await send(make_(), 'withdraw')).siteDown, true); assert.equal(sends(), n); } finally { chain.genesis = DEVNET.genesis; }
  });
  test('IPv6 counts by household, IPv4 by address', () => {
    assert.equal(household('2001:db8:1:2:3:4:5:6'), household('2001:0db8:1:2::9')); assert.notEqual(household('2001:db8:1:2::1'), household('2001:db8:1:3::1'));
    assert.equal(household('::ffff:192.0.2.1'), '192.0.2.1'); assert.equal(household('192.0.2.1'), '192.0.2.1'); assert.equal(household('2001:db8::1'), '2001:db8:0:0');
  });
});

describe('the mailbox', () => {
  const box = `mail/${'a'.repeat(40)}/owner`;
  test('forgets after 15 minutes, keeps the first message, and refuses too much', async () => {
    let clock = 1_800_000_000_000; const now = () => clock, s = createService({ network: JSON.parse(host.all['public/network.json']), wallet: feeWallet, store: memoryStore({ now }), limits: { ...LIMITS, letters: 3, looks: 6 }, now });
    const put = async (body, ip = 'a') => (await s(new Request(`${host.site}/${box}`, { method: 'PUT', body }), ip)).status, get = async (ip = 'a') => (await s(new Request(`${host.site}/${box}`), ip)).status;
    const letter = JSON.stringify({ body: 'x', seal: 'y' });
    assert.equal(await get(), 404); assert.equal(await put(letter), 200); assert.equal(await get(), 200); assert.equal(await put(letter), 409);
    clock += 899_000; assert.equal(await get(), 200); clock += 2000; assert.equal(await get(), 404);
    for (const [bad, status] of [['x', 400], ['null', 400], ['{}', 400], [JSON.stringify({ body: 'x'.repeat(4001), seal: 'y' }), 400], ['x'.repeat(9000), 413]]) assert.equal(await put(bad), status);
    assert.equal(await put(letter), 200); assert.equal(await put(letter), 409); assert.equal(await put(letter), 409); assert.equal(await put(letter), 429); assert.equal(await put(letter, 'b'), 409);
    for (let i = 0; i < 6; i++) await get('c'); assert.equal(await get('c'), 429);
  });
  test('works too if the host shows the function its own address only', async () => {
    const h = await fakeHost({ dir: join(tmp, 'site2'), port: 19832, rpc: chain.url, feeWallet: feeWallet.address, showsPath: false });
    try { const secret = randomBytes(32), a = mailbox(h.site, secret); await a.put('owner', { x: 1 }); assert.deepEqual(await a.take('owner', 0.1), { x: 1 }); await assert.rejects(a.put('owner', { x: 2 }), /used already/); assert.match((await (await fetch(`${h.site}/carry`, { method: 'POST', body: '{}' })).json()).error, /does not carry/); } finally { h.close(); }
  });
  test('a store that is away gives a message in words', async () => { store.down = true; try { await assert.rejects(mailbox(host.site, randomBytes(32)).put('owner', {}), /cannot do that right now/); } finally { store.down = false; } });
  test('both stores do the same', async () => {
    for (const s of [memoryStore(), redisStore({ url: 'https://store.test/', token: 'store-token', prefix: 't/' })]) {
      assert.equal(await s.get('k'), null); assert.equal(await s.putNew('k', 'v', 9), true); assert.equal(await s.putNew('k', 'w', 9), false); assert.equal(await s.get('k'), 'v');
      assert.equal(await s.add('n', 9), 1); assert.equal(await s.add('n', 9), 2);
    }
    await assert.rejects(redisStore({ url: 'https://store.test', token: 'wrong' }).get('k')); assert.throws(() => redisStore({ url: 'http://store.test', token: 'x' }));
  });
});

describe('the files that go to the host', () => {
  test('strict headers on every file, one script of our own, nothing from elsewhere', async () => {
    for (const path of ['/', '/page.js', '/network.json', '/nothing']) {
      const policy = (await fetch(host.site + path)).headers.get('content-security-policy');
      assert.match(policy, /^default-src 'none'; script-src 'self'; style-src 'sha256-[^']+'; connect-src 'self' http:\/\/127\.0\.0\.1:\d+; form-action 'none'; base-uri 'none'; frame-ancestors 'none'/); assert.doesNotMatch(policy, /unsafe/);
    }
    const html = host.all['public/index.html']; assert.deepEqual(html.match(/<script[^>]*>/g), ['<script type="module" src="/page.js">']); assert.doesNotMatch(html, /https?:|<link|<img|<iframe|\son\w+=|\sstyle=/);
    assert.doesNotMatch(host.all['public/page.js'], /_vercel|analytics|sendBeacon/);
  });
  test('no secret is in them', () => { const all = JSON.stringify(host.all); assert.ok(!all.includes(process.env.FEE_WALLET) && !all.includes('store-token')); });
  test('the same files come out in whatever folder the command is typed, without the names of folders on this computer', async () => {
    const made = [];
    for (const [i, cwd] of [root, tmp].entries()) {
      const out = join(tmp, `built-${i}`); await new Promise((done, fail) => execFile(process.execPath, [join(root, 'site/build.mjs'), '--site', 'https://vault.example.com', '--fee-wallet', feeWallet.address, '--out', out], { cwd }, (e, _o, x) => (e ? fail(new Error(x)) : done())));
      made.push(readFileSync(join(out, 'api/site.mjs'), 'utf8'));
    }
    assert.ok(made[0] === made[1]); assert.ok(!made[1].includes('// ../'), 'a path on this computer');
  });
  test('a page that was changed is noticed', async () => {
    const options = { site: host.site, feeWallet: feeWallet.address, rpc: chain.url }; assert.deepEqual(await differences(options), []);
    const right = host.all['public/page.js']; host.all['public/page.js'] += ' '; try { assert.deepEqual(await differences(options), ['page.js']); } finally { host.all['public/page.js'] = right; }
  });
  test('a page that comes without its content policy is noticed', async () => {
    const real = globalThis.fetch; globalThis.fetch = async (...x) => { const r = await real(...x), headers = new Headers(r.headers); headers.delete('content-security-policy'); return new Response(await r.text(), { status: r.status, headers }); };
    try { assert.deepEqual(await differences({ site: host.site, feeWallet: feeWallet.address, rpc: chain.url }), ['content-security-policy']); } finally { globalThis.fetch = real; }
  });
  test('the function does not start with another wallet than the one that the page names', async () => {
    const right = process.env.FEE_WALLET; process.env.FEE_WALLET = JSON.stringify([...randomBytes(32)]); const said = [], log = console.error; console.error = (...x) => said.push(x.join(' '));
    try { const f = (await import(`${join(tmp, 'site/api/site.mjs')}?wrong`)).default, r = await f.fetch(new Request(`${host.site}/carry`, { method: 'POST', body: '{}' })); assert.equal(r.status, 503); assert.equal((await r.json()).siteDown, true); assert.match(said[0], /not the wallet/); assert.ok(!said[0].includes(process.env.FEE_WALLET)); } finally { process.env.FEE_WALLET = right; console.error = log; }
  });
});
