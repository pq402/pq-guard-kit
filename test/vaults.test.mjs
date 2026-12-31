// From vault to vault, with the real program. Runs against `npm run local`, like kit.test.mjs.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startShop } from '../local/shop.mjs';
import { attempt, getTestSol, loadNetwork, make, open, payFor, status } from '../src/agent.mjs';
import { history } from '../src/history.mjs';
import { connect, must, toBase64, transfer, walletFrom } from '../src/net.mjs';
import { ownerDevice, ownerFrom, straight } from '../src/owner.mjs';
import { addKey, agent as signs, approve, create, encodeRequest, keyAddress, newKey, owner, recipientAddress, vaultAddress } from '../src/vendor/guard.mjs';
import { checkVaultPayment, NETWORK, referenceOf } from '../src/x402.mjs';

const network = loadNetwork(), chain = connect(network), { program, genesis } = network, PRICE = 5_000_000n, LIMIT = { payment: 10_000_000n, day: 12_000_000n, days: 5 };
const dir = mkdtempSync(join(tmpdir(), 'guard-vaults-'));
const cli = (...args) => new Promise((done) => execFile(process.execPath, [join(import.meta.dirname, '../src/cli.mjs'), ...args], { env: process.env }, (error, out, err) => done({ code: error?.code ?? 0, out: out + err })));
const fresh = async () => (await walletFrom(randomBytes(32))).address;
/** A vault with an agent and an owner, each with a folder of its own, as two computers would have them. */
async function side(name) {
  const seed = randomBytes(32), key = ownerFrom(seed), agentDir = join(dir, name), ownerDir = join(dir, `${name}-owner`), device = ownerDevice({ site: network.site, network, key });
  let setup;
  const me = await make({ dir: agentDir, say() {}, showLink: (link) => { setup = device.setUp(link, LIMIT); } });
  await setup;
  mkdirSync(ownerDir);
  writeFileSync(join(ownerDir, 'owner.json'), JSON.stringify({ network: network.name, seed: toBase64(seed), agent: toBase64(me.key.hash) }));
  return { me, device, key, agentDir, vault: me.vault, owner: (...args) => cli('owner', ...args, '--owner-dir', ownerDir) };
}
let buyer, shop, url, wallet, other, server;
const whereOf = async (vault) => { const v = await chain.vault(vault); return { v, where: { genesis, program, vault, origin: v.origin } }; };
/** With `ask`, the kit has to say no as well, without a request on Solana or in the folder, and without a fee. */
async function asksNothing(path, why) {
  const fees = await chain.balance(buyer.me.wallet.address);
  await assert.rejects(payFor(buyer.me, `${url}${path}`, { ask: true }), (e) => e.name === 'NotPaid' && why.test(e.message));
  assert.deepEqual([await buyer.device.requests(), readdirSync(buyer.me.files.path).filter((f) => /^payment-|^requests/.test(f)), await chain.balance(buyer.me.wallet.address)], [[], [], fees]);
}
const until = async () => (await chain.clock()) + 100n;

