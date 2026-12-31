// The agent's side: its folder, making the vault, paying from it. This computer never has the owner's key.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkProgram, connect, DEVNET, explain, fingerprint, fromBase64, must, sleep, sol, stateOf, toBase64, transfer, walletFrom, when } from './net.mjs';
import { APART, askLink, homeFrom, mailbox, makeCode, makeLink } from './link.mjs';
import { addKey, agent as agentKey, clearRequest, create, deposit, encodeRequest, keyAddress, keyFrom, limits, newKey, requestAddress, sha256, vaultAddress } from './vendor/guard.mjs';
import { encodeHeader, HEADER, NETWORK, readTerms, referenceOf } from './x402.mjs';

/** Stays in the agent's own wallet, for network fees and the record that each new seller needs. A thief gets this too. */
export const FOR_FEES = 30_000_000n;
/** For the page's own wallet on Devnet, which pays the fee of what the owner signs. Enough for about 1,900 signatures. */
const FOR_SITE = 10_000_000n;
const ANSWER_MS = 60_000, MAX_SHOWN = 16_000, MAX_ANSWER = 5_000_000;
/** The agent's signature is good for this long, by Solana's clock. Until then somebody else could still land a payment that seems lost. */
const OPEN_SECONDS = 60n;
/** The owner has this long to approve a payment that the agent cannot make alone. */
const ASK_SECONDS = 1800n;
// Node 24 calls its SQLite experimental, on the screen, each time. It is used here for one thing: a lock between processes.
const { emitWarning } = process;
process.emitWarning = () => {};
const { DatabaseSync } = await import('node:sqlite');
process.emitWarning = emitWarning;

/**
 * `site` is the address of a page on the internet. Then nothing has to run on this computer. The network, the program and the Solana server
 * are the kit's own, not what the page says. Only the wallet that pays its fees comes from the page. APART means that there is no page at all.
 */
export function loadNetwork(name = process.env.GUARD_NETWORK, site = null) {
  if (site && (name ?? 'devnet') !== 'devnet') throw new Error(`${site === APART ? '--two-computers' : '--site'} is for Devnet only`);
  if (site) return { name: 'devnet', rpc: process.env.GUARD_RPC ?? DEVNET.rpc, genesis: DEVNET.genesis, program: DEVNET.program, site: homeFrom(site) };
  name ??= 'local';
  if (!['local', 'devnet'].includes(name)) throw new Error(`There is no network "${name}". Use local or devnet. Mainnet, with real money, is not supported`);
  const file = join(import.meta.dirname, '..', name === 'local' ? process.env.GUARD_LOCAL ?? '.local' : process.env.GUARD_DEVNET ?? '.local-devnet', 'network.json');
  if (!existsSync(file)) throw new Error(`Nothing is running yet. In another window, type: npm run ${name}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

// The folder. It has a secret key in it and a .gitignore that hides everything, so it must be a folder of its own, not a project.
const OURS = /^(\.gitignore|\.DS_Store|lock\.db.*|payment-[0-9a-f]{16}\.json|answer-[0-9a-f]{16}-\w{8}\.(txt|bin)|requests\.json|fee-wallet\.json|owner-unused-\d+\.json|.*\.new)$/;
export const folder = (dir = process.env.GUARD_DIR ?? '.guard', keyFile = 'agent.json') => {
  const path = resolve(dir), at = (name) => join(path, name);
  /** A file that is not ours, or null. */
  const other = () => (existsSync(path) ? readdirSync(path).find((name) => name !== keyFile && !OURS.test(name)) ?? (existsSync(at('.gitignore')) && readFileSync(at('.gitignore'), 'utf8').trim() !== '*' ? '.gitignore' : null) : null);
  /** Before a key is made here. A key that is here already can still be used, for example to stop the vault. */
  const own = () => {
    if (existsSync(at(keyFile)) || !other()) return;
    throw new Error(`${path} has other files in it, such as ${other()}. The key needs a folder of its own, so that it cannot get into a project or its git. Name a new folder`);
  };
  return {
    path,
    own,
    warning: () => (existsSync(at(keyFile)) && other() ? `Warning: the key in ${path} is next to other files, such as ${other()}, and can get into a project's git. Move the key and the payment files to a folder of their own.` : null),
    read: (name) => (existsSync(at(name)) ? JSON.parse(readFileSync(at(name), 'utf8')) : null),
    /** With `fresh`, a file that is there by now, for example from a second window, is not replaced. Then this throws with the code EEXIST. */
    write(name, value, raw = false, fresh = false) {
      own();
      mkdirSync(path, { recursive: true, mode: 0o700 });
      if (!existsSync(at('.gitignore')) && !other()) writeFileSync(at('.gitignore'), '*\n');
      const part = at(`${name}.${process.pid}-${randomBytes(4).toString('hex')}.new`);
      writeFileSync(part, raw ? value : JSON.stringify(value), { mode: 0o600, flush: true });
      // Two names for one file, because a rename replaces what is there. Some disks cannot do that, such as a USB stick.
      if (fresh) try { linkSync(part, at(name)); rmSync(part); return; } catch (error) { if (error.code === 'EEXIST' || existsSync(at(name))) { rmSync(part, { force: true }); throw Object.assign(error, { code: 'EEXIST' }); } }
      renameSync(part, at(name)); chmodSync(at(name), 0o600);
    },
    remove: (name) => rmSync(at(name), { force: true }),
    move: (name, to) => renameSync(at(name), at(to)),
    /** One at a time, across processes. The operating system ends the lock if the process that has it dies. */
    async alone(work, waiting = () => {}) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      const lock = new DatabaseSync(at('lock.db'), { timeout: 0 });
      try {
        for (const start = Date.now(); ;) {
          try { lock.exec('BEGIN EXCLUSIVE'); break; } catch (error) { if (error.errcode !== 5) throw error; }
          if (Date.now() - start > 600_000) throw new NotPaid('Another payment from this folder has been running for ten minutes');
          waiting(); await sleep(200);
        }
        return await work();
      } finally { lock.close(); }
    },
  };
};
const unpack = async (saved) => ({ ...saved, key: keyFrom(fromBase64(saved.publicKey), fromBase64(saved.secretKey)), wallet: await walletFrom(fromBase64(saved.wallet)) });

