// The small interface to Solana. It is plain JSON-RPC, so a validator on this computer and Devnet differ only in the address,
// the network's id and the program's id. Works in Node and in a browser.
import { appendTransactionMessageInstructions, compileTransaction, createKeyPairSignerFromPrivateKeyBytes, createTransactionMessage, getBase58Encoder, getBase64EncodedWireTransaction, getSignatureFromTransaction, partiallySignTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from '@solana/kit';
import { CLOCK, computeLimit, ERRORS, KEY_LEN, keyAddress, parseClock, parseRecipient, parseRequest, parseVault, RECIPIENT_LEN, recipientAddress, REQUEST_LEN, requestAddress, sha256, TAG, toAddress, vaultAddress } from './vendor/guard.mjs';

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
/** The vault program on Devnet. `sha256` is of the published file, which has to be what is on chain. */
export const DEVNET = { rpc: 'https://api.devnet.solana.com', genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', program: 'BUitht4fFnCCGZHDghWmmKHuSqmU6tu6c2ZTgqbk9DaX', sha256: '01a7ada99be21bfabf37e94f4af1e541859a40d38d98a0099fdf9cd6eac7b624', bytes: 377_016 };
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const MAX_BYTES = 1232;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
export const toBase64 = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
export const sol = (lamports) => { const s = (BigInt(lamports) < 0n ? '-' : '') + String(BigInt(lamports) < 0n ? -BigInt(lamports) : BigInt(lamports)).padStart(10, '0'); return `${s.slice(0, -9)}.${s.slice(-9)}`.replace(/\.?0+$/, '') + ' SOL'; };
export function lamports(text) {
  const m = /^(\d{1,9})(?:\.(\d{1,9}))?$/.exec(String(text).trim());
  if (!m) throw new Error(`"${text}" is not an amount of SOL, such as 0.05`);
  return BigInt(m[1]) * 1_000_000_000n + BigInt((m[2] ?? '').padEnd(9, '0'));
}
/** A key's hash, short enough to compare by eye: 8 of its 32 bytes. */
export const fingerprint = (hash) => Array.from(hash.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('').match(/.{4}/g).join('-');
/** The same words for a time everywhere, whatever the time zone of the device. */
export const when = (seconds) => new Date(Number(seconds) * 1000).toISOString().replace(/T(\d\d:\d\d).*/, ' $1 UTC');
export const stateOf = (running, ended) => (running ? (ended ? 'ended: the end date has passed' : 'running') : ended ? 'stopped, and the end date has passed' : 'stopped');
export const walletFrom = (seed) => createKeyPairSignerFromPrivateKeyBytes(seed);

/** The error that a transaction failed with, in words. `code` is the vault program's own number, or null. */
export function explain(err) {
  const custom = err?.InstructionError?.[1]?.Custom;
  if (custom in ERRORS) return { code: custom, reason: ERRORS[custom] };
  const rent = err?.InsufficientFundsForRent;
  if (rent) return { code: null, poor: rent.account_index === 0, reason: rent.account_index === 0 ? "The wallet that pays the network fee would keep less than Solana's minimum balance. Send it some SOL." : "An address would hold less than Solana's minimum balance. The amount is too small for an empty address." };
  if (['InsufficientFundsForFee', 'InvalidAccountForFee', 'AccountNotFound'].includes(err)) return { code: null, poor: true, reason: 'The wallet that pays the network fee is empty. Send it some SOL.' };
  return { code: null, reason: `Solana refused it: ${JSON.stringify(err)}` };
}

/** The data of every instruction to the program in a transaction that went through, also of one that another program passed on. */
function callsIn(tx, program) {
  if (!tx?.meta || tx.meta.err !== null) return [];
  const { message } = tx.transaction, loaded = tx.meta.loadedAddresses, keys = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  return [...message.instructions, ...(tx.meta.innerInstructions ?? []).flatMap((x) => x.instructions)].filter((i) => keys[i.programIdIndex] === program)
    .map((i) => ({ data: new Uint8Array(getBase58Encoder().encode(i.data)), accounts: i.accounts.map((n) => keys[n]) }));
}
/** Every payment that a transaction made from this vault. */
export const paymentsIn = (tx, program, vault) => callsIn(tx, program).filter(({ data, accounts }) => accounts[1] === vault && data.length === 723 && data[0] === TAG.pay)
  .map(({ data }) => ({ reference: data.slice(9, 41), counter: new DataView(data.buffer).getBigUint64(41, true) }));

export function connect({ rpc: url, genesis, program }) {
  const call = async (method, ...params) => {
    let answer;
    try {
      // A public server limits how often it is asked. Waiting is safe for everything here: a signed transaction lands once at most.
      const ask = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
      for (let tries = 0; ; tries++) {
        // One dropped connection says nothing, for example when the server closed an old one just now. A time limit that passed is not tried again.
        const response = await ask().catch((error) => { if (error.name !== 'TypeError' || method === 'requestAirdrop') throw error; return ask(); });
        if (response.status !== 429 || method === 'requestAirdrop') { answer = await response.json(); break; }
        void response.body?.cancel().catch(() => {});
        if (tries === 5) throw new Error('The Solana server is busy');
        await sleep(Math.min(Math.max(Number(response.headers.get('retry-after')) * 1000 || 0, 500 * 2 ** tries), 10_000));
      }
    } catch (cause) { throw Object.assign(new Error(genesis !== DEVNET.genesis && url.startsWith('http://127.0.0.1') ? 'The network on this computer is not running. In another window, type: npm run local' : 'Solana does not answer. Try again in a minute', { cause }), { offline: true }); }
    if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code, data: answer.error.data });
    return answer.result;
  };
  const confirmed = { commitment: 'confirmed' };
  let search = true; const seen = new Map();
  /**
   * The vault's records of one size. Version 5 of Solana's validator no longer has the search `getProgramAccounts`. Then the vault's own history says
   * which records there are: `tags` are the instructions that make one, with the place of its address among the accounts. `age` is how many seconds
   * back to look. Throws unless the server showed all of that time, or everything since the vault was made, because a part would look like the whole.
   */
  async function recordsOf(vault, size, tags, age) {
    if (search) try { return await call('getProgramAccounts', program, { ...confirmed, encoding: 'base64', filters: [{ dataSize: size }, { memcmp: { offset: 16, bytes: vault } }] }); } catch (error) { if (error.code !== -32601) throw error; search = false; }
    const names = new Set(), found = [], since = age ? Number(await chain.clock()) - age : 0; let whole = false;
    scan: for (let before, page = 0; page < 5; page++) {
      const list = await call('getSignaturesForAddress', vault, { ...confirmed, limit: 200, ...(before && { before }) });
      for (const { signature, err, blockTime } of list) {
        if (blockTime && blockTime < since) { whole = true; break scan; }
        if (err) continue;
        const name = `${vault}/${signature}`;
        // Read once, because the page looks every few seconds.
        if (!seen.has(name)) {
          const tx = await chain.transaction(signature);
          if (!tx) break scan;
          seen.set(name, callsIn(tx, program).filter(({ accounts }) => accounts[1] === vault).map(({ data, accounts }) => ({ tag: data[0], accounts })));
        }
        for (const { tag, accounts } of seen.get(name)) if (tag === TAG.create) whole = true; else if (Object.hasOwn(tags, tag)) names.add(accounts[tags[tag]]);
      }
      if (list.length < 200) break;
      before = list.at(-1).signature;
    }
    if (!whole) throw new Error('This Solana server has no search, and it does not show enough of the history of this vault. A list from it could lack something, so this kit does not use it');
    const all = [...names];
    for (let i = 0; i < all.length; i += 100) { const part = all.slice(i, i + 100), { value } = await call('getMultipleAccounts', part, { ...confirmed, encoding: 'base64' }); value.forEach((account, n) => { if (account?.owner === program) found.push({ pubkey: part[n], account }); }); }
    return found;
  }
  const chain = {
    url, genesis, program, call,
    /** Throws unless this is the network that the program was built for. */
    async check() {
      const found = await call('getGenesisHash');
      if (found === MAINNET) throw new Error('This is Mainnet, with real money. This prototype is for test SOL');
      if (found !== genesis) throw new Error('The server is on another Solana network than the vault');
    },
    async account(address) {
      const { value } = await call('getAccountInfo', address, { ...confirmed, encoding: 'base64' });
      return value && { lamports: BigInt(value.lamports), owner: value.owner, data: fromBase64(value.data[0]) };
    },
    balance: async (address) => BigInt((await call('getBalance', address, confirmed)).value),
    rent: async (bytes) => BigInt(await call('getMinimumBalanceForRentExemption', bytes)),
    clock: async () => parseClock((await chain.account(CLOCK)).data),
    /** Null unless the account belongs to the vault program and has a vault's layout. */
    async vault(address) {
      const found = await chain.account(address);
      const vault = found?.owner === program ? parseVault(found.data) : null;
      return vault && { ...vault, address, balance: found.lamports };
    },
    /**
     * The vault at an address that somebody else gave us, or null. The address has to follow from the program, the hash of the owner's key and the
     * vault's number. A server cannot make that up, so it cannot pass off a mistyped address as a vault. The owner's key has to be on Solana too.
     */
    async vaultAt(address) {
      const found = await chain.vault(address);
      if (!found || await vaultAddress(program, found.owner, found.index) !== address) return null;
      const key = await chain.account(await keyAddress(program, found.owner));
      return key?.owner === program && key.data.length === KEY_LEN && found.owner.every((x, i) => x === key.data[16 + i]) ? found : null;
    },
    /** The clock and the vault from one and the same block. */
    async now(vault) {
      const { value: [clock, found] } = await call('getMultipleAccounts', [CLOCK, vault], { ...confirmed, encoding: 'base64' });
      const parsed = found?.owner === program ? parseVault(fromBase64(found.data[0])) : null;
      if (!clock || !parsed) throw new Error('The Solana server does not show the vault');
      return { clock: parseClock(fromBase64(clock.data[0])), vault: parsed };
    },
    /** The payment that used this number of the vault's counter, or null if this server does not have it. */
    async paymentAt(vault, counter) {
      for (let before, page = 0; page < 5; page++) {
        const list = await call('getSignaturesForAddress', vault, { ...confirmed, limit: 200, ...(before && { before }) });
        for (const { signature, err } of list) {
          const found = err ? [] : paymentsIn(await chain.transaction(signature), program, vault), hit = found.find((x) => x.counter === counter);
          if (hit) return { signature, reference: hit.reference };
          if (found.some((x) => x.counter < counter)) return null;
        }
        if (list.length < 200) return null;
        before = list.at(-1).signature;
      }
      return null;
    },
    /** Did exactly this instruction go through? Its data has a signature for one counter, so no other one is the same. False can also mean that this server does not know. */
    async took(instruction, signature) {
      const wanted = toBase64(instruction.data), has = async (s) => callsIn(await chain.transaction(s), program).some(({ data }) => toBase64(data) === wanted);
      if (signature && await has(signature)) return true;
      for (const { signature: other, err } of await call('getSignaturesForAddress', instruction.accounts[0].address, { ...confirmed, limit: 50 })) if (!err && other !== signature && await has(other)) return true;
      return false;
    },
    async recipient(vault, to) {
      const found = await chain.account(await recipientAddress(program, vault, to));
      return found?.owner === program ? parseRecipient(found.data) : null;
    },
    /** Every address that the vault has a record of, with its status: 1 listed, 0 not listed, 2 blocked. Only the owner can change a status. */
    async recipients(vault) {
      const found = await recordsOf(vault, RECIPIENT_LEN, { [TAG.setRecipient]: 3, [TAG.pay]: 4 });
      return found.map(({ account }) => parseRecipient(fromBase64(account.data[0]))).filter((r) => r?.vault === vault);
    },
    /** Requests to this vault that can still be approved, the oldest end first. Each is checked against its own address, which is made from its content. */
    async requests(vault) {
      // A request is open for two days at most.
      const list = await recordsOf(vault, REQUEST_LEN, { [TAG.request]: 3 }, 180_000), now = await chain.clock(), open = [];
      for (const { pubkey, account } of list) {
        const r = account.owner === program ? parseRequest(fromBase64(account.data[0])) : null;
        if (r && !r.paid && r.vault === vault && r.until >= now && r.until <= now + 172_800n && await requestAddress(program, vault, r.body) === pubkey) open.push({ ...r, address: pubkey });
      }
      return open.sort((a, b) => Number(a.until - b.until));
    },
    /** One request, the clock and, if it is named, the vault from the same block. `request` is null if there is none, or none any more. */
    async request(address, vault) {
      const { value: [clock, found, there] } = await call('getMultipleAccounts', [CLOCK, address, ...(vault ? [vault] : [])], { ...confirmed, encoding: 'base64' });
      return { clock: parseClock(fromBase64(clock.data[0])), request: found?.owner === program ? parseRequest(fromBase64(found.data[0])) : null, vault: there?.owner === program ? parseVault(fromBase64(there.data[0])) : null };
    },
    /**
     * The transaction that approved a request. For a request that is gone, `whole` says that this server showed everything from its filing to its
     * clearing, so that null means there was none. A server that is behind, or that lacks a transaction which it lists, does not count.
     */
    async approvalOf(address) {
      let filed = false, cleared = false, missing = false;
      for (const { signature, err } of await call('getSignaturesForAddress', address, { ...confirmed, limit: 1000 })) {
        if (err) continue;
        const tx = await chain.transaction(signature), did = (tag, at) => callsIn(tx, program).some(({ data, accounts }) => data[0] === tag && accounts[at] === address);
        if (did(TAG.approve, 2)) return { signature, whole: true };
        missing ||= !tx; filed ||= did(TAG.request, 3); cleared ||= did(TAG.clearRequest, 0);
      }
      return { signature: null, whole: filed && cleared && !missing };
    },
    transaction: (signature, commitment = 'confirmed') => call('getTransaction', signature, { commitment, encoding: 'json', maxSupportedTransactionVersion: 0 }),
    async status(signature) { return (await call('getSignatureStatuses', [signature], { searchTransactionHistory: true })).value[0]; },
    /** Builds and signs. Nothing is sent, so `signature` can be saved before anything happens. */
    async prepare(payer, instructions, { units = 300_000, also = [] } = {}) {
      const { blockhash, lastValidBlockHeight } = (await call('getLatestBlockhash', confirmed)).value;
      const message = pipe(createTransactionMessage({ version: 'legacy' }), (m) => setTransactionMessageFeePayer(payer.address, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, m),
        (m) => appendTransactionMessageInstructions([computeLimit(units), ...instructions], m));
      const signed = await partiallySignTransaction([payer, ...also].map((x) => x.keyPair), compileTransaction(message));
      const wire = getBase64EncodedWireTransaction(signed), bytes = fromBase64(wire).length;
      if (bytes > MAX_BYTES) throw Object.assign(new Error(`The transaction has ${bytes} bytes, and Solana takes ${MAX_BYTES}`), { bytes });
      return { wire, bytes, signature: getSignatureFromTransaction(signed), lastValidBlockHeight };
    },
    /** A trial run on the server, which costs nothing. Returns the error, or null. */
    trial: async ({ wire }) => (await call('simulateTransaction', wire, { ...confirmed, encoding: 'base64' })).value.err,
    /** Sends and waits. `err` is null if it went through. Throws with `unknown: true` if this server shows no result, which proves nothing. */
    async land({ wire, signature, lastValidBlockHeight }, { wait = 180_000 } = {}) {
      // Whatever the server says from here on, the transaction may be on its way. So no error of the server ends the waiting.
      await call('sendTransaction', wire, { encoding: 'base64', skipPreflight: true }).catch(() => {});
      for (let i = 0, end = Date.now() + wait; Date.now() < end; i++) {
        try {
          const height = i % 5 === 4 ? await call('getBlockHeight', { commitment: 'finalized' }) : 0;
          const status = await chain.status(signature);
          if (status && status.confirmationStatus !== 'processed') return { signature, err: status.err };
          if (!status && height > lastValidBlockHeight) break;
          // A busy network can lose a transaction on the way. It is the same one again, which lands once at most.
          if (!status && i % 8 === 7) await call('sendTransaction', wire, { encoding: 'base64', skipPreflight: true }).catch(() => {});
        } catch { /* Busy or away. That says nothing about the transaction. */ }
        await sleep(500);
      }
      throw Object.assign(new Error(`The Solana server shows no result for the transaction ${signature}. It may have gone through. Look before you repeat it`), { unknown: true, signature });
    },
  };
  return chain;
}
/** Text from somebody else, without the codes that can clear a terminal, write to the clipboard or turn the reading order around. */
export const clean = (text) => String(text).replace(/[^\P{C}\n\t]/gu, '');
/** An ordinary transfer of SOL between two wallets. */
export function transfer(from, to, amount) {
  const data = new Uint8Array(12), view = new DataView(data.buffer);
  view.setUint32(0, 2, true); view.setBigUint64(4, amount, true);
  return { programAddress: '11111111111111111111111111111111', accounts: [{ address: from, role: 3 }, { address: to, role: 1 }], data };
}
/** Throws unless the program on chain is the published file and nobody can replace it. */
export async function checkProgram(chain, { program, sha256: want, bytes }) {
  const wrong = (why) => { throw new Error(`The vault program ${program} ${why}. Nothing was started`); };
  const found = await chain.account(program);
  if (found?.owner !== LOADER || found.data.length !== 36 || found.data[0] !== 2) wrong('is not on this network');
  const file = await chain.account(toAddress(found.data.slice(4, 36)));
  if (file?.owner !== LOADER || file.data[0] !== 3) wrong('is not on this network');
  if (file.data[12] !== 0) wrong('can still be changed by somebody');
  const code = file.data.slice(45);
  if (code.length < bytes || code.subarray(bytes).some((x) => x) || Array.from(sha256(code.subarray(0, bytes)), (b) => b.toString(16).padStart(2, '0')).join('') !== want) wrong('is not the published one');
}
/** For steps that have to work: throws with the reason if Solana refuses. */
export async function must(chain, payer, instructions, options) {
  const { signature, err } = await chain.land(await chain.prepare(payer, instructions, options));
  if (err) throw Object.assign(new Error(explain(err).reason), explain(err));
  return signature;
}