before(async () => {
  await chain.check();
  buyer = await side('buyer'); shop = await side('shop');
  wallet = await walletFrom(randomBytes(32));
  await getTestSol(chain, wallet.address, 500_000_000n, () => {});
  // A third vault, that nobody has set up. Its owner has a key on Solana, like every vault's.
  const key = newKey();
  await must(chain, wallet, [await addKey(program, wallet.address, key.publicKey)]);
  await must(chain, wallet, [await create(program, wallet.address, genesis, key.hash, 0)]);
  other = await vaultAddress(program, key.hash, 0);
  const port = await new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port: free } = s.address(); s.close(() => done(free)); }); });
  // A process of its own, as a shop is. It gets the vault's address and no key.
  server = spawn(process.execPath, ['--input-type=module', '-e', `import { startShop } from ${JSON.stringify(new URL('../local/shop.mjs', import.meta.url).href)}; console.log(await startShop(${JSON.stringify({ port, ...network, vault: shop.vault })}));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  url = await new Promise((done, failed) => { server.stdout.once('data', (text) => done(String(text).trim())); server.once('exit', () => failed(new Error('The shop did not start'))); });
});
after(() => { server?.kill(); rmSync(dir, { recursive: true, force: true }); });

test('the shop needs a real vault and no key of it', async () => {
  for (const address of [await fresh(), await keyAddress(program, shop.key.hash), program]) await assert.rejects(startShop({ port: 1, ...network, vault: address }), /not a vault of this program/);
  assert.match((await shop.owner('stop')).out, /The vault is stopped/, 'it only has to receive, so its own agent key can pay nothing');
});

test('an unlisted vault is refused, by the kit before a fee and by the program', async () => {
  const had = await chain.balance(shop.vault), fees = await chain.balance(buyer.me.wallet.address);
  await assert.rejects(payFor(buyer.me, `${url}/report`), (e) => e.name === 'NotPaid' && /paid into a vault/.test(e.message) && /put it on the list/.test(e.message) && e.message.includes(shop.vault));
  assert.equal(await chain.balance(buyer.me.wallet.address), fees);
  assert.equal((await attempt(buyer.me, shop.vault, PRICE)).refused.code, 7112);
  await asksNothing('/report', /paid into a vault.*put it on the list/);
  await buyer.device.setOnlyListed(true);
  assert.equal((await buyer.device.read()).rules.listedOnly, true);
  assert.equal((await attempt(buyer.me, shop.vault, PRICE)).refused.code, 7122);
  await assert.rejects(payFor(buyer.me, `${url}/report`), /only to the sellers on a list/);
  await asksNothing('/report', /paid into a vault.*put it on the list/); await asksNothing('/expensive', /paid into a vault.*put it on the list/);
  assert.equal(await chain.balance(shop.vault), had);
});

test('the owner can list another vault and nothing else that is no ordinary wallet', async () => {
  const { counter } = await buyer.device.read(), nobody = await vaultAddress(program, new Uint8Array(randomBytes(32)), 0);
  assert.deepEqual(await buyer.device.kind(await fresh()), { vault: null });
  assert.deepEqual((await buyer.device.kind(shop.vault)).vault.owner, shop.key.hash);
  const refused = {
    'their own vault': [buyer.vault, /your own vault/], 'a vault that nobody has made': [nobody, /not a vault of this program/], 'the key account of a vault': [await keyAddress(program, shop.key.hash), /not a vault of this program/],
    'a record of a payment': [await recipientAddress(program, buyer.vault, shop.vault), /not a vault of this program/], 'the program': [program, /not a vault of this program/],
  };
  for (const [name, [address, why]] of Object.entries(refused)) { await assert.rejects(buyer.device.kind(address), why, name); await assert.rejects(buyer.device.setSeller(wallet, address, true), why, name); }
  const said = await buyer.owner('sellers', 'add', buyer.vault);
  assert.equal(said.code, 1); assert.match(said.out, /your own vault/);

  // A Solana server that shows a real vault's data under a mistyped address, or that hides the owner's key.
  let lie;
  const proxy = createServer(async (q, a) => {
    let body = ''; for await (const part of q) body += part;
    const asked = JSON.parse(body), changed = asked.method === 'getAccountInfo' ? lie(asked) : asked;
    a.writeHead(200, { 'content-type': 'application/json' }).end(changed ? await (await fetch(network.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(changed) })).text() : JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: null } }));
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  try {
    const lied = ownerDevice({ site: network.site, network: { ...network, rpc: `http://127.0.0.1:${proxy.address().port}` }, key: buyer.key }), keyAccount = await keyAddress(program, shop.key.hash);
    lie = (q) => (q.params[0] === nobody ? { ...q, params: [shop.vault, q.params[1]] } : q);
    await assert.rejects(lied.kind(nobody), /not a vault of this program/, 'the address does not follow from the owner in the data');
    lie = (q) => (q.params[0] === keyAccount ? null : q);
    await assert.rejects(lied.kind(shop.vault), /not a vault of this program/, 'no key of its owner');
  } finally { proxy.close(); proxy.closeAllConnections(); }
  assert.equal((await buyer.device.read()).counter, counter, 'nothing of this was signed for');

  await buyer.device.setSeller(wallet, shop.vault, true);
  await buyer.device.setSeller(wallet, shop.vault, false);
  const r = await buyer.owner('sellers', 'add', shop.vault);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /is a vault of this program, not an ordinary wallet.*compare the whole address.*cannot pay it.*On your list now: \w+, a vault.*On your list:\s+\w+ {2}a vault/s);
  assert.deepEqual(await buyer.device.sellers(), [shop.vault]);
});

