// The owner's device: a phone's browser or another computer. It makes the owner's key and is the only place that ever has it.
// It needs no wallet and no SOL. What it signs is carried to Solana by the site, which cannot change a byte of it.
import { isAddress, isOffCurveAddress } from '@solana/kit';
import { falcon512padded } from '@noble/post-quantum/falcon.js';
import { connect, explain, fingerprint, sleep, sol, toBase64, when } from './net.mjs';
import { mailbox, readCode, readLink } from './link.mjs';
import { approve, encodeRules, keyAddress, keyFrom, limits as left, owner, parseRequestBody, requestAddress, sha256, SYSTEM, vaultAddress, VAULT_LEN } from './vendor/guard.mjs';

const text = new TextEncoder();
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const NONE = new Uint8Array(32), LISTED = 1, BLOCKED = 2;

/** The key comes from 32 random bytes, which are also the backup code. */
export function ownerFrom(seed) {
  if (seed.length !== 32) throw new Error('That is not a backup code');
  const long = new Uint8Array(48);
  long.set(sha256(new Uint8Array([...text.encode('pq402-guard-kit/owner/1'), ...seed])));
  long.set(sha256(new Uint8Array([...text.encode('pq402-guard-kit/owner/2'), ...seed])).subarray(0, 16), 32);
  const { publicKey, secretKey } = falcon512padded.keygen(long);
  return keyFrom(publicKey, secretKey);
}
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const check = (seed) => hex(sha256(new Uint8Array([...text.encode('pq402-guard-kit/backup/1'), ...seed]))).slice(0, 8);
/** 8 groups for the key, and a ninth that is computed from them, so that a typing mistake is noticed. */
export const backupCode = (seed) => (hex(seed) + check(seed)).match(/.{8}/g).join('-');
export function seedFrom(code) {
  const digits = code.replace(/[\s-]/g, '').toLowerCase();
  if (!/^[0-9a-f]{72}$/.test(digits)) throw new Error('That is not a complete backup code. It has 9 groups of 8 characters, 0 to 9 and a to f');
  const seed = Uint8Array.from(digits.slice(0, 64).match(/../g), (h) => parseInt(h, 16));
  if (check(seed) !== digits.slice(64)) throw new Error('There is a typing mistake in this backup code. Compare it with what you wrote down');
  return seed;
}

export const LIMITS = { payment: 10_000_000n, day: 50_000_000n, days: 30 };
const hasAgent = (rules) => rules.agent.some((x) => x);
/** New limits on top of the vault's rules. What is left out of `limits` stays as it is, and so does everything else, also "stopped". */
function changed(rules, { payment = rules.maxPayment, day = rules.maxDay, days }, now) {
  if (payment < 1n || day < payment) throw new Error('The limit for 24 hours has to be at least the limit for one payment');
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error('The number of days has to be from 1 to 3650');
  const perRecipient = rules.maxRecipientDay === rules.maxDay || rules.maxRecipientDay > day ? day : rules.maxRecipientDay;
  return { ...rules, maxPayment: payment, maxDay: day, maxRecipientDay: perRecipient, end: days === undefined ? rules.end : now + BigInt(days) * 86_400n };
}
const FRESH = { stopHash: NONE, minPayment: 0n, maxPayment: LIMITS.payment, maxDay: LIMITS.day, maxRecipientDay: LIMITS.day, listedOnly: false };

/** Why a request needs the owner, in words, from what `about` found. */
export const whyAsked = (what) => (!what ? 'This needs you.' : what.ended ? 'The end date has passed, so it needs you.' : what.unlisted ? `This seller is not on your list${what.over ? ', and the amount is over your limits' : ''}, so it needs you. Approving does not put the seller on the list.`
  : what.over ? 'This is over your limits, so it needs you.' : 'Your rules would let the agent pay this alone, but it asks you.');

/** What the owner signs is good for this long, by Solana's clock. */
const OPEN_SECONDS = 180n;

