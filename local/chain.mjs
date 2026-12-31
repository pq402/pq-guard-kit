// Starts everything on this computer: a Solana validator with the vault program, the page for the owner's device, and a shop that
// charges for an answer. It uses no outside server, but others in the
// local network can reach the validator. Stop it with Ctrl+C. What it made stays in .local for the next start.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { serveSite } from '../site/server.mjs';
import { startShop } from './shop.mjs';

const root = join(import.meta.dirname, '..');
/**
 * The frozen vault program. `sha256` is of the build for Devnet. A build for this computer has another one, because the network's id is in it.
 * `source` is of the files that it is built from, see `sourceHash`.
 */
const VAULT = { source: 'be4865bfdf4e97d98fa5f86cdd80c7533ddc2a64493afdde6ec0104a07165573', sha256: '01a7ada99be21bfabf37e94f4af1e541859a40d38d98a0099fdf9cd6eac7b624', genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' };
// For tests: run this finished file, not a build from source. It is the frozen file, unless GUARD_PROGRAM_GENESIS says that it is another one.
const file = process.env.GUARD_PROGRAM, fileGenesis = process.env.GUARD_PROGRAM_GENESIS ?? VAULT.genesis;
const base = Number(process.env.GUARD_PORT ?? 18900);
const dir = join(root, process.env.GUARD_LOCAL ?? '.local');
const at = (name) => join(dir, name);
const guard = process.env.GUARD_SOURCE ?? join(root, '../guard');
// Cargo's folder comes first: a cargo-build-sbf that was installed on its own is meant to be used, and the Solana tools can have an older one.
const env = { ...process.env, PATH: [join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin'), process.env.SOLANA_BIN, process.env.PATH].filter(Boolean).join(':') };
const run = (command, args, options = {}) => execFileSync(command, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })?.trim() ?? '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const validatorRpc = `http://127.0.0.1:${base}`;
let rpc = validatorRpc;
const call = async (method, ...params) => {
  const answer = await (await fetch(validatorRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  if (answer.error) throw new Error(answer.error.message);
  return answer.result;
};

try { run('solana-test-validator', ['--version']); } catch { console.error('The Solana tools are missing. Install them from https://docs.anza.xyz/cli/install and open a new window, or set SOLANA_BIN to the folder that has solana-test-validator.'); process.exit(1); }
const needVault = () => { if (!file && !existsSync(join(guard, 'program/build.sh'))) { console.error(`The vault's source is missing. It has to be in ${guard}, or name its folder with GUARD_SOURCE.`); process.exit(1); } };
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
/** The files that decide what the program does. falcon512/Cargo.toml is left out: its published copy has other notes and test settings. */
const sources = () => ['Cargo.toml', 'Cargo.lock', 'program/Cargo.toml', 'program/build.sh', ...['program/src', 'falcon512/src'].flatMap((d) => readdirSync(join(guard, d)).filter((f) => /\.(rs|s)$/.test(f)).sort().map((f) => `${d}/${f}`))];
const sourceHash = () => { try { return createHash('sha256').update(sources().map((f) => `${sha256(join(guard, f))}  ${f}\n`).join('')).digest('hex'); } catch { return null; } };
/** Everything that a build needs, checked before anything starts. */
function needBuild() {
  needVault();
  if (file) return;
  if (sourceHash() !== VAULT.source) { console.error(`The source in ${guard} is not the vault that this kit was made for. Files are missing or were changed, or it is another version.`); process.exit(1); }
  const version = (() => { try { return run('cargo-build-sbf', ['--version']).match(/cargo-build-sbf (\d+)\.(\d+)/); } catch { return null; } })();
  if (!version || Number(version[1]) * 1000 + Number(version[2]) < 4005) { console.error(`Solana's build tool is ${version ? 'too old' : 'missing'}. This installs the right one. It needs Rust from https://rustup.rs:\n\n  cargo install cargo-build-sbf --version 4.5.0 --locked`); process.exit(1); }
}
if (!existsSync(at('ledger'))) needBuild();
if (file && fileGenesis === VAULT.genesis && sha256(file) !== VAULT.sha256) { console.error(`${file} is not the frozen vault program.`); process.exit(1); }
const version = file ? `file ${sha256(file)}` : `source ${VAULT.source}`;
// A program on this network cannot be replaced, so a network from an earlier version stays with the earlier program.
if (existsSync(at('ledger')) && existsSync(at('vault-commit')) && readFileSync(at('vault-commit'), 'utf8').trim() !== version) { console.error(`The network in ${dir} has another version of the vault program. To begin anew, delete that folder. Vaults made on it are then gone.`); process.exit(1); }
for (const port of [base, base + 5, base + 6]) await new Promise((resolve) => {
  const probe = createServer().once('error', () => { console.error(`Another program uses port ${port} of this computer, perhaps this network in another window. To use other ports: GUARD_PORT=${base + 1000} npm run local`); process.exit(1); });
  // The validator listens on every address of this computer, whatever it is told.
  probe.listen(port, port === base ? '0.0.0.0' : '127.0.0.1', () => probe.close(resolve));
});
mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const name of ['deployer', 'program']) if (!existsSync(at(`${name}.json`))) run('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', at(`${name}.json`)]);
const address = (name) => run('solana-keygen', ['pubkey', at(`${name}.json`)]);

// The validator's memory of its own votes can be ahead of the state that it saved. It would then wait forever for blocks that are gone.
// It is the one validator here, so it can forget its votes.
if (existsSync(at('ledger'))) for (const name of readdirSync(at('ledger'))) if (/^tower-.*\.bin/.test(name)) rmSync(join(at('ledger'), name));

console.log('Starting a Solana validator on this computer...');
const log = openSync(at('validator.log'), 'w');
// Without --reset it goes on with the ledger that is there, so the network's id stays the one that the program was built for.
const validator = spawn('solana-test-validator', ['--ledger', at('ledger'), '--mint', address('deployer'), '--bind-address', '127.0.0.1', '--rpc-port', String(base), '--faucet-port', String(base + 2),
  '--gossip-port', String(base + 3), '--dynamic-port-range', `${base + 10}-${base + 45}`, '--limit-ledger-size', '100000', '--log'], { env, stdio: ['ignore', log, log] });
let closing = false;
const close = () => { closing = true; validator.kill('SIGINT'); };
process.on('SIGINT', close); process.on('SIGTERM', close); process.on('exit', () => validator.kill('SIGINT'));
validator.once('exit', () => { if (!closing) console.error(`The validator stopped. See ${at('validator.log')}`); process.exit(closing ? 0 : 1); });

let genesis, start;
for (let i = 0; i < 120 && !genesis; i++) {
  await sleep(500);
  try {
    const slot = await call('getSlot', { commitment: 'confirmed' });
    start ??= slot;
    // Up means that new blocks are being confirmed, not merely that it answers.
    if (slot > start + 2) genesis = await call('getGenesisHash');
  } catch { /* not up yet */ }
}
if (!genesis) { console.error(`The validator does not make progress. To begin anew, delete the folder ${at('ledger')}. Vaults made on it are then gone.`); process.exit(1); }

const program = address('program');
if (!(await call('getAccountInfo', program, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 0 } })).value) {
  const built = at(`build-${genesis}`);
  if (!file && !existsSync(join(built, 'pq_guard.so'))) {
    needBuild();
    console.log('Building the vault program for this network. This happens once and takes a minute or two...');
    const source = at('vault-source');
    // A copy: the vault's own folder is left alone.
    rmSync(source, { recursive: true, force: true });
    for (const f of [...sources(), 'falcon512/Cargo.toml']) cpSync(join(guard, f), join(source, f));
    try { run(join(source, 'program/build.sh'), [genesis, built], { stdio: ['ignore', openSync(at('build.log'), 'w'), openSync(at('build.log'), 'a')] }); } catch {
      console.error(`The vault program could not be built. The end of ${at('build.log')}:\n\n${readFileSync(at('build.log'), 'utf8').trim().split('\n').slice(-8).join('\n')}`);
      process.exit(1);
    }
  }
  writeFileSync(at('vault-commit'), version);
  try { run('solana', ['-u', validatorRpc, '-k', at('deployer.json'), 'program', 'deploy', '--final', '--program-id', at('program.json'), file || join(built, 'pq_guard.so')]); } catch (error) {
    console.error(`The vault program could not be put on the network:\n\n${String(error.stderr ?? error.message).trim()}`);
    process.exit(1);
  }
}
if (file) {
  // The file was built for another network, whose id is in every signature. This go-between gives that id, and passes on everything else
  // unchanged. Keys used here are for tests and must never be used on that network.
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' };
    if (request.method === 'OPTIONS') return response.writeHead(204, cors).end();
    try {
      const { id, method } = JSON.parse(body);
      const answer = method === 'getGenesisHash' ? JSON.stringify({ jsonrpc: '2.0', id, result: fileGenesis }) : await (await fetch(validatorRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
      response.writeHead(200, cors).end(answer);
    } catch { response.writeHead(502, cors).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(base + 7, '127.0.0.1', resolve));
  rpc = `http://127.0.0.1:${base + 7}`;
  genesis = fileGenesis;
}

const site = await serveSite({ port: base + 5, network: { name: 'local', rpc, genesis, program }, walletFile: at('site-wallet.json') });
// GUARD_SHOP_VAULT is the address of a vault on this network, into which the shop is then paid. Left out, it is an ordinary wallet.
const shopVault = process.env.GUARD_SHOP_VAULT;
const shop = await startShop({ port: base + 6, rpc, genesis, program, walletFile: at('shop-wallet.json'), vault: shopVault }).catch((error) => { console.error(error.message); process.exit(1); });
writeFileSync(at('network.json'), JSON.stringify({ name: 'local', rpc, genesis, program, site, shop, vault: existsSync(at('vault-commit')) ? readFileSync(at('vault-commit'), 'utf8').trim() : null }, null, 2));
console.log(`
Ready. Leave this window open. Other devices in your network can reach this test network too, which has only test money.

  Solana, on this computer   ${rpc}
  Page for the owner         ${site}
  A shop that charges        ${shop}/report${shopVault ? `\n  The shop is paid into      ${shopVault}, a vault` : ''}

Next, in another window:     node src/cli.mjs new
`);
