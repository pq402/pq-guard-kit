// The agent's side: its folder, making the vault, paying from it. This computer never has the owner's key.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkProgram, connect, DEVNET, explain, fingerprint, fromBase64, must, sleep, sol, stateOf, toBase64, transfer, walletFrom, when } from './net.mjs';
import { mailbox, makeLink, siteFrom } from './link.mjs';
import { addKey, agent as agentKey, create, deposit, keyAddress, keyFrom, limits, newKey, sha256, vaultAddress } from './vendor/guard.mjs';
import { encodeHeader, HEADER, NETWORK, readTerms, referenceOf } from './x402.mjs';

/** Stays in the agent's own wallet, for network fees and the record that each new seller needs. A thief gets this too. */
export const FOR_FEES = 30_000_000n;
/** For the page's own wallet on Devnet, which pays the fee of what the owner signs. Enough for about 1,900 signatures. */
const FOR_SITE = 10_000_000n;
const ANSWER_MS = 60_000, MAX_SHOWN = 16_000, MAX_ANSWER = 5_000_000;
/** The agent's signature is good for this long, by Solana's clock. Until then somebody else could still land a payment that seems lost. */
const OPEN_SECONDS = 60n;
// Node 24 calls its SQLite experimental, on the screen, each time. It is used here for one thing: a lock between processes.
const { emitWarning } = process;
process.emitWarning = () => {};
const { DatabaseSync } = await import('node:sqlite');
process.emitWarning = emitWarning;

/**
 * `site` is the address of a page on the internet. Then nothing has to run on this computer. The network, the program and the Solana server
 * are the kit's own, not what the page says. Only the wallet that pays its fees comes from the page.
 */
export function loadNetwork(name = process.env.GUARD_NETWORK, site = null) {
  if (site && (name ?? 'devnet') !== 'devnet') throw new Error('--site is for Devnet only');
  if (site) return { name: 'devnet', rpc: process.env.GUARD_RPC ?? DEVNET.rpc, genesis: DEVNET.genesis, program: DEVNET.program, site: siteFrom(site) };
  name ??= 'local';
  if (!['local', 'devnet'].includes(name)) throw new Error(`There is no network "${name}". Use local or devnet. Mainnet, with real money, is not supported`);
  const file = join(import.meta.dirname, '..', name === 'local' ? process.env.GUARD_LOCAL ?? '.local' : process.env.GUARD_DEVNET ?? '.local-devnet', 'network.json');
  if (!existsSync(file)) throw new Error(`Nothing is running yet. In another window, type: npm run ${name}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

// The folder. It has a secret key in it and a .gitignore that hides everything, so it must be a folder of its own, not a project.
const OURS = /^(\.gitignore|\.DS_Store|lock\.db.*|payment-[0-9a-f]{16}\.json|answer-[0-9a-f]{16}-\w{8}\.(txt|bin)|fee-wallet\.json|owner-unused-\d+\.json|.*\.new)$/;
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
    write(name, value, raw = false) {
      own();
      mkdirSync(path, { recursive: true, mode: 0o700 });
      if (!existsSync(at('.gitignore')) && !other()) writeFileSync(at('.gitignore'), '*\n');
      const part = at(`${name}.${process.pid}-${randomBytes(4).toString('hex')}.new`);
      writeFileSync(part, raw ? value : JSON.stringify(value), { mode: 0o600, flush: true });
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

/** Test SOL. Devnet's own faucet often refuses, so then this waits until some arrives from anywhere. It asks for `want` and goes on with `need`. */
export async function getTestSol(chain, address, need, say, want = need) {
  if (await chain.balance(address) >= need) return;
  try { await chain.call('requestAirdrop', address, 1_000_000_000); } catch {
    say(`The faucet gave nothing this time. Open https://faucet.solana.com, choose devnet, and get 1 test SOL for this address. It is free. At least ${sol(want)} is needed:\n\n  ${address}\n\nWaiting for it...`);
  }
  for (let i = 0, had = 0n, has; (has = await chain.balance(address)) < need; i++) {
    if (has > had) say(`${sol(has)} of ${sol(need)} is there. Waiting for the rest...`);
    had = has;
    if (i > 900) throw new Error('No test SOL arrived. Type the same command again to go on');
    await sleep(1000);
  }
}