/** Two ways to Solana for what the owner signed. The website pays the fee, or a wallet on the owner's device does and no website is needed. */
export const bySite = (site) => async (action, instruction) => {
  // The program wants a payer and the System program around a list change. The website puts those in itself, see site/service.mjs.
  const accounts = action === 'setRecipient' ? instruction.accounts.slice(1, 4) : instruction.accounts;
  const answer = await fetch(`${site}/carry`, { method: 'POST', body: JSON.stringify({ action, accounts: accounts.map((a) => a.address), data: toBase64(instruction.data) }), signal: AbortSignal.timeout(150_000) }).catch(() => null);
  const result = await answer?.json().catch(() => null);
  return result ?? { error: 'The website does not answer', siteDown: true };
};
export const straight = (chain, wallet) => async (_action, instruction) => {
  try {
    const ready = await chain.prepare(wallet, [instruction]), err = await chain.trial(ready) ?? (await chain.land(ready)).err;
    return err ? { error: explain(err).reason } : { signature: ready.signature };
  } catch (error) { return { error: error.message }; }
};

/**
 * `site` is the address of the site that passes messages on. `network` is its /network.json. `agent` is the hash of the agent key that this
 * device put in charge, if it knows. `save(agentHash)` has to store that, or null, together with the owner's key.
 */
