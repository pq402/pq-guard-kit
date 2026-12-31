// What happens when an answer is lost, a server is behind or lies, or two programs run at once. Runs against `npm run local`, through a
// go-between that can misbehave. The program that decides is the real vault program. Several tests wait a minute for Solana's clock.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { getBase58Decoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';

const root = join(import.meta.dirname, '..'), real = JSON.parse(readFileSync(join(root, process.env.GUARD_LOCAL ?? '.local', 'network.json'), 'utf8'));
const mode = {}, held = [], closers = [];
const listen = async (handler) => { const s = createServer(handler); await new Promise((r) => s.listen(0, '127.0.0.1', r)); closers.push(() => { s.close(); s.closeAllConnections(); }); return `http://127.0.0.1:${s.address().port}`; };
const read = async (request) => { let b = ''; for await (const p of request) b += p; return b; };
const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; };

// The go-between
const rpc = await listen(async (q, s) => {
  const body = await read(q), m = JSON.parse(body), out = (o) => s.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...o }));
  if (mode.swallow && m.method === 'sendTransaction') { held.push(m.params[0]); return out({ result: 'x' }); }
  if ((mode.forgot || mode.noStatus) && m.method === 'getSignatureStatuses') return out({ result: { value: [null] } });
  if (mode.forgot && m.method === 'getTransaction') return out({ result: null });
  if (mode.forgot && m.method === 'getSignaturesForAddress') return out({ result: [] });
  if (mode.pretend && m.method === 'simulateTransaction') return out({ result: { value: { err: null } } });
  const r = await (await fetch(real.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
  if (mode.height && m.method === 'getBlockHeight') r.result += mode.height;
  if (mode.agent && m.method === 'getAccountInfo' && m.params[0] === mode.vault) { const d = Buffer.from(r.result.value.data[0], 'base64'); d.set(mode.agent, 88); r.result.value.data[0] = d.toString('base64'); }
  if (mode.agentCounter && m.method === 'getMultipleAccounts') { const d = Buffer.from(r.result.value[1].data[0], 'base64'); d.writeBigUInt64LE(mode.agentCounter, 16); r.result.value[1].data[0] = d.toString('base64'); }
  out(r);
});
const localName = `.local-test-${process.pid}`, local = join(root, localName), tmp = mkdtempSync(join(tmpdir(), 'guard-lost-'));
mkdirSync(local);
process.env.GUARD_LOCAL = localName;
const { attempt, make, open, payFor } = await import('../src/agent.mjs');
const { connect, explain, must, paymentsIn, sleep, toBase64, walletFrom } = await import('../src/net.mjs');
const { backupCode, ownerDevice, ownerFrom, seedFrom } = await import('../src/owner.mjs');
const g = await import('../src/vendor/guard.mjs');
const { checkVaultPayment, encodeHeader, HEADER, NETWORK } = await import('../src/x402.mjs');
const { serveSite } = await import('../site/server.mjs'), { startShop } = await import('../local/shop.mjs');

const chain = connect(real), seed = randomBytes(32), dir = join(tmp, 'agent'), ownerDir = join(tmp, 'owner'), limits = { payment: 10_000_000n, day: 500_000_000n, days: 5 };
let network, me, seller, S, device, remembered;
const cli = (...args) => new Promise((r) => { const p = execFile(process.execPath, [join(root, 'src/cli.mjs'), ...args], { env: process.env }, (e, o, x) => r({ code: e?.code ?? 0, out: o + x })); p.stdin.end(); });
const type = (input, ...args) => new Promise((r) => { const p = execFile(process.execPath, [join(root, 'src/cli.mjs'), ...args], { env: process.env }, (e, o, x) => r({ code: e?.code ?? 0, out: o + x })); p.stdin.end(input + '\n'); });
const ownerFolder = (name, more) => { const path = join(tmp, name); mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'owner.json'), JSON.stringify({ seed: toBase64(seed), ...more })); return path; };
const counter = async () => (await chain.vault(me.vault)).agentCounter;
const records = () => readdirSync(dir).filter((f) => /^payment-.*json$/.test(f));
const funded = async (lamports) => { const w = await walletFrom(randomBytes(32)); await chain.call('requestAirdrop', w.address, lamports); while (await chain.balance(w.address) < BigInt(lamports)) await sleep(200); return w; };
/** What a stranger does who saw the signed payment: the same instruction in a transaction of their own. */
async function carryOn(wire, stranger) {
  const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(wire)).messageBytes);
  const ix = msg.instructions.at(-1), k = msg.staticAccounts, role = [3, 1, 0, 1, 1, 0];
  return must(chain, stranger, [{ programAddress: k[ix.programAddressIndex], data: ix.data, accounts: ix.accountIndices.map((i, n) => ({ address: n === 0 ? stranger.address : k[i], role: role[n] })) }]);
}
const behave = (values = {}) => { for (const k in mode) delete mode[k]; Object.assign(mode, values); };

