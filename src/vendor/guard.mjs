// Everything in INTERFACE.md as code: addresses, messages, instructions, account layouts, limits, attempts. No network and no files.
// Works in Node and in a browser. @noble/post-quantum (Falcon) has not been independently audited, and its signing is not constant-time.
import { AccountRole, getAddressDecoder, getAddressEncoder, getBase58Encoder, getProgramDerivedAddress } from '@solana/kit';
import { falcon512padded } from '@noble/post-quantum/falcon.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const SYSTEM = '11111111111111111111111111111111';
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
export const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
export const VAULT_LEN = 432, RECIPIENT_LEN = 288, REQUEST_LEN = 176, KEY_LEN = 5168;
export const MAX_AHEAD = 172_800n;
export const TAG = { addKey: 0, create: 1, setRules: 2, setRecipient: 3, withdraw: 4, close: 5, stop: 6, stopWithCode: 7, resume: 8, pay: 9, request: 10, approve: 11, clearRequest: 12, deposit: 13 };
export const ACTION = { setRules: 1, setRecipient: 2, withdraw: 3, close: 4, stop: 5, resume: 6, approve: 7, pay: 16, request: 17 };
export const ERRORS = {
  7100: 'The Falcon signature is not by the right key for exactly this action.', 7101: 'This signature was used already, or something else was signed first.',
  7102: 'The signature is out of date.', 7103: "The signature's end date is more than two days ahead.", 7104: 'An account is not at the address derived for it.',
  7105: 'This account is not a vault of this program.', 7106: 'This key account does not hold the key that has to sign.', 7107: 'This account is not a request to this vault.',
  7108: 'This account exists already.', 7109: 'These bytes are not a Falcon-512 public key.', 7110: 'The vault does not hold that much.', 7111: 'The amount is zero.',
  7112: 'This address cannot be paid.', 7113: 'The payment is too small for an account that is still empty.', 7114: 'The program was built for a different network.',
  7115: 'An account that has to be writable is read-only.', 7116: 'A counter cannot go any higher.', 7117: 'These rules contradict themselves.', 7118: 'The vault is stopped.',
  7119: 'The vault is stopped already.', 7120: "This is not the vault's stop code.", 7121: "The agent's end date has passed.", 7122: 'The owner has not listed this recipient.',
  7123: "The payment is under the owner's minimum per payment.", 7124: "The payment is over the owner's limit per payment.", 7125: "The payment would go over the owner's limit for 24 hours.",
  7126: 'The payment would go over the limit for this recipient in 24 hours.', 7127: 'This request was paid already.', 7128: 'This request has not run out yet.',
  7129: 'The rent goes back only to the wallet that paid it.',
};

const enc = getAddressEncoder(), dec = getAddressDecoder(), utf8 = new TextEncoder();
export const addressBytes = (a) => new Uint8Array(enc.encode(a));
export const toAddress = (b) => dec.decode(b);
export { sha256 };
const u32 = (v) => { const o = new Uint8Array(4); new DataView(o.buffer).setUint32(0, v, true); return o; };
const range = (v, lo, hi) => { v = BigInt(v); if (v < lo || v > hi) throw new RangeError(`${v} does not fit`); return v; };
export const u64 = (v) => { const o = new Uint8Array(8); new DataView(o.buffer).setBigUint64(0, range(v, 0n, 2n ** 64n - 1n), true); return o; };
export const i64 = (v) => { const o = new Uint8Array(8); new DataView(o.buffer).setBigInt64(0, range(v, -(2n ** 63n), 2n ** 63n - 1n), true); return o; };
export const concat = (...parts) => { const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { o.set(p, at); at += p.length; } return o; };
const sized = (b, n, what) => { if (b.length !== n) throw new RangeError(`${what} must be ${n} bytes, not ${b.length}`); return b; };
const view = (d) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const pda = async (program, ...seeds) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0];