/** Makes the vault. Can be stopped and started again at any step: keys are kept, and what is on chain is not made twice. */
export async function make({ dir, site, say, showLink }) {
  const files = folder(dir), before = files.read('agent.json');
  if (before && site && siteFrom(site) !== before.site) throw new Error(`${files.path} was started with ${before.site ?? 'the page on this computer'}. Leave out --site to go on with that, or use another folder with --dir`);
  const hosted = before ? before.site : site, network = loadNetwork(sameNetwork(before?.network, files.path), hosted), chain = connect(network);
  await chain.check();
  let saved = files.read('agent.json');
  if (saved?.done) throw new Error(`There is a vault in ${files.path} already. To see it: node src/cli.mjs status${dir ? ` --dir "${dir}"` : ''}`);
  if (saved && (saved.genesis !== network.genesis || saved.program !== network.program)) throw new Error(`${files.path} belongs to another network. Use another folder with --dir`);
  if (!saved) {
    files.own();
    const key = newKey();
    saved = { network: network.name, ...(hosted && { site: network.site }), genesis: network.genesis, program: network.program, publicKey: toBase64(key.publicKey), secretKey: toBase64(key.secretKey), wallet: toBase64(randomBytes(32)) };
    files.write('agent.json', saved);
  }
  const { key, wallet } = await unpack(saved);
  // A hosted page is asked also when the vault is there, because only the page names its wallet for fees, and a run that was cut off can have left
  // that empty. Then no answer is no reason to stop: the vault is on Solana, and the owner may have signed.
  if (!saved.vault || hosted) {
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
  const rents = 2n * await chain.rent(5168) + await chain.rent(432) + FOR_FEES;
  // Asked for once. After that some of it is spent, and a second run must not ask for the same amount again.
  if (!saved.vault && !saved.funded) {
    await getTestSol(chain, wallet.address, rents + 100_000_000n + (network.feeWallet ? FOR_SITE : 0n), say);
    saved = { ...saved, funded: true };
    files.write('agent.json', saved);
  }
  // Also after a run that was cut off: without it, the owner's signature cannot be carried.
  if (network.feeWallet && await chain.balance(network.feeWallet) < FOR_SITE / 10n && await chain.balance(wallet.address) > FOR_SITE + FOR_FEES) await must(chain, wallet, [transfer(wallet.address, network.feeWallet, FOR_SITE)]);
  say('2 of 4  Test SOL. It has no value');

  if (!saved.vault && !saved.ownerKey) {
    // Kept until the owner answers, so that a run that is cut off shows the same link again.
    if (!saved.secret) { saved = { ...saved, secret: toBase64(randomBytes(32)) }; files.write('agent.json', saved); }
    const secret = fromBase64(saved.secret), link = makeLink(network.site, secret, key.hash);
    say('3 of 4  Open this link on your phone or on another computer. Not on this one: the owner\'s key must not be where the agent is.');
    if (network.site.startsWith('http://127.0.0.1')) say('        In this trial the page runs on this computer, which a phone cannot reach. So here, a browser on this computer is fine.');
    if (hosted) say(`        Your device has to show the address ${network.site}. Safer still: type that address on your device yourself, and put the link into the page.`);
    showLink(link);
    const answer = await mailbox(network.site, secret).take('owner');
    if (!answer) throw new Error('No answer within 15 minutes. Type the same command again, and open the link again');
    // Saved before anything is made on chain, so that a run that is cut off can go on.
    saved = { ...saved, ownerKey: answer.publicKey, secret: undefined };
    files.write('agent.json', saved);
  }
  if (!saved.vault) {
    const ownerKey = fromBase64(saved.ownerKey), ownerHash = sha256(ownerKey), vault = await vaultAddress(network.program, ownerHash, 0);
    for (const k of [key.publicKey, ownerKey]) if (!(await chain.account(await keyAddress(network.program, sha256(k))))) await must(chain, wallet, [await addKey(network.program, wallet.address, k)]);
    if (!(await chain.vault(vault))) await must(chain, wallet, [await create(network.program, wallet.address, network.genesis, ownerHash, 0)]);
    saved = { ...saved, vault, ownerHash: toBase64(ownerHash) };
    files.write('agent.json', saved);
    say('        The vault is there. Waiting for the owner to sign the limits. Until then the test SOL is in the agent\'s own wallet, which nothing protects...');
  }
  const isOurs = (v) => v?.rules.running && toBase64(v.rules.agent) === toBase64(key.hash);
  for (let i = 0; !isOurs(await chain.vault(saved.vault)); i++) { if (i > 900) throw new Error('The owner did not sign. Type the same command again to go on waiting, or use a new folder with --dir'); await sleep(1000); }
  const rest = await chain.balance(wallet.address) - FOR_FEES;
  if (rest > 0n) await must(chain, wallet, [deposit(network.program, wallet.address, saved.vault, rest)]);
  files.write('agent.json', { ...saved, done: true });
  say(`4 of 4  The owner signed the limits, and ${sol(rest > 0n ? rest : 0n)} went into the vault. ${sol(FOR_FEES)} stays outside for network fees\n\nThe vault is ready.`);
  return open(dir);
}

export async function status({ chain, network, vault, wallet, key }) {
  const v = await chain.vault(vault), rent = await chain.rent(432), left = limits(v, null, await chain.clock(), v.balance, rent), inCharge = toBase64(v.rules.agent) === toBase64(key.hash), active = inCharge && v.rules.running && !left.ended;
  return { network: network.name, vault, agent: fingerprint(key.hash), inCharge, running: v.rules.running, ended: left.ended, state: stateOf(v.rules.running, left.ended), balance: v.balance - rent, perPayment: v.rules.maxPayment, perDay: v.rules.maxDay, left: active ? (left.left < v.balance - rent ? left.left : v.balance - rent) : 0n, ends: when(v.rules.end), wallet: wallet.address, walletBalance: await chain.balance(wallet.address) };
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
 * `max` is the highest price in lamports. `signal` says that the caller no longer waits.
 */
export async function payFor(me, given, { max, forget, signal, waiting } = {}) {
  const url = checkUrl(given);
  try { return await me.files.alone(() => payNow(me, url, { max, forget, signal }), waiting); } catch (error) {
    if (error instanceof Unclear) throw error;
    // Nothing is sent before it is saved. So without a saved payment nothing was paid, whatever went wrong.
    if (me.files.read(recordOf(url))) throw new Unclear(`${error.message}. A payment for this address is saved, and its outcome is not settled. Ask for the same address again`, { cause: error });
    throw error instanceof NotPaid ? error : new NotPaid(error.message, { cause: error });
  }
}
const recordOf = (url) => `payment-${Buffer.from(sha256(new TextEncoder().encode(url))).toString('hex').slice(0, 16)}.json`;
/** Is a payment for this address saved in this folder? Needs no network. */
export const isSaved = (dir, url) => { try { return Boolean(folder(dir).read(recordOf(checkUrl(url)))); } catch { return false; } };
async function payNow(me, url, { max, forget, signal }) {
  const { chain, files, vault } = me, file = recordOf(url);
  const drop = (record) => { if (files.read(file)?.signature === record.signature) files.remove(file); };
  const deliver = async (record, earlier) => {
    const result = { paid: true, delivered: false, earlier, amount: record.amount, transaction: record.signature }, again = 'Ask for the same address again: that shows the same payment and makes no new one';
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
  if (forget) files.remove(file);
  let old = files.read(file);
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
  await checkWallet(me, terms.payTo);
  // By Solana's clock, like the seller's check. This computer's own clock can be wrong.
  const expires = Number(await chain.clock() + 600n) * 1000;
  const fields = { network: NETWORK, program: me.network.program, vault, payTo: terms.payTo, amount: terms.amount, asset: 'SOL', resource: url, nonce: toBase64(randomBytes(16)), expiresAt: new Date(expires).toISOString() };
  const { counter, until, instruction } = await payInstruction(me, terms.payTo, amount, referenceOf(fields));
  const ready = await chain.prepare(me.wallet, [instruction]);
  const record = { ...ready, counter: String(counter), until: String(until), amount: terms.amount, show: { x402Version: 2, resource: required.resource, accepted: terms, payload: { mode: NETWORK, fields, transaction: ready.signature } } };
  // The same check that Solana makes, asked for in advance, so that a payment over a limit costs no fee. Nothing is sent on yet.
  const problem = await chain.trial(ready);
  if (problem && explain(problem).code === 7106) stopFor('The owner has put another agent key in charge of this vault. This one can do nothing now');
  if (problem) stopFor(`The price is ${sol(amount)}. ${explain(problem).reason}${[7118, 7121, 7124, 7125, 7126].includes(explain(problem).code) ? ' Only the owner can change that, on the other device.' : ''}`);
  if (signal?.aborted) stopFor('The request was cancelled');
  files.write(file, record);
  const { record: paid, reason } = await follow(record, true);
  if (!paid) stopFor(reason);
  return deliver(paid, false);
}
