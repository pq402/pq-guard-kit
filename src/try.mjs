// `npm start`: the whole trial in one window. It starts the owner's page and the test shop, makes the vault, opens the page, and buys something
// once the owner has signed the limits. Each step looks at what is there already, so typing it again goes on where it stopped.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { howToConnect } from './connect.mjs';
import { folder, loadNetwork, make, open, payFor, sameNetwork, status } from './agent.mjs';
import { clean, sleep, sol } from './net.mjs';

const root = join(import.meta.dirname, '..');
/** Says every now and then what is being waited for, so that a quiet screen does not look like a broken one. */
export function patient(say, every = 15_000) {
  let since = Date.now(), last = since, what = null;
  const timer = setInterval(() => {
    const quiet = Date.now() - since;
    // After 15 seconds, then after 30, and from then on every minute.
    if (!what || Date.now() - last < (quiet < 2 * every ? every : quiet < 4 * every ? 2 * every : 4 * every)) return;
    last = Date.now(); say(`        Still waiting for ${what}, ${Math.round(quiet / 1000)} seconds so far`);
  }, Math.min(1000, every / 5));
  return { say: (text, next) => { since = last = Date.now(); if (next !== undefined) what = next; say(text); }, wait: (next) => { since = last = Date.now(); what = next; }, end: () => clearInterval(timer) };
}

/** Opens a page in the person's usual browser. If that cannot work, the link on the screen is enough. */
function openPage(url) {
  if (process.platform !== 'darwin' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
  spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).once('error', () => {}).unref();
}

const saved = (name) => { try { return loadNetwork(name); } catch { return null; } };
/** Does the page of this network answer? Then somebody started it already, for example `npm run devnet` in another window. */
const answers = async (network) => {
  if (!network) return false;
  const page = await fetch(`${network.site}/network.json`, { redirect: 'error', signal: AbortSignal.timeout(3000) }).then((r) => r.json()).catch(() => null);
  return page?.program === network.program && page.genesis === network.genesis;
};

/** Starts the page and the shop as `npm run devnet` does. Returns the process. */
async function startPage() {
  const before = saved('devnet');
  // The owner's key belongs to the page's address, so a page that was there before keeps its port.
  const ports = process.env.GUARD_PORT ? [process.env.GUARD_PORT] : before ? [Number(new URL(before.site).port) - 5] : [18920, 19920, 20920];
  for (const port of ports) {
    const child = spawn(process.execPath, [join(root, 'local/devnet.mjs')], { env: { ...process.env, GUARD_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', wrong = '';
    const ready = await new Promise((done) => { child.stdout.on('data', (d) => { out += d; if (out.includes('Ready.')) done(true); }); child.stderr.on('data', (d) => { wrong += d; }); child.once('close', () => done(false)); });
    if (ready) return child;
    if (!wrong.includes('Another program uses port')) throw new Error(wrong.trim() || 'The page did not start');
    if (port === ports.at(-1)) throw new Error(`Another program uses port ${Number(port) + 5} or ${Number(port) + 6} of this computer. Close it and type the same command again${before ? '. The page needs this port, because the browser keeps your key for this address only' : ', or type: GUARD_PORT=21920 npm start'}`);
  }
}

export async function tryIt({ dir, browser = true, say, showVault }) {
  const files = folder(dir), key = files.read('agent.json');
  sameNetwork(key?.network, files.path);
  if (key?.site) throw new Error(`${files.path} has a vault whose owner is not on this computer. This trial needs a folder of its own: npm start -- --dir .guard-trial`);
  const name = process.env.GUARD_NETWORK = key?.network ?? process.env.GUARD_NETWORK ?? 'devnet', again = name === 'local' ? 'node src/cli.mjs try --network local' : 'npm start';
  // Shown at the end, so that what is typed there finds the same folder.
  const inDir = dir ? ` --dir "${dir}"` : '', show = (url) => { if (browser) openPage(url); };
  let child = null, leaving = false;
  const leave = (code) => { leaving = true; child?.kill(); process.exit(code); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { say(`\nStopped. ${files.read('agent.json')?.done ? 'The vault stays on Solana, and its limits hold.' : 'What was done so far is kept.'} To go on: ${again}${dir ? ` -- --dir "${dir}"` : ''}`); leave(0); });
  process.on('exit', () => child?.kill());

  const { say: tell, wait, end } = patient(say);
  try {
    say(`A post-quantum wallet for AI agents. A trial with test SOL, which has no value. Prototype, unaudited.

This makes a key for your agent and a vault on Solana's test network. You set the limits in your browser. Then the agent buys a report for
0.005 test SOL from a test shop on this computer. You can stop with Ctrl+C at any time and go on later.
`);
    if (!await answers(saved(name))) {
      if (name === 'local') throw new Error('The network on this computer is not running. In another window, type: npm run local');
      tell('Checking the vault program on Devnet, and starting the page and the shop...', 'Solana');
      child = await startPage();
      child.once('close', () => { if (!leaving) { say('The page and the shop have stopped. Type the same command again'); leave(1); } });
    }
    if (!key?.done) await make({
      dir, say: (text, what) => { tell(text, what); if (/faucet\.solana\.com/.test(text)) show('https://faucet.solana.com'); },
      showLink: (link) => { tell(`\n  ${link}\n\n${browser ? 'It opens in your browser now. ' : ''}Waiting for you to set the limits...`, 'you to set the limits on that page'); show(link); },
    });
    wait(null);
    const me = await open(dir);
    say(''); showVault(await status(me));
    // Once only, so that starting the page again does not buy again.
    if (!files.read('agent.json').tried) {
      tell(`\nYour agent now buys ${me.network.shop}/report. The shop waits until Solana has made the payment final, which takes 20 seconds or more.
Meanwhile, write down the backup code on the page.`, 'the shop');
      const buy = () => payFor(me, `${me.network.shop}/report`).catch((error) => { if (error.name !== 'NotPaid') throw error; return { refused: error.message }; });
      let r = await buy();
      // A busy network can take longer than the shop waits. Asking again shows the shop the same payment and makes no new one.
      for (let i = 0; i < 5 && r.paid && !r.delivered; i++) { tell('        Paid. The shop still waits for Solana. Asking it again, with the same payment...'); await sleep(2000); r = await buy(); }
      wait(null);
      if (r.refused) say(`Not paid. ${r.refused}`);
      else if (!r.delivered) say(`Paid ${sol(r.amount)}, but not delivered yet. ${r.problem}`);
      else {
        files.write('agent.json', { ...files.read('agent.json'), tried: true });
        const s = await status(me);
        say(`\nYour agent paid ${sol(r.amount)} from the vault, within your limits. ${sol(s.left)} is left for today.\nTransaction ${r.transaction}\nThe shop's answer: ${clean(r.body).trim()}`);
      }
    }
    say(`\n${howToConnect(files.path)}

Then ask your agent: "Use the vault to pay for ${me.network.shop}/report"

More to try, in a second window in this folder:
  node src/cli.mjs rob${inDir}       try to take too much with the agent's own key, and see Solana refuse
  node src/cli.mjs status${inDir}    what is left for today
Your page, with the button that stops all payments: ${me.network.site}
If it still shows the backup code, write that down and press "I wrote it down".`);
  } catch (error) { leaving = true; child?.kill(); throw error; } finally { end(); }
  if (!child) return say('\nThe page and the shop run in the window that started them. Leave that one open.');
  say('\nLeave this window open: the page and the shop run here. Ctrl+C ends them, and the vault stays.');
  for (;;) await sleep(3_600_000);
}