// Addresses
export const keyAddress = (program, keyHash) => pda(program, utf8.encode('key'), sized(keyHash, 32, 'key hash'));
export const vaultAddress = (program, ownerHash, index = 0) => pda(program, utf8.encode('guard'), sized(ownerHash, 32, 'key hash'), u32(index));
export const recipientAddress = (program, vault, to) => pda(program, utf8.encode('to'), addressBytes(vault), addressBytes(to));
export const requestAddress = (program, vault, body) => pda(program, utf8.encode('request'), addressBytes(vault), sha256(sized(body, 88, 'request')));

// Accounts. Each returns null for anything that is not exactly such an account. The caller checks that the program owns it.
const magic = (d, text, len) => d.length === len && same(d.subarray(0, 8), utf8.encode(text));
const readWindow = (d, at) => ({ newest: view(d).getBigInt64(at, true), spent: Array.from({ length: 25 }, (_, i) => view(d).getBigUint64(at + 8 + 8 * i, true)) });
export const encodeRules = (r) => concat(sized(r.agent, 32, 'agent key hash'), sized(r.stopHash, 32, 'stop-code hash'), u64(r.minPayment), u64(r.maxPayment), u64(r.maxDay), u64(r.maxRecipientDay), i64(r.end), Uint8Array.of(r.listedOnly ? 1 : 0, r.running ? 1 : 0));
export function parseRules(d) {
  const v = view(d);
  return { agent: d.slice(0, 32), stopHash: d.slice(32, 64), minPayment: v.getBigUint64(64, true), maxPayment: v.getBigUint64(72, true), maxDay: v.getBigUint64(80, true), maxRecipientDay: v.getBigUint64(88, true), end: v.getBigInt64(96, true), listedOnly: d[104] === 1, running: d[105] === 1 };
}
export function parseVault(d) {
  if (!magic(d, 'PQGUARD1', VAULT_LEN)) return null;
  const v = view(d);
  return { counter: v.getBigUint64(8, true), agentCounter: v.getBigUint64(16, true), owner: d.slice(24, 56), origin: d.slice(56, 88), rules: parseRules(d.subarray(88, 194)), latest: v.getBigInt64(200, true), window: readWindow(d, 208), index: v.getUint32(416, true) };
}
export const STATUS = ['not listed', 'listed', 'blocked'];
export const parseRecipient = (d) => (magic(d, 'PQGTO__1', RECIPIENT_LEN) ? { status: d[8], vault: toAddress(d.slice(16, 48)), recipient: toAddress(d.slice(48, 80)), window: readWindow(d, 80) } : null);
export const encodeRequest = (r) => concat(addressBytes(r.recipient), u64(r.amount), i64(r.until), sized(r.reason, 32, 'reason'), u64(r.id));
export function parseRequestBody(d) { const v = view(d); return { recipient: toAddress(d.slice(0, 32)), amount: v.getBigUint64(32, true), until: v.getBigInt64(40, true), reason: d.slice(48, 80), id: v.getBigUint64(80, true) }; }
export const parseRequest = (d) => (magic(d, 'PQGREQ_1', REQUEST_LEN) ? { paid: d[8] !== 0, vault: toAddress(d.slice(16, 48)), payer: toAddress(d.slice(48, 80)), body: d.slice(80, 168), ...parseRequestBody(d.slice(80, 168)) } : null);
/** The chain's clock, from the data of the Clock sysvar account. */
export const parseClock = (d) => view(d).getBigInt64(32, true);

