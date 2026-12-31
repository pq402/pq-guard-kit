// The services behind the owner's page: a mailbox that passes one sealed message between two devices, and /carry, which takes to Solana
// what the owner signed and pays the network fee. It never has a key that can touch a vault. Web-standard Request in, Response out, so
// the same code runs on this computer (server.mjs) and on a host without shared memory (vercel.mjs). Notifications are optional: phones.mjs.
import { createHash, createHmac } from 'node:crypto';
import { AccountRole, generateKeyPairSigner, signBytes } from '@solana/kit';
import { connect, explain, fromBase64 } from '../src/net.mjs';
import { recipientAddress, SYSTEM, TAG, toAddress } from '../src/vendor/guard.mjs';
import { createPhones } from './phones.mjs';
import { memoryStore } from './stores.mjs';

// What the owner's key signs and what charges no rent to the fee payer: tag, length of the data, number of accounts.
const CARRIES = { setRules: [TAG.setRules, 789, 3], stop: [TAG.stop, 683, 2], resume: [TAG.resume, 715, 2], withdraw: [TAG.withdraw, 691, 3], approve: [TAG.approve, 675, 4], setRecipient: [TAG.setRecipient, 716, 3] };
const WRITES = { withdraw: [0, 2], approve: [0, 2, 3] };
const MAIL_SECONDS = 15 * 60, MAX_BODY = 8_192, DAY = 86_400, ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * For a page that strangers can reach. `vault`, `address` and `total` count what the site pays for in a UTC day. Stops are counted apart, with
 * the same numbers, so that nothing else can use up what a stop needs. A change of the sellers' list has two signatures, so it counts
 * as two. At 0.000005 SOL each, `total` is at most 0.01 test SOL a day, as long as the store works. Without it each copy counts its own stops, and only what is in the wallet is a sure end. `tries` and `letters` are requests per
 * address in ten minutes, tries to stop apart from the others, and `looks` are per minute.
 */
export const LIMITS = { vault: 20, address: 60, total: 1000, tries: 60, letters: 30, looks: 240 };

/** One home or phone has a whole /64 of IPv6 addresses, so that is counted as one. */
export function household(ip) {
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip)?.[1];
  if (v4 || !ip.includes(':')) return v4 ?? ip;
  const [head, tail] = ip.split('::').map((x) => (x ? x.split(':') : []));
  return [...head, ...(tail ? [...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : [])].slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':');
}
async function read(request) {
  const parts = []; let length = 0;
  for await (const part of request.body ?? []) { length += part.length; if (length > MAX_BODY) return null; parts.push(part); }
  return Buffer.concat(parts).toString('utf8');
}

/**
 * `limits` null means none, for a page that only this computer can reach. `site` is the page's own address, if other websites have to be kept out.
 * `landSeconds` is after how long to answer with the signature if Solana shows no result yet, for a host that ends a function early. The owner's
 * device looks at the chain itself. Null means to wait for the result, for 90 seconds. `push` is from createPush() in push.mjs, or null for a page
 * without notifications.
 */
