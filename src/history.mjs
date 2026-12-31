// What happened to a vault, read from Solana's own record of its transactions. Works in Node and in a browser.
import { getBase58Encoder } from '@solana/kit';
import { parseRules, SYSTEM, TAG, toAddress } from './vendor/guard.mjs';

// For each instruction that needs the owner or moves money: length of the data, place of the vault among the accounts, place of the other
// address, and where in the data the owner's counter is.
const KNOWN = {
  [TAG.setRules]: ['limits', 789, 0, null, 107], [TAG.setRecipient]: ['listed', 716, 1, null, 34], [TAG.withdraw]: ['sent', 691, 0, 2, 9], [TAG.close]: ['emptied', 683, 0, 2, 1],
  [TAG.stop]: ['stopped', 683, 0, null, 1], [TAG.stopWithCode]: ['stopped', 33, 0], [TAG.resume]: ['started', 715, 0, null, 33], [TAG.pay]: ['paid', 723, 1, 3], [TAG.approve]: ['approved', 675, 0, 3, 1], [TAG.deposit]: ['received', 9, 1, 0],
};
const OUT = ['paid', 'sent', 'emptied', 'approved'];

/**
 * What one transaction did to the vault, as [{ kind, amount, who, counter, data, rules, status }]. `tx` is getTransaction's answer with encoding
 * "json". A transaction that failed did nothing. `amount` is null where the transaction does not say it for sure.
 */
export function eventsIn(tx, program, vault) {
  if (!tx?.meta || tx.meta.err !== null) return [];
  const { meta, transaction: { message } } = tx, keys = [...message.accountKeys, ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])];
  const b58 = getBase58Encoder(), change = (address) => { const i = keys.indexOf(address); return i < 0 ? 0n : BigInt(meta.postBalances[i]) - BigInt(meta.preBalances[i]) + (i === 0 ? BigInt(meta.fee) : 0n); };
  const found = [];
  for (const i of [...message.instructions, ...(meta.innerInstructions ?? []).flatMap((x) => x.instructions)]) {
    const data = new Uint8Array(b58.encode(i.data)), view = new DataView(data.buffer, data.byteOffset, data.byteLength), at = (n) => keys[i.accounts[n]];
    if (keys[i.programIdIndex] === SYSTEM && data.length === 12 && view.getUint32(0, true) === 2 && at(1) === vault && at(0) !== vault) found.push({ kind: 'received', amount: view.getBigUint64(4, true), who: at(0), inside: true });
    // Another vault of this program paid this one.
    if (keys[i.programIdIndex] === program && data[0] === TAG.pay && data.length === 723 && at(3) === vault && at(1) !== vault) found.push({ kind: 'received', amount: view.getBigUint64(1, true), who: at(1) });
    const [kind, length, vaultAt, whoAt = null, counterAt = null] = (keys[i.programIdIndex] === program && KNOWN[data[0]]) || [];
    if (!kind || data.length !== length || at(vaultAt) !== vault) continue;
    found.push({ kind, data, who: whoAt === null ? null : at(whoAt), amount: ['paid', 'sent', 'received'].includes(kind) ? view.getBigUint64(1, true) : null, counter: counterAt === null ? null : view.getBigUint64(counterAt, true),
      ...(kind === 'limits' && { rules: parseRules(data.slice(1, 107)) }), ...(kind === 'listed' && { who: toAddress(data.slice(1, 33)), status: data[33] }) });
  }
  // A deposit through the vault program has an ordinary transfer inside. It is one arrival, not two.
  const events = found.filter((e) => !(e.inside && found.some((d) => d.data && d.kind === 'received' && d.amount === e.amount && d.who === e.who)));
  // What the named amounts leave open: an approval or an emptied vault, whose instruction has no amount, or SOL that came in by another way.
  const rest = change(vault) - events.reduce((sum, e) => sum + (OUT.includes(e.kind) ? -(e.amount ?? 0n) : e.kind === 'received' ? e.amount : 0n), 0n), open = events.filter((e) => OUT.includes(e.kind) && e.amount === null);
  if (open.length === 1 && rest < 0n && change(open[0].who) === -rest) open[0].amount = -rest;
  if (!open.length && rest > 0n) events.push({ kind: 'received', amount: rest, who: null });
  return events;
}

/** Less than this that comes in is not listed one by one. Anybody can send such crumbs, to push other lines out or to show a false address. */
export const CRUMB = 100_000n;

/**
 * The last things that moved money or changed the rules, newest first. It asks one question at a time and never insists: if the server refuses, it
 * returns what it has with `failed`. `known` keeps what was read, by signature, for the next time. `halt` ends it early, because something more
 * important wants to ask. `cut` says that there is more than was looked at.
 */
export async function history({ url, program, vault, known = new Map(), want = 10, most = 30, pause = 120, halt = () => false }) {
  const ask = async (method, ...params) => {
    const answer = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(12_000) });
    if (!answer.ok) throw new Error('refused');
    const { result, error } = await answer.json();
    if (error) throw new Error('refused');
    return result;
  };
  const list = []; let crumbs = 0, failed = false, cut = false;
  try {
    const all = await ask('getSignaturesForAddress', vault, { commitment: 'confirmed', limit: 200 }), good = all.filter((x) => !x.err);
    let read = 0;
    for (const { signature, blockTime } of good) {
      if (list.length >= want) break;
      if (++read > most) { cut = true; break; }
      if (halt()) return { list, crumbs, failed, cut, halted: true };
      let got = known.get(signature);
      if (!got) {
        const tx = await ask('getTransaction', signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 });
        // The server names it but does not have it yet. A gap must not look like a complete list.
        if (!tx) { failed = true; continue; }
        got = eventsIn(tx, program, vault).map(({ data, ...e }) => ({ ...e, signature, time: tx.blockTime ?? blockTime ?? null }));
        known.set(signature, got);
        await new Promise((r) => setTimeout(r, pause));
      }
      for (const e of got.toReversed()) if (e.kind === 'received' && e.amount < CRUMB) crumbs++; else list.push(e);
    }
    // Every vault begins with its first limits. A list that ends without them comes from a server that has dropped what is older.
    cut ||= list.length < want && !list.some((e) => e.kind === 'limits' && e.counter === 0n);
  } catch { failed = true; }
  return { list: list.slice(0, want), crumbs, failed, cut };
}