// What is left
export function spentIn24h(w, now) {
  const hour = now / 3600n;
  return w.spent.reduce((sum, amount, p) => {
    const of = w.newest - ((w.newest - BigInt(p)) % 25n + 25n) % 25n; // the largest hour up to the newest one that uses this place
    return of >= hour - 24n ? sum + amount : sum;
  }, 0n);
}
/** `recipient` may be null. `balance` and `rentMinimum` (for 432 bytes) are optional. */
export function limits(vault, recipient, clock, balance, rentMinimum) {
  const r = vault.rules, now = clock > vault.latest ? clock : vault.latest, max0 = (x) => (x > 0n ? x : 0n), min = (...a) => a.reduce((x, y) => (y < x ? y : x));
  const spent = spentIn24h(vault.window, now), left = max0(r.maxDay - spent);
  const spentThere = recipient ? spentIn24h(recipient.window, now) : 0n, leftThere = max0(r.maxRecipientDay - spentThere);
  const allowed = r.running && now <= r.end && (recipient?.status === 1 || (!r.listedOnly && recipient?.status !== 2));
  let next = allowed ? min(r.maxPayment, left, leftThere) : 0n;
  if (balance !== undefined && rentMinimum !== undefined) next = min(next, max0(balance - rentMinimum));
  if (next < r.minPayment) next = 0n;
  return { spent, left, spentThere, leftThere, next, running: r.running, ended: now > r.end };
}

// Signing
export function message({ action, genesis, program, vault, origin, keyHash, counter, until, body }) {
  return concat(utf8.encode('pq402-guard/v1'.padEnd(24, '\0')), Uint8Array.of(action), addressBytes(genesis), addressBytes(program), addressBytes(vault), sized(origin, 32, 'origin'), sized(keyHash, 32, 'key hash'), u64(counter), i64(until), sha256(body));
}
export function newKey() { const k = falcon512padded.keygen(); return { publicKey: k.publicKey, secretKey: k.secretKey, hash: sha256(k.publicKey) }; }
export const keyFrom = (publicKey, secretKey) => ({ publicKey, secretKey, hash: sha256(publicKey) });
/** `where` is { genesis, program, vault, origin }. */
export function sign(key, where, action, counter, until, body) {
  const digest = sha256(message({ ...where, action, keyHash: key.hash, counter, until, body }));
  const s = falcon512padded.sign(digest, key.secretKey);
  if (s.length !== 666 || !falcon512padded.verify(s, digest, key.publicKey)) throw new Error('the Falcon library made a signature that does not verify');
  return s;
}
export const stopHash = ({ program, vault, origin }, code) => sha256(concat(utf8.encode('pq402-guard/stop'), addressBytes(program), addressBytes(vault), origin, sized(code, 32, 'stop code')));

// Instructions. `payer` is an address. It has to sign the transaction.
const W = (address) => ({ address, role: AccountRole.WRITABLE }), R = (address) => ({ address, role: AccountRole.READONLY }), S = (address) => ({ address, role: AccountRole.WRITABLE_SIGNER });
const ix = (programAddress, accounts, tag, ...data) => ({ programAddress, accounts, data: concat(Uint8Array.of(tag), ...data) });
export const computeLimit = (units = 300_000) => ({ programAddress: COMPUTE_BUDGET, accounts: [], data: concat(Uint8Array.of(2), u32(units)) });
export const addKey = async (program, payer, publicKey) => ix(program, [S(payer), W(await keyAddress(program, sha256(publicKey))), R(SYSTEM)], TAG.addKey, sized(publicKey, 897, 'public key'));
export const create = async (program, payer, genesis, ownerHash, index = 0) => ix(program, [S(payer), W(await vaultAddress(program, ownerHash, index)), R(await keyAddress(program, ownerHash)), R(SYSTEM)], TAG.create, addressBytes(genesis), ownerHash, u32(index));
export const deposit = (program, from, vault, amount) => ix(program, [S(from), W(vault), R(SYSTEM)], TAG.deposit, u64(amount));
export const stopWithCode = (program, vault, code) => ix(program, [W(vault)], TAG.stopWithCode, sized(code, 32, 'stop code'));
export const clearRequest = (program, request, refund) => ix(program, [W(request), W(refund)], TAG.clearRequest);

const tail = (key, where, action, counter, until, body) => [u64(counter), i64(until), sign(key, where, action, counter, until, body)];
const EMPTY = new Uint8Array(0);
const shown = new WeakSet();
/**
 * Every stop code that the chain has seen for this vault, also in transactions that failed. `transactions` are all of the vault's, from
 * getTransaction with encoding 'json'; rpc.shownStopCodes() reads them. `more`: codes that you know were shown and may not have landed.
 */
