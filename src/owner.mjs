// The owner's device: a phone's browser or another computer. It makes the owner's key and is the only place that ever has it.
// It needs no wallet and no SOL. What it signs is carried to Solana by the site, which cannot change a byte of it.
import { falcon512padded } from '@noble/post-quantum/falcon.js';
import { connect, explain, fingerprint, sleep, sol, toBase64, when } from './net.mjs';
import { mailbox, readLink } from './link.mjs';
import { encodeRules, keyAddress, keyFrom, owner, sha256, vaultAddress } from './vendor/guard.mjs';

const text = new TextEncoder();
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const NONE = new Uint8Array(32);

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

/** What the owner signs is good for this long, by Solana's clock. */
const OPEN_SECONDS = 180n;

/** Two ways to Solana for what the owner signed. The website pays the fee, or a wallet on the owner's device does and no website is needed. */
export const bySite = (site) => async (action, instruction) => {
  const answer = await fetch(`${site}/carry`, { method: 'POST', body: JSON.stringify({ action, accounts: instruction.accounts.map((a) => a.address), data: toBase64(instruction.data) }), signal: AbortSignal.timeout(150_000) }).catch(() => null);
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
  async function act(name, build, done) {
    const before = await read();
    if (!before) throw new Error('This key has no vault yet');
    // Signing would take the code away, or keep one that may be known by now. This kit never sets one.
    if ((name === 'setRules' || name === 'resume') && before.rules.stopHash.some((x) => x)) throw new Error('This vault has a stop code, which this kit does not know how to handle. Nothing was signed');
    const where = { genesis: network.genesis, program: network.program, vault: before.address, origin: before.origin };
    const instruction = await build(before, where, { counter: before.counter, until: (await chain.clock()) + OPEN_SECONDS });
    const { error, siteDown, signature } = await carry(name, instruction);
    for (let i = 0, moved = 0; i < (error ? 4 : 60) || moved; i++) {
      const now = await read().catch(() => null);
      if (now && now.counter > before.counter) {
        if (await done(now, instruction, signature)) return now;
        if (++moved > 10) throw new Error(name === 'withdraw' ? 'It is not known whether this withdrawal went through. The vault has taken something that you signed, and the Solana server does not show this withdrawal. Look at the balance of the address that you sent to, before you withdraw again' : 'Something else was signed at the same time. Look at the vault again');
      }
      await sleep(500);
    }
    const what = (error ?? 'Solana has not taken it yet').replace(/\.$/, '');
    // A stop has to be tried again at once, and a second one does no harm.
    if (name === 'stop') throw Object.assign(new Error(`${what}. The vault may still be running, so try again now. A second stop does no harm`), { siteDown });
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

  return {
    address, read, look, chain,
    knows: (rules) => Boolean(known && same(known, rules.agent)),
    /**
     * Answers a link: hands over the public key, waits until the other computer has put its key and the vault on chain, and signs the
     * limits, which also lets the agent pay. If another agent key is in charge already, this needs `replace`, and that key can then do nothing.
     * If the vault is stopped, this needs `start`.
     */
    async setUp(link, limits, { say = () => {}, replace = false, start = false } = {}) {
      const found = readLink(link);
      if (!found) throw new Error('That is not a setup link. Copy all of it');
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
      if (!(await ready())) await mailbox(site, found.secret).put('owner', { publicKey: toBase64(key.publicKey) });
      say('Waiting for your other computer...');
      for (let i = 0; !(await ready()); i++) {
        if (i === 20) say('Your other computer has not answered yet. Is its window still open, and does it show the same link?');
        if (i > 300) throw new Error('The other computer did not answer. Start again there');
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
