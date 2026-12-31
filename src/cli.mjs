#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { isOffCurveAddress } from '@solana/kit';
import qrcode from 'qrcode-terminal';
import { howToConnect } from './connect.mjs';
import { attempt, folder, getTestSol, loadNetwork, make, open, payFor, sameNetwork, status } from './agent.mjs';
import { checkProgram, clean, connect, DEVNET, fingerprint, fromBase64, lamports, must, sleep, sol, stateOf, toBase64, walletFrom, when } from './net.mjs';
import { APART, homeFrom, readCode, readLink } from './link.mjs';
import { backupCode, ownerDevice, ownerFrom, seedFrom, straight, whyAsked } from './owner.mjs';
import { addKey, create, keyAddress } from './vendor/guard.mjs';

const HELP = `guard: a post-quantum wallet for your agent. The agent's key and the owner's key both use Falcon-512, a signature made to resist
quantum computers. A program on Solana checks it, and the owner's limits, before the vault pays. Prototype, unaudited, for test SOL.

To try all of it on this computer: npm start
  try                 the same: makes a vault on Devnet, opens the owner's page and buys something from a test shop

On the agent's computer
  new                 make a vault. Shows a link for the owner's device
  status              what is in it and what is left for today
  pay <url>           pay for an address, if it asks for a payment
  rob                 try to take too much with the agent's own key, and see Solana refuse
  connect             show how to give the vault to Claude Code, Claude Desktop or Cursor
  mcp                 the tools for Claude, Cursor and other agents (started by them, not by you)

On the owner's device, if it is a computer and not a phone
  owner setup <link>  make the owner's key and sign the limits
  owner status
  owner limits        change limits. What you leave out stays, and a stopped vault stays stopped
  owner stop          the agent can pay nothing more
  owner resume
  owner sellers       show the list of sellers, and whether the agent can pay only those
  owner sellers add <address>     put a seller on the list: an ordinary wallet, or another vault of this program.
                                  The first time costs a little test SOL
  owner sellers remove <address>
  owner sellers on    the agent can pay only the sellers on the list
  owner sellers off   the agent can pay anybody again, within the limits. The list is kept
  owner requests      show the payments that the agent cannot make alone and asks you to approve
  owner approve <request address>     approve one of them. You type its amount again before anything is signed
  owner withdraw <address> <amount>
  owner restore       bring the owner's key back from its backup code
  owner backup        show the backup code again

Options
  --per-payment 0.01  --per-day 0.05  --days 30     for owner setup and owner limits
  --replace           for owner setup: put a new agent key in charge of the vault you have
  --start             for owner setup: let the agent pay again if the vault is stopped
  --agent <key>       for owner limits and owner sellers on or off, after a restore: the agent's key as "status" shows it on the agent's computer
  --direct            for owner stop, resume, limits, approve, withdraw and sellers on or off: straight to the Solana server, without the website
  --max 0.01          for pay: refuse a higher price
  --ask               for pay: if the price is over the limits, or the seller is not on the owner's list, ask the owner to approve this
                      one payment, and wait
  --forget            for pay: drop the saved payment and pay anew. That can be a second time
  --no-open           for try: show the links and open no browser
  --network devnet    for new and owner restore: Solana's public test network. Left out, the network on this computer.
                      Every other command knows the network from its folder or link
  --site <address>    for new and owner restore: an owner's page on the internet, such as https://vault.example.com, on Devnet.
                      Then nothing else has to run on this computer. The folder remembers it
  --two-computers     for new, owner setup and owner restore: the owner's key stays on a second computer, on Devnet, and no page is
                      needed. The README says how. The folder remembers it
  --dir <folder>      the agent's folder, .guard if left out
  --owner-dir <folder>  the owner's folder, .guard-owner if left out`;

