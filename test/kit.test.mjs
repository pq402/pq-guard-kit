// Runs against `npm run local`, which has to be running in another window. The program that decides is the real vault program.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { attempt, getTestSol, loadNetwork, make, open, payFor, status } from '../src/agent.mjs';
import { mailbox, makeLink, readLink } from '../src/link.mjs';
import { connect, fingerprint, toBase64, walletFrom } from '../src/net.mjs';
import { backupCode, ownerDevice, ownerFrom, seedFrom, straight } from '../src/owner.mjs';
import { owner as signs } from '../src/vendor/guard.mjs';
import { checkVaultPayment, decodeHeader, encodeHeader, HEADER, NETWORK, referenceOf } from '../src/x402.mjs';

const network = loadNetwork(), chain = connect(network), seed = randomBytes(32), key = ownerFrom(seed);
const device = ownerDevice({ site: network.site, network, key }), limits = { payment: 10_000_000n, day: 30_000_000n, days: 5 };
const dir = mkdtempSync(join(tmpdir(), 'guard-kit-')), agentDir = join(dir, 'agent');
let agentDirNow = agentDir, me, seller, close, mode = 'good', shown = [];
const PRICE = '5000000';

before(async () => {
  await chain.check();
  me = await make({ dir: agentDir, say() {}, showLink: (link) => { device.setUp(link, limits).catch((e) => { throw e; }); } });
  seller = await walletFrom(randomBytes(32));
  // A seller that can misbehave.
  const server = createServer((request, response) => {
    const url = `http://127.0.0.1:${server.address().port}${request.url}`, header = request.headers['payment-signature'];
    if (header) {
      shown.push(decodeHeader(header));
      if (mode === 'silent') return request.socket.destroy();
      return response.writeHead(200).end('content\u001b[31m');
    }
    const amount = request.url === '/dear' ? '10000001' : PRICE;
    response.writeHead(402, { [HEADER.required]: encodeHeader({ x402Version: 2, resource: { url: request.url === '/lies' ? 'https://example.com/' : url }, accepts: [{ scheme: 'exact', network: NETWORK, asset: 'SOL', amount, payTo: seller.address, extra: { program: network.program } }] }) }).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  close = () => server.close();
  me.shop = `http://127.0.0.1:${server.address().port}`;
});
after(() => { close?.(); rmSync(dir, { recursive: true, force: true }); });
const counter = async () => (await chain.vault(me.vault)).agentCounter;

test('the agent has the limits that the owner signed, and nothing of the owner', async () => {
  const s = await status(me);
  assert.deepEqual([s.running, s.perPayment, s.perDay, s.left], [true, limits.payment, limits.day, limits.day]);
  const files = readdirSync(agentDir).map((f) => readFileSync(join(agentDir, f), 'utf8')).join();
  for (const secret of [toBase64(seed), backupCode(seed), toBase64(key.secretKey)]) assert.ok(!files.includes(secret));
  assert.ok(s.walletBalance <= 30_000_000n, 'almost nothing stays outside the vault');
});

let genuine;
test('pays a seller straight from the vault, for exactly these terms', async () => {
  const r = await payFor(me, `${me.shop}/a`);
  assert.equal(r.delivered, true);
  assert.equal(await chain.balance(seller.address), BigInt(PRICE));
  const { payload } = shown.at(-1);
  genuine = { tx: await chain.transaction(payload.transaction), signature: payload.transaction, expected: { program: network.program, payTo: seller.address, amount: PRICE, resource: `${me.shop}/a`, fields: payload.fields } };
  assert.equal(checkVaultPayment(genuine.tx, genuine.signature, genuine.expected).paid, true);
});

test('a seller refuses everything that is not this payment', async () => {
  const { tx, signature, expected } = genuine, other = (await walletFrom(randomBytes(32))).address;
  const fields = (change) => ({ fields: { ...expected.fields, ...change } });
  const cases = {
    'another number in the terms': [{}, fields({ nonce: toBase64(randomBytes(16)) }), 'authorization_not_in_transaction'],
    'another vault': [{}, fields({ vault: other }), 'unexpected_transaction_contents'],
    'another page of the seller': [{}, { resource: `${me.shop}/b` }, 'resource_mismatch'],
    'terms for another page': [{}, { resource: `${me.shop}/b`, ...fields({ resource: `${me.shop}/b` }) }, 'authorization_not_in_transaction'],
    'a higher price': [{}, { amount: '5000001', ...fields({ amount: '5000001' }) }, 'insufficient_amount'],
    'another seller': [{}, { payTo: other, ...fields({ payTo: other }) }, 'unexpected_transaction_contents'],
    'an unknown field': [{}, fields({ extra: 'x' }), 'invalid_payload'],
    'too late': [{ blockTime: tx.blockTime + 100_000 }, {}, 'authorization_expired'],
    'failed on chain': [{ meta: { ...tx.meta, err: { InstructionError: [1, { Custom: 7124 }] } } }, {}, 'transaction_failed'],
    'money that was taken back': [{ meta: { ...tx.meta, postBalances: tx.meta.preBalances } }, {}, 'insufficient_amount'],
  };
  for (const [name, [txChange, change, reason]] of Object.entries(cases)) assert.deepEqual(checkVaultPayment({ ...tx, ...txChange }, signature, { ...expected, ...change }), { paid: false, reason }, name);
  const message = tx.transaction.message, twice = { ...tx, transaction: { ...tx.transaction, message: { ...message, instructions: [...message.instructions, message.instructions[1]] } } };
  assert.equal(checkVaultPayment(twice, signature, expected).reason, 'unexpected_transaction_contents', 'two payments in one transaction');
  const fake = { ...tx, transaction: { ...tx.transaction, message: { ...message, accountKeys: message.accountKeys.map((k) => (k === network.program ? other : k)) } } };
  assert.equal(checkVaultPayment(fake, signature, expected).reason, 'unexpected_transaction_contents', 'a program that only looks like the vault');
  assert.throws(() => referenceOf({ ...expected.fields, amount: 5 }));
});

test('an answer that got lost is asked for again without paying again', async () => {
  mode = 'silent';
  const first = await payFor(me, `${me.shop}/lost`);
  assert.deepEqual([first.paid, first.delivered], [true, false]);
  const paid = await counter();
  mode = 'good';
  const second = await payFor(await open(agentDir), `${me.shop}/lost`);
  assert.deepEqual([second.delivered, second.transaction], [true, first.transaction]);
  assert.equal(await counter(), paid);
});

test('terms that do not fit are refused before anything is paid', async () => {
  const paid = await counter();
  await assert.rejects(payFor(me, `${me.shop}/dear`), /over the owner's limit per payment/);
  await assert.rejects(payFor(me, `${me.shop}/lies`), /another URL/);
  await assert.rejects(payFor(me, `${me.shop}/c`, { max: 1n }), /more than the/);
  await assert.rejects(payFor(me, 'http://example.com/'), /https/);
  assert.equal(await counter(), paid);
});

test('Solana refuses a thief with the agent key, up to what is left of the day', async () => {
  const thief = (await walletFrom(randomBytes(32))).address;
  assert.equal((await attempt(me, thief, limits.payment + 1n)).refused.code, 7124);
  assert.equal((await attempt(me, thief, limits.payment)).refused, null);
  assert.equal((await attempt(me, thief, limits.payment)).refused, null, 'this is the part that is not protected');
  assert.equal((await attempt(me, thief, 1_000_000n)).refused.code, 7125);
  assert.equal(await chain.balance(thief), 2n * limits.payment);
  assert.equal((await status(me)).left, 0n);
});

test('the owner changes limits, stops and resumes with no wallet, from a backup code too', async () => {
  const again = ownerDevice({ site: network.site, network, key: ownerFrom(seedFrom(backupCode(seed))) });
  await again.setLimits({ payment: 20_000_000n, day: 60_000_000n, days: 5 }, fingerprint(me.key.hash));
  assert.equal((await status(me)).left, 30_000_000n, 'what was spent today still counts');
  await again.stop();
  await assert.rejects(payFor(me, `${me.shop}/d`), /stopped/);
  await again.resume();
  assert.equal((await payFor(me, `${me.shop}/d`)).delivered, true);
});

test('the site can carry what the owner signed and nothing else', async () => {
  const carry = async (action, instruction, change) => { const data = Uint8Array.from(instruction.data); if (change !== undefined) data[change] ^= 1; return (await fetch(`${network.site}/carry`, { method: 'POST', body: JSON.stringify({ action, accounts: instruction.accounts.map((a) => a.address), data: toBase64(data) }) })).json(); };
  const v = await device.read(), where = { genesis: network.genesis, program: network.program, vault: v.address, origin: v.origin }, at = { counter: v.counter, until: (await chain.clock()) + 300n };
  const stop = await signs.stop(key, where, at);
  assert.match((await carry('stop', stop, 100)).error, /not by the right key/);
  assert.match((await carry('close', await signs.close(key, where, at, seller.address))).error, /does not carry/);
  assert.match((await carry('stop', await signs.stop(me.key, where, at))).error, /does not hold the key/, 'the agent cannot act as the owner');
  assert.equal((await device.read()).rules.running, true);
});

test('after a leak, a new agent key replaces the old one on the same vault', async () => {
  const old = me, before = await chain.vault(me.vault), folder = join(dir, 'agent2');
  await device.stop();
  let link, setup;
  const fresh = await make({ dir: folder, say() {}, showLink: (l) => { link = l; setup = (async () => { const wanted = { payment: 10_000_000n, day: 90_000_000n, days: 5 }; await assert.rejects(device.setUp(l, wanted), /has a vault already/); return device.setUp(l, wanted, { replace: true, start: true }); })(); } });
  await setup;
  assert.ok(readLink(link));
  assert.equal(fresh.vault, old.vault);
  assert.ok((await chain.vault(old.vault)).balance > before.balance, 'the money stayed');
  const thief = (await walletFrom(randomBytes(32))).address;
  assert.equal((await attempt(old, thief, 1_000_000n)).refused.code, 7106);
  assert.equal((await payFor(fresh, `${me.shop}/new`)).delivered, true);
  await device.withdraw(thief, 2_000_000n);
  assert.equal(await chain.balance(thief), 2_000_000n);
  fresh.shop = me.shop; me = fresh; agentDirNow = folder;
});

test('messages between the devices cannot be forged or replaced', async () => {
  const secret = randomBytes(32), a = mailbox(network.site, secret), link = makeLink(network.site, secret, key.hash);
  assert.deepEqual([...readLink(link).secret], [...secret]);
  assert.equal(readLink(link.slice(0, -1)), null);
  let id;
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => { id = String(url); return real(url, init); };
  try { await a.take('owner', 0.001); await real(id, { method: 'PUT', body: JSON.stringify({ body: '{"publicKey":"evil"}', seal: 'AAAA' }) }); assert.equal(await a.take('owner', 0.03), null); } finally { globalThis.fetch = real; }
  await assert.rejects(a.put('owner', {}), /used already/);
  const b = mailbox(network.site, randomBytes(32));
  await b.put('owner', { x: 1 });
  await b.put('owner', { x: 1 });
  await assert.rejects(b.put('owner', { x: 2 }), /used already/);
});

test('an agent pays through MCP and cannot get around a limit', async () => {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, '../src/cli.mjs'), 'mcp', '--dir', agentDirNow], env: process.env }));
  try {
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['vault_pay', 'vault_status']);
    const use = async (name, args) => { const r = await client.callTool({ name, arguments: args }); return { ...JSON.parse(r.content[0].text), isError: r.isError ?? false }; };
    const paid = await use('vault_pay', { url: `${me.shop}/mcp` });
    assert.deepEqual([paid.outcome, paid.amount, paid.untrustedBody, paid.isError], ['paid', '0.005 SOL', 'content[31m', false]);
    const state = await use('vault_status', {});
    assert.deepEqual([state.state, state.canPay, state.leftNow], ['running', 'anybody', '0.045 SOL']);
    await device.setLimits({ payment: 1_000_000n, day: 1_000_000n, days: 5 });
    const refused = await use('vault_pay', { url: `${me.shop}/more` });
    assert.deepEqual([refused.outcome, refused.isError], ['not_paid', true]);
    assert.match(refused.reason, /Only the owner can change that/);
  } finally { await client.close(); }
});

