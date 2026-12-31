// A small stand-in for Devnet: JSON-RPC on 127.0.0.1, wallets, and just enough of the vault program for `new`, `pay`, `rob` and the owner's
// commands. It does NOT check Falcon signatures, so it says nothing about the vault's safety. For what the kit does and says only.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { getBase58Decoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import { DEVNET } from '../src/net.mjs';
import { addressBytes, CLOCK, limits, parseRequest, parseVault, SYSTEM, TAG, toAddress } from '../src/vendor/guard.mjs';

export const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const PROGRAM_DATA = toAddress(new Uint8Array(32).fill(7));
const RENT = (bytes) => (bytes + 128) * 6960;
const b58 = (bytes) => getBase58Decoder().decode(bytes);
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The two accounts of a program under the upgradeable loader. */
export function programAccounts(code, { authority = false, owner = LOADER } = {}) {
  const pointer = Buffer.concat([Buffer.from([2, 0, 0, 0]), Buffer.from(addressBytes(PROGRAM_DATA))]);
  // The loader keeps the old authority's bytes behind the "none" mark, so they are not zero here either.
  const head = Buffer.alloc(45, 9); head.writeUInt32LE(3, 0); head.writeBigUInt64LE(123n, 4); head[12] = authority ? 1 : 0;
  return { [DEVNET.program]: { owner, lamports: 1, data: pointer }, [PROGRAM_DATA]: { owner: LOADER, lamports: 1, data: Buffer.concat([head, code]) } };
}
/** Which transaction is this? Its instructions, and its first signature. */
export function decode(wire) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire)), m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  return { signature: b58(Object.values(tx.signatures)[0]), keys: m.staticAccounts, header: m.header, instructions: m.instructions.map((i) => ({ program: m.staticAccounts[i.programAddressIndex], programIdIndex: i.programAddressIndex, indices: i.accountIndices ?? [], accounts: (i.accountIndices ?? []).map((n) => m.staticAccounts[n]), data: Buffer.from(i.data ?? []) })) };
}