let o, command, rest;
try { ({ values: o, positionals: [command, ...rest] } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' }, network: { type: 'string' }, site: { type: 'string' }, 'two-computers': { type: 'boolean' }, 'owner-dir': { type: 'string' }, max: { type: 'string' }, ask: { type: 'boolean' }, forget: { type: 'boolean' }, replace: { type: 'boolean' }, start: { type: 'boolean' }, direct: { type: 'boolean' }, agent: { type: 'string' }, 'per-payment': { type: 'string' }, 'per-day': { type: 'string' }, days: { type: 'string' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })); } catch (error) { console.error(`${error.message.split('. ')[0]}. To see all commands: node src/cli.mjs --help`); process.exit(1); }
if (o.network) process.env.GUARD_NETWORK = o.network;
const say = (text) => console.log(text);
if (o['two-computers']) o.site = APART;
/** Asks for one line. If more was pasted, it is dropped and nothing goes on, so that a text from the other computer cannot answer or type anything else here. */
const prompt = (question) => new Promise((done, fail) => {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  let answer, more = false;
  // The answer itself is no such event. Only what comes after it is.
  ask.on('line', () => { more = true; });
  ask.on('close', () => { if (more) fail(new Error('That was more than one line. Nothing was done with it. Copy only what is asked for')); else if (answer === undefined) fail(new Error('Nothing was typed. Type the same command again to go on')); else done(answer.trim()); });
  ask.question(question).then((line) => { answer = line; setTimeout(() => { more ||= Boolean(ask.line); ask.close(); }, 200); }).catch(() => {});
});
// The folder, if it isn't the usual one, so that the commands shown here can be copied as they are.
const inDir = o.dir ? ` --dir "${o.dir}"` : '';
const ASKED = "If you did not expect it, do not approve it: somebody who stole the agent's key can ask too.";
/** For `status` and `owner status`. */
const KEYS = "Falcon-512, post-quantum, for the agent's key and the owner's key. The wallets for fees and Solana itself use Ed25519";
/** What `rob` offers a stranger if only listed sellers can be paid. */
const SMALL = 1_000_000n;
const NETWORKS = { local: 'on this computer', devnet: "Devnet, Solana's public test network" };
const table = (rows) => say(rows.map(([name, value]) => `  ${name.padEnd(22)}${value}`).join('\n'));

function showVault(s) {
  table([['Network', NETWORKS[s.network]], ['Vault', s.vault], ["Agent's key", s.inCharge ? s.agent : `${s.agent}. The owner has put another key in charge, so this one can do nothing`], ['Signatures', KEYS], ['State', s.state], ['In the vault', sol(s.balance)], ['Limit per payment', sol(s.perPayment)], ['Limit per 24 hours', sol(s.perDay)], ['Can pay', s.onlyListed ? "only the sellers on the owner's list" : 'anybody'],
    ['Left right now', `${sol(s.left)}${s.left ? `. This is what a thief with the agent's key could still take today${s.onlyListed ? ', in payments to those sellers' : ''}` : ''}`], ['Ends', s.ends]]);
}

async function agentCommands() {
  if (o['owner-dir']) throw new Error(`--owner-dir is for the owner's commands only, such as: node src/cli.mjs owner setup "<link>" --owner-dir "${o['owner-dir']}"`);
  const mine = folder(o.dir);
  sameNetwork(mine.read('agent.json')?.network, mine.path);
  if (command === 'new') {
    const me = await make({ dir: o.dir, site: o.site, say, showLink: (link) => { say(''); if (!link.startsWith('http://127.0.0.1')) qrcode.generate(link, { small: true }, say); say(`  ${link}\n\nWaiting for the owner's device. Leave this window open...`); }, askVault: () => prompt('Address of the vault: ') });
    say(''); showVault(await status(me));
    say(`\nTry it:\n${me.network.shop ? `  node src/cli.mjs pay ${me.network.shop}/report${inDir}\n` : ''}  node src/cli.mjs rob${inDir}`);
    say(`\n${howToConnect(me.files.path)}`);
    return;
  }
  const me = await open(o.dir);
  if (command === 'connect') return say(howToConnect(me.files.path));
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
    const options = { max: o.max === undefined ? undefined : lamports(o.max), ask: o.ask, waiting };
    let r = await payFor(me, rest[0], { ...options, forget: o.forget });
    if (r.waiting) {
      say(`${sol(r.amount)} is ${r.unlisted ? "for a seller that is not on the owner's list" : 'over the limits'}, so the owner has to approve it, until ${when(r.until)}. It goes to ${r.payTo}.${r.told ? '\n\nA notification was sent to the owner.' : ''}\n\n${r.link ? `On the owner's device, open the vault's page, or this link:\n\n  ${r.link}` : `On the owner's computer, type the command "owner requests", as the README there says. It shows this request as\n\n  ${r.request}`}\n\nWaiting for the owner. You can close this and type the same command again later...`);
      while (r.waiting) { await sleep(3000); r = await payFor(me, rest[0], options); }
    }
    if (!r.paid) say(`Nothing was paid. The address answered ${r.status} without asking for a payment.`);
    else {
      say(`${r.approved ? `The owner approved this payment, and it is paid${r.earlier ? ' since then. This shows the same payment again' : ''}:` : r.earlier ? 'This shows a payment that was saved earlier. Paid' : 'Paid'} ${sol(r.amount)} from the vault. Transaction ${r.transaction}`);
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
    // Only what is refused. Anything else would go through, to a key that is thrown away.
    const allowed = s.left < s.perPayment ? s.left : s.perPayment;
    if (s.balance <= allowed) say(`${s.balance ? `All of it is ${sol(s.balance)}, which is inside the limits. So the thief could take it, and this does not try` : 'The vault is empty, so there is nothing to take'}.\n`);
    const tries = [['Take all of it', s.balance], ['Take a little more than one payment allows', s.perPayment + 1n]].filter((x) => x[1] > allowed);
    if (s.onlyListed && allowed) tries.push(['Take a small payment that is inside the limits, for a stranger', allowed < SMALL ? allowed : SMALL]);
    for (const [what, amount] of tries) {
      const { signature, refused } = await attempt(me, thief.address, amount);
      say(`${what}: ${sol(amount)}\n  ${refused ? `Refused by Solana. ${refused.reason}` : 'IT WENT THROUGH'}\n  Transaction ${signature}\n`);
      if (!refused) process.exitCode = 1;
    }
    const after = await status(me);
    say(after.left ? `What this does not stop: payments inside the limits${after.onlyListed ? ", to the sellers on the owner's list" : ''}. ${after.onlyListed ? `\nIf the thief is one of them, or can get money or goods from one, that is up to ${sol(after.left)} today` : `This thief could still take ${sol(after.left)} today, in several payments`}, and the\n${sol(after.walletBalance)} outside the vault. So stop the vault from the owner's device as soon as you suspect a leak.`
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
  const site = saved ? saved.site : o.site ?? (action === 'setup' && readCode(link ?? '') ? APART : undefined) ?? (action === 'setup' && /^https:/.test(link ?? '') && readLink(link) ? link.slice(0, link.indexOf('/#')) : undefined);
  if (saved && o.site && homeFrom(o.site) !== saved.site) throw new Error(`The key in ${files.path} uses ${saved.site ?? 'the page on this computer'}. Leave out ${o.site === APART ? '--two-computers, or use another folder with --owner-dir' : '--site'}`);
  const network = loadNetwork(saved ? sameNetwork(saved.network ?? 'local', files.path) : process.env.GUARD_NETWORK ?? (action === 'setup' && link && !site ? fromLink() : undefined) ?? (site ? undefined : running()), site), home = site && { site: network.site };
  const apart = site === APART, onNetwork = apart ? ' --two-computers' : home ? ` --site ${network.site}` : network.name === 'local' ? '' : ` --network ${network.name}`;
  const limits = { payment: o['per-payment'] === undefined ? undefined : lamports(o['per-payment']), day: o['per-day'] === undefined ? undefined : lamports(o['per-day']), days: o.days === undefined ? undefined : Number(o.days) };
  const other = () => { throw new Error(`${files.path} has another owner's key by now, for example from a second window. That key was not replaced. Type the same command again`); };
  /** Another window can have made a key here since `saved` was read, and that one may own a vault by now. So only the same key is written again. */
  const write = (seed, agent) => {
    const there = files.read('owner.json');
    if (there && there.seed !== toBase64(seed)) other();
    try { files.write('owner.json', { network: network.name, ...home, seed: toBase64(seed), ...(agent && { agent: toBase64(agent) }) }, false, !there); } catch (error) { if (error.code === 'EEXIST') other(); throw error; }
  };
  const deviceFor = (seed, more) => ownerDevice({ site: network.site, network, key: ownerFrom(seed), save: (agent) => write(seed, agent), ...more });
  if (action === 'restore') {
    files.own();
    if (saved && await deviceFor(fromBase64(saved.seed)).read()) throw new Error(`There is a key with a vault in ${files.path} already. Use another folder with --owner-dir`);
    const ask = createInterface({ input: process.stdin, output: process.stdout });
    const seed = seedFrom(await ask.question('Backup code: '));
    ask.close();
    const vault = await deviceFor(seed).read();
    if (!vault) throw new Error('The backup code has no typing mistake, but no vault on this network belongs to it. Nothing was saved');
    // A key without a vault, for example from a setup that failed. It is moved, not deleted: a vault may still be made for it.
    if (saved && files.read('owner.json')?.seed !== saved.seed) other();
    if (saved) files.move('owner.json', `owner-unused-${Date.now()}.json`);
    write(seed);
    return say(`The owner's key is back. Its vault is ${vault.address}.\nThe Solana server shows the agent's key ${fingerprint(vault.rules.agent)}. "node src/cli.mjs status" on the agent's computer has to show the same.`);
  }
  if (!['setup', 'status', 'limits', 'stop', 'resume', 'withdraw', 'sellers', 'requests', 'approve'].includes(action)) throw new Error('Type one of: owner setup <link>, owner status, owner limits, owner stop, owner resume, owner sellers, owner requests, owner approve <request address>, owner withdraw <address> <amount>, owner restore, owner backup');
  if (!saved && action !== 'setup') throw new Error(`No owner's key in ${files.path}. ${apart ? 'Bring' : `If you made it on the page, open ${network.site} in that same browser and use the buttons there, or bring`} the key here with its backup code: node src/cli.mjs owner restore${onNetwork}`);
  if (action === 'setup' && !apart && readLink(link ?? '') && !link.startsWith(`${network.site}/#`)) throw new Error(`This link is not for the owner's page of this network, ${network.site}. Nothing was signed. If the link is for another network, name it with --network, and use another folder with --owner-dir`);
  const listing = action === 'sellers' && ['add', 'remove'].includes(link), switching = action === 'sellers' && ['on', 'off'].includes(link);
  if (action === 'sellers' && link !== undefined && !listing && !switching) throw new Error('Type one of: owner sellers, owner sellers add <address>, owner sellers remove <address>, owner sellers on, owner sellers off');
  // These only look, so they need no wallet.
  const reading = ['status', 'requests'].includes(action) || (action === 'sellers' && !listing && !switching);
  if (o.direct && (action === 'setup' || reading || listing)) throw new Error('--direct is for owner stop, resume, limits, approve, withdraw and sellers on or off');
  files.own();
  if (files.warning()) console.error(`${files.warning()}\n`);
  let carry, meet, code = link;
  if (apart && action === 'setup') {
    // Typed first and by hand, so that whoever changed the code on its way is noticed.
    const typed = o.agent ?? await prompt("Agent's key, as you read it on the agent's screen: ");
    const found = readCode(code ??= await prompt('Setup code: '));
    if (!found) throw new Error('That is not a setup code. Copy all of it. Nothing was signed');
    if (typed.replace(/[\s-]/g, '').toLowerCase() !== fingerprint(found.agentHash).replaceAll('-', '')) throw new Error("This setup code is for another agent key than the one that you typed. Nothing was signed. Read the key on the agent's screen again. If you typed it right, somebody may have changed the code");
  }
  /** A wallet for network fees alone. It has no power over the vault. */
  async function feeWallet(chain) {
    if (!files.read('fee-wallet.json')) files.write('fee-wallet.json', { seed: toBase64(randomBytes(32)) });
    const wallet = await walletFrom(fromBase64(files.read('fee-wallet.json').seed));
    await chain.check();
    return wallet;
  }
  // Enough for one signature is enough to go on, so that a stop never waits for more. Asked for is enough for many.
  const fund = async (chain, wallet, more = 0n) => { await getTestSol(chain, wallet.address, await chain.rent(0) + 5_000n + more, say, 10_000_000n + more); return wallet; };
  if (o.direct || (apart && !reading && !listing)) {
    if (action === 'stop') say('The vault is not stopped yet.');
    const chain = connect(network), wallet = await feeWallet(chain);
    if (action !== 'setup') await fund(chain, wallet);
    carry = straight(chain, wallet);
    // Without a page this computer makes the vault itself. The other one has put the agent's key on Solana before it showed the code.
    if (apart) meet = async (agentHash) => {
      await checkProgram(chain, DEVNET);
      if (!(await chain.account(await keyAddress(network.program, agentHash)))) throw new Error('Solana does not have this agent key yet. Copy the code again from the window of "new" on the agent\'s computer. Nothing was signed');
      const { publicKey, hash } = ownerFrom(seed), noKey = !(await chain.account(await keyAddress(network.program, hash))), noVault = !(await device.read());
      await fund(chain, wallet, (noKey ? await chain.rent(5168) + 5_000n : 0n) + (noVault ? await chain.rent(432) + 5_000n : 0n));
      if (noKey) await must(chain, wallet, [await addKey(network.program, wallet.address, publicKey)]);
      if (noVault) await must(chain, wallet, [await create(network.program, wallet.address, network.genesis, hash, 0)]);
    };
  }
  const seed = saved ? fromBase64(saved.seed) : randomBytes(32), device = deviceFor(seed, { agent: saved?.agent ? fromBase64(saved.agent) : null, ...(carry && { carry }) });
  let done;
  try {
    if (action === 'setup') {
      await device.setUp(code ?? '', limits, { say, replace: o.replace, start: o.start, meet });
      say(`Done. The owner's key is in ${files.path}. Write down its backup code, and keep it away from the agent's computer:\n\n  ${backupCode(seed)}\n`);
      if (apart) say(`The agent's computer asks for the address of the vault. Send it this, and not the code above:\n\n  ${await device.address()}\n`);
      done = '';
    } else if (action === 'limits') { await device.setLimits(limits, o.agent); done = 'The new limits are signed, and Solana has them.'; }
    else if (action === 'stop') done = (await device.stop()).already ? 'The vault was stopped already. Nothing was signed.' : 'The vault is stopped. The agent can pay nothing more.';
    else if (action === 'withdraw') { if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(link ?? '')) throw new Error('Type: owner withdraw <address> <amount>'); await device.withdraw(link, lamports(amount ?? '')); done = `Withdrawn: ${sol(lamports(amount))}, to ${link}.`; }
    else if (action === 'approve') {
      const r = (await device.requests()).find((x) => x.address === link);
      if (!r) throw new Error(`${link ? `There is no open request ${link}. It may have run out, or it was paid` : 'Type: owner approve <request address>'}. Nothing was signed. To see the open ones: node src/cli.mjs owner requests`);
      const what = await showRequest(r);
      if (!what.running) throw new Error('The vault is stopped. Nothing was signed');
      if (what.spare < r.amount) throw new Error(`The vault holds only ${sol(what.spare)}, so this cannot be paid. Nothing was signed`);
      say(`\n${ASKED} It is paid once, and your limits stay as they are.\n`);
      const typed = (await prompt('To approve it, type the amount again, in SOL: ')).replace(/\s*SOL$/i, '');
      if (!/^\d{1,9}(\.\d{1,9})?$/.test(typed) || lamports(typed) !== r.amount) throw new Error('That is not the amount of this request. Nothing was signed');
      await device.approve(r.body); done = `Paid ${sol(r.amount)}, to ${r.recipient}. Your limits are as before.`;
    } else if (switching) {
      const on = link === 'on', { already } = await device.setOnlyListed(on, o.agent);
      done = `${already ? 'That was so already, and nothing was signed. ' : ''}"Only these sellers" is ${on ? 'on' : 'off. Your list is kept'}.`;
    } else if (listing) {
      const add = link === 'add', was = await device.seller(amount);
      if (!add && !was?.listed) throw new Error(`${amount} is not on your list. Nothing was signed`);
      if (add && was?.listed) done = 'This seller is on your list already. Nothing was signed.';
      else {
        const vault = add ? (await device.kind(amount)).vault : null;
        if (vault) say(`This address is a vault of this program, not an ordinary wallet. Its owner's key is ${fingerprint(vault.owner)}, and Solana does not say whose that is. So compare the whole address with the one that the seller gave you.\nThe agent can pay this vault within your limits. An approval and "owner withdraw" cannot pay it.\n`);
        await device.setSeller(await fund(device.chain, await feeWallet(device.chain), was ? 0n : await device.chain.rent(288)), amount, add);
        done = add ? `On your list now: ${amount}${vault ? ', a vault' : ''}` : `No longer on your list: ${amount}`;
      }
    } else if (action === 'resume') done = (await device.resume()).already ? 'The vault was running already. Nothing was signed.' : 'The vault runs again. The agent can pay, within your limits.';
  } catch (error) {
    if (error.siteDown && action === 'setup') error.message += '.\nThen type the same command again';
    else if (error.siteDown) error.message = action === 'stop' ? `${error.message}.\nStop it without the website, now: the same command with --direct` : `${error.message}.\nWithout the website: the same command with --direct`;
    if (error.needs) error.message += `.\nIf you want that, type the same command with ${error.needs.map((x) => `--${x}`).join(' ')}. If somebody sent you this link, do not`;
    if (error.agent) error.message += `.\nIf it is the same there: owner ${action === 'sellers' ? `sellers ${link}` : 'limits'} with --agent ${error.agent}`;
    if (error.message === 'Say which limit to change') error.message += ': --per-payment, --per-day or --days';
    throw error;
  }
  if (done) say(`${done}\n`);
  try { await (action === 'sellers' ? showSellers() : action === 'requests' ? showRequests() : showOwner()); } catch (error) {
    // What was asked for is done. An error here must not look like a reason to do it again.
    if (done === undefined) throw error;
    say(`That is done, so do not repeat it. Only the vault's details cannot be shown right now: ${error.message}\nTo see them later: node src/cli.mjs owner ${action === 'sellers' ? 'sellers' : 'status'}`);
  }

  /** One request, as it is on Solana. What it is for is not there, only a hash of it. */
  async function showRequest(r) {
    const what = await device.about(r);
    table([['Request', r.address], ['Amount', sol(r.amount)], ['To', r.recipient], ['Runs out', when(r.until)], ['Why', whyAsked(what)], ['Paid before', what.paidBefore ? 'yes, the agent has paid this address' : 'no, not within its limits']]);
    return what;
  }

  async function showRequests() {
    const v = await device.look();
    if (!v) throw new Error('This key has no vault yet');
    const list = await device.requests();
    if (!list.length) return say('The agent asks for nothing right now.');
    for (const r of list) { await showRequest(r); say(''); }
    say(`${v.rules.running ? 'To approve one: node src/cli.mjs owner approve <request address>' : 'The vault is stopped, so none of these can be approved.'}\nTo refuse one, do nothing. It runs out by itself. ${ASKED}`);
  }

  async function showSellers() {
    const v = await device.look();
    if (!v) throw new Error('This key has no vault yet');
    const list = await Promise.all((await device.sellers()).map(async (a) => (isOffCurveAddress(a) && await device.chain.vaultAt(a) ? `${a}  a vault` : a))), only = v.rules.listedOnly;
    table([['State', stateOf(v.rules.running, await device.chain.clock() > v.rules.end)], ['Can pay', only ? 'only the sellers on your list' : 'anybody. The list changes nothing until you type: owner sellers on']]);
    say(list.length ? `\nOn your list:\n${list.map((a) => `  ${a}`).join('\n')}` : `\nNobody is on your list.${only ? ' So the agent can pay nobody.' : ''}`);
  }

  async function showOwner() {
    const v = await device.look();
    if (!v) throw new Error('This key has no vault yet');
    if (action === 'setup') say(apart ? 'The vault gets its test SOL when the agent\'s computer has the address. Then look here with "owner status": "In the vault" has to show it.\n' : 'Your other computer now puts its test SOL into the vault, a moment from now.\n');
    table([['Network', NETWORKS[network.name]], ['Vault', v.address], ["Agent's key", `${fingerprint(v.rules.agent)}${device.knows(v.rules) ? '' : '. This device does not know it. Compare it with "status" on the agent\'s computer'}`], ['Signatures', KEYS], ['State', stateOf(v.rules.running, await device.chain.clock() > v.rules.end)], ['In the vault', sol(v.balance - await device.chain.rent(432))], ['Limit per payment', sol(v.rules.maxPayment)], ['Limit per 24 hours', sol(v.rules.maxDay)], ['Can pay', v.rules.listedOnly ? 'only the sellers on your list. To see it: owner sellers' : 'anybody'], ['Ends', when(v.rules.end)]]);
  }
}

try {
  if (o.help || !command) say(HELP);
  else if (command === 'mcp') await (await import('./mcp.mjs')).serve(o.dir);
  else if (command === 'owner') await ownerCommands();
  else if (command === 'try') await (await import('./try.mjs')).tryIt({ dir: o.dir, browser: !o['no-open'], say, showVault });
  else if (['new', 'status', 'pay', 'rob', 'connect'].includes(command)) await agentCommands();
  else throw new Error(`There is no command "${command}". To see them all: node src/cli.mjs --help`);
} catch (error) {
  console.error(clean(error.name === 'NotPaid' ? `Not paid. ${error.message}` : error.message));
  process.exitCode = 1;
}