test('with "only these sellers" on, the vault pays nobody else, and the list and the setting change nothing else', async () => {
  const wallet = await walletFrom(randomBytes(32)), fresh = async () => (await walletFrom(randomBytes(32))).address, [stranger, other] = [await fresh(), await fresh()];
  await getTestSol(chain, wallet.address, 100_000_000n, () => {});
  const cost = async (work) => { const had = await chain.balance(wallet.address); await work(); return had - await chain.balance(wallet.address); };
  /** Everything but the setting and the owner's counter, which goes up with each signature. */
  const rest = async () => { const { counter: _, balance: _b, rules: { listedOnly: _l, ...rules }, ...v } = await chain.vault(me.vault); return { ...v, rules }; };
  await device.setLimits({ payment: 10_000_000n, day: 200_000_000n, days: 5 }, fingerprint(me.key.hash));
  await device.stop();
  const was = await rest();
  assert.equal(was.rules.running, false);
  assert.equal(await cost(() => device.setSeller(wallet, seller.address, true)), 5_000n, 'the agent paid this seller before, so its record is there');
  assert.equal(await cost(() => device.setSeller(wallet, other, true)), await chain.rent(288) + 5_000n, 'the record of a new one is paid for once');
  assert.equal(await cost(() => device.setSeller(wallet, other, false)), 5_000n);
  await device.setOnlyListed(true);
  assert.deepEqual(await rest(), was, 'still stopped, with the same limits, agent and spending');
  assert.deepEqual(await device.sellers(), [seller.address]);

  await device.resume();
  assert.equal((await status(me)).onlyListed, true);
  assert.equal((await payFor(me, `${me.shop}/listed`)).delivered, true);
  // Without the kit's own check: the program refuses it, for the fee alone, and makes no record. One that was taken off is refused as well.
  for (const to of [stranger, other]) {
    const had = await chain.balance(me.wallet.address);
    assert.equal((await attempt(me, to, 1_000_000n)).refused.code, 7122);
    assert.deepEqual([had - await chain.balance(me.wallet.address), await chain.balance(to)], [5_000n, 0n]);
  }
  assert.equal(await chain.recipient(me.vault, stranger), null);
  await device.setSeller(wallet, seller.address, false);
  const had = await chain.balance(me.wallet.address), paid = await counter();
  await assert.rejects(payFor(me, `${me.shop}/removed`), (e) => e.name === 'NotPaid' && /only to the sellers on a list/.test(e.message) && e.message.includes(seller.address));
  assert.deepEqual([await chain.balance(me.wallet.address), await counter()], [had, paid], 'no fee and no payment');

  // The agent cannot list anybody. And a switch that was signed before a stop dies with it, so it cannot start the vault again.
  const v = await device.read(), where = { genesis: network.genesis, program: network.program, vault: v.address, origin: v.origin }, at = { counter: v.counter, until: (await chain.clock()) + 300n };
  const send = straight(chain, wallet);
  assert.match((await send('', await signs.setRecipient(me.key, where, at, wallet.address, stranger, 1))).error, /does not hold the key/);
  const early = await signs.setRules(key, where, at, { ...v.rules, listedOnly: false });
  await device.stop();
  assert.match((await send('', early)).error, /something else was signed first/);
  assert.deepEqual([(await device.read()).rules.running, (await device.read()).rules.listedOnly], [false, true]);

  await device.resume();
  await device.setOnlyListed(false);
  assert.equal((await attempt(me, stranger, 1_000_000n)).refused, null, 'off means anybody, within the limits');
});