export async function open(dir) {
  const files = folder(dir), saved = files.read('agent.json');
  if (!saved?.vault) throw new Error(`No vault in ${files.path}. Make one with: node src/cli.mjs new, and on Devnet: node src/cli.mjs new --network devnet`);
  const network = loadNetwork(saved.network, saved.site);
  if (saved.genesis !== network.genesis || saved.program !== network.program) throw new Error(`The vault in ${files.path} is on another network than the one that is running`);
  const chain = connect(network);
  await chain.check();
  return { ...(await unpack(saved)), files, chain, network };
}

/** What a folder's `saved` network is, against the one that the person named. A key works for one network only. */
export function sameNetwork(saved, path) {
  const named = process.env.GUARD_NETWORK;
  if (saved && named && named !== saved) throw new Error(`${path} belongs to the network "${saved}", not "${named}". Leave out --network, or use another folder`);
  return saved;
}

const FAUCET = 'https://faucet.solana.com';
/** Test SOL. Devnet's server gives none away itself, so there this waits until some arrives from anywhere. It asks for `want` and goes on with `need`. `say` gets what is being waited for as a second value. */
export async function getTestSol(chain, address, need, say, want = need) {
  if (await chain.balance(address) >= need) return;
  try { await chain.call('requestAirdrop', address, 1_000_000_000); } catch {
    say(`This needs test SOL, which is free. Open ${FAUCET}, choose devnet, and get 1 test SOL for this address:\n\n  ${address}\n
If that website gives you nothing: it allows 2 requests in 8 hours, and more if you sign in there with GitHub. Test SOL from any other Devnet
faucet or wallet works too. At least ${sol(want)} is needed. You can close this and type the same command again later.\n\nWaiting for it...`, 'the test SOL');
  }
  for (let i = 0, had = 0n, has; (has = await chain.balance(address)) < need; i++) {
    if (has > had) say(`${sol(has)} of ${sol(need)} is there. Waiting for the rest...`);
    had = has;
    if (i > 900) throw new Error('No test SOL arrived. Type the same command again to go on');
    await sleep(1000);
  }
}