test('the agent pays the shop\'s vault: nothing touches another wallet, and the limits count it', async () => {
  const at = async () => ({ buyer: await chain.balance(buyer.vault), shop: await chain.balance(shop.vault), fees: await chain.balance(buyer.me.wallet.address), left: (await status(buyer.me)).left }), had = await at(), shopWas = await chain.vault(shop.vault);
  const r = await payFor(buyer.me, `${url}/report`);
  assert.equal(r.delivered, true, r.problem); assert.match(r.body, /402 is a status code/);
  const last = async (vault) => { const { kind, amount, who } = (await history({ url: network.rpc, program, vault, want: 1 })).list[0]; return { kind, amount, who }; };
  assert.deepEqual([await last(buyer.vault), await last(shop.vault)], [{ kind: 'paid', amount: PRICE, who: shop.vault }, { kind: 'received', amount: PRICE, who: buyer.vault }]);
  assert.deepEqual(await at(), { buyer: had.buyer - PRICE, shop: had.shop + PRICE, fees: had.fees - 5_000n, left: had.left - PRICE }, 'the owner paid for the record when listing');
  assert.equal((await chain.recipient(buyer.vault, shop.vault)).window.spent.reduce((a, b) => a + b), PRICE);
  const { balance: _a, ...now } = await chain.vault(shop.vault), { balance: _b, ...was } = shopWas;
  assert.deepEqual(now, was, 'only the balance of the shop\'s vault changed');
  const tx = await chain.transaction(r.transaction), keys = tx.transaction.message.accountKeys;
  const moved = Object.fromEntries(keys.map((k, i) => [k, tx.meta.postBalances[i] - tx.meta.preBalances[i]]).filter(([, n]) => n));
  assert.deepEqual(moved, { [buyer.me.wallet.address]: -5000, [buyer.vault]: -Number(PRICE), [shop.vault]: Number(PRICE) });
  assert.deepEqual([tx.transaction.message.header.numRequiredSignatures, keys[0], tx.meta.innerInstructions.length], [1, buyer.me.wallet.address, 0]);
});

/** A payment with the agent's Falcon key, carried by any wallet, together with other instructions. */
async function payment(to, payTo = to, carrier = wallet, more = []) {
  const { v, where } = await whereOf(buyer.vault), end = await until();
  const fields = { network: NETWORK, program, vault: buyer.vault, payTo, amount: '1000000', asset: 'SOL', resource: `${url}/x`, nonce: toBase64(randomBytes(16)), expiresAt: new Date(Number(end + 500n) * 1000).toISOString() };
  const instruction = await signs.pay(buyer.me.key, where, { counter: v.agentCounter, until: end }, carrier.address, to, 1_000_000n, referenceOf(fields));
  return { fields, instruction, land: async (changed = instruction) => { const ready = await chain.prepare(carrier, [changed, ...more]); return chain.land(ready); } };
}
const seen = async (signature, fields) => checkVaultPayment(await chain.transaction(signature), signature, { program, payTo: shop.vault, amount: '1000000', resource: `${url}/x`, fields });

test('the seller accepts a payment to exactly its vault', async () => {
  const right = await payment(shop.vault), landed = await right.land();
  assert.equal(landed.err, null, 'any wallet can carry it, so the fee wallet has no say');
  assert.equal((await seen(landed.signature, right.fields)).paid, true);
  assert.equal((await seen(landed.signature, { ...right.fields, payTo: other })).reason, 'pay_to_mismatch');
  assert.equal((await seen(landed.signature, { ...right.fields, vault: shop.vault })).reason, 'unexpected_transaction_contents');
  await buyer.device.setSeller(wallet, other, true);
  const wrong = await payment(other, shop.vault), there = await wrong.land();
  assert.equal(there.err, null);
  assert.equal((await seen(there.signature, wrong.fields)).reason, 'unexpected_transaction_contents', 'another vault was paid');
});

