// Notifications for the owner. /phone puts a browser on the list of a vault or takes it off, if the owner's key signed that. /notify is what the
// agent's computer calls once its request is on Solana. It is believed nothing: the request is looked up on Solana first.
import { fromBase64 } from '../src/net.mjs';
import { phoneSigned, requestLink, SIGNED_SECONDS } from '../src/phone.mjs';
import { requestAddress, sha256, vaultAddress } from '../src/vendor/guard.mjs';
import { subscriptionFrom } from './push.mjs';

/** `devices` is per vault. `hour` is per vault in any 60 minutes, `day` per vault, `all` for the whole site in a UTC day. `tries` is per internet address in ten minutes. */
export const PHONE_LIMITS = { devices: 5, hour: 4, day: 12, all: 2000, tries: 40 };
/** A device that has not opened the page for this long is forgotten. The page renews it at most once a day. */
const KEEP = 60 * 86_400, ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, MAX_AHEAD = 172_800n;

/**
 * The whole message. Anybody can read it on a locked phone, and it stays true if the request is a thief's. The amount and the recipient come from Solana,
 * on the page. Newer iPhones show it without our worker, and then open `navigate`. All other browsers give it to push-worker.js.
 */
export const messageFor = (site, address) => JSON.stringify({ web_push: 8030, notification: { title: 'Your agent asks for a payment', body: 'Open your vault to look.', lang: 'en', tag: 'request', navigate: requestLink(site, address) } });

/** `nameOf(address)` gives a name in the store that says nothing about the address of a vault or a request. `check` throws if Solana is away or is the wrong network. */
export function createPhones({ network, site, chain, check, store, push, nameOf, limits = PHONE_LIMITS, now = Date.now }) {
  const slots = async (name) => Promise.all(Array.from({ length: limits.devices }, async (_, i) => { const key = `phone/${name}/${i}`, text = await store.get(key); return { key, text, value: text && JSON.parse(text) }; }));
  const tooMany = async (what, who) => await store.add(`tries/${what}/${who}/${Math.floor(now() / 600_000)}`, 600) > limits.tries;

  async function phone({ on, at, publicKey, signature, subscription: given }, who) {
    if (await tooMany('phone', who)) return { error: 'Too many requests from your internet address. Wait ten minutes' };
    const subscription = subscriptionFrom(given), no = { error: 'The site does not take this' };
    if (!subscription) return { error: 'The website does not know the push service of this browser' };
    if (typeof on !== 'boolean' || !/^\d{1,12}$/.test(at) || typeof publicKey !== 'string' || typeof signature !== 'string') return no;
    const key = fromBase64(publicKey), hash = sha256(key), vault = await vaultAddress(network.program, hash, 0), time = BigInt(at);
    if (!phoneSigned(key, fromBase64(signature), { network, site, vault, on, at: time, subscription })) return { error: "This is not signed by the owner's key" };
    await check();
    const clock = await chain.clock();
    if (time > clock + SIGNED_SECONDS || time < clock - SIGNED_SECONDS) return { error: 'This was signed too long ago. Try again' };
    // Without this, anybody could fill the store with keys that they just made.
    if (on && !(await chain.vault(vault))) return { error: 'This key has no vault yet' };
    const list = await slots(await nameOf(vault)), same = list.find((x) => x.value?.endpoint === subscription.endpoint);
    if (!on) { if (same) await store.drop(same.key); return { on: false }; }
    const text = JSON.stringify({ ...subscription, at: Math.floor(now() / 1000) });
    if (same) { await store.put(same.key, text, KEEP); return { on: true }; }
    for (const x of list) if (!x.text && await store.putNew(x.key, text, KEEP)) return { on: true };
    // All places are taken. The one that was not renewed for the longest time goes.
    const taken = await slots(await nameOf(vault));
    await store.put(taken.sort((a, b) => (a.value?.at ?? 0) - (b.value?.at ?? 0))[0].key, text, KEEP);
    return { on: true };
  }

  /** `told` says whether a push service took a message. `again` says that a later try can help. */
  async function notify({ request: address }, who) {
    if (await tooMany('notify', who)) return { told: false };
    if (typeof address !== 'string' || !ADDRESS.test(address)) return { told: false };
    await check();
    const { clock, request: r } = await chain.request(address);
    if (!r) return { told: false, again: true };
    if (r.paid || r.until < clock || r.until > clock + MAX_AHEAD || await requestAddress(network.program, r.vault, r.body) !== address || !(await chain.vault(r.vault))?.rules.running) return { told: false };
    const name = await nameOf(r.vault), list = (await slots(name)).filter((x) => x.value), left = Number(r.until - clock) + 1, told = `told/${await nameOf(address)}`;
    if (!list.length) return { told: false };
    // Once for each request, whoever asks and however often. Until a push service took it, this says so, and only for a minute: this function can end halfway.
    if (!(await store.putNew(told, 'now', Math.min(left, 60)))) return await store.get(told) === 'sent' ? { told: true } : { told: false, again: true };
    // Whoever has the agent's key can file requests. Each place is taken for an hour, so it is never more than `hour` in any 60 minutes.
    let free = false;
    for (let i = 0; i < limits.hour && !free; i++) free = await store.putNew(`buzz/${name}/${i}`, '1', 3600);
    const day = Math.floor(now() / 86_400_000);
    if (!free || await store.add(`buzz/${name}/day/${day}`, 86_400) > limits.day || await store.add(`buzz/all/${day}`, 86_400) > limits.all) { await store.drop(told); return { told: false }; }
    const text = messageFor(site, address), results = await Promise.all(list.map(async (x) => {
      const result = await push.send(x.value, text, left);
      if (result === 'gone' && await store.get(x.key) === x.text) await store.drop(x.key);
      return result;
    }));
    if (results.includes('sent')) { await store.put(told, 'sent', left); return { told: true }; }
    await store.drop(told);
    return { told: false, again: results.includes('failed') };
  }
  return { phone, notify };
}