export function createService({ network, rpc = network.rpc, wallet, store, limits = null, site = null, landSeconds = null, push = null, phoneLimits, now = Date.now }) {
  const chain = connect({ ...network, rpc }), near = memoryStore({ now }), looks = memoryStore({ now });
  // Only this wallet can make it, and every copy makes the same. With a salt that anybody can compute, the store's owner could try all IPv4 addresses.
  let salt;
  const nameOf = async (text) => createHmac('sha256', await (salt ??= signBytes(wallet.keyPair.privateKey, new TextEncoder().encode(`pq402-guard-kit/address/${network.program}`)).then((s) => createHash('sha256').update(s).digest()))).update(text).digest('hex').slice(0, 24);
  const visitor = (ip) => nameOf(household(ip));
  const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  const no = { error: 'The site does not carry this' }, away = { error: 'The website cannot reach Solana right now', siteDown: true };
  let checked;
  // Never Mainnet, whatever the settings say.
  const check = () => (checked ??= chain.check().catch((error) => { checked = null; throw error; }));
  const phones = push && createPhones({ network, site, chain, check, store, push, nameOf: (vault) => nameOf(`vault/${vault}`), limits: phoneLimits, now });

  async function carry({ action, accounts, data }, who) {
    const [tag, length, count] = Object.hasOwn(CARRIES, action) ? CARRIES[action] : [], stop = action === 'stop';
    // Without the store, nothing but a stop is paid for. A stop then goes by what this one process has counted.
    const add = async (key, seconds) => { try { return await store.add(key, seconds); } catch (error) { if (!stop) throw error; return near.add(key, seconds); } };
    if (limits && await add(`tries/${stop ? 'stop' : 'other'}/${who}/${Math.floor(now() / 600_000)}`, 600) > limits.tries) return { error: 'Too many requests from your internet address. Wait ten minutes', siteDown: true };
    if (tag === undefined || typeof data !== 'string' || !Array.isArray(accounts) || accounts.length !== count || !accounts.every((a) => typeof a === 'string' && ADDRESS.test(a))) return no;
    const bytes = fromBase64(data);
    if (bytes.length !== length || bytes[0] !== tag) return no;
    // Built here from checked parts. The site's own wallet is only the fee payer, never one of the instruction's accounts.
    if (accounts.includes(wallet.address)) return no;
    const instruction = { programAddress: network.program, data: bytes, accounts: accounts.map((address, i) => ({ address, role: (WRITES[action] ?? [0]).includes(i) ? AccountRole.WRITABLE : AccountRole.READONLY })) };
    let ready, problem;
    const listing = action === 'setRecipient', also = [];
    // `siteDown` makes the owner's tools name the way without this site.
    try {
      await check();
      if (!(await chain.vault(accounts[0]))) return no;
      if (listing) {
        // Only an address that the vault has a record of, on or off the list. Then no rent is due, and the program takes nothing from its payer.
        const to = toAddress(bytes.slice(1, 33));
        if (bytes[33] > 1 || accounts[2] !== await recipientAddress(network.program, accounts[0], to)) return no;
        if (!(await chain.recipient(accounts[0], to))) return { error: 'The vault has no record of this address yet, and this website does not pay for one' };
        // The program wants a payer that signs. It gets a new key without SOL, which is forgotten at once, and never the site's wallet.
        const [vault, key, record] = accounts, payer = await generateKeyPairSigner();
        also.push(payer);
        instruction.accounts = [[payer.address, AccountRole.WRITABLE_SIGNER], [vault, AccountRole.WRITABLE], [key, AccountRole.READONLY], [record, AccountRole.WRITABLE], [SYSTEM, AccountRole.READONLY]].map(([address, role]) => ({ address, role }));
      }
      ready = await chain.prepare(wallet, [instruction], { also }); problem = await chain.trial(ready);
    } catch { return away; }
    if (problem && explain(problem).poor) return { error: `The website's own wallet for network fees is empty. Anybody can send it a little test SOL, at ${wallet.address}`, siteDown: true };
    if (problem) return { error: explain(problem).reason };
    if (limits) {
      // Only now, after the vault program has accepted the owner's signature in the trial run. So a stranger cannot use up somebody's count.
      const day = Math.floor(now() / 1000 / DAY), kind = stop ? 'stop' : 'other', until = 'It pays again from 00:00 UTC';
      const over = async (name, limit) => { let n; for (let i = 0; i <= also.length; i++) n = await add(`${name}/${kind}/${day}`, DAY); return n > limit; };
      if (await over(`vault/${accounts[0]}`, limits.vault)) return { error: `This website has paid the network fee for this vault ${limits.vault} times today, which is its limit. ${until}`, siteDown: true };
      if (await over(`address/${who}`, limits.address)) return { error: `This website has paid the network fee for your internet address ${limits.address} times today, which is its limit. ${until}`, siteDown: true };
      if (await over('total', limits.total)) return { error: `This website has paid all the network fees that it pays in a day. ${until}`, siteDown: true };
    }
    try {
      // Less time than the owner's side waits for this answer, which is 150 seconds.
      const landing = chain.land(ready, { wait: 90_000 });
      const { signature, err } = await (landSeconds === null ? landing : Promise.race([landing, new Promise((done) => { setTimeout(done, landSeconds * 1000, { signature: ready.signature, err: null }).unref(); })]));
      return err ? { error: explain(err).reason } : { signature };
    } catch (error) {
      // It may have gone through. Only a stop can be sent again by another way without harm.
      return { error: error.message, ...(stop && { siteDown: true }) };
    }
  }

  async function mail(method, box, request, who) {
    if (method === 'GET') {
      // Counted in this process only. It is asked every second or so, and the store charges by the question.
      if (limits && await looks.add(`looks/${who}/${Math.floor(now() / 60_000)}`, 60) > limits.looks) return json(429, {});
      const found = await store.get(box);
      return found === null ? json(404, {}) : json(200, JSON.parse(found));
    }
    const text = await read(request);
    if (text === null) return json(413, { error: 'Too long' });
    const { body, seal } = JSON.parse(text) ?? {};
    if (typeof body !== 'string' || body.length > 4000 || typeof seal !== 'string' || seal.length > 64) return json(400, { error: 'That is not a sealed message' });
    if (limits && await store.add(`letters/${who}/${Math.floor(now() / 600_000)}`, 600) > limits.letters) return json(429, { error: 'Too many requests from your internet address. Wait ten minutes' });
    return await store.putNew(box, JSON.stringify({ body, seal }), MAIL_SECONDS) ? json(200, {}) : json(409, {});
  }

  /** `ip` is the visitor's address, as the host knows it, never as the visitor claims. */
  return async (request, ip = '', pathname = new URL(request.url).pathname) => {
    const { method } = request;
    const box = /^\/(mail\/[0-9a-f]{40}\/(?:owner|agent))$/.exec(pathname)?.[1], carries = pathname === '/carry' && method === 'POST';
    const phone = phones && method === 'POST' && { '/phone': phones.phone, '/notify': phones.notify }[pathname];
    if (!carries && !phone && !(box && (method === 'GET' || method === 'PUT'))) return json(404, {});
    // Another website could otherwise use its visitors' addresses to get around the limits.
    const from = request.headers.get('origin');
    if (site && from && from !== site) return json(403, { error: 'This page is for its own visitors only' });
    try {
      const who = await visitor(ip);
      if (box) return await mail(method, box, request, who);
      const text = await read(request);
      if (text === null) return json(413, { error: 'Too long' });
      let asked;
      try { asked = JSON.parse(text); } catch { return json(400, no); }
      return json(200, await (phone || carry)(asked ?? {}, who));
    } catch (error) {
      if (box && error instanceof SyntaxError) return json(400, { error: 'That is not a sealed message' });
      return json(503, { error: 'The website cannot do that right now', siteDown: true });
    }
  };
}