test('any other wallet, or a thief with the fee wallet, can carry or disturb a payment, but not change it', async () => {
  const { land, instruction, fields } = await payment(shop.vault, shop.vault, wallet, [transfer(wallet.address, shop.vault, 1n)]), had = await chain.balance(shop.vault);
  const swap = async (n, address) => ({ ...instruction, accounts: await Promise.all(instruction.accounts.map(async (a, i) => (i === n ? { ...a, address } : i === 4 && n === 3 ? { ...a, address: await recipientAddress(program, buyer.vault, address) } : a))) });
  const code = (r) => r.err?.InstructionError?.[1]?.Custom;
  assert.equal(code(await land(await swap(3, other))), 7100, 'another recipient');
  const more = { ...instruction, data: Uint8Array.from(instruction.data) }; more.data[1] ^= 1;
  assert.equal(code(await land(more)), 7100, 'another amount');
  // Carried with one more instruction that names the shop: the money arrives, and the shop's check does not take it.
  const landed = await land();
  assert.equal(landed.err, null);
  assert.equal(await chain.balance(shop.vault), had + 1_000_001n);
  assert.equal((await seen(landed.signature, fields)).reason, 'unexpected_transaction_contents');
  assert.equal(code(await land()), 7101, 'once');
  // The fee wallet has an ordinary key. Whoever has that empties it, and the agent cannot pay until somebody fills it again. The vault keeps its money.
  const fees = buyer.me.wallet, vaultHad = await chain.balance(buyer.vault), all = await chain.balance(fees.address) - 5_000n;
  await must(chain, fees, [transfer(fees.address, wallet.address, all)]);
  await assert.rejects(payFor(buyer.me, `${url}/report`), /The agent's own wallet has 0 SOL and needs at least/);
  assert.equal(await chain.balance(buyer.vault), vaultHad);
  await must(chain, wallet, [transfer(wallet.address, fees.address, all)]);
});

test('over the limits, the text says that an approval cannot pay a vault, and that is true', async () => {
  await assert.rejects(payFor(buyer.me, `${url}/expensive`), /limit per payment.*paid into a vault, and an approval by the owner cannot pay a vault\. Only new limits/);
  await assert.rejects(payFor(buyer.me, `${url}/report`), /limit for 24 hours.*an approval by the owner cannot pay a vault/);
  await asksNothing('/expensive', /limit per payment.*an approval by the owner cannot pay a vault/); await asksNothing('/report', /limit for 24 hours.*an approval by the owner cannot pay a vault/);
  const { v, where } = await whereOf(buyer.vault), had = await chain.balance(shop.vault), body = encodeRequest({ recipient: shop.vault, amount: PRICE, until: await until(), reason: randomBytes(32), id: 1n });
  await must(chain, wallet, [await signs.request(buyer.me.key, where, wallet.address, body)]);
  // Whoever has the agent's key can file one all the same. The owner's device signs nothing for it, and the program would refuse it.
  await assert.rejects(buyer.device.approve(body), /an approval can pay ordinary wallets only. Nothing was signed/); assert.equal((await buyer.device.read()).counter, v.counter);
  const signature = await owner.signApproval(buyer.key, where, v.counter, body);
  const { err } = await chain.land(await chain.prepare(wallet, [await approve(where, buyer.key.hash, v.counter, body, signature)]));
  assert.equal(err.InstructionError[1].Custom, 7112);
  const at = { counter: v.counter, until: await until() }, send = straight(chain, wallet);
  assert.match((await send('', await owner.withdraw(buyer.key, where, at, shop.vault, PRICE))).error, /cannot be paid/);
  assert.match((await send('', await owner.close(buyer.key, where, at, shop.vault))).error, /cannot be paid/);
  assert.equal(await chain.balance(shop.vault), had);
  // A seller with an ordinary wallet can still be asked for.
  assert.equal((await payFor(buyer.me, `${network.shop}/expensive`, { ask: true })).waiting, true);
});

test('the shop\'s owner takes money out of the stopped vault, and its agent cannot', async () => {
  const to = await fresh(), had = await chain.balance(shop.vault);
  assert.equal((await attempt(await open(shop.agentDir), to, PRICE)).refused.code, 7118);
  const r = await shop.owner('withdraw', to, '0.005');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([await chain.balance(to), await chain.balance(shop.vault)], [PRICE, had - PRICE]);
});