beforeEach(() => behave());
before(async () => {
  const sitePort = await freePort(), shopPort = await freePort();
  network = { ...real, rpc };
  network.site = await serveSite({ port: sitePort, network: { name: 'local', rpc: real.rpc, genesis: real.genesis, program: real.program }, walletFile: join(tmp, 'site.json') });
  network.shop = await startShop({ port: shopPort, rpc, genesis: real.genesis, program: real.program, walletFile: join(tmp, 'shop.json') });
  writeFileSync(join(local, 'network.json'), JSON.stringify(network));
  seller = await funded(1e7);
  S = await listen((q, s) => {
    const url = S + q.url, state = mode.seller;
    if (q.headers['payment-signature']) {
      if (state === 'cut') { s.writeHead(200, { 'content-length': '100' }); s.write('con'); setTimeout(() => s.destroy(), 100); return; }
      if (state === 'moved') return s.writeHead(302, { location: '/login' }).end();
      if (state === 'gone') return s.writeHead(404).end();
      return state === 'down' ? s.writeHead(503).end('down') : s.writeHead(200).end('content');
    }
    s.writeHead(402, { [HEADER.required]: encodeHeader({ x402Version: 2, resource: { url }, accepts: [{ scheme: 'exact', network: NETWORK, asset: 'SOL', amount: '5000000', payTo: q.url.startsWith('/new/') ? q.url.slice(5) : seller.address, extra: { program: real.program } }] }) }).end();
  });
  device = ownerDevice({ site: network.site, network, key: ownerFrom(seed), save: (hash) => { remembered = hash; } });
  me = await make({ dir, say() {}, showLink: (link) => { device.setUp(link, limits).catch((e) => console.error(e)); } });
});
after(() => { for (const c of closers) c(); rmSync(tmp, { recursive: true, force: true }); rmSync(local, { recursive: true, force: true }); setTimeout(() => process.exit(), 500).unref(); });

test('1: a paid and undelivered payment is shown again after the Solana server forgot it', async () => {
  const n = await counter(), url = `${S}/forgot`;
  behave({ seller: 'down' });
  const one = await payFor(me, url);
  behave({ forgot: true, height: 400 });
  let two = await payFor(me, url).catch((e) => e);
  behave();
  if (two instanceof Error) two = await payFor(me, url);
  assert.deepEqual([one.delivered, two.delivered, two.transaction, Number(await counter() - n)], [false, true, one.transaction, 1]);
});

test('1: cut off before it knew that the payment landed, and the server forgot it: nothing new without --forget', async () => {
  const n = await counter(), url = `${S}/cutoff`;
  behave({ seller: 'down' });
  const one = await payFor(me, url), file = join(dir, records()[0]), saved = JSON.parse(readFileSync(file, 'utf8'));
  delete saved.landed; writeFileSync(file, JSON.stringify(saved));
  behave({ forgot: true, height: 400 });
  await assert.rejects(payFor(me, url), { name: 'Unclear' });
  assert.deepEqual([Number(await counter() - n), records().length], [1, 1]);
  behave();
  assert.deepEqual([(await payFor(me, url)).transaction, Number(await counter() - n), records().length], [one.transaction, 1, 0]);
  behave({ seller: 'down' }); await payFor(me, url); behave();
  assert.equal((await payFor(me, url, { forget: true })).earlier, false);
  assert.equal(Number(await counter() - n), 3, '--forget pays a second time');
});

test("1: the shop's answer is lost, and the shop gives it again for the same payment", async () => {
  const n = await counter(), url = `${network.shop}/report`, fetchNow = globalThis.fetch;
  let headers;
  globalThis.fetch = async (u, i) => { const r = await fetchNow(u, i); if (i?.headers?.[HEADER.payment]) { headers = i.headers; await r.text(); throw new TypeError('connection reset'); } return r; };
  let one; try { one = await payFor(me, url); } finally { globalThis.fetch = fetchNow; }
  const two = await payFor(me, url);
  assert.deepEqual([one.delivered, two.delivered, two.transaction, Number(await counter() - n)], [false, true, one.transaction, 1], two.problem);
  assert.match(two.body, /^The report/);
  behave({ forgot: true });
  const three = await fetch(url, { headers });
  behave();
  assert.deepEqual([three.status, (await fetch(url)).status], [200, 402], 'also when Solana no longer shows the payment, and to nobody else');
});

test('1: an answer that is cut in the middle, or that nobody waits for, is not counted as delivered', async () => {
  const n = await counter(), url = `${S}/cut`;
  behave({ seller: 'cut' });
  const one = await payFor(me, url).catch((e) => e);
  assert.deepEqual([one.delivered, records().length], [false, 1]);
  behave();
  const gone = new AbortController(), fetchNow = globalThis.fetch;
  globalThis.fetch = async (u, i) => { if (i?.headers?.[HEADER.payment]) gone.abort(); return fetchNow(u, i); };
  try { await payFor(me, url, { signal: gone.signal }); } finally { globalThis.fetch = fetchNow; }
  assert.equal(records().length, 1);
  const two = await payFor(me, url);
  assert.deepEqual([two.delivered, two.transaction, Number(await counter() - n), records().length], [true, one.transaction, 1, 0]);
});

test('1: two processes pay for the same address at once', async () => {
  const n = await counter(), url = `${S}/both`;
  behave({ seller: 'down' });
  const both = await Promise.all([cli('pay', url, '--dir', dir), cli('pay', url, '--dir', dir)]);
  assert.deepEqual([Number(await counter() - n), records().length], [1, 1], both.map((x) => x.out).join('\n'));
  behave();
  const good = await Promise.all([cli('pay', url, '--dir', dir), cli('pay', url, '--dir', dir)]);
  assert.deepEqual([good.map((x) => x.code), records().length], [[0, 0], 0], good.map((x) => x.out).join('\n'));
  assert.equal(Number(await counter() - n), 2, 'one got the saved payment, the other bought again');
});

