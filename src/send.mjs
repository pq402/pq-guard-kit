// Sending from the vault, on the owner's device: checks before the owner's key signs, and a record that lasts until the outcome is known, so
// that nobody sends twice because the first answer got lost. Works in Node and in a browser.
import { isAddress, isOffCurveAddress } from '@solana/kit';
import { eventsIn } from './history.mjs';
import { fromBase64, sol, toBase64 } from './net.mjs';
import { bySite, ownerDevice } from './owner.mjs';
import { SYSTEM, VAULT_LEN } from './vendor/guard.mjs';

const refuse = (text) => { throw new Error(`${text}. Nothing was signed`); };

/** An address, or an error that does not repeat what was typed: that may be a secret in the wrong place. */
export function addressFrom(text) {
  const t = String(text ?? '').trim(), bare = t.replace(/[\s-]/g, '');
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t) && isAddress(t)) return t;
  const what = !t ? null : /^[0-9a-f]{60,}$/i.test(bare) ? 'a backup code or a secret key' : /[/#?]|^\w+:/.test(t) ? 'a link' : /^\[?\s*\d+\s*,/.test(t) || /^[1-9A-HJ-NP-Za-km-z]{80,}$/.test(t) || t.split(/\s+/).length >= 8 ? 'a secret key' : null;
  if (!t) throw new Error('Put in the address that gets the SOL');
  throw new Error(what ? `That looks like ${what}, not like an address. It was taken off this page and not sent anywhere` : 'That is not a complete address on Solana, so it was taken off this page. An address has 32 to 44 letters and digits. Copy all of it');
}

/** What can be taken out now. The rest has to stay, or Solana would delete the vault. */
export async function canTake(chain, vault) {
  const found = await chain.vault(vault), stays = await chain.rent(VAULT_LEN);
  if (!found) throw new Error('The Solana server does not show the vault');
  return { most: found.balance > stays ? found.balance - stays : 0n, stays };
}

/** Everything that the program or Solana would refuse, found before anything is signed. `amount` null takes everything. */
export async function planSend(chain, { vault, to: text, amount, feeWallet }) {
  const to = addressFrom(text);
  if (to === vault) refuse("That is this vault's own address");
  if (to === chain.program) refuse('That is the address of the vault program, not of a wallet');
  if (to === feeWallet) refuse('That is the wallet with which this website pays network fees');
  if (isOffCurveAddress(to)) refuse(await chain.vaultAt(to) ? 'This address belongs to a program: it is another vault. You can send only to ordinary wallets. Your agent can pay a vault, within your limits, once that vault is on your list' : 'This address belongs to a program and not to a wallet with its own key. You can send only to ordinary wallets');
  const [{ most, stays }, there] = [await canTake(chain, vault), await chain.account(to)];
  if (there && (there.owner !== SYSTEM || there.data.length)) refuse('This address is not an ordinary wallet. It can be a token account or a program. You can send only to ordinary wallets');
  const sum = amount ?? most;
  if (sum <= 0n) refuse(amount === null ? 'There is nothing in the vault that can be taken' : 'The amount has to be more than zero');
  if (sum > most) refuse(`The vault can send ${sol(most)} at most right now`);
  const has = there?.lamports ?? 0n, least = await chain.rent(0);
  if (has + sum < least) refuse(`This address is empty, and Solana does not let an address hold less than ${sol(least)}. Send at least ${sol(least - has)}`);
  return { to, amount: sum, empty: has === 0n, stays };
}

/** The record of what was signed, made from the signed bytes themselves. */
function recordOf(instruction) {
  const { data, accounts } = instruction, view = new DataView(data.buffer, data.byteOffset, data.byteLength), n = (at) => String(view.getBigUint64(at, true));
  return { vault: accounts[0].address, to: accounts[2].address, amount: n(1), counter: n(9), until: n(17), data: toBase64(data) };
}

/**
 * What became of a send. 'sent' and 'not' are final. 'open': it can still go through. 'unknown': it can't go through any more, but the server
 * does not show whether it did. The vault's counter decides: each owner's signature is for one number, and that number is used once.
 */
export async function outcome(chain, record) {
  const counter = BigInt(record.counter), { clock, vault } = await chain.now(record.vault);
  // Clock and counter are from the same block, so after the last second nothing can use this number with this signature.
  if (vault.counter <= counter) return vault.counter === counter && clock > BigInt(record.until) + 10n ? 'not' : 'open';
  const mine = fromBase64(record.data);
  for (const { signature, err } of await chain.call('getSignaturesForAddress', record.vault, { commitment: 'confirmed', limit: 200 })) {
    if (err) continue;
    const tx = await chain.transaction(signature);
    if (!tx) return 'unknown';
    for (const e of eventsIn(tx, chain.program, record.vault)) {
      if (e.counter === undefined || e.counter === null || e.counter > counter) continue;
      if (e.counter < counter) return 'unknown';
      return e.data.length === mine.length && e.data.every((x, i) => x === mine[i]) ? 'sent' : 'not';
    }
  }
  return 'unknown';
}

/**
 * Signs one send and says how it ended: { state, vault, reason, record }, with the states of `outcome`. `store` has get, set and clear(record),
 * and has to outlast this page. The record is in it before the signature leaves this device, and goes only when the outcome is final. While there
 * is one, nothing else is sent. A second tab has the same store, so this goes by its own record, and `clear` must leave any other one alone.
 */
export async function send({ network, site, key, carry = bySite(site), vault, plan, store }) {
  const free = () => { if (store.get()) refuse('Your last send is not settled yet'); };
  free();
  let record;
  const { chain, withdraw } = ownerDevice({ site, network, key, carry: async (action, instruction) => { free(); const made = recordOf(instruction); store.set(made); record = made; return carry(action, instruction); } });
  // The agent can have paid since the owner looked.
  await planSend(chain, { vault, to: plan.to, amount: plan.amount, feeWallet: network.feeWallet });
  let after, reason;
  try { after = await withdraw(plan.to, plan.amount); } catch (error) {
    if (!record) throw error;
    // Only the first sentence is about what went wrong. The rest is advice for the command line.
    reason = error.message.split('. ')[0];
    // `outcome` looks closer than that, so a guess must not stand beside what it finds.
    if (/^It is not known/.test(reason)) reason = undefined;
  }
  const state = after ? 'sent' : await outcome(chain, record).catch(() => 'open');
  if (state === 'sent' || state === 'not') store.clear(record);
  return { state, vault: after, reason, record };
}
