// How a vault pays an x402 request, for the buyer and for the seller.
//
// The buyer hashes the exact terms, with a random number in them, and that hash is the `reference` of the vault's payment. The
// agent's Falcon signature covers recipient, amount and reference, and Solana checks it. So the payment on chain says which terms it
// is for, and nobody but the buyer has the terms to show. No second signature and no memo are needed.
import { getBase58Encoder } from '@solana/kit';
import { encodeRequest, requestAddress, sha256, TAG, toAddress } from './vendor/guard.mjs';

export const NETWORK = 'solana-devnet-vault';
const DOMAIN = 'pq402-vault-payment-v1';
export const HEADER = { required: 'PAYMENT-REQUIRED', payment: 'PAYMENT-SIGNATURE' };
const text = new TextEncoder();
const FIELDS = ['amount', 'asset', 'expiresAt', 'network', 'nonce', 'payTo', 'program', 'resource', 'vault'];

export const encodeHeader = (value) => btoa(String.fromCharCode(...text.encode(JSON.stringify(value))));
export const decodeHeader = (value) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0))));
export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** The 32 bytes that go on chain. Throws unless the fields are exactly the nine known ones, all text. */
export function referenceOf(fields) {
  if (Object.keys(fields).sort().join() !== FIELDS.join() || !FIELDS.every((name) => typeof fields[name] === 'string')) throw new Error('invalid_payload');
  return sha256(text.encode(`${DOMAIN}\0${JSON.stringify(FIELDS.map((name) => [name, fields[name]]))}`));
}

/** The seller's terms, if this kit can pay them. */
export function readTerms(response, url) {
  const header = response.headers.get(HEADER.required);
  if (!header || header.length > 16_384) throw new Error('The seller asks for a payment, but not in a way that PQ402 knows');
  const required = decodeHeader(header);
  if (required?.resource?.url !== url) throw new Error('The seller names another URL than the one you asked for');
  const terms = (Array.isArray(required.accepts) ? required.accepts : []).find((x) => x?.scheme === 'exact' && x.network === NETWORK && x.asset === 'SOL');
  if (!terms) throw new Error('This seller does not take payments from a vault');
  if (typeof terms.amount !== 'string' || !/^[1-9]\d{0,18}$/.test(terms.amount) || typeof terms.payTo !== 'string') throw new Error("The seller's price is not valid");
  return { required, terms };
}

const refuse = (reason) => ({ paid: false, reason });
/**
 * The seller's check of a transaction (getTransaction, encoding 'json') against its own terms. Everything is refused that is not one
 * payment by the pinned program from this vault to this seller, for exactly these fields.
 */
export function checkVaultPayment(tx, signature, terms) { return check(tx, signature, terms, null); }
/** The same for a payment over the limits that the owner approved. `approval` is { until, id }. The request's address is made from its content, so it proves the terms. */
export async function checkApprovedPayment(tx, signature, terms, approval) {
  let request;
  try {
    if (![approval.until, approval.id].every((x) => typeof x === 'string' && /^\d{1,19}$/.test(x))) throw new Error();
    const { fields } = terms;
    request = await requestAddress(terms.program, fields.vault, encodeRequest({ recipient: fields.payTo, amount: BigInt(fields.amount), until: BigInt(approval.until), reason: referenceOf(fields), id: BigInt(approval.id) }));
  } catch { return refuse('invalid_payload'); }
  return check(tx, signature, terms, request);
}
function check(tx, signature, { program, payTo, amount, resource, fields }, request) {
  let reference;
  try { reference = referenceOf(fields); } catch { return refuse('invalid_payload'); }
  if (fields.network !== NETWORK || fields.program !== program || fields.asset !== 'SOL') return refuse('unsupported_network');
  if (fields.payTo !== payTo) return refuse('pay_to_mismatch');
  if (fields.resource !== resource) return refuse('resource_mismatch');
  if (fields.amount !== String(amount)) return refuse('insufficient_amount');
  const { meta, transaction } = tx;
  if (!meta || transaction.signatures[0] !== signature) return refuse('invalid_payload');
  if (meta.err !== null) return refuse('transaction_failed');
  const keys = transaction.message.accountKeys, seller = keys.indexOf(payTo);
  if (meta.loadedAddresses?.writable?.length || meta.loadedAddresses?.readonly?.length || seller < 0) return refuse('unexpected_transaction_contents');
  // One instruction may name the seller. A second payment to it in the same transaction could otherwise be counted for both.
  const naming = transaction.message.instructions.filter((i) => i.accounts.includes(seller));
  if (naming.length !== 1 || keys[naming[0].programIdIndex] !== program) return refuse('unexpected_transaction_contents');
  const [pay] = naming, data = new Uint8Array(getBase58Encoder().encode(pay.data));
  if (request) {
    if (data.length !== 675 || data[0] !== TAG.approve || pay.accounts[3] !== seller || keys[pay.accounts[0]] !== fields.vault || keys[pay.accounts[2]] !== request) return refuse('authorization_not_in_transaction');
  } else if (data.length !== 723 || data[0] !== TAG.pay || pay.accounts[3] !== seller || keys[pay.accounts[1]] !== fields.vault) return refuse('unexpected_transaction_contents');
  if (!request && new DataView(data.buffer).getBigUint64(1, true) !== BigInt(amount)) return refuse('insufficient_amount');
  if (!request && toAddress(data.slice(9, 41)) !== toAddress(reference)) return refuse('authorization_not_in_transaction');
  if (BigInt(meta.postBalances[seller]) - BigInt(meta.preBalances[seller]) !== BigInt(amount)) return refuse('insufficient_amount');
  if (typeof tx.blockTime !== 'number') return refuse('transaction_not_finalized');
  if (tx.blockTime * 1000 > Date.parse(fields.expiresAt) || Number.isNaN(Date.parse(fields.expiresAt))) return refuse('authorization_expired');
  return { paid: true, reference: hex(reference) };
}