test('LOW: an error from the seller after paying is no success', async () => {
  const url = `${S}/error`;
  behave({ seller: 'down' });
  const r = await cli('pay', url, '--dir', dir);
  behave();
  assert.equal(r.code, 1, r.out); assert.match(r.out, /HTTP 503/);
  await payFor(me, url);
});

test('1: a process that is killed leaves no lock and no lost payment', async () => {
  const n = await counter(), url = `${S}/killed`;
  behave({ swallow: true }); held.length = 0;
  const child = spawn(process.execPath, [join(root, 'src/cli.mjs'), 'pay', url, '--dir', dir], { env: process.env });
  while (!held.length) await sleep(50);
  child.kill('SIGKILL');
  behave();
  const r = await payFor(me, url);
  assert.deepEqual([r.delivered, r.earlier, Number(await counter() - n)], [true, true, 1]);
});

test('1: another payment used the counter, so the saved one can never land, and a new one is made', async () => {
  const n = await counter(), url = `${S}/overtaken`;
  behave({ swallow: true }); held.length = 0;
  const child = spawn(process.execPath, [join(root, 'src/cli.mjs'), 'pay', url, '--dir', dir], { env: process.env });
  while (!held.length) await sleep(50);
  child.kill('SIGKILL'); behave();
  assert.equal((await attempt(me, seller.address, 1_000_000n)).refused, null);
  const r = await payFor(me, url);
  assert.deepEqual([r.delivered, r.earlier, Number(await counter() - n)], [true, false, 2]);
});

test('3: a server whose block height is ahead of its status does not make a payment "not paid"', async () => {
  const n = await counter(), url = `${S}/ahead`;
  behave({ noStatus: true, height: 400 });
  const r = await payFor(me, url);
  assert.deepEqual([r.paid, r.delivered, Number(await counter() - n)], [true, true, 1]);
  behave({ forgot: true, height: 400 });
  await assert.rejects(payFor(me, `${S}/ahead2`), (e) => e.name === 'Unclear' && /not known whether/.test(e.message));
  assert.equal(records().length, 1);
  behave();
  assert.equal((await payFor(me, `${S}/ahead2`)).delivered, true);
  assert.equal(Number(await counter() - n), 2);
});

test('4: "not paid" comes only when a stranger can no longer land the signed payment', async () => {
  const n = await counter(), stranger = await funded(1e9), url = `${S}/held`;
  behave({ swallow: true }); held.length = 0;
  const start = Date.now(), answer = await payFor(me, url).catch((e) => e);
  behave();
  await sleep(Math.max(0, 66_000 - (Date.now() - start)));
  await assert.rejects(carryOn(held[0], stranger), /out of date/);
  assert.deepEqual([answer.name, records().length, Number(await counter() - n)], ['NotPaid', 0, 0]);
});

test('4: a stranger lands the signed payment in time, and the seller is shown that transaction', async () => {
  const n = await counter(), stranger = await funded(1e9), url = `${S}/stranger`;
  behave({ swallow: true }); held.length = 0;
  const paying = payFor(me, url);
  while (!held.length) await sleep(50);
  const signature = await carryOn(held[0], stranger), r = await paying;
  behave();
  assert.deepEqual([r.delivered, r.transaction, Number(await counter() - n)], [true, signature, 1]);
});

test('LOW: --max also holds for a saved payment that has not landed', async () => {
  const n = await counter(), url = `${S}/max`;
  behave({ swallow: true }); held.length = 0;
  const child = spawn(process.execPath, [join(root, 'src/cli.mjs'), 'pay', url, '--dir', dir], { env: process.env });
  while (!held.length) await sleep(50);
  child.kill('SIGKILL'); behave();
  await assert.rejects(payFor(me, url, { max: 1_000_000n }), { name: 'NotPaid', message: /more than the/ });
  assert.equal(Number(await counter() - n), 0);
});

test('2: changing the limits of a stopped vault leaves it stopped', async () => {
  await device.stop();
  await device.setLimits({ payment: 6_000_000n, day: 500_000_000n, days: 5 });
  const v = await chain.vault(me.vault);
  assert.deepEqual([v.rules.running, v.rules.maxPayment], [false, 6_000_000n]);
  await assert.rejects(payFor(me, `${S}/stopped`), /stopped/);
  await device.resume();
  assert.equal((await chain.vault(me.vault)).rules.running, true);
});

test('after a stop, the owner goes on from the new counter, and a kept "resume" is refused', async () => {
  const w = await funded(1e9), owner = ownerFrom(seed), JUMP = 2n ** 32n + 1n, before = await chain.vault(me.vault);
  const where = { genesis: real.genesis, program: real.program, vault: me.vault, origin: before.origin }, until = (await chain.clock()) + 3600n;
  // Signed before the stop: for the counter of that moment, and ahead of time for the ones after it.
  const kept = await Promise.all([0n, 1n, 2n].map((ahead) => g.owner.resume(owner, where, { counter: before.counter + ahead, until }, new Uint8Array(32))));
  const stopped = await device.stop();
  assert.deepEqual([stopped.counter - before.counter, stopped.rules.running], [JUMP, false]);
  for (const instruction of kept) await assert.rejects(must(chain, w, [instruction]), { code: 7101 });
  const still = await chain.vault(me.vault);
  assert.deepEqual([still.counter, still.rules.running], [stopped.counter, false]);
  const running = await device.resume();
  assert.deepEqual([running.counter - stopped.counter, running.rules.running], [1n, true]);
  for (const instruction of kept) await assert.rejects(must(chain, w, [instruction]), { code: 7101 });
  assert.equal((await payFor(me, `${S}/resumed`)).delivered, true);
  // Twice more, so that nothing depends on the vault's first stop.
  await device.stop(); await device.setLimits({ days: 6 });
  assert.equal((await device.resume()).counter, running.counter + JUMP + 2n);
});

