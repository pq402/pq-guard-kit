// `npm start`, the trial in one window, against the stand-in for Devnet. Needs no network and no `npm run local`. It opens no window: where a
// browser would be opened, a small script in a folder of the test takes its place. The owner's page is used in a headless Chromium, if there is one.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { howToConnect, nodePath } from '../src/connect.mjs';
import { mailbox, readLink } from '../src/link.mjs';
import { DEVNET, sleep, toBase64 } from '../src/net.mjs';
import { ownerDevice, ownerFrom } from '../src/owner.mjs';
import { patient } from '../src/try.mjs';
import { chromium, openBrowser } from './browser.mjs';
import { decode, fakeDevnet, programAccounts } from './fake-devnet.mjs';

const root = join(import.meta.dirname, '..'), tmp = mkdtempSync(join(tmpdir(), 'guard-try-')), code = gunzipSync(readFileSync(join(import.meta.dirname, 'fixtures/devnet-program.gz')));
const closers = [], homes = [], SHOP = 5_000_000;
after(async () => { for (const c of closers) await c(); for (const h of homes) rmSync(join(root, h), { recursive: true, force: true }); rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

/** A person with an own folder and own ports. */
async function person(name, port, { faucet = false } = {}) {
  const f = await fakeDevnet({ accounts: programAccounts(code), faucet }), home = `.local-test-try-${name}-${process.pid}`, dir = join(tmp, name), bin = join(tmp, `${name}-bin`), opened = join(tmp, `${name}-opened`);
  closers.push(f.close); homes.push(home); mkdirSync(bin); writeFileSync(opened, '');
  for (const x of ['open', 'xdg-open']) writeFileSync(join(bin, x), `#!/bin/sh\necho "$1" >> '${opened}'\n`, { mode: 0o755 });
  // Only that folder is on the PATH, so the computer's own way to open a page cannot be found.
  const env = { HOME: tmp, PATH: bin, DISPLAY: ':none', GUARD_RPC: f.url, GUARD_DEVNET: home, ...(port && { GUARD_PORT: String(port) }) };
  const run = (...args) => {
    const p = spawn(process.execPath, [join(root, 'src/cli.mjs'), 'try', '--dir', dir, ...args], { env }), it = { out: '', code: undefined };
    p.stdout.on('data', (d) => { it.out += d; }); p.stderr.on('data', (d) => { it.out += d; });
    const closed = new Promise((done) => p.once('close', (c) => done(it.code = c)));
    it.said = async (re, seconds = 20) => { for (let i = 0; i < seconds * 20 && !re.test(it.out) && it.code === undefined; i++) await sleep(50); assert.match(it.out, re); return re.exec(it.out); };
    it.stop = async () => { p.kill('SIGINT'); return closed; }; it.closed = closed; closers.push(it.stop);
    return it;
  };
  const buys = () => f.sent.map(decode).flatMap((t) => t.instructions).filter((i) => i.program === DEVNET.program && i.data.length === 723).length;
  return { f, run, dir, env, home, buys, key: () => JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8')), opened: () => readFileSync(opened, 'utf8').trim().split('\n').filter(Boolean), network: (site) => ({ name: 'devnet', rpc: f.url, genesis: DEVNET.genesis, program: DEVNET.program, site }) };
}
const ADDRESS = /\n {2}([1-9A-HJ-NP-Za-km-z]{32,44})\n/, LINK = /\n {2}(http:\S+#setup=\S+)\n/, siteOf = (link) => link.slice(0, link.indexOf('/#'));
const limits = { payment: 10_000_000n, day: 30_000_000n, days: 5 };

test('from one command to a paid answer, through an empty faucet and three interruptions, and it buys once', async () => {
  const me = await person('one', 19680), owner = ownerFrom(randomBytes(32));
  const a = me.run(), [, address] = await a.said(ADDRESS); await a.said(/allows 2 requests in 8 hours.*Test SOL from any other Devnet\nfaucet or wallet works too/);
  assert.equal(await a.stop(), 0); assert.match(a.out, /What was done so far is kept. To go on: npm start -- --dir/);
  const openedLast = async (url) => { for (let i = 0; i < 100 && me.opened().at(-1) !== url; i++) await sleep(50); assert.equal(me.opened().at(-1), url); };
  await openedLast('https://faucet.solana.com'); assert.equal(me.opened().length, 1);

  // The same address again, and the SOL arrives while it waits.
  const b = me.run(); assert.equal((await b.said(ADDRESS))[1], address); me.f.add(address, 1e9);
  const [, link] = await b.said(LINK); await b.said(/both keys are on this computer: the agent's in .*, yours in the browser. So one break-in\n +gets both/);
  // The page hands over the owner's key, the vault is made, and then the window is closed before the owner signs.
  await mailbox(siteOf(link), readLink(link).secret).put('owner', { publicKey: toBase64(owner.publicKey) });
  await b.said(/The vault is there/); await b.stop();
  await openedLast(link);

  // It shows the same link again. Without it the owner would have no way back.
  const c = me.run(); assert.equal((await c.said(LINK))[1], link); assert.doesNotMatch(c.out, /needs test SOL/);
  await ownerDevice({ site: siteOf(link), network: me.network(siteOf(link)), key: owner }).setUp(link, limits);
  const bought = await c.said(/paid 0\.005 SOL from the vault, within your limits\. 0\.025 SOL is left for today\.\nTransaction \w+\nThe shop's answer: The report/); assert.ok(bought);
  await c.said(/Leave this window open/); assert.equal(me.buys(), 1); assert.equal(me.key().secret, undefined);
  await c.stop(); assert.match(c.out, /The vault stays on Solana, and its limits hold/);

  // A vault that is ready: no link, nothing bought again.
  const before = me.opened().length, d = me.run(); await d.said(/Leave this window open/); assert.doesNotMatch(d.out, /#setup=/); assert.equal(me.buys(), 1); assert.equal(me.opened().length, before);
  // A second window finds the page of the first one and ends by itself.
  const e = me.run(); assert.equal(await e.closed, 0); assert.match(e.out, /run in the window that started them/); await d.stop();
});

test('limits below the price: nothing is paid, it says why, and the next start tries again', async () => {
  const me = await person('low', 19660, { faucet: true }), a = me.run('--no-open'), [, link] = await a.said(LINK), device = ownerDevice({ site: siteOf(link), network: me.network(siteOf(link)), key: ownerFrom(randomBytes(32)) });
  await device.setUp(link, { payment: 1_000_000n, day: 2_000_000n, days: 3 });
  await a.said(/Not paid\. The price is 0\.005 SOL/); await a.said(/Leave this window open/); assert.equal(me.buys(), 0); assert.deepEqual(me.opened(), []);
  await device.setLimits(limits); await a.stop();
  const b = me.run('--no-open'); await b.said(/paid 0\.005 SOL/); assert.equal(me.buys(), 1); await b.stop();
});

test('a shop that waits longer for Solana: it asks again with the same payment, and buys once', async () => {
  const me = await person('slow', 19600, { faucet: true }), a = me.run('--no-open'), [, link] = await a.said(LINK); let hidden = 0;
  // The shop asks for the final transaction 90 times in 45 seconds. Here it gets nothing, until it has given up once.
  me.f.hook = ({ method, params, reply }) => { if (method !== 'getTransaction' || params[1]?.commitment !== 'finalized' || ++hidden > 90) return false; reply({ result: null }); return true; };
  await ownerDevice({ site: siteOf(link), network: me.network(siteOf(link)), key: ownerFrom(randomBytes(32)) }).setUp(link, limits);
  await a.said(/Asking it again, with the same payment/, 70); await a.said(/paid 0\.005 SOL from the vault/); assert.equal(me.buys(), 1); await a.stop();
});

test('a port that is taken: another one at first, and later the one that the owner\'s key belongs to', async () => {
  const me = await person('port'), taken = createServer(); await new Promise((done) => taken.once('error', done).listen(18925, '127.0.0.1', done)); closers.push(() => taken.close());
  const a = me.run('--no-open'); await a.said(ADDRESS); await a.stop();
  const { site } = JSON.parse(readFileSync(join(root, me.home, 'network.json'), 'utf8')), port = Number(new URL(site).port); assert.ok([19925, 20925].includes(port), site);
  const b = me.run('--no-open'); await b.said(ADDRESS); assert.equal(JSON.parse(readFileSync(join(root, me.home, 'network.json'), 'utf8')).site, site); await b.stop();
  // The command ends a moment before its page does, so the port may still be in use at first.
  const other = createServer(), listen = () => new Promise((done, failed) => other.once('error', failed).listen(port, '127.0.0.1', done));
  for (let tries = 0; ; tries++) try { await listen(); break; } catch (e) { if (e.code !== 'EADDRINUSE' || tries === 100) throw e; await sleep(50); }
  closers.push(() => other.close());
  const c = me.run('--no-open'); assert.equal(await c.closed, 1); assert.match(c.out, /Another program uses port .*The page needs this port, because the browser keeps your key for this address only/);
});

test('a folder whose owner is elsewhere is left alone', async () => {
  const me = await person('apart', 19640); mkdirSync(me.dir); const text = JSON.stringify({ network: 'devnet', site: 'two-computers' }); writeFileSync(join(me.dir, 'agent.json'), text);
  const a = me.run(); assert.equal(await a.closed, 1); assert.match(a.out, /needs a folder of its own/); assert.equal(readFileSync(join(me.dir, 'agent.json'), 'utf8'), text); assert.equal(me.f.calls.length, 0);
});

test('says what it waits for, less and less often, and nothing while nothing is waited for', async () => {
  const lines = [], p = patient((x) => lines.push(x), 100);
  p.say('a'); await sleep(250); assert.deepEqual(lines, ['a']);
  p.say('b', 'the shop'); await sleep(1500); p.end();
  const said = lines.slice(2); assert.ok(said.length >= 3 && said.length <= 6, `${said.length} lines`); assert.ok(said.every((x) => /Still waiting for the shop, \d+ seconds so far/.test(x)));
});

test('what it prints for Claude Code, Claude Desktop and Cursor starts the tool', async () => {
  const odd = join(tmp, "it's $HOME `x`"), text = howToConnect(odd), bin = join(tmp, 'claude-bin'); mkdirSync(bin);
  // A stand-in for "claude" shows what it was given. The real one is not started.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nfor x in "$@"; do echo "$x"; done\n', { mode: 0o755 });
  const given = execFileSync('/bin/sh', ['-c', /^ {2}(claude mcp add .*)$/m.exec(text)[1]], { env: { PATH: bin, HOME: '/wrong' }, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(given.slice(0, 6), ['mcp', 'add', '--transport', 'stdio', 'pq402-vault', '--']); assert.deepEqual(given.slice(7), [join(root, 'src/cli.mjs'), 'mcp', '--dir', odd]);
  const configs = text.split('\n').filter((l) => l.startsWith('  {')).map((l) => JSON.parse(l).mcpServers['pq402-vault']); assert.equal(configs.length, 2); assert.equal(configs[1].type, 'stdio');
  for (const { command, args } of configs) {
    assert.deepEqual([command, ...args], given.slice(6));
    // As an app starts it: without the PATH of a terminal, and in another folder.
    const client = new Client({ name: 'test', version: '1' }); await client.connect(new StdioClientTransport({ command, args, env: { PATH: '/usr/bin:/bin' }, cwd: tmp }));
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), ['vault_pay', 'vault_status']); await client.close();
  }
  assert.ok(!existsSync(join(tmp, '.cursor')));
  const link = join(tmp, 'path-bin'); mkdirSync(link); symlinkSync(process.execPath, join(link, 'node'));
  assert.equal(nodePath(`relative:${bin}:${link}`), join(link, 'node')); assert.equal(nodePath(bin), process.execPath);
});

test('on the page: it says that this is a trial, and the backup code stays until the owner has confirmed it', { skip: !chromium() && 'no headless Chromium' }, async () => {
  const me = await person('page', 19620, { faucet: true }), a = me.run('--no-open'), [, link] = await a.said(LINK), b = await openBrowser(join(tmp, 'profile')); closers.push(b.close);
  await b.go(link); await b.until(b.up('trial')); assert.match(await b.text('trial'), /both on this computer. One break-in gets both/); assert.equal(await b.run('document.documentElement.scrollWidth'), 375);
  await b.press('sign'); await b.until(b.up('saved')); const shown = await b.text('codeOut'); assert.match(shown, /^([0-9a-f]{8}-){8}[0-9a-f]{8}$/);
  await a.said(/paid 0\.005 SOL/); assert.ok(!a.out.includes(shown), 'the code is not in the terminal');
  await b.go(siteOf(link)); await b.until(b.up('saved')); assert.equal(await b.text('codeOut'), shown);
  await b.press('saved'); await b.until(b.up('stop')); await b.go(siteOf(link)); await b.until(b.up('stop')); await a.stop();
});