/** Makes the vault. `say` gets a line and, as a second value, what is being waited for from then on. Can be stopped and started again at any step: keys are kept, and what is on chain is not made twice. */
export async function make({ dir, site, say, showLink, askVault }) {
  const files = folder(dir), before = files.read('agent.json');
  if (before && site && homeFrom(site) !== before.site) throw new Error(`${files.path} was started with ${before.site ?? 'the page on this computer'}. Leave out ${site === APART ? '--two-computers' : '--site'} to go on with that, or use another folder with --dir`);
  const home = before ? before.site : site, apart = home === APART, hosted = !apart && home, network = loadNetwork(sameNetwork(before?.network, files.path), home), chain = connect(network);
  await chain.check();
  let saved = files.read('agent.json');
  if (saved?.done) throw new Error(`There is a vault in ${files.path} already. To see it: node src/cli.mjs status${dir ? ` --dir "${dir}"` : ''}`);
  if (saved && (saved.genesis !== network.genesis || saved.program !== network.program)) throw new Error(`${files.path} belongs to another network. Use another folder with --dir`);
  if (!saved) {
    files.own();
    const key = newKey();
    saved = { network: network.name, ...(home && { site: network.site }), genesis: network.genesis, program: network.program, publicKey: toBase64(key.publicKey), secretKey: toBase64(key.secretKey), wallet: toBase64(randomBytes(32)) };
    try { files.write('agent.json', saved, false, true); } catch (error) { throw error.code === 'EEXIST' ? new Error(`${files.path} has another agent's key by now, for example from a second window. That key was not replaced. Go on in that window, or close it and type the same command again`) : error; }
  }
  const { key, wallet } = await unpack(saved);
  if (apart && !saved.vault) await checkProgram(chain, DEVNET);
  // A hosted page is asked also when the vault is there, because only the page names its wallet for fees, and a run that was cut off can have left
  // that empty. Then no answer is no reason to stop: the vault is on Solana, and the owner may have signed.
  if (!apart && (!saved.vault || hosted)) {
    const page = await fetch(`${network.site}/network.json`, { redirect: 'error', signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => null);
    const right = page?.program === network.program && page.genesis === network.genesis && (!hosted || page.site === network.site);
    if (!right && !saved.vault) throw new Error(hosted ? `${network.site} does not answer as an owner's page for this vault program. Is the address right?` : `The owner's page does not answer. In another window, type: npm run ${network.name}`);
    if (hosted && right) {
      if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(page.feeWallet)) network.feeWallet = page.feeWallet;
      // `npm run devnet` does this for the page on this computer.
      if (!saved.vault) await checkProgram(chain, DEVNET);
    }
  }
  say(`1 of 4  A key for your agent, in ${files.path}`);
  // With two computers, the owner's pays for the owner's key and for the vault.
  const rents = await chain.rent(5168) + (apart ? 0n : await chain.rent(5168) + await chain.rent(432)) + FOR_FEES;
  // Asked for once. After that some of it is spent, and a second run must not ask for the same amount again.
  if (!saved.vault && !saved.funded) {
    await getTestSol(chain, wallet.address, rents + 100_000_000n + (network.feeWallet ? FOR_SITE : 0n), say);
    saved = { ...saved, funded: true };
    files.write('agent.json', saved);
  }
  // Also after a run that was cut off: without it, the owner's signature cannot be carried.
  if (network.feeWallet && await chain.balance(network.feeWallet) < FOR_SITE / 10n && await chain.balance(wallet.address) > FOR_SITE + FOR_FEES) await must(chain, wallet, [transfer(wallet.address, network.feeWallet, FOR_SITE)]);
  say('2 of 4  Test SOL. It has no value', 'Solana');

  const isOurs = (v) => v?.rules.running && toBase64(v.rules.agent) === toBase64(key.hash);
  if (apart && !saved.vault) {
    if (!(await chain.account(await keyAddress(network.program, key.hash)))) await must(chain, wallet, [await addKey(network.program, wallet.address, key.publicKey)]);
    say(`3 of 4  On the owner's computer, type the command that the README there names. It asks for these two:\n\n  Agent's key   ${fingerprint(key.hash)}   Read it here and type it there. Don't send it\n  Setup code    ${makeCode(key.hash)}   Send it, for example by mail\n\n        The owner's computer then shows the address of the vault. Never type the backup code here.\n`);
    for (;;) {
      const given = await askVault();
      if (/^[0-9a-f\s-]{64,}$/i.test(given)) { say('That looks like the backup code, and this computer must not have it. Nothing was saved. Start again with new keys on both computers.'); continue; }
      const found = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(given) ? await chain.vault(given) : null;
      if (isOurs(found)) { saved = { ...saved, vault: given }; files.write('agent.json', saved); break; }
      say(!found ? "There is no vault at this address. Copy the vault's address again from the owner's computer." : 'This vault is stopped, or another agent key is in charge of it. Nothing was sent there. Look at "owner status" on the owner\'s computer.');
    }
  }
  // The page has the owner's key, but the owner has signed nothing yet. A page on this computer can have ended together with this program, and then the
  // owner needs the link again. A page on the internet goes on by itself.
  const halfway = !home && saved.ownerKey && saved.secret && !(saved.vault && isOurs(await chain.vault(saved.vault)));
  if (halfway || (!saved.vault && !saved.ownerKey)) {
    // Kept until the vault is ready, so that a run that is cut off shows the same link again.
    if (!saved.secret) { saved = { ...saved, secret: toBase64(randomBytes(32)) }; files.write('agent.json', saved); }
    const secret = fromBase64(saved.secret), link = makeLink(network.site, secret, key.hash);
    if (network.site.startsWith('http://127.0.0.1')) {
      say(`3 of 4  Now you are the owner. Open this link in a browser on this computer, but not in a private window. Set the limits there, and write down
        the backup code.
        In this trial both keys are on this computer: the agent's in ${files.path}, yours in the browser. So one break-in
        gets both, and then no limit protects the money. That is fine for test SOL only. The README says how to keep them on two computers.`);
    } else say('3 of 4  Open this link on your phone or on another computer. Not on this one: the owner\'s key must not be where the agent is.');
    if (hosted) say(`        Your device has to show the address ${network.site}. Safer still: type that address on your device yourself, and put the link into the page.`);
    showLink(link);
    if (!halfway) {
      const answer = await mailbox(network.site, secret).take('owner');
      if (!answer) throw new Error('No answer within 15 minutes. Type the same command again, and open the link again');
      // Saved before anything is made on chain, so that a run that is cut off can go on.
      saved = { ...saved, ownerKey: answer.publicKey };
      files.write('agent.json', saved);
    }
  }
  if (!saved.vault) {
    const ownerKey = fromBase64(saved.ownerKey), ownerHash = sha256(ownerKey), vault = await vaultAddress(network.program, ownerHash, 0);
    for (const k of [key.publicKey, ownerKey]) if (!(await chain.account(await keyAddress(network.program, sha256(k))))) await must(chain, wallet, [await addKey(network.program, wallet.address, k)]);
    if (!(await chain.vault(vault))) await must(chain, wallet, [await create(network.program, wallet.address, network.genesis, ownerHash, 0)]);
    saved = { ...saved, vault, ownerHash: toBase64(ownerHash) };
    files.write('agent.json', saved);
    say('        The vault is there. Waiting for the owner to sign the limits. Until then the test SOL is in the agent\'s own wallet, which nothing protects...', "the owner's signature");
  }
  for (let i = 0; !isOurs(await chain.vault(saved.vault)); i++) { if (i > 900) throw new Error('The owner did not sign. Type the same command again to go on waiting, or use a new folder with --dir'); await sleep(1000); }
  const rest = await chain.balance(wallet.address) - FOR_FEES;
  if (rest > 0n) await must(chain, wallet, [deposit(network.program, wallet.address, saved.vault, rest)]);
  files.write('agent.json', { ...saved, secret: undefined, done: true });
  say(`4 of 4  The owner signed the limits, and ${sol(rest > 0n ? rest : 0n)} went into the vault. ${sol(FOR_FEES)} stays outside for network fees\n\nThe vault is ready.`);
  return open(dir);
}

