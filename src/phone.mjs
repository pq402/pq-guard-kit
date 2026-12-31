// Which devices get a notification when the agent asks for a payment: what the owner's key signs for that, and the check of it.
// The text starts with other bytes than a vault instruction does ("pq402-guard/v1", see message() in vendor/guard.mjs). So the vault program
// can never take such a signature for a payment, a new limit or anything else.
import { falcon512padded } from '@noble/post-quantum/falcon.js';
import { addressBytes, concat, i64, sha256 } from './vendor/guard.mjs';

const text = new TextEncoder(), START = text.encode('pq402-guard-kit/phone/v1');
/** What is signed is good for this long, before and after its time on Solana's clock. */
export const SIGNED_SECONDS = 300n;

/** `on` false takes the device off the list. `at` is the time on Solana's clock. The page's address is in it, so that no other page can use it. */
const digest = ({ network, site, vault, on, at, subscription: { endpoint, p256dh, auth } }) => sha256(concat(START, Uint8Array.of(on ? 1 : 0), addressBytes(network.genesis), addressBytes(network.program), addressBytes(vault),
  sha256(text.encode(site)), i64(at), sha256(text.encode(JSON.stringify([endpoint, p256dh, auth])))));
export const signPhone = (key, what) => falcon512padded.sign(digest(what), key.secretKey);
export function phoneSigned(publicKey, signature, what) {
  try { return publicKey.length === 897 && signature.length === 666 && falcon512padded.verify(signature, digest(what), publicKey); } catch { return false; }
}

/** Where a tap on the notification goes. The address only says which request to show first. What it asks for is read from Solana. */
export const requestLink = (site, address) => `${site}/#request=${address}`;
export const readRequestLink = (link) => /#request=([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(link)?.[1] ?? null;