test('counters keep all 64 bits, on chain, in text and in JSON', async () => {
  const big = 2n ** 53n + 1n, most = 2n ** 64n - 1n, data = Buffer.from((await chain.account(me.vault)).data);
  for (const n of [big, most]) { data.writeBigUInt64LE(n, 8); data.writeBigUInt64LE(n, 16); const v = g.parseVault(new Uint8Array(data)); assert.deepEqual([v.counter, v.agentCounter], [n, n]); }
  const v = await chain.vault(me.vault), where = { genesis: real.genesis, program: real.program, vault: me.vault, origin: v.origin };
  for (const n of [big, most]) {
    const i = await g.agent.pay(me.key, where, { counter: n, until: 1n }, me.wallet.address, seller.address, 1n), keys = [...i.accounts.map((a) => a.address), real.program];
    const tx = { meta: { err: null }, transaction: { message: { accountKeys: keys, instructions: [{ programIdIndex: keys.length - 1, accounts: i.accounts.map((_, x) => x), data: getBase58Decoder().decode(i.data) }] } } };
    assert.equal(paymentsIn(tx, real.program, me.vault)[0].counter, n);
  }
  behave({ swallow: true, pretend: true, agentCounter: big }); held.length = 0;
  const paying = assert.rejects(payFor(me, `${S}/sixtyfour`), { name: 'NotPaid' });
  while (!held.length) await sleep(50);
  assert.equal(JSON.parse(readFileSync(join(dir, records()[0]), 'utf8')).counter, '9007199254740993');
  await paying;
});

test('a vault with a stop code is left alone', async () => {
  const w = await funded(1e9), owner = ownerFrom(seed), code = randomBytes(32), v = await chain.vault(me.vault), where = { genesis: real.genesis, program: real.program, vault: me.vault, origin: v.origin };
  const rules = async (stopHash, codes) => { const now = await chain.vault(me.vault); await must(chain, w, [await g.owner.setRules(owner, where, { counter: now.counter, until: (await chain.clock()) + 60n }, { ...now.rules, stopHash }, codes)]); };
  await rules(g.stopHash(where, code), g.stopCodesIn([], real.program));
  await assert.rejects(device.setLimits({ days: 5 }), /stop code/);
  await device.stop(); await assert.rejects(device.resume(), /stop code/);
  await rules(new Uint8Array(32)); await device.resume();
});

test('5: a server that names another agent key gets no signature', async () => {
  const thief = g.newKey(), w = await funded(1e9), agentNow = async () => toBase64((await chain.vault(me.vault)).rules.agent);
  await must(chain, w, [await g.addKey(real.program, w.address, thief.publicKey)]);
  behave({ vault: me.vault, agent: thief.hash });
  const result = await device.setLimits({ payment: 7_000_000n, day: 500_000_000n, days: 5 }).then(() => 'signed', (e) => e.message);
  const fresh = ownerDevice({ site: network.site, network, key: ownerFrom(seed) }), result2 = await fresh.setLimits({ payment: 7_000_000n, day: 500_000_000n, days: 5 }).then(() => 'signed', (e) => e.message);
  behave();
  assert.equal(await agentNow(), toBase64(me.key.hash));
  assert.match(result, /shows another agent key/); assert.match(result2, /does not know yet/);
  const { fingerprint } = await import('../src/net.mjs');
  await assert.rejects(fresh.setLimits({ payment: 7_000_000n }, fingerprint(thief.hash)), /You typed another/);
  await fresh.setLimits({ payment: 7_000_000n }, fingerprint(me.key.hash));
  assert.deepEqual([(await chain.vault(me.vault)).rules.maxPayment, await agentNow(), toBase64(remembered)], [7_000_000n, toBase64(me.key.hash), toBase64(me.key.hash)]);
});

test('7: a mistyped code, a failed setup, and a restore', async () => {
  const code = backupCode(seed), wrong = code.replace(/^./, (c) => (c === '0' ? '1' : '0'));
  assert.throws(() => seedFrom(wrong), /mistake/); assert.deepEqual([...seedFrom(code)], [...seed]);
  const bad = await cli('owner', 'setup', 'http://127.0.0.1:1/#setup=abc', '--owner-dir', ownerDir);
  assert.deepEqual([bad.code, existsSync(join(ownerDir, 'owner.json'))], [1, false], bad.out);
  assert.equal((await type(wrong, 'owner', 'restore', '--owner-dir', ownerDir)).code, 1);
  assert.match((await type(backupCode(randomBytes(32)), 'owner', 'restore', '--owner-dir', ownerDir)).out, /no vault on this network/);
  assert.equal(existsSync(join(ownerDir, 'owner.json')), false);
  // A setup that failed later leaves a key without a vault. It must not stand in the way, and is not thrown away either.
  mkdirSync(ownerDir, { recursive: true }); writeFileSync(join(ownerDir, 'owner.json'), JSON.stringify({ seed: toBase64(randomBytes(32)) }));
  const back = await type(code, 'owner', 'restore', '--owner-dir', ownerDir);
  assert.equal(back.code, 0, back.out);
  assert.equal(readdirSync(ownerDir).filter((f) => f.startsWith('owner-unused')).length, 1);
  assert.equal((await type(code, 'owner', 'restore', '--owner-dir', ownerDir)).code, 1, 'a key with a vault is not replaced');
});