export async function status({ chain, network, vault, wallet, key }) {
  const v = await chain.vault(vault), rent = await chain.rent(432), left = limits(v, null, await chain.clock(), v.balance, rent), inCharge = toBase64(v.rules.agent) === toBase64(key.hash), active = inCharge && v.rules.running && !left.ended;
  return { network: network.name, vault, agent: fingerprint(key.hash), inCharge, running: v.rules.running, ended: left.ended, state: stateOf(v.rules.running, left.ended), balance: v.balance - rent, perPayment: v.rules.maxPayment, perDay: v.rules.maxDay, onlyListed: v.rules.listedOnly, left: active ? (left.left < v.balance - rent ? left.left : v.balance - rent) : 0n, ends: when(v.rules.end), wallet: wallet.address, walletBalance: await chain.balance(wallet.address) };
}

async function payInstruction({ chain, network, key, wallet, vault }, to, amount, reference) {
  const { clock, vault: v } = await chain.now(vault), at = { counter: v.agentCounter, until: clock + OPEN_SECONDS };
  const where = { genesis: network.genesis, program: network.program, vault, origin: v.origin };
  return { ...at, instruction: await agentKey.pay(key, where, at, wallet.address, to, amount, reference) };
}
/** The agent's own wallet pays the fee and, for a new seller, a record on Solana. It must also keep Solana's minimum balance. */
async function checkWallet({ chain, wallet, vault }, to) {
  const has = await chain.balance(wallet.address), record = await chain.recipient(vault, to) ? 0n : await chain.rent(288), least = 5_000n + record + await chain.rent(0);
  if (has < least) stopFor(`The agent's own wallet has ${sol(has)} and needs at least ${sol(least)}: ${record ? `${sol(record)} for a record of this new seller, ` : ''}the network fee, and Solana's minimum balance. Send at least ${sol(least - has)} of test SOL to ${wallet.address}`);
}
/** One raw payment, sent without a trial run, so that a refusal lands on chain too. */
export async function attempt(me, to, amount) {
  await checkWallet(me, to);
  const { instruction } = await payInstruction(me, to, amount, new Uint8Array(32));
  const { signature, err } = await me.chain.land(await me.chain.prepare(me.wallet, [instruction]));
  return { signature, refused: err && explain(err) };
}

