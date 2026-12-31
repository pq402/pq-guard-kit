#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import qrcode from 'qrcode-terminal';
import { attempt, folder, getTestSol, loadNetwork, make, open, payFor, sameNetwork, status } from './agent.mjs';
import { clean, connect, fingerprint, fromBase64, lamports, sol, stateOf, toBase64, walletFrom, when } from './net.mjs';
import { readLink, siteFrom } from './link.mjs';
import { backupCode, ownerDevice, ownerFrom, seedFrom, straight } from './owner.mjs';

const HELP = `guard: a vault for your agent, with limits that Solana enforces. Prototype, for test SOL.

On the agent's computer
  new                 make a vault. Shows a link for the owner's device
  status              what is in it and what is left for today
  pay <url>           pay for an address, if it asks for a payment
  rob                 try to take too much with the agent's own key, and see Solana refuse
  mcp                 the tools for Claude, Cursor and other agents (started by them, not by you)

On the owner's device, if it is a computer and not a phone
  owner setup <link>  make the owner's key and sign the limits
  owner status
  owner limits        change limits. What you leave out stays, and a stopped vault stays stopped
  owner stop          the agent can pay nothing more
  owner resume
  owner withdraw <address> <amount>
  owner restore       bring the owner's key back from its backup code
  owner backup        show the backup code again

Options
  --per-payment 0.01  --per-day 0.05  --days 30     for owner setup and owner limits
  --replace           for owner setup: put a new agent key in charge of the vault you have
  --start             for owner setup: let the agent pay again if the vault is stopped
  --agent <key>       for owner limits, after a restore: the agent's key as "status" shows it on the agent's computer
  --direct            for owner stop, resume, limits and withdraw: straight to the Solana server, without the website
  --max 0.01          for pay: refuse a higher price
  --forget            for pay: drop the saved payment and pay anew. That can be a second time
  --network devnet    for new and owner restore: Solana's public test network. Left out, the network on this computer.
                      Every other command knows the network from its folder or link
  --site <address>    for new and owner restore: an owner's page on the internet, such as https://vault.example.com, on Devnet.
                      Then nothing else has to run on this computer. The folder remembers it
  --dir <folder>      the agent's folder, .guard if left out
  --owner-dir <folder>  the owner's folder, .guard-owner if left out`;