test('6: "owner limits" keeps what is left out, and a second setup asks before it replaces the agent key', async () => {
  const was = (await chain.vault(me.vault)).rules, ownerDir = ownerFolder('six', { agent: toBase64(me.key.hash) });
  assert.equal((await cli('owner', 'limits', '--per-payment', '0.003', '--owner-dir', ownerDir)).code, 0);
  const first = (await chain.vault(me.vault)).rules;
  assert.deepEqual([first.maxPayment, first.maxDay, first.end], [3_000_000n, was.maxDay, was.end]);
  const { fingerprint } = await import('../src/net.mjs');
  ownerFolder('six');
  const unknown = await cli('owner', 'limits', '--per-payment', '0.004', '--owner-dir', ownerDir);
  assert.equal(unknown.code, 1); assert.match(unknown.out, /does not know yet/);
  const ok = await cli('owner', 'limits', '--per-payment', '0.004', '--agent', fingerprint(me.key.hash), '--owner-dir', ownerDir);
  assert.equal(ok.code, 0, ok.out);
  const now = (await chain.vault(me.vault)).rules;
  assert.deepEqual([now.maxPayment, now.maxDay, now.end], [4_000_000n, was.maxDay, was.end]);
  assert.equal((await cli('owner', 'limits', '--per-payment', '0.01', '--owner-dir', ownerDir)).code, 0, 'the key is remembered from then on');
  const { makeLink } = await import('../src/link.mjs'), link = makeLink(network.site, randomBytes(32), g.newKey().hash);
  const asked = await cli('owner', 'setup', link, '--owner-dir', ownerDir);
  assert.equal(asked.code, 1); assert.match(asked.out, /has a vault already.*--replace/s);
  assert.equal(toBase64((await chain.vault(me.vault)).rules.agent), toBase64(me.key.hash));
});

test('8: "it failed" says that it is not final, and it is not', async () => {
  let kept; const site = await listen(async (q, s) => { kept = await read(q); s.writeHead(200).end(JSON.stringify({ error: 'The site could not do that' })); });
  const to = await walletFrom(randomBytes(32)), bad = ownerDevice({ site, network, key: ownerFrom(seed), agent: me.key.hash });
  await assert.rejects(bad.withdraw(to.address, 10_000_000n), /not final.*stays valid for about 3 minutes/);
  const late = await (await fetch(`${network.site}/carry`, { method: 'POST', body: kept })).json();
  assert.ok(late.signature); assert.equal(await chain.balance(to.address), 10_000_000n);
});

test('second review 1: the link of a stopped vault does not start it without a yes, and the backup code can be shown again', async () => {
  const { makeLink } = await import('../src/link.mjs'), ownerDir = ownerFolder('again', { agent: toBase64(me.key.hash) }), rulesNow = async () => (await chain.vault(me.vault)).rules;
  const link = makeLink(network.site, randomBytes(32), me.key.hash), setup = (...more) => cli('owner', 'setup', link, '--owner-dir', ownerDir, ...more);
  await device.stop();
  const no = await setup();
  assert.equal((await rulesNow()).running, false, no.out);
  assert.equal(no.code, 1); assert.match(no.out, /is stopped.*--start/s); assert.doesNotMatch(no.out, /--replace/);
  const other = await cli('owner', 'setup', makeLink(network.site, randomBytes(32), g.newKey().hash), '--replace', '--owner-dir', ownerDir);
  assert.equal(other.code, 1); assert.match(other.out, /with --start/);
  assert.equal((await setup('--start')).code, 0); assert.equal((await rulesNow()).running, true);
  const { counter: was } = await chain.vault(me.vault), same = await setup();
  assert.equal(same.code, 0); assert.match(same.out, /has these limits already/); assert.equal((await chain.vault(me.vault)).counter, was, 'nothing is signed for nothing');
  // Stopped after the question was answered and before the signature.
  let asked = 0; const late = ownerDevice({ site: network.site, network, key: ownerFrom(seed), agent: me.key.hash });
  const read = globalThis.fetch;
  globalThis.fetch = async (u, i) => { if (asked === 1) { asked = 2; globalThis.fetch = read; await device.stop(); } return read(u, i); };
  try { await assert.rejects(late.setUp(link, { payment: 9_500_000n }, { say: (text) => { if (/Signing/.test(text)) asked = 1; } }), /is stopped/); } finally { globalThis.fetch = read; }
  assert.equal(asked, 2); assert.equal((await rulesNow()).running, false);
  await device.resume();
  const code = await cli('owner', 'backup', '--owner-dir', ownerDir);
  assert.equal(code.code, 0); assert.ok(code.out.includes(backupCode(seed)));
});