/** The payment didn't happen, and it is certain. */
export class NotPaid extends Error { name = 'NotPaid'; }
/** Refusals because of the owner's list or a limit, which the owner can approve one payment past. */
const UNLISTED = 7122, OVER = [UNLISTED, 7124, 7125, 7126];
const stopFor = (message) => { throw new NotPaid(message); };

export function checkUrl(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const here = url && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!url || !(url.protocol === 'https:' || (here && url.protocol === 'http:')) || url.username || url.password) stopFor('Payments need an https address, or http on this computer');
  url.hash = '';
  return url.href;
}
/** What arrived, as bytes. `end` is "whole", "cut" if it was longer than we take, or "broken" if the seller stopped in the middle. */
async function readAnswer(response) {
  const reader = response.body?.getReader(), parts = [];
  let size = 0, end = 'whole';
  try {
    while (reader) { const { done, value } = await reader.read(); if (done) break; parts.push(value); size += value.length; if (size > MAX_ANSWER) { end = 'cut'; break; } }
  } catch { end = 'broken'; }
  if (end !== 'whole') void reader.cancel().catch(() => {});
  return { bytes: Buffer.concat(parts).subarray(0, MAX_ANSWER), end };
}
const isText = (bytes) => { try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; } };
const show = (url, record) => fetch(url, { redirect: 'manual', headers: { [HEADER.payment]: encodeHeader(record.show) }, signal: AbortSignal.timeout(ANSWER_MS) });

/** Nobody can say yet whether a saved payment went through. It stays saved, and nothing new is paid for that address. */
export class Unclear extends Error { name = 'Unclear'; }

/**
 * Finds out what became of a signed payment, and sends it if `send` is true. Returns the transaction that carried it, or the reason why
 * it can never go through. It is certain in these cases only:
 *   it went through   Solana confirms the transaction, or the vault's payment with this counter has our reference
 *   it never will     another payment used the counter, or in one block the counter is unused and the signature's time is over
 */
async function settle({ chain, vault }, record, send) {
  const counter = BigInt(record.counter), until = record.until === undefined ? null : BigInt(record.until), ours = toBase64(referenceOf(record.show.payload.fields));
  let failed, cause, missing = 0;
  for (let i = 0, end = Date.now() + 180_000; Date.now() < end; i++) {
    try {
      const status = await chain.status(record.signature);
      if (status && !status.err && status.confirmationStatus !== 'processed') return { signature: record.signature };
      if (status?.err) failed = explain(status.err).reason;
      if (i % 4 === 0) {
        const { clock, vault: v } = await chain.now(vault);
        if (v.agentCounter > counter) {
          const taken = await chain.paymentAt(vault, counter);
          if (taken) return toBase64(taken.reference) === ours ? { signature: taken.signature } : { reason: 'Another payment from this vault went first' };
          if (++missing > 5) break;
        } else if (until !== null && clock > until) return { reason: failed ?? 'Solana did not take the payment in time' };
        else if (send && !failed && i % 12 === 0) await chain.call('sendTransaction', record.wire, { encoding: 'base64', skipPreflight: true });
      }
    } catch (error) { cause = error; /* The server is busy, behind or away. That says nothing about the payment. */ }
    await sleep(500);
  }
  throw new Unclear(`It is not known whether the payment of ${sol(record.amount)} for this address went through. ${missing ? 'The vault has paid something since, and this Solana server does not show what. ' : ''}It stays saved, and nothing new was paid. Try again later. With --forget you pay anew, which can be a second time. Transaction ${record.signature}`, { cause });
}

/**
 * Asks for a URL and pays from the vault if it answers 402. The payment is saved before it is sent, and stays saved until the seller
 * delivers, until it is certain that it can never go through, or until `forget`. As long as it is saved, the same URL shows the seller
 * that payment and no new one is made. Throws `Unclear` if a payment is saved and its outcome is not known, and `NotPaid` if nothing was paid.
 * With `ask`, a payment over the limits, or to a seller that is not on the owner's list, becomes a request to the owner, and the answer is
 * { paid: false, waiting: true }, with a `link` if the owner has a page. Asking for the same URL
 * again then looks whether the owner approved it.
 * `max` is the highest price in lamports. `signal` says that the caller no longer waits.
 */
