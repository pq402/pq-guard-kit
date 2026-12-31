// Version 5 of Solana's validator no longer has the search `getProgramAccounts`. Then the list of sellers and the open requests come from the vault's
// own history, and a history with a gap must never look like a whole list. Needs no network.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { connect, DEVNET, must, walletFrom } from '../src/net.mjs';
import { ownerDevice, ownerFrom } from '../src/owner.mjs';
import { addKey, agent, create, encodeRequest, owner, vaultAddress } from '../src/vendor/guard.mjs';
import { fakeDevnet } from './fake-devnet.mjs';

const program = DEVNET.program, closers = [], no = { error: { code: -32601, message: 'Method not found' } }, gap = /does not show enough of the history/;
after(() => Promise.all(closers.map((close) => close())));
const someone = async () => (await walletFrom(randomBytes(32))).address;

/** A vault with one seller on its list and two open requests. `f.old(change)` makes the server one without the search, and `change` alters its history. */
async function ready() {
  const f = await fakeDevnet(); closers.push(f.close); const chain = connect({ rpc: f.url, genesis: DEVNET.genesis, program }), w = await walletFrom(randomBytes(32)), key = ownerFrom(randomBytes(32)), its = ownerFrom(randomBytes(32)); f.add(w.address, 1e9);
  const vault = await vaultAddress(program, key.hash, 0), where = { genesis: DEVNET.genesis, program, vault, origin: new Uint8Array(32) }, shop = await someone(), until = (await chain.clock()) + 600n;
  await must(chain, w, [await addKey(program, w.address, key.publicKey)]); await must(chain, w, [await create(program, w.address, DEVNET.genesis, key.hash, 0)]);
  await must(chain, w, [await owner.setRecipient(key, where, { counter: 0n, until }, w.address, shop, 1)]);
  for (const id of [1n, 2n]) await must(chain, w, [await agent.request(its, where, w.address, encodeRequest({ recipient: shop, amount: 5n, until, reason: new Uint8Array(32), id }))]);
  const asked = []; let change = (_method, result) => result;
  const real = async (method, params) => { f.hook = null; const r = await (await fetch(f.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json(); f.hook = hook; return r.result; };
  const hook = async ({ method, params, reply }) => { asked.push(method); if (method === 'getProgramAccounts') { reply(no); return true; } if (!['getSignaturesForAddress', 'getTransaction'].includes(method)) return false; reply({ result: change(method, await real(method, params)) }); return true; };
  return { f, chain, vault, shop, key, asked, old: (to = (_m, r) => r) => { change = to; f.hook = hook; }, fresh: () => connect({ rpc: f.url, genesis: DEVNET.genesis, program }) };
}
const both = async (chain, vault) => [await chain.recipients(vault), (await chain.requests(vault)).map((r) => r.address).sort()];

test('sellers and requests are the same ones as with the search, and nothing is read twice', async () => {
  const { chain, vault, shop, asked, old } = await ready(), before = await both(chain, vault); assert.deepEqual([before[0].map((r) => [r.recipient, r.status]), before[1].length], [[[shop, 1]], 2]);
  old(); assert.deepEqual(await both(chain, vault), before); const read = asked.filter((x) => x === 'getTransaction').length; assert.ok(read > 3);
  assert.deepEqual(await both(chain, vault), before); assert.equal(asked.filter((x) => x === 'getTransaction').length, read); assert.equal(asked.filter((x) => x === 'getProgramAccounts').length, 1);
});
test('another error than "Method not found" is an error, and not a reason to read the history', async () => {
  const { f, chain, vault } = await ready(), asked = []; f.hook = ({ method, reply }) => { asked.push(method); if (method !== 'getProgramAccounts') return false; reply({ error: { code: -32010, message: 'not here' } }); return true; };
  await assert.rejects(chain.recipients(vault), /not here/); assert.deepEqual(asked, ['getProgramAccounts']);
});
test('a history that begins too late, or lacks a transaction, is no list, and the switch is not signed on it', async () => {
  const { vault, key, old, fresh, f } = await ready(), device = ownerDevice({ site: 'http://127.0.0.1:9', network: { rpc: f.url, genesis: DEVNET.genesis, program }, key, carry: async () => assert.fail('something was signed') });
  for (const change of [(m, r) => (m === 'getSignaturesForAddress' ? r.slice(0, 1) : r), (m, r) => (m === 'getSignaturesForAddress' ? [] : r), (() => { let n = 0; return (m, r) => (m === 'getTransaction' && ++n % 2 === 0 ? null : r); })()]) {
    old(change); await assert.rejects(fresh().recipients(vault), gap); await assert.rejects(fresh().requests(vault), gap); await assert.rejects(device.setOnlyListed(true), gap);
  }
});
test('requests need the last two days only, the list of sellers needs everything', async () => {
  const { vault, old, fresh } = await ready(), now = Math.floor(Date.now() / 1000);
  // The server has dropped how the vault was made, and shows something that is older than any open request.
  old((m, r) => (m === 'getSignaturesForAddress' ? r.slice(0, 3).map((x, i) => ({ ...x, blockTime: i < 2 ? now : now - 200_000 })) : r));
  assert.equal((await fresh().requests(vault)).length, 2); await assert.rejects(fresh().recipients(vault), gap);
});