test('second review 2: a withdrawal is judged by its own transaction, not by the balance', async () => {
  const w = await funded(1e9), { bySite } = await import('../src/owner.mjs'), to = (await walletFrom(randomBytes(32))).address, more = { site: network.site, network, key: ownerFrom(seed), agent: me.key.hash };
  const deposit = () => must(chain, w, [g.deposit(real.program, w.address, me.vault, 20_000_000n)]);
  const busy = ownerDevice({ ...more, carry: async (name, i) => { await deposit(); return bySite(network.site)(name, i); } });
  await busy.withdraw(to, 5_000_000n);
  assert.equal(await chain.balance(to), 5_000_000n);
  const quiet = ownerDevice({ ...more, carry: async (name, i) => { await bySite(network.site)(name, i); return { error: 'The website does not answer', siteDown: true }; } });
  await quiet.withdraw(to, 5_000_000n);
  assert.equal(await chain.balance(to), 10_000_000n, 'found on chain although the website said nothing');
  // Something else that the owner signed uses the counter, and takes as much out of the vault.
  const elsewhere = (await walletFrom(randomBytes(32))).address, taken = ownerDevice({ ...more, carry: async () => { await device.withdraw(elsewhere, 5_000_000n); return {}; } });
  await assert.rejects(taken.withdraw(to, 5_000_000n), /not known whether this withdrawal/);
  assert.equal(await chain.balance(to), 10_000_000n);
});

test('second review 3: "unclear" is said only of a saved payment', async () => {
  const use = async (folder, url, env = {}) => {
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'src/cli.mjs'), 'mcp', '--dir', folder], env: { ...process.env, ...env } }));
    try { return JSON.parse((await c.callTool({ name: 'vault_pay', arguments: { url } })).content[0].text); } finally { await c.close(); }
  };
  const url = `${S}/mcp-unclear`, away = `.local-away-${process.pid}`;
  mkdirSync(join(root, away)); writeFileSync(join(root, away, 'network.json'), JSON.stringify({ ...network, rpc: 'http://127.0.0.1:1' }));
  try {
    assert.equal((await use(join(tmp, 'nothing-here'), url)).outcome, 'not_paid');
    assert.equal((await use(dir, url, { GUARD_LOCAL: away })).outcome, 'not_paid');
    behave({ seller: 'down' }); await payFor(me, url); behave();
    assert.equal((await use(dir, url, { GUARD_LOCAL: away })).outcome, 'unclear');
    const gone = new AbortController(); gone.abort();
    await assert.rejects(payFor(me, url, { signal: gone.signal }), { name: 'Unclear' });
    await assert.rejects(payFor(me, `${S}/other`, { signal: gone.signal }), { name: 'NotPaid' });
    const offline = { ...me, chain: connect({ ...network, rpc: 'http://127.0.0.1:1' }) };
    await assert.rejects(payFor(offline, `${S}/other`), { name: 'NotPaid' });
    assert.equal((await use(dir, url)).outcome, 'paid');
  } finally { rmSync(join(root, away), { recursive: true, force: true }); }
});

test('second review 4: a key is made only in a folder of its own', async () => {
  const project = join(tmp, 'project'), { makeLink } = await import('../src/link.mjs'), link = makeLink(network.site, randomBytes(32), g.newKey().hash);
  for (const files of [['index.js'], ['.gitignore'], ['index.js', '.gitignore']]) {
    rmSync(project, { recursive: true, force: true }); mkdirSync(project);
    for (const f of files) writeFileSync(join(project, f), 'node_modules/\n');
    const made = await Promise.race([cli('new', '--dir', project), sleep(8000).then(() => ({ code: 'it went on' }))]);
    assert.deepEqual([made.code, readdirSync(project).sort()], [1, files.toSorted()], made.out); assert.match(made.out, /folder of its own/);
    const owner = await Promise.race([cli('owner', 'setup', link, '--owner-dir', project), sleep(8000).then(() => ({ code: 'it went on' }))]);
    assert.deepEqual([owner.code, readdirSync(project).sort()], [1, files.toSorted()], owner.out); assert.match(owner.out, /folder of its own/);
    assert.equal((await type(backupCode(seed), 'owner', 'restore', '--owner-dir', project)).code, 1);
  }
  // A key that is in such a folder already still works, because it may be needed to stop the vault. The project is not hidden.
  rmSync(project, { recursive: true, force: true }); mkdirSync(project); writeFileSync(join(project, 'index.js'), '');
  writeFileSync(join(project, 'owner.json'), JSON.stringify({ seed: toBase64(seed), agent: toBase64(me.key.hash) }));
  const used = await cli('owner', 'limits', '--per-payment', '0.009', '--owner-dir', project);
  assert.equal(used.code, 0, used.out); assert.match(used.out, /Warning/); assert.equal(existsSync(join(project, '.gitignore')), false);
  const { folder } = await import('../src/agent.mjs'), fresh = folder(join(tmp, 'fresh'));
  fresh.write('agent.json', {}); assert.equal(readFileSync(join(tmp, 'fresh', '.gitignore'), 'utf8'), '*\n');
});