export function ownerDevice({ site, network, key, agent = null, save = () => {}, carry = bySite(site) }) {
  const chain = connect(network);
  let vault, known = agent;
  const address = async () => (vault ??= await vaultAddress(network.program, key.hash, 0));
  const read = async () => chain.vault(await address());
  /** A public server can be a few blocks behind and still show the vault as stopped after a resume. So "stopped" is asked for several times. */
  const look = async () => { let v = await read(); for (let i = 0; i < 3 && v && !v.rules.running; i++) { await sleep(1500); v = await read(); } return v; };

  /** Signs with the vault's state from the chain, has it carried, and then looks at the chain, not at the carrier's answer. */
  async function act(name, build, done, take = carry) {
    const before = await read();
    if (!before) throw new Error('This key has no vault yet');
    // Signing would take the code away, or keep one that may be known by now. This kit never sets one.
    if ((name === 'setRules' || name === 'resume') && before.rules.stopHash.some((x) => x)) throw new Error('This vault has a stop code, which this kit does not know how to handle. Nothing was signed');
    const where = { genesis: network.genesis, program: network.program, vault: before.address, origin: before.origin };
    const instruction = await build(before, where, { counter: before.counter, until: (await chain.clock()) + OPEN_SECONDS });
    const { error, siteDown, signature } = await take(name, instruction);
    for (let i = 0, moved = 0; i < (error ? 4 : 60) || moved; i++) {
      const now = await read().catch(() => null);
      if (now && now.counter > before.counter) {
        if (await done(now, instruction, signature)) return now;
        if (++moved > 10 && name === 'approve') throw new Error('It is not known whether this payment went through. The vault has taken something that you signed, and the Solana server does not show this payment. Look at the vault before you approve another payment to the same address');
        if (moved > 10) throw new Error(name === 'withdraw' ? 'It is not known whether this withdrawal went through. The vault has taken something that you signed, and the Solana server does not show this withdrawal. Look at the balance of the address that you sent to, before you withdraw again' : 'Something else was signed at the same time. Look at the vault again');
      }
      await sleep(500);
    }
    const what = (error ?? 'Solana has not taken it yet').replace(/\.$/, '');
    // A stop has to be tried again at once, and a second one does no harm.
    if (name === 'stop') throw Object.assign(new Error(`${what}. The vault may still be running, so try again now. A second stop does no harm`), { siteDown });
    // `siteDown` is for the command line, which has --direct for an approval too. The page leaves it out.
    if (name === 'approve') throw Object.assign(new Error(`${what}. This is not final: your approval can still take effect until the request runs out. Look at the vault before you approve another payment to the same address`), { siteDown });
    // Whoever has seen the signature can still send it, so this is no final "no".
    throw Object.assign(new Error(`${what}. This is not final: what you signed stays valid for about 3 minutes and can still take effect. Look at the vault after that, before you sign it again`), { siteDown });
  }
  const setRules = (make) => { let want; return act('setRules', async (v, where, at) => { want = make(v, await chain.clock()); return owner.setRules(key, where, at, want); }, (v) => same(encodeRules(v.rules), encodeRules(want))); };

  /** Limits are signed together with the agent's key. The server says which key that is, so it has to be the one that this device knows. */
  function checkAgent(rules, typed) {
    if (!hasAgent(rules)) throw new Error('No agent key is in charge of this vault. Set it up again with a new link');
    const there = fingerprint(rules.agent), given = typed?.replace(/[\s-]/g, '').toLowerCase();
    if (given !== undefined ? given === there.replaceAll('-', '') : known && same(known, rules.agent)) { if (!known || !same(known, rules.agent)) save(known = rules.agent); return; }
    throw Object.assign(new Error(`${given !== undefined ? `You typed another agent key than the one that the Solana server shows, ${there}` : known ? `The Solana server shows another agent key, ${there}, than the one that this device put in charge, ${fingerprint(known)}` : `This device does not know yet which agent key is yours. The Solana server shows ${there}`}. Nothing was signed. On the agent's computer, "node src/cli.mjs status" shows the right one`), { agent: there });
  }

  /**
   * What an address is, before it goes on the list: { vault: null } for an ordinary wallet, or the other vault. Throws for everything else, because
   * the program pays a listed address without a check of its own, so a mistyped one could swallow a payment.
   */
  async function kind(to) {
    if (to === await address()) throw new Error('This is your own vault, not an ordinary wallet, and it cannot pay itself. Nothing was signed');
    const there = await chain.account(to), found = there?.owner === network.program ? await chain.vaultAt(to) : null;
    if (!found && (isOffCurveAddress(to) || (there && (there.owner !== SYSTEM || there.data.length)))) throw new Error('This address is not an ordinary wallet and not a vault of this program, so a payment to it could be lost. Nothing was signed');
    return { vault: found };
  }

  return {
    address, read, look, chain, kind,
    knows: (rules) => Boolean(known && same(known, rules.agent)),
    /**
     * Answers a link: hands over the public key, waits until the other computer has put its key and the vault on chain, and signs the
     * limits, which also lets the agent pay. If another agent key is in charge already, this needs `replace`, and that key can then do nothing.
     * If the vault is stopped, this needs `start`.
     * With `meet`, `link` is a setup code and there is no page. `meet(agentHash)` puts the owner's key and the vault on chain from this device.
     */
    async setUp(link, limits, { say = () => {}, replace = false, start = false, meet } = {}) {
      const found = meet ? readCode(link) : readLink(link);
      if (!found) throw new Error(`That is not a setup ${meet ? 'code' : 'link'}. Copy all of it`);
      await chain.check();
      // Asked again when it is signed, because the vault can have been stopped meanwhile.
      const consent = (r) => {
        const other = !same(r.agent, found.agentHash), needs = [other && !replace && 'replace', !r.running && !start && 'start'].filter(Boolean);
        if (needs.length) throw Object.assign(new Error(`This owner has a vault already, with the agent key ${fingerprint(r.agent)}. ${[other && `This link puts ${fingerprint(found.agentHash)} in charge instead, and the old key can then do nothing`, !r.running && 'The vault is stopped, and this lets the agent pay again'].filter(Boolean).join('. ')}. Nothing was signed`), { needs });
      };
      const rules = (v, now) => {
        if (v && hasAgent(v.rules)) consent(v.rules);
        const old = v && hasAgent(v.rules) ? v.rules : null, days = limits.days ?? (old && old.end > now ? undefined : LIMITS.days);
        return changed({ ...(old ?? FRESH), agent: found.agentHash, running: true }, { ...limits, days }, now);
      };
      const before = await read(), now = await chain.clock(), want = rules(before, now);
      say(`Limits: ${sol(want.maxPayment)} per payment, ${sol(want.maxDay)} in 24 hours, until ${when(want.end)}.`);
      if (before && same(encodeRules(before.rules), encodeRules(want))) { save(known = found.agentHash); say('The vault has these limits already.'); return before; }
      // The owner's key has to be kept from here on. The agent's key counts as known once it is in charge.
      save(known);
      const agentKey = await keyAddress(network.program, found.agentHash), ready = async () => (await read()) && (await chain.account(agentKey));
      if (meet) await meet(found.agentHash);
      else {
        if (!(await ready())) await mailbox(site, found.secret).put('owner', { publicKey: toBase64(key.publicKey) });
        say('Waiting for your other computer...');
      }
      for (let i = 0; !(await ready()); i++) {
        if (i === 20 && !meet) say('Your other computer has not answered yet. Is its window still open, and does it show the same link?');
        if (i > 300) throw new Error(meet ? 'The Solana server does not show the vault yet. Type the same command again' : 'The other computer did not answer. Start again there');
        await sleep(1000);
      }
      say('Signing your limits...');
      const after = await setRules(rules);
      save(known = found.agentHash);
      return after;
    },
    /** `typed` is the fingerprint of the agent's key, for a device that does not know that key. */
    async setLimits(limits, typed) {
      if (limits.payment === undefined && limits.day === undefined && limits.days === undefined) throw new Error('Say which limit to change');
      return setRules((v, now) => { checkAgent(v.rules, typed); return changed(v.rules, limits, now); });
    },
    /**
     * "Only these sellers". The rules keep everything else, also "stopped" and the limits. They are signed as a whole, so this needs the right
     * agent key, like `setLimits`. `seen` is the vault that the owner looked at: if it has other rules by now, nothing is signed. A server that
     * is behind can show older ones, so only a higher counter counts as "done already".
     */
    async setOnlyListed(on, typed, seen) {
      // Throws if this server cannot show the whole list. Then nobody knows whom the switch would let in.
      const v = await read(); if (on) await chain.recipients(await address());
      return v?.rules.listedOnly === on && !(v.counter <= seen?.counter) ? { ...v, already: true } : setRules((now) => {
        if (seen && !same(encodeRules(now.rules), encodeRules(seen.rules))) throw new Error('The vault has changed since you looked at it, for example its limits, or somebody stopped it. So this change was not signed. Go back and look at the vault first');
        checkAgent(now.rules, typed); return { ...now.rules, listedOnly: on };
      });
    },
    /** The sellers on the list. It stays as it is while "only these sellers" is off. */
    sellers: async () => (await chain.recipients(await address())).filter((r) => r.status === LISTED).map((r) => r.recipient),
    /** What the vault has about an address: null, or a record that says if it is on the list. Throws if the vault or the address is not one. */
    async seller(to) {
      if (!isAddress(to ?? '')) throw new Error('That is not an address on Solana');
      if (!(await read())) throw new Error('This key has no vault yet');
      const record = await chain.recipient(await address(), to);
      return record && { listed: record.status === LISTED };
    },
    /**
     * Puts a seller on the list or takes it off. This changes no rule. Solana charges the record of a new address to a wallet that signs, so
     * for one this needs `wallet`, and then goes straight from it. With `wallet` null the website carries it, which works only if there is a record.
     */
    async setSeller(wallet, to, listed) {
      if (listed) await kind(to);
      if (!wallet && !(await chain.recipient(await address(), to))) throw new Error('Your vault has no record of this address yet, and the website cannot pay for one. Nothing was signed');
      const status = listed ? LISTED : 0;
      return act('setRecipient', (_v, where, at) => owner.setRecipient(key, where, at, wallet?.address ?? SYSTEM, to, status), async (v) => (await chain.recipient(v.address, to).catch(() => null))?.status === status, wallet ? straight(chain, wallet) : carry);
    },
    /** What the agent cannot pay alone and asks for. Whoever has the agent's key can ask, so a request proves nothing about who wrote it. */
    requests: async () => chain.requests(await address()),
    /** What Solana shows about a request, whatever the agent says: is the seller not on the list, is it over a limit, and does the vault hold enough. */
    async about({ recipient, amount }) {
      const v = await read(), record = await chain.recipient(v.address, recipient), l = left(v, record, await chain.clock()), { listedOnly, maxPayment, running } = v.rules;
      // The owner can list an address that was never paid, so a record alone says nothing about payments.
      return { running, ended: l.ended, unlisted: record?.status === BLOCKED || (listedOnly && record?.status !== LISTED), over: amount > maxPayment || amount > l.left || amount > l.leftThere, paidBefore: record !== null && record.window.newest > 0n, spare: v.balance - await chain.rent(VAULT_LEN) };
    },
    /**
     * Pays one request, once. It changes no limit and does not count toward one. `body` is the 88 bytes that the owner was shown, and exactly
     * those are signed, whatever the server says by now.
     */
    async approve(body) {
      const r = parseRequestBody(body), id = await requestAddress(network.program, await address(), body), clock = await chain.clock();
      if (r.until < clock) throw new Error('This request has run out. Nothing was signed');
      if (r.until > clock + 172_800n) throw new Error('This request is open for more than two days, which this kit never asks for. Nothing was signed');
      // This kit never asks for that, but whoever has the agent's key can. The program refuses it.
      if (await chain.vault(r.recipient)) throw new Error('This request wants to pay a vault, and an approval can pay ordinary wallets only. Nothing was signed');
      const paid = async () => (await chain.request(id)).request?.paid === true;
      if (await paid()) throw new Error('This request was paid already. Nothing was signed');
      let number;
      /** The owner's counter went on, and in that same block the request was not paid. So another signature took this one's number, for example an open send. */
      const passed = async () => { const { request, vault: v } = await chain.request(id, await address()); return Boolean(request && v && !request.paid && v.counter > number); };
      return act('approve', async (v, where, at) => {
        if (!v.rules.running) throw new Error('The vault is stopped. Nothing was signed');
        number = at.counter;
        return approve(where, key.hash, at.counter, body, await owner.signApproval(key, where, at.counter, body));
        // The request can be cleared by now, or the server can fail for a moment. Neither says that nothing was paid.
      }, async () => {
        if (await paid().catch(() => false) || (await chain.approvalOf(id).catch(() => null))?.signature) return true;
        if (await passed().catch(() => false)) throw Object.assign(new Error('Something else that you signed got to Solana first, so this approval was not used and never will be. Nothing was paid for this request. You can approve it again'), { unused: true });
        return false;
      });
    },
    /** Judged by its own transaction. The balance says nothing: a deposit or a payment can come in between. */
    withdraw: (to, amount) => act('withdraw', (_v, where, at) => owner.withdraw(key, where, at, to, amount), (_v, instruction, signature) => chain.took(instruction, signature).catch(() => false)),
    /** `already` is true if there was nothing to do, and nothing was signed. */
    async stop() {
      try {
        const v = await look();
        if (v && !v.rules.running) return { ...v, already: true };
        return await act('stop', (_v, where, at) => owner.stop(key, where, at), (now) => !now.rules.running);
      } catch (error) {
        if (/may still be running|no vault yet/.test(error.message)) throw error;
        throw new Error(`${error.message.replace(/\.$/, '')}. The vault may still be running, so try again now. A second stop does no harm`, { cause: error });
      }
    },
    async resume() { const v = await read(); return v?.rules.running ? { ...v, already: true } : act('resume', (_v, where, at) => owner.resume(key, where, at, NONE), (now) => now.rules.running); },
  };
}