export async function payFor(me, given, { max, forget, signal, waiting, ask } = {}) {
  const url = checkUrl(given);
  try { return await me.files.alone(() => payNow(me, url, { max, forget, signal, ask }), waiting); } catch (error) {
    if (error instanceof Unclear) throw error;
    // Nothing is sent before it is saved. So without a saved payment nothing was paid, whatever went wrong.
    if (me.files.read(recordOf(url))) throw new Unclear(`${error.message}. A payment for this address is saved, and its outcome is not settled. Ask for the same address again`, { cause: error });
    throw error instanceof NotPaid ? error : new NotPaid(error.message, { cause: error });
  }
}
const recordOf = (url) => `payment-${Buffer.from(sha256(new TextEncoder().encode(url))).toString('hex').slice(0, 16)}.json`;
/** Is a payment for this address saved in this folder? Needs no network. */
export const isSaved = (dir, url) => { try { return Boolean(folder(dir).read(recordOf(checkUrl(url)))); } catch { return false; } };
/** Files the request on Solana if it is not there, and says how it stands. Returns { record } if it was paid, { reason } if it never will be, or { open }. With `forget`, {} if nobody can say. */
async function followAsk(me, record, forget) {
  const { chain, wallet, files, vault } = me, { address, instruction } = record.ask, until = BigInt(record.ask.until);
  for (let i = 0; ; i++) {
    const { clock, request } = await chain.request(address);
    if (request?.paid || (!request && clock > until)) {
      const { signature, whole } = await chain.approvalOf(address);
      if (signature) return { record: { ...record, landed: true, signature, show: { ...record.show, payload: { ...record.show.payload, transaction: signature } } } };
      // The account is gone, was never there, or this server is behind. Nobody approved it if it was never sent, if the whole history says so, or if
      // the owner has signed nothing since: each approval raises the owner's counter.
      const idle = async () => { const now = await chain.now(vault); return now.clock > until && String(now.vault.counter) === record.ask.counter; };
      if (!request && (whole || !record.ask.filed || await idle())) return { reason: 'The owner did not approve it in time' };
      if (i < 10) { await sleep(500); continue; }
      if (forget) return {};
      throw new Unclear(`The owner may have approved the payment of ${sol(record.amount)}, but this Solana server does not show the transaction. It stays saved. Try again later. With --forget you ask anew, which can become a second payment`);
    }
    if (clock > until) return { reason: 'The owner did not approve it in time' };
    if (request) return { open: true };
    if (i > 2) throw new Unclear('The request to the owner did not get to Solana yet. It stays saved. Ask for the same address again');
    const ready = await chain.prepare(wallet, [{ ...instruction, data: fromBase64(instruction.data) }]), problem = await chain.trial(ready);
    // Somebody else can have filed the very same request a moment ago.
    if (problem && explain(problem).code !== 7108) { const { reason } = explain(problem); if (!record.ask.filed) return { reason: reason.replace(/\.$/, '') }; stopFor(reason); }
    if (problem) continue;
    record.ask.filed = ready.signature;
    files.write(recordOf(record.show.resource.url), record);
    await chain.land(ready).catch((error) => { if (!error.unknown) throw error; });
  }
}
/**
 * Has the owner's page tell their devices about a request that is on Solana. The page looks there itself. It is an extra, so nothing depends on it, and
 * a page without notifications answers 404. An owner with a second computer has no page. `told` is saved, so that this is asked once, or three times if the page or its Solana server is away.
 */
