// The link that joins two devices. Its last part holds a random secret and the hash of the agent's key. Browsers never send that part
// to the site. Each message carries a check value made with the secret, so the site that passes messages on can lose them but not
// change them. The messages hold public keys and addresses only.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from './vendor/guard.mjs';
import { fromBase64, sleep, toBase64 } from './net.mjs';

const text = new TextEncoder();
const url64 = (bytes) => toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const un64 = (s) => fromBase64(s.replaceAll('-', '+').replaceAll('_', '/'));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export const makeLink = (site, secret, agentHash) => `${site}/#setup=${url64(secret)}.${url64(agentHash)}`;
export function readLink(link) {
  const m = /#setup=([\w-]{43})\.([\w-]{43})$/.exec(link);
  if (!m) return null;
  const [secret, agentHash] = [un64(m[1]), un64(m[2])];
  return secret.length === 32 && agentHash.length === 32 ? { secret, agentHash } : null;
}

/** The address of a page that somebody named: https, or http on this computer for a trial. Nothing after the host. */
export function siteFrom(text) {
  const url = URL.canParse(text ?? '') ? new URL(text) : null;
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Name the page by its address alone, such as https://vault.example.com');
  return url.origin;
}

/** Two boxes, one for each direction. */
export function mailbox(site, secret) {
  const id = hex(hmac(sha256, secret, text.encode('box'))).slice(0, 40);
  const seal = (box, body) => toBase64(hmac(sha256, secret, text.encode(`${box}\0${body}`)));
  const address = (box) => `${site}/mail/${id}/${box}`;
  return {
    async put(box, message) {
      const body = JSON.stringify(message);
      const r = await fetch(address(box), { method: 'PUT', body: JSON.stringify({ body, seal: seal(box, body) }) }).catch((cause) => { throw new Error(site.startsWith('http://127.0.0.1') ? "The owner's page does not answer. Is the window that started it still open?" : `The page ${site} does not answer. Try again in a minute`, { cause }); });
      // The same message again, for example after the page was loaded anew, is fine.
      if (r.status === 409 && (await (await fetch(address(box))).json()).seal === seal(box, body)) return;
      if (!r.ok) throw new Error(r.status === 409 ? 'This link was used already. Start again on the other device' : (await r.json().catch(() => null))?.error ?? 'The site did not take the message');
    },
    /** Waits for the message. Returns null once `minutes` have passed. A message that somebody else wrote is ignored. */
    async take(box, minutes = 15) {
      // Every second for a minute, then every three: a page on a host pays for each question.
      for (let i = 0, end = Date.now() + minutes * 60_000; Date.now() < end; await sleep(++i < 60 ? 1000 : 3000)) {
        const r = await fetch(address(box)).catch(() => null);
        if (r?.status !== 200) continue;
        const { body, seal: given } = await r.json().catch(() => ({}));
        if (typeof body === 'string' && given === seal(box, body)) return JSON.parse(body);
      }
      return null;
    },
  };
}