let o, command, rest;
try { ({ values: o, positionals: [command, ...rest] } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' }, network: { type: 'string' }, site: { type: 'string' }, 'owner-dir': { type: 'string' }, max: { type: 'string' }, forget: { type: 'boolean' }, replace: { type: 'boolean' }, start: { type: 'boolean' }, direct: { type: 'boolean' }, agent: { type: 'string' }, 'per-payment': { type: 'string' }, 'per-day': { type: 'string' }, days: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })); } catch (error) { console.error(`${error.message.split('. ')[0]}. To see all commands: node src/cli.mjs --help`); process.exit(1); }
if (o.network) process.env.GUARD_NETWORK = o.network;
const say = (text) => console.log(text);
// The folder, if it isn't the usual one, so that the commands shown here can be copied as they are.
const inDir = o.dir ? ` --dir "${o.dir}"` : '';
const NETWORKS = { local: 'on this computer', devnet: "Devnet, Solana's public test network" };
const table = (rows) => say(rows.map(([name, value]) => `  ${name.padEnd(22)}${value}`).join('\n'));

function showVault(s) {
  table([['Network', NETWORKS[s.network]], ['Vault', s.vault], ["Agent's key", s.inCharge ? s.agent : `${s.agent}. The owner has put another key in charge, so this one can do nothing`], ['State', s.state], ['In the vault', sol(s.balance)], ['Limit per payment', sol(s.perPayment)], ['Limit per 24 hours', sol(s.perDay)],
    ['Left right now', `${sol(s.left)}${s.left ? ". This is what a thief with the agent's key could still take today" : ''}`], ['Ends', s.ends]]);
}

async function agentCommands() {
  if (o['owner-dir']) throw new Error(`--owner-dir is for the owner's commands only, such as: node src/cli.mjs owner setup "<link>" --owner-dir "${o['owner-dir']}"`);
  const mine = folder(o.dir);
  sameNetwork(mine.read('agent.json')?.network, mine.path);
  if (command === 'new') {
    const me = await make({ dir: o.dir, site: o.site, say, showLink: (link) => { say(''); if (!link.startsWith('http://127.0.0.1')) qrcode.generate(link, { small: true }, say); say(`  ${link}\n\nWaiting for the owner's device. Leave this window open...`); } });
    say(''); showVault(await status(me));
    say(`\nTry it:\n${me.network.shop ? `  node src/cli.mjs pay ${me.network.shop}/report${inDir}\n` : ''}  node src/cli.mjs rob${inDir}\n\nGive it to your agent, for example in Claude Code:\n  claude mcp add pq402-vault -- node "${resolve(import.meta.dirname, 'cli.mjs')}" mcp --dir "${me.files.path}"
If your agent has this tool already, from another folder, type this before: claude mcp remove pq402-vault`);
    return;
  }
  const me = await open(o.dir);
  if (me.files.warning()) console.error(`${me.files.warning()}\n`);
  if (command === 'status') {
    const s = await status(me);
    showVault(s);
    table([['Outside the vault', `${sol(s.walletBalance)} for fees, at ${s.wallet}. The limits do not protect it`]]);
  } else if (command === 'pay') {
    if (!rest[0]) throw new Error(`Which address? For example: node src/cli.mjs pay ${me.network.shop ?? 'https://shop.example.com'}/report`);
    say('Asking for the price and paying. This can take half a minute...');
    let told = false;
    const waiting = () => { if (!told) say('Another payment from this folder is running. Waiting for it...'); told = true; };
    const r = await payFor(me, rest[0], { max: o.max === undefined ? undefined : lamports(o.max), forget: o.forget, waiting });
    if (!r.paid) say(`Nothing was paid. The address answered ${r.status} without asking for a payment.`);
    else {
      say(`${r.earlier ? 'This shows a payment that was saved earlier. Paid' : 'Paid'} ${sol(r.amount)} from the vault. Transaction ${r.transaction}`);
      if (!r.delivered) { say(clean(r.problem)); process.exitCode = 1; }
      if (r.delivered || r.body) say(`\nThe seller's answer (HTTP ${r.status}):\n${clean(r.body)}`);
      if (r.note) say(`\n${r.note}`);
    }
  } else {
    const thief = await walletFrom(randomBytes(32)), s = await status(me);
    say(`Playing a thief who has everything in ${me.files.path}, and who wants the money at ${thief.address}.\n`);
    if (!s.inCharge) say('The owner has put another agent key in charge, so every payment with this one is refused.\n');
    else if (!s.running) say('The owner has stopped the vault, so every payment is refused.\n');
    else if (s.ended) say('The end date has passed, so every payment is refused.\n');
    // Only what is over a limit. Anything else would go through, to a key that is thrown away.
    const allowed = s.left < s.perPayment ? s.left : s.perPayment;
    if (s.balance <= allowed) say(`${s.balance ? `All of it is ${sol(s.balance)}, which is inside the limits. So the thief could take it, and this does not try` : 'The vault is empty, so there is nothing to take'}.\n`);
    for (const [what, amount] of [['Take all of it', s.balance], ['Take a little more than one payment allows', s.perPayment + 1n]].filter((x) => x[1] > allowed)) {
      const { signature, refused } = await attempt(me, thief.address, amount);
      say(`${what}: ${sol(amount)}\n  ${refused ? `Refused by Solana. ${refused.reason}` : 'IT WENT THROUGH'}\n  Transaction ${signature}\n`);
      if (!refused) process.exitCode = 1;
    }
    const after = await status(me);
    say(after.left ? `What this does not stop: payments inside the limits. This thief could still take ${sol(after.left)} today, in several payments, and the\n${sol(after.walletBalance)} outside the vault. So stop the vault from the owner's device as soon as you suspect a leak.`
      : `The thief gets nothing from the vault. The ${sol(after.walletBalance)} outside it, for fees, is not protected.`);
  }
}

async function ownerCommands() {
  const [action, link, amount] = rest, files = folder(o['owner-dir'] ?? '.guard-owner', 'owner.json'), saved = files.read('owner.json');
  if (action === 'backup') {
    if (!saved) throw new Error(`No owner's key in ${files.path}`);
    return say(`Whoever has this code owns the vault. Keep it away from the agent's computer:\n\n  ${backupCode(fromBase64(saved.seed))}\n`);
  }
  // An owner's key without a network was made before Devnet was possible, so it is a local one.
  const fromLink = () => ['local', 'devnet'].find((name) => { try { return link.startsWith(`${loadNetwork(name).site}/#`); } catch { return false; } });
  // Without a key or a name, it is the network that runs here.
  const running = () => ['local', 'devnet'].find((name) => { try { return Boolean(loadNetwork(name)); } catch { return false; } });
  // The first link of a page on the internet settles which page this folder uses. The page gets no key and no code of it runs here.
  const site = saved ? saved.site : o.site ?? (action === 'setup' && /^https:/.test(link ?? '') && readLink(link) ? link.slice(0, link.indexOf('/#')) : undefined);
  if (saved && o.site && siteFrom(o.site) !== saved.site) throw new Error(`The key in ${files.path} uses ${saved.site ?? 'the page on this computer'}. Leave out --site`);
  const network = loadNetwork(saved ? sameNetwork(saved.network ?? 'local', files.path) : process.env.GUARD_NETWORK ?? (action === 'setup' && link && !site ? fromLink() : undefined) ?? (site ? undefined : running()), site), home = site && { site: network.site };
  const onNetwork = home ? ` --site ${network.site}` : network.name === 'local' ? '' : ` --network ${network.name}`;
  const limits = { payment: o['per-payment'] === undefined ? undefined : lamports(o['per-payment']), day: o['per-day'] === undefined ? undefined : lamports(o['per-day']), days: o.days === undefined ? undefined : Number(o.days) };
  const deviceFor = (seed, more) => ownerDevice({ site: network.site, network, key: ownerFrom(seed), save: (agent) => files.write('owner.json', { network: network.name, ...home, seed: toBase64(seed), ...(agent && { agent: toBase64(agent) }) }), ...more });
  if (action === 'restore') {
    files.own();
    if (saved && await deviceFor(fromBase64(saved.seed)).read()) throw new Error(`There is a key with a vault in ${files.path} already. Use another folder with --owner-dir`);
    const ask = createInterface({ input: process.stdin, output: process.stdout });
    const seed = seedFrom(await ask.question('Backup code: '));
    ask.close();
    const vault = await deviceFor(seed).read();
    if (!vault) throw new Error('The backup code has no typing mistake, but no vault on this network belongs to it. Nothing was saved');
    // A key without a vault, for example from a setup that failed. It is moved, not deleted: a vault may still be made for it.
    if (saved) files.move('owner.json', `owner-unused-${Date.now()}.json`);
    files.write('owner.json', { network: network.name, ...home, seed: toBase64(seed) });
    return say(`The owner's key is back. Its vault is ${vault.address}.\nThe Solana server shows the agent's key ${fingerprint(vault.rules.agent)}. "node src/cli.mjs status" on the agent's computer has to show the same.`);
  }
  if (!['setup', 'status', 'limits', 'stop', 'resume', 'withdraw'].includes(action)) throw new Error('Type one of: owner setup <link>, owner status, owner limits, owner stop, owner resume, owner withdraw <address> <amount>, owner restore, owner backup');
  if (!saved && action !== 'setup') throw new Error(`No owner's key in ${files.path}. If you made it on the page, open ${network.site} in that same browser and use the buttons there, or bring the key here with its backup code: node src/cli.mjs owner restore${onNetwork}`);
  if (action === 'setup' && readLink(link ?? '') && !link.startsWith(`${network.site}/#`)) throw new Error(`This link is not for the owner's page of this network, ${network.site}. Nothing was signed. If the link is for another network, name it with --network, and use another folder with --owner-dir`);
  if (o.direct && ['setup', 'status'].includes(action)) throw new Error('--direct is for owner stop, resume, limits and withdraw');
  files.own();
  if (files.warning()) console.error(`${files.warning()}\n`);
  let carry;
  if (o.direct) {
    if (action === 'stop') say('The vault is not stopped yet.');
    // A wallet for network fees alone. It has no power over the vault.
    if (!files.read('fee-wallet.json')) files.write('fee-wallet.json', { seed: toBase64(randomBytes(32)) });
    const chain = connect(network), wallet = await walletFrom(fromBase64(files.read('fee-wallet.json').seed));
    await chain.check();
    // Enough for one signature is enough to go on, so that a stop never waits for more. Asked for is enough for many.
    await getTestSol(chain, wallet.address, await chain.rent(0) + 5_000n, say, 10_000_000n);
    carry = straight(chain, wallet);
  }
  const seed = saved ? fromBase64(saved.seed) : randomBytes(32), device = deviceFor(seed, { agent: saved?.agent ? fromBase64(saved.agent) : null, ...(carry && { carry }) });
  let done;
  try {
    if (action === 'setup') {
      await device.setUp(link ?? '', limits, { say, replace: o.replace, start: o.start });
      say(`Done. The owner's key is in ${files.path}. Write down its backup code, and keep it away from the agent's computer:\n\n  ${backupCode(seed)}\n`);
      done = '';
    } else if (action === 'limits') { await device.setLimits(limits, o.agent); done = 'The new limits are signed, and Solana has them.'; }
    else if (action === 'stop') done = (await device.stop()).already ? 'The vault was stopped already. Nothing was signed.' : 'The vault is stopped. The agent can pay nothing more.';
    else if (action === 'withdraw') { if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(link ?? '')) throw new Error('Type: owner withdraw <address> <amount>'); await device.withdraw(link, lamports(amount ?? '')); done = `Withdrawn: ${sol(lamports(amount))}, to ${link}.`; }
    else if (action === 'resume') done = (await device.resume()).already ? 'The vault was running already. Nothing was signed.' : 'The vault runs again. The agent can pay, within your limits.';
  } catch (error) {
    if (error.siteDown && action === 'setup') error.message += '.\nThen type the same command again';
    else if (error.siteDown) error.message = action === 'stop' ? `${error.message}.\nStop it without the website, now: the same command with --direct` : `${error.message}.\nWithout the website: the same command with --direct`;
    if (error.needs) error.message += `.\nIf you want that, type the same command with ${error.needs.map((x) => `--${x}`).join(' ')}. If somebody sent you this link, do not`;
    if (error.agent) error.message += `.\nIf it is the same there: owner limits with --agent ${error.agent}`;
    if (error.message === 'Say which limit to change') error.message += ': --per-payment, --per-day or --days';
    throw error;
  }
  if (done) say(`${done}\n`);
  try { await showOwner(); } catch (error) {
    // What was asked for is done. An error here must not look like a reason to do it again.
    if (done === undefined) throw error;
    say(`That is done, so do not repeat it. Only the vault's details cannot be shown right now: ${error.message}\nTo see them later: node src/cli.mjs owner status`);
  }

  async function showOwner() {
    const v = await device.look();
    if (!v) throw new Error('This key has no vault yet');
    if (action === 'setup') say('Your other computer now puts its test SOL into the vault, a moment from now.\n');
    table([['Network', NETWORKS[network.name]], ['Vault', v.address], ["Agent's key", `${fingerprint(v.rules.agent)}${device.knows(v.rules) ? '' : '. This device does not know it. Compare it with "status" on the agent\'s computer'}`], ['State', stateOf(v.rules.running, await device.chain.clock() > v.rules.end)], ['In the vault', sol(v.balance - await device.chain.rent(432))], ['Limit per payment', sol(v.rules.maxPayment)], ['Limit per 24 hours', sol(v.rules.maxDay)], ['Ends', when(v.rules.end)]]);
  }
}

try {
  if (o.help || !command) say(HELP);
  else if (command === 'mcp') await (await import('./mcp.mjs')).serve(o.dir);
  else if (command === 'owner') await ownerCommands();
  else if (['new', 'status', 'pay', 'rob'].includes(command)) await agentCommands();
  else throw new Error(`There is no command "${command}". To see them all: node src/cli.mjs --help`);
} catch (error) {
  console.error(clean(error.name === 'NotPaid' ? `Not paid. ${error.message}` : error.message));
  process.exitCode = 1;
}