async function tellOwner({ network, files }, record) {
  const { ask } = record;
  if (network.site === APART || ask.told !== undefined || (ask.tries ?? 0) >= 3) return;
  const response = await fetch(`${network.site}/notify`, { method: 'POST', redirect: 'error', body: JSON.stringify({ request: ask.address }), signal: AbortSignal.timeout(12_000) }).catch(() => null);
  const answer = response?.ok ? await response.json().catch(() => null) : null;
  ask.tries = (ask.tries ?? 0) + 1;
  if (answer?.told === true) ask.told = true;
  else if (response?.status === 404 || (answer && !answer.again)) ask.told = false;
  files.write(recordOf(record.show.resource.url), record);
}
/** Gets back what the records of old requests cost. It can wait, so no failure matters. */
async function tidy({ chain, network, wallet, files }) {
  const list = files.read('requests.json') ?? [], keep = [];
  for (const [n, address] of list.entries()) {
    try {
      const { clock, request } = await chain.request(address);
      if (request && (clock <= request.until || n >= 3)) keep.push(address);
      else if (request) await must(chain, wallet, [clearRequest(network.program, address, request.payer)]);
    } catch { keep.push(address); }
  }
  if (keep.length !== list.length) files.write('requests.json', keep);
}
async function payNow(me, url, { max, forget, signal, ask }) {
  const { chain, files, vault } = me, file = recordOf(url);
  const drop = (record) => { if (files.read(file)?.signature === record.signature) files.remove(file); };
  const deliver = async (record, earlier) => {
    const result = { paid: true, delivered: false, earlier, approved: Boolean(record.ask), amount: record.amount, transaction: record.signature }, again = 'Ask for the same address again: that shows the same payment and makes no new one';
    const response = await show(url, record).catch(() => null), { bytes, end } = response ? await readAnswer(response) : {};
    if (!response || (end === 'broken' && !bytes.length)) return { ...result, problem: `The seller did not answer. ${again}` };
    const body = new TextDecoder().decode(bytes).slice(0, MAX_SHOWN);
    if (response.status === 402) return { ...result, status: 402, problem: `The seller did not accept the payment (${body.trim().slice(0, 200)}). ${again}` };
    if (!response.ok) return { ...result, status: response.status, body, problem: `The payment went through, but the seller did not deliver: it answered HTTP ${response.status}${response.status >= 300 && response.status < 400 ? ', a redirect, which is not followed with a payment' : ''}. ${again}` };
    // It was paid for, so what does not fit on a screen is kept in a file. This is before the payment is dropped: if it cannot be saved, asking again still works.
    if (bytes.length > MAX_SHOWN || end !== 'whole' || !isText(bytes)) {
      const name = file.replace('payment-', 'answer-').replace('.json', `-${record.signature.slice(0, 8)}.${end === 'whole' && !isText(bytes) ? 'bin' : 'txt'}`), path = join(files.path, name);
      files.write(name, bytes, true);
      if (end === 'broken') return { ...result, status: response.status, body, problem: `The payment went through, but the seller's answer broke off after ${bytes.length} bytes. They are in ${path}. ${again}` };
      result.note = end === 'cut' ? `The answer is longer than this takes. Its first ${MAX_ANSWER} bytes are in ${path}` : `All ${bytes.length} bytes of the answer are in ${path}`;
    }
    // If nobody waits for the answer any more, the next one who asks gets it with the same payment.
    if (!signal?.aborted) drop(record);
    return { ...result, delivered: true, status: response.status, body };
  };
  /** Follows a saved payment to its end. Returns { record } if it went through, and { reason } if it never will. */
  const follow = async (record, send) => {
    const { signature, reason } = await settle(me, record, send);
    if (!signature) { drop(record); return { reason }; }
    // Somebody else can have carried it in another transaction. The seller has to look at that one.
    const landed = { ...record, landed: true, signature, show: { ...record.show, payload: { ...record.show.payload, transaction: signature } } };
    files.write(file, landed);
    return { record: landed };
  };

  if (signal?.aborted) stopFor('The request was cancelled');
  const waitingFor = (record) => ({ paid: false, waiting: true, amount: record.amount, payTo: record.show.accepted.payTo, until: Number(record.ask.until), unlisted: record.ask.unlisted, request: record.ask.address, told: record.ask.told === true, link: me.network.site === APART ? undefined : askLink(me.network.site, record.show.payload.fields) });
  let old = files.read(file);
  if (old?.ask && !old.landed) {
    const { record, reason, open } = await followAsk(me, old, forget);
    if (open && forget) stopFor(`The owner can still approve this payment until ${when(old.ask.until)}, so it cannot be forgotten yet`);
    if (open) { await tellOwner(me, old); return waitingFor(old); }
    if (reason) { drop(old); await tidy(me); stopFor(`${reason}. Nothing was paid`); }
    // Paid a moment ago, by the owner's approval. So it is no payment from earlier.
    if (record) { files.write(file, record); if (!forget) return deliver(record, false); }
  }
  if (forget) { files.remove(file); old = null; }
  if (old && !old.landed) ({ record: old } = await follow(old, max === undefined || BigInt(old.amount) <= max));
  if (old) return deliver(old, true);

  const first = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) }).catch(() => stopFor('The seller does not answer'));
  if (first.status !== 402) { void first.body?.cancel().catch(() => {}); return { paid: false, status: first.status }; }
  let terms, required;
  try { ({ terms, required } = readTerms(first, url)); } catch (error) { stopFor(error.message); }
  void first.body?.cancel().catch(() => {});
  if (terms.extra?.program !== me.network.program) stopFor('The seller uses another vault program');
  const amount = BigInt(terms.amount);
  if (max !== undefined && amount > max) stopFor(`The price is ${sol(amount)}, more than the ${sol(max)} you allowed for this`);
  // Asked before anything else, so that it costs no fee and nobody is told to fill a wallet for a payment that is refused anyway.
  const barred = (await chain.vault(vault))?.rules.listedOnly && (await chain.recipient(vault, terms.payTo))?.status !== 1;
  if (barred && !ask) stopFor(`The owner allows payments only to the sellers on a list, and this one is not on it: ${terms.payTo}. Only the owner can change that, on the other device`);
  // The program pays another vault only if the owner has listed it, whatever the limits are. No request can change that, because an approval pays ordinary wallets only.
  const toVault = await chain.vault(terms.payTo) !== null;
  if (toVault && (barred || (await chain.recipient(vault, terms.payTo))?.status !== 1)) stopFor(`This seller wants to be paid into a vault, ${terms.payTo}, and a vault can be paid only if the owner has put it on the list of sellers. Only the owner can do that, on the other device`);
  // A request makes no record of the seller, so it needs less than a payment. That is looked at below.
  if (!barred) await checkWallet(me, terms.payTo);
  // By Solana's clock, like the seller's check. This computer's own clock can be wrong.
  const expires = Number(await chain.clock() + 600n) * 1000;
  const fields = { network: NETWORK, program: me.network.program, vault, payTo: terms.payTo, amount: terms.amount, asset: 'SOL', resource: url, nonce: toBase64(randomBytes(16)), expiresAt: new Date(expires).toISOString() };
  const { counter, until, instruction } = await payInstruction(me, terms.payTo, amount, referenceOf(fields));
  const ready = await chain.prepare(me.wallet, [instruction]);
  const record = { ...ready, counter: String(counter), until: String(until), amount: terms.amount, show: { x402Version: 2, resource: required.resource, accepted: terms, payload: { mode: NETWORK, fields, transaction: ready.signature } } };
  // The same check that Solana makes, asked for in advance, so that a payment over a limit costs no fee. Nothing is sent on yet.
  const problem = await chain.trial(ready);
  if (problem && explain(problem).code === 7106) stopFor('The owner has put another agent key in charge of this vault. This one can do nothing now');
  // Before the branch that asks the owner to approve a single payment: the program would refuse that approval.
  if (problem && toVault && [7121, ...OVER].includes(explain(problem).code)) stopFor(`The price is ${sol(amount)}. ${explain(problem).reason} This seller is paid into a vault, and an approval by the owner cannot pay a vault. Only new limits can allow this payment, and only the owner can set them, on the other device`);
  if (problem && ask && OVER.includes(explain(problem).code)) {
    await tidy(me);
    // One that has run out can't be approved any more. It stays saved until its own address is asked for again.
    const now = await chain.clock(), other = readdirSync(files.path).filter((name) => /^payment-.*\.json$/.test(name)).map((name) => files.read(name)).find((r) => r?.ask && !r.landed && BigInt(r.ask.until) >= now);
    if (other) stopFor(`The owner has a request from this folder already, for ${other.show.resource.url}. One at a time`);
    const v = await chain.vault(vault), has = v.balance - await chain.rent(432), spare = await chain.balance(me.wallet.address), cost = await chain.rent(176) + 10_000n + await chain.rent(0);
    if (has < amount) stopFor(`The price is ${sol(amount)}, and the vault holds ${sol(has)}`);
    if (spare < cost) stopFor(`The agent's own wallet has ${sol(spare)}. A request to the owner needs ${sol(cost)}, most of which comes back later`);
    const until = await chain.clock() + ASK_SECONDS, id = randomBytes(8).readBigUInt64LE() >> 1n, asked = { ...fields, expiresAt: new Date(Number(until) * 1000).toISOString() };
    const body = encodeRequest({ recipient: terms.payTo, amount, until, reason: referenceOf(asked), id }), where = { genesis: me.network.genesis, program: me.network.program, vault, origin: v.origin };
    const filing = await agentKey.request(me.key, where, me.wallet.address, body), address = await requestAddress(me.network.program, vault, body);
    const wanted = { amount: terms.amount, signature: address, ask: { address, until: String(until), counter: String(v.counter), unlisted: explain(problem).code === UNLISTED, instruction: { ...filing, data: toBase64(filing.data) } }, show: { x402Version: 2, resource: required.resource, accepted: terms, payload: { mode: NETWORK, fields: asked, approval: { until: String(until), id: String(id) } } } };
    if (signal?.aborted) stopFor('The request was cancelled');
    files.write(file, wanted);
    files.write('requests.json', [...files.read('requests.json') ?? [], address]);
    const { reason } = await followAsk(me, wanted);
    if (reason) { drop(wanted); stopFor(`${reason}. Nothing was paid`); }
    await tellOwner(me, wanted);
    return waitingFor(wanted);
  }
  if (problem) stopFor(`The price is ${sol(amount)}. ${explain(problem).reason}${[7118, 7121, 7122, 7124, 7125, 7126].includes(explain(problem).code) ? ' Only the owner can change that, on the other device.' : ''}`);
  if (signal?.aborted) stopFor('The request was cancelled');
  files.write(file, record);
  const { record: paid, reason } = await follow(record, true);
  if (!paid) stopFor(reason);
  return deliver(paid, false);
}