test('second review 6: a stop that fails points to --direct at once, and a stopped vault needs no stop', async () => {
  const file = join(local, 'network.json'), ownerDir = ownerFolder('stops', { agent: toBase64(me.key.hash) });
  writeFileSync(file, JSON.stringify({ ...network, site: 'http://127.0.0.1:1' }));
  try {
    const down = await cli('owner', 'stop', '--owner-dir', ownerDir);
    assert.equal(down.code, 1); assert.match(down.out, /may still be running.*--direct/s); assert.doesNotMatch(down.out, /not final|before you sign/);
  } finally { writeFileSync(file, JSON.stringify(network)); }
  await device.stop();
  const before = (await chain.vault(me.vault)).counter, again = await cli('owner', 'stop', '--owner-dir', ownerDir);
  assert.equal(again.code, 0, again.out); assert.match(again.out, /stopped already/); assert.equal((await chain.vault(me.vault)).counter, before);
  await device.resume();
});

test('second review 7: a replacement that fails leaves the known agent key as it was', async () => {
  const { makeLink } = await import('../src/link.mjs'), { bySite } = await import('../src/owner.mjs');
  let known = me.key.hash; const more = { site: network.site, network, key: ownerFrom(seed), save: (h) => { known = h; } }, other = g.newKey(), w = await funded(1e9);
  await must(chain, w, [await g.addKey(real.program, w.address, other.publicKey)]);
  const broken = ownerDevice({ ...more, agent: known, carry: async () => ({ error: 'The site could not do that' }) });
  await assert.rejects(broken.setUp(makeLink(network.site, randomBytes(32), other.hash), {}, { replace: true }), /not final/);
  assert.equal(toBase64(known), toBase64(me.key.hash));
  await ownerDevice({ ...more, agent: known }).setLimits({ payment: 8_000_000n });
  // And one that works is remembered. Then our own key is put back.
  await ownerDevice({ ...more, agent: known, carry: bySite(network.site) }).setUp(makeLink(network.site, randomBytes(32), other.hash), {}, { replace: true });
  assert.equal(toBase64(known), toBase64(other.hash));
  // 5: what the replaced key is told
  const status = await cli('status', '--dir', dir), rob = await cli('rob', '--dir', dir);
  await ownerDevice({ ...more, agent: known }).setUp(makeLink(network.site, randomBytes(32), me.key.hash), {}, { replace: true });
  assert.match(status.out, /can do nothing/); assert.doesNotMatch(status.out, /could still take/);
  assert.match(rob.out, /another agent key in charge.*gets nothing from the vault/s); assert.doesNotMatch(rob.out, /could still take/);
});

/** A Cargo folder whose cargo-build-sbf is this script. */
const buildTool = (name, script) => { const bin = join(tmp, name, 'bin'); mkdirSync(bin, { recursive: true }); writeFileSync(join(bin, 'cargo-build-sbf'), `#!/bin/sh\n${script}\n`); chmodSync(join(bin, 'cargo-build-sbf'), 0o755); return join(tmp, name); };

test('second review 8: a failed build of the program shows the end of its log', async () => {
  const name = `.local-build-${process.pid}`, cargo = buildTool('failing', '[ "$1" = --version ] && echo "cargo-build-sbf 4.5.0" && exit\necho "error: this build fails for the test"\nexit 1');
  const r = await new Promise((done) => execFile(process.execPath, [join(root, 'local/chain.mjs')], { env: { ...process.env, CARGO_HOME: cargo, GUARD_LOCAL: name, GUARD_PROGRAM: '', GUARD_PORT: '19890' }, timeout: 90_000 }, (e, o, x) => done({ code: e?.code, out: o + x })));
  rmSync(join(root, name), { recursive: true, force: true });
  assert.equal(r.code, 1, r.out); assert.match(r.out, /build\.log/); assert.match(r.out, /this build fails for the test/); assert.doesNotMatch(r.out, /    at |Node\.js v/);
});

test('second review 9: a redirect or a 404 after paying is not called an error of a seller who took the payment', async () => {
  for (const [state, text] of [['moved', /HTTP 302, a redirect/], ['gone', /HTTP 404/]]) {
    behave({ seller: state });
    const r = await payFor(me, `${S}/${state}`);
    assert.equal(r.delivered, false); assert.match(r.problem, text); assert.doesNotMatch(r.problem, /took the payment|with an error/);
    behave(); assert.equal((await payFor(me, `${S}/${state}`)).delivered, true);
  }
});

test('second review 10: one way to write the end date, "running" only before it, and "unaudited" on the page', async () => {
  const w = await funded(1e9), ownerDir = ownerFolder('ends', { agent: toBase64(me.key.hash) }), owner = ownerFrom(seed), v = await chain.vault(me.vault), where = { genesis: real.genesis, program: real.program, vault: me.vault, origin: v.origin };
  const { when } = await import('../src/net.mjs').then((x) => ({ when: x.when ?? (() => 'no common form') }));
  const outputs = async () => [(await cli('owner', 'status', '--owner-dir', ownerDir)).out, (await cli('status', '--dir', dir)).out];
  for (const out of await outputs()) { assert.ok(out.includes(when(v.rules.end)), out); assert.match(out, /State +running/); }
  await must(chain, w, [await g.owner.setRules(owner, where, { counter: v.counter, until: (await chain.clock()) + 60n }, { ...v.rules, end: 1_000_000n })]);
  const ended = await outputs();
  await device.setLimits({ days: 5 });
  for (const out of ended) { assert.match(out, /the end date has passed/); assert.doesNotMatch(out, /State +running/); }
  assert.match(await (await fetch(network.site)).text(), /unaudited/);
});