export async function fakeDevnet({ accounts = {}, genesis = DEVNET.genesis, faucet = true, port: from = 19700 } = {}) {
  const fake = { genesis, faucet, height: 100, blocks: 0, accounts: new Map(Object.entries(accounts)), statuses: new Map(), transactions: new Map(), history: [], sent: [], calls: [], hook: null };
  const now = () => BigInt(Math.floor(Date.now() / 1000));
  const lamports = (a) => fake.accounts.get(a)?.lamports ?? 0;
  const add = (a, n) => { const x = fake.accounts.get(a) ?? { owner: SYSTEM, lamports: 0, data: Buffer.alloc(0) }; x.lamports += n; fake.accounts.set(a, x); };
  fake.add = add; fake.balance = lamports;
  const refuse = (code) => { throw { InstructionError: [1, { Custom: code }] }; };
  const makeAccount = (payer, a, data) => { if (fake.accounts.has(a)) refuse(7108); add(payer, -RENT(data.length)); fake.accounts.set(a, { owner: DEVNET.program, lamports: RENT(data.length), data }); };
  /** The vault's record of one address. The program makes it with the first payment, or when the owner lists the address. */
  const record = (payer, vault, to, a) => { if (!fake.accounts.has(a)) { const r = Buffer.alloc(288); r.write('PQGTO__1'); r.set(addressBytes(vault), 16); r.set(addressBytes(to), 48); makeAccount(payer, a, r); } return fake.accounts.get(a).data; };
  function run({ program, accounts: a, data: d }) {
    if (program === SYSTEM && d.readUInt32LE(0) === 2) { const n = Number(d.readBigUInt64LE(4)); if (lamports(a[0]) < n) throw { InstructionError: [1, { Custom: 1 }] }; add(a[0], -n); add(a[1], n); return; }
    if (program !== DEVNET.program) return;
    const tag = d[0], v = fake.accounts.get(a[[TAG.pay, TAG.deposit, TAG.setRecipient, TAG.request].includes(tag) ? 1 : 0])?.data;
    const ownerActed = (by = 1n) => v.writeBigUInt64LE(v.readBigUInt64LE(8) + by, 8);
    if (tag === TAG.addKey) makeAccount(a[0], a[1], Buffer.alloc(5168));
    else if (tag === TAG.create) { const n = Buffer.alloc(432); n.write('PQGUARD1'); d.copy(n, 24, 33, 65); n.fill(5, 56, 88); makeAccount(a[0], a[1], n); }
    else if (tag === TAG.deposit) { const n = Number(d.readBigUInt64LE(1)); add(a[0], -n); add(a[1], n); }
    else if (tag === TAG.setRules) { d.copy(v, 88, 1, 107); ownerActed(); }
    else if (tag === TAG.setRecipient) { record(a[0], a[1], toAddress(new Uint8Array(d.subarray(1, 33))), a[3])[8] = d[33]; ownerActed(); }
    else if (tag === TAG.stop) { v[88 + 105] = 0; ownerActed(2n ** 32n); }
    else if (tag === TAG.resume) { v[88 + 105] = 1; ownerActed(); }
    else if (tag === TAG.withdraw) { const n = Number(d.readBigUInt64LE(1)); add(a[0], -n); add(a[2], n); ownerActed(); }
    else if (tag === TAG.request) { const r = Buffer.alloc(176); r.write('PQGREQ_1'); r.set(addressBytes(a[1]), 16); r.set(addressBytes(a[0]), 48); r.set(d.subarray(1, 89), 80); makeAccount(a[0], a[3], r); }
    else if (tag === TAG.approve) {
      const q = fake.accounts.get(a[2]).data, r = parseRequest(new Uint8Array(q));
      if (d.readBigUInt64LE(1) !== v.readBigUInt64LE(8)) refuse(7101);
      if (!v[88 + 105]) refuse(7118);
      if (r.paid) refuse(7127);
      if (a[3] !== r.recipient) refuse(7112);
      if (r.amount > BigInt(lamports(a[0]) - RENT(432))) refuse(7110);
      q[8] = 1; add(a[0], -Number(r.amount)); add(a[3], Number(r.amount)); ownerActed();
    } else if (tag === TAG.pay) {
      const vault = parseVault(new Uint8Array(v)), amount = d.readBigUInt64LE(1), left = limits(vault, null, now());
      if (!vault.rules.running) refuse(7118);
      if (left.ended) refuse(7121);
      // Before the limits, as in the program.
      const status = fake.accounts.get(a[4])?.data[8] ?? 0;
      if (status === 2 || (vault.rules.listedOnly && status !== 1)) refuse(7122);
      if (amount > vault.rules.maxPayment) refuse(7124);
      if (amount > left.left) refuse(7125);
      if (amount > BigInt(lamports(a[1]) - RENT(432))) refuse(7110);
      record(a[0], a[1], a[3], a[4]).writeBigInt64LE(now() / 3600n, 80);
      add(a[1], -Number(amount)); add(a[3], Number(amount));
      v.writeBigUInt64LE(vault.agentCounter + 1n, 16);
      const hour = now() / 3600n, at = 216 + 8 * Number(hour % 25n);
      v.writeBigInt64LE(hour, 208); v.writeBigUInt64LE(v.readBigUInt64LE(at) + amount, at);
    }
  }
  const snapshot = () => new Map([...fake.accounts].map(([k, x]) => [k, { ...x, data: Buffer.from(x.data) }]));
  function execute(wire, keep) {
    const tx = decode(wire), before = snapshot(), pre = tx.keys.map(lamports);
    let err = null;
    if (!fake.accounts.has(tx.keys[0])) return { err: 'InvalidAccountForFee' }; // What Devnet says. A local validator says AccountNotFound.
    add(tx.keys[0], -5000);
    const paid = snapshot();
    try { tx.instructions.forEach(run); } catch (e) { if (e instanceof Error) throw e; err = e; fake.accounts = paid; }
    const post = tx.keys.map(lamports);
    if (!keep) { fake.accounts = before; return { err }; }
    fake.statuses.set(tx.signature, { slot: 1, confirmations: null, err, confirmationStatus: 'finalized' });
    fake.transactions.set(tx.signature, { slot: 1, blockTime: Number(now()), transaction: { signatures: [tx.signature], message: { accountKeys: tx.keys, header: tx.header, instructions: tx.instructions.map((i) => ({ programIdIndex: i.programIdIndex, accounts: i.indices, data: b58(i.data) })) } }, meta: { err, fee: 5000, preBalances: pre, postBalances: post, innerInstructions: [], loadedAddresses: { writable: [], readonly: [] } } });
    fake.history.unshift({ tx, err });
    return { err };
  }
  const shown = (a) => {
    if (a === CLOCK) { const data = Buffer.alloc(40); data.writeBigInt64LE(now(), 32); return { owner: 'Sysvar1111111111111111111111111111111111111', lamports: 1, data: [data.toString('base64'), 'base64'] }; }
    const x = fake.accounts.get(a);
    return x ? { owner: x.owner, lamports: x.lamports, data: [Buffer.from(x.data).toString('base64'), 'base64'] } : null;
  };
  const methods = {
    getGenesisHash: () => fake.genesis,
    getAccountInfo: (a) => ({ value: shown(a) }),
    getMultipleAccounts: (list) => ({ value: list.map(shown) }),
    getProgramAccounts: (program, { filters }) => [...fake.accounts].filter(([, x]) => x.owner === program && filters.every((f) => (f.dataSize ? x.data.length === f.dataSize : x.data.subarray(f.memcmp.offset, f.memcmp.offset + 32).equals(Buffer.from(addressBytes(f.memcmp.bytes)))))).map(([pubkey]) => ({ pubkey, account: shown(pubkey) })),
    getBalance: (a) => ({ value: lamports(a) }),
    getMinimumBalanceForRentExemption: RENT,
    getBlockHeight: () => fake.height,
    getLatestBlockhash: () => ({ value: { blockhash: toAddress(Uint8Array.from({ length: 32 }, (_, i) => (i < 4 ? i === 0 ? ++fake.blocks & 255 : 1 : 3))), lastValidBlockHeight: fake.height + 150 } }),
    getSignatureStatuses: ([s]) => ({ value: [fake.statuses.get(s) ?? null] }),
    getTransaction: (s) => fake.transactions.get(s) ?? null,
    getSignaturesForAddress: (a) => fake.history.filter(({ tx }) => tx.keys.includes(a)).map(({ tx, err }) => ({ signature: tx.signature, err })),
    simulateTransaction: (wire) => ({ value: execute(wire, false) }),
    sendTransaction: (wire) => { fake.sent.push(wire); const { signature } = decode(wire); if (!fake.statuses.has(signature)) execute(wire, true); return signature; },
    requestAirdrop: (a, n) => { if (!fake.faucet) throw { code: -32603, message: 'Internal error' }; add(a, n); return 'airdrop'; },
  };
  const server = createServer(async (q, s) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
    if (q.method === 'OPTIONS') return s.writeHead(204, cors).end();
    let body = ''; for await (const p of q) body += p;
    const { method, params } = JSON.parse(body);
    fake.calls.push({ method, params, at: Date.now() });
    const reply = (o, status = 200, headers = {}) => s.writeHead(status, { 'content-type': 'application/json', ...cors, ...headers }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...o }));
    try { if (await fake.hook?.({ method, params, reply, response: s })) return; reply({ result: methods[method](...params) }); } catch (e) { reply({ error: e instanceof Error ? { code: -32000, message: e.stack } : e }); }
  });
  // Ports 19700 to 19779, unless a test names others. The page and the shop of `npm run devnet` take higher ones in the tests.
  for (let port = from; ; port++) {
    if (port >= from + 80) throw new Error(`No free port from ${from} to ${from + 79}`);
    try { await new Promise((r, x) => server.once('error', x).listen(port, '127.0.0.1', r)); fake.url = `http://127.0.0.1:${port}`; break; } catch (e) { if (e.code !== 'EADDRINUSE') throw e; server.removeAllListeners('listening'); }
  }
  fake.count = (method) => fake.calls.filter((c) => c.method === method).length;
  fake.close = () => { server.close(); server.closeAllConnections(); };
  return fake;
}