export function stopCodesIn(transactions, program, more = []) {
  const b58 = getBase58Encoder(), out = more.map((c) => sized(c, 32, 'stop code'));
  for (const tx of transactions) {
    const m = tx?.transaction?.message;
    if (!m) throw new Error('a transaction is missing, so a stop code may be missing too');
    const keys = [...m.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
    for (const i of [...m.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((x) => x.instructions)]) {
      const d = keys[i.programIdIndex] === program ? new Uint8Array(b58.encode(i.data)) : EMPTY;
      if (d[0] === TAG.stopWithCode && d.length >= 33) out.push(d.slice(1, 33));
    }
  }
  shown.add(out);
  return out;
}
/** Throws if this stop-code hash belongs to a code that somebody may know. `codes` has to come from stopCodesIn() or rpc.shownStopCodes(). */
function freshStopHash(where, hash, codes) {
  if (sized(hash, 32, 'stop-code hash').every((x) => x === 0)) return; // no stop code at all
  if (!shown.has(codes)) throw new Error('first read which stop codes were shown already: rpc.shownStopCodes(program, vault)');
  if (codes.some((c) => stopHash(where, c).every((x, i) => x === hash[i]))) throw new Error('this stop code was shown before. Anyone could stop the vault with it. Make a new one');
}
/** The owner's instructions. `at` is { counter, until }. setRules and resume take `codes`, the codes shown before, unless the hash is zero. */
export const owner = {
  async setRules(key, w, at, rules, codes) {
    freshStopHash(w, rules.stopHash, codes);
    const b = encodeRules(rules), agent = rules.agent.some((x) => x) ? rules.agent : key.hash;
    return ix(w.program, [W(w.vault), R(await keyAddress(w.program, key.hash)), R(await keyAddress(w.program, agent))], TAG.setRules, b, ...tail(key, w, ACTION.setRules, at.counter, at.until, b));
  },
  async setRecipient(key, w, at, payer, recipient, status) {
    const b = concat(addressBytes(recipient), Uint8Array.of(status));
    return ix(w.program, [S(payer), W(w.vault), R(await keyAddress(w.program, key.hash)), W(await recipientAddress(w.program, w.vault, recipient)), R(SYSTEM)], TAG.setRecipient, b, ...tail(key, w, ACTION.setRecipient, at.counter, at.until, b));
  },
  withdraw: async (key, w, at, to, amount) => ix(w.program, [W(w.vault), R(await keyAddress(w.program, key.hash)), W(to)], TAG.withdraw, u64(amount), ...tail(key, w, ACTION.withdraw, at.counter, at.until, concat(addressBytes(to), u64(amount)))),
  close: async (key, w, at, to) => ix(w.program, [W(w.vault), R(await keyAddress(w.program, key.hash)), W(to)], TAG.close, ...tail(key, w, ACTION.close, at.counter, at.until, addressBytes(to))),
  stop: async (key, w, at) => ix(w.program, [W(w.vault), R(await keyAddress(w.program, key.hash))], TAG.stop, ...tail(key, w, ACTION.stop, at.counter, at.until, EMPTY)),
  async resume(key, w, at, newStopHash, codes) {
    freshStopHash(w, newStopHash, codes);
    return ix(w.program, [W(w.vault), R(await keyAddress(w.program, key.hash))], TAG.resume, newStopHash, ...tail(key, w, ACTION.resume, at.counter, at.until, newStopHash));
  },
  /** The owner's device signs from the request's content, so it needs no network. Returns only the 666-byte signature. */
  async signApproval(key, w, counter, body) {
    return sign(key, w, ACTION.approve, counter, parseRequestBody(body).until, concat(addressBytes(await requestAddress(w.program, w.vault, body)), body));
  },
};
export const approve = async (w, ownerHash, counter, body, signature) => ix(w.program, [W(w.vault), R(await keyAddress(w.program, ownerHash)), W(await requestAddress(w.program, w.vault, body)), W(parseRequestBody(body).recipient)], TAG.approve, u64(counter), signature);
/** The agent's instructions. */
export const agent = {
  async pay(key, w, at, payer, to, amount, reference = new Uint8Array(32)) {
    const signature = tail(key, w, ACTION.pay, at.counter, at.until, concat(addressBytes(to), u64(amount), sized(reference, 32, 'reference')));
    return ix(w.program, [S(payer), W(w.vault), R(await keyAddress(w.program, key.hash)), W(to), W(await recipientAddress(w.program, w.vault, to)), R(SYSTEM)], TAG.pay, u64(amount), reference, ...signature);
  },
  request: async (key, w, payer, body) => ix(w.program, [S(payer), R(w.vault), R(await keyAddress(w.program, key.hash)), W(await requestAddress(w.program, w.vault, body)), R(SYSTEM)], TAG.request, body, sign(key, w, ACTION.request, 0n, parseRequestBody(body).until, body)),
};

// Reading attempts from chain data
const NAMES = Object.keys(TAG), VAULT_AT = { 1: 1, 2: 0, 3: 1, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0, 9: 1, 10: 1, 11: 0, 13: 1 }, LENGTH = [898, 69, 789, 716, 691, 683, 683, 33, 715, 723, 755, 675, 1, 9];
/** What can take money or power. The others (deposit, addKey, create, clearRequest) are not attempts to rob anything. */
export const TAKES = new Set(['setRules', 'setRecipient', 'withdraw', 'close', 'resume', 'pay', 'request', 'approve']);
/**
 * What a transaction did or tried to do to one vault. `tx` is getTransaction's result with encoding 'json' and maxSupportedTransactionVersion 0, or null.
 * Returns [{ name, amount, recipient, status, code, reason, inner }]. `amount` is what the sender asked for: a claim, not a value.
 * status:
 *   'succeeded'    it happened. The only one that may ever be shown as a payment
 *   'refused'      the program said no here, for `reason`, and that made the transaction fail
 *   'failed'       it failed here for another reason, for example too little compute
 *   'rolled back'  it ran, but something else made the transaction fail, so it never happened
 *   'not run'      the transaction had failed before it got here
 */
export function attempts(tx, program, vault) {
  const m = tx?.transaction?.message, meta = tx?.meta;
  if (!m || !meta) return [];
  const b58 = getBase58Encoder(), out = [], err = meta.err ?? null;
  const keys = [...m.accountKeys, ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])];
  const failedAt = err?.InstructionError?.[0], custom = err?.InstructionError?.[1]?.Custom;
  const inner = new Map((meta.innerInstructions ?? []).map((x) => [x.index, x.instructions]));
  const read = (i, index, isInner) => {
    if (keys[i.programIdIndex] !== program) return;
    const d = new Uint8Array(b58.encode(i.data)), tag = d[0], name = NAMES[tag];
    if (!name || d.length !== LENGTH[tag] || keys[i.accounts[VAULT_AT[tag]]] !== vault) return;
    const amount = tag === TAG.pay || tag === TAG.withdraw || tag === TAG.deposit ? view(d).getBigUint64(1, true) : tag === TAG.request ? view(d).getBigUint64(33, true) : null;
    const recipient = (tag === TAG.pay ? keys[i.accounts[3]] : tag === TAG.withdraw || tag === TAG.close ? keys[i.accounts[2]] : tag === TAG.request ? toAddress(d.slice(1, 33)) : null) ?? null;
    let status = 'succeeded';
    if (err) status = failedAt === undefined || index < failedAt || (index === failedAt && isInner) ? 'rolled back' : index > failedAt ? 'not run' : custom in ERRORS ? 'refused' : 'failed';
    out.push({ name, amount, recipient, status, code: status === 'refused' ? custom : null, reason: status === 'refused' ? ERRORS[custom] : null, inner: isInner });
  };
  m.instructions.forEach((i, index) => { read(i, index, false); for (const x of inner.get(index) ?? []) read(x, index, true); });
  return out;
}