test('9: the owner stops the vault without the website', async () => {
  const file = join(local, 'network.json'), ownerDir = ownerFolder('nine', { agent: toBase64(me.key.hash) });
  writeFileSync(file, JSON.stringify({ ...network, site: 'http://127.0.0.1:1' }));
  try {
    const no = await cli('owner', 'stop', '--owner-dir', ownerDir);
    assert.equal(no.code, 1); assert.match(no.out, /--direct/);
    assert.equal((await chain.vault(me.vault)).rules.running, true);
    const yes = await cli('owner', 'stop', '--direct', '--owner-dir', ownerDir);
    assert.equal(yes.code, 0, yes.out);
    assert.equal((await chain.vault(me.vault)).rules.running, false);
    assert.equal((await cli('owner', 'resume', '--direct', '--owner-dir', ownerDir)).code, 0);
  } finally { writeFileSync(file, JSON.stringify(network)); }
});

test('LOW: the messages about the fee wallet give an amount that is enough', async () => {
  const rich = await funded(2e9), send = (from, to, n) => must(chain, from, [{ programAddress: g.SYSTEM, accounts: [{ address: from.address, role: 3 }, { address: to, role: 1 }], data: g.concat(Uint8Array.of(2, 0, 0, 0), g.u64(n)) }]);
  const leave = async (n) => send(me.wallet, rich.address, await chain.balance(me.wallet.address) - n - 5000n);
  const amount = (text) => BigInt(Math.round(Number(/Send at least ([\d.]+) SOL/.exec(text)[1]) * 1e9));
  for (const [left, path] of [[892_000n, '/known'], [0n, '/known'], [900_000n, `/new/${(await walletFrom(randomBytes(32))).address}`]]) {
    await leave(left);
    const message = await payFor(me, S + path).then(() => 'paid', (e) => e.message);
    assert.match(message, /own wallet has/, path);
    await send(rich, me.wallet.address, amount(message));
    // A new seller's address has to be able to hold the payment: 0.005 SOL is enough for that.
    assert.equal((await payFor(me, S + path)).delivered, true);
    await send(rich, me.wallet.address, 10_000_000n);
  }
  assert.doesNotMatch(explain({ InsufficientFundsForRent: { account_index: 0 } }).reason, /InsufficientFunds/);
});

test('README: without the guard folder, `npm run local` says what is missing', async () => {
  const name = `.local-none-${process.pid}`;
  const r = await new Promise((done) => execFile(process.execPath, [join(root, 'local/chain.mjs')], { env: { ...process.env, GUARD_LOCAL: name, GUARD_SOURCE: '/nowhere/guard', GUARD_PROGRAM: '', GUARD_PORT: '19790' }, timeout: 20_000 }, (e, o, x) => done({ code: e?.code, out: o + x })));
  rmSync(join(root, name), { recursive: true, force: true });
  assert.equal(r.code, 1); assert.match(r.out, /vault's source is missing/);
});

test('before anything starts, `npm run local` refuses a changed vault source and a build tool that is too old', async () => {
  const name = `.local-early-${process.pid}`, original = process.env.GUARD_SOURCE ?? join(root, '../guard'), copy = join(tmp, 'guard');
  for (const f of ['Cargo.toml', 'Cargo.lock', 'program/Cargo.toml', 'program/build.sh', 'program/src', 'falcon512/src', 'falcon512/Cargo.toml']) cpSync(join(original, f), join(copy, f), { recursive: true });
  const start = async (env) => {
    const r = await new Promise((done) => execFile(process.execPath, [join(root, 'local/chain.mjs')], { env: { ...process.env, GUARD_LOCAL: name, GUARD_SOURCE: copy, GUARD_PROGRAM: '', GUARD_PORT: '19690', ...env }, timeout: 20_000 }, (e, o, x) => done({ code: e?.code, out: o + x })));
    assert.equal(existsSync(join(root, name)), false, 'nothing was started'); assert.equal(r.code, 1, r.out);
    return r.out;
  };
  // A copy without Git, as in a download. It gets past the check of the source, to the one of the tool.
  assert.match(await start({ CARGO_HOME: buildTool('old', 'echo "cargo-build-sbf 4.4.9"') }), /too old.*cargo install cargo-build-sbf --version 4\.5\.0/s);
  assert.match(await start({ CARGO_HOME: buildTool('broken', 'exit 1') }), /missing.*cargo install cargo-build-sbf/s);
  const rs = join(copy, 'program/src/lib.rs'); writeFileSync(rs, `${readFileSync(rs, 'utf8')}\n`);
  assert.match(await start(), /is not the vault that this kit was made for/);
});

test('a port that is taken is named before anything starts', async () => {
  const name = `.local-port-${process.pid}`, port = Number(new URL(await listen((_q, s) => s.end())).port) - 6;
  const r = await new Promise((done) => execFile(process.execPath, [join(root, 'local/chain.mjs')], { env: { ...process.env, GUARD_LOCAL: name, GUARD_PORT: String(port) }, timeout: 20_000 }, (e, o, x) => done({ code: e?.code, out: o + x })));
  assert.equal(existsSync(join(root, name)), false); assert.equal(r.code, 1, r.out); assert.match(r.out, new RegExp(`port ${port + 6}.*GUARD_PORT=`)); assert.doesNotMatch(r.out, /    at /);
});
