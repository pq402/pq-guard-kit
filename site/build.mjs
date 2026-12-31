#!/usr/bin/env node
// Makes the folder that goes to the host: the page, one function and the settings for the headers. Nothing is sent anywhere.
//   node site/build.mjs --site https://vault.example.com --fee-wallet <address>     writes ./hosted-site
//   node site/build.mjs --check https://vault.example.com --fee-wallet <address>    compares a page that is online with this source
//   node site/build.mjs --new-fee-wallet <file>                                     makes the wallet for network fees, and shows its address
//   node site/build.mjs --new-push-key <file>                                       makes the key for notifications, and shows its public half
// With notifications, the first two need --push-key <public half> too.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { savedWallet } from '../local/shop.mjs';
import { siteFrom } from '../src/link.mjs';
import { DEVNET } from '../src/net.mjs';
import { pageFiles } from './files.mjs';
import { newPushKey, publicPushKey } from './push.mjs';

/** `rpc` is the public server that the page asks. It is in the page, so it must not have a secret in it. */
export async function hostedFiles({ site, feeWallet, rpc = DEVNET.rpc, pushKey }) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(feeWallet ?? '')) throw new Error('Name the address of the wallet for network fees with --fee-wallet');
  if (pushKey !== undefined && !/^B[\w-]{86}$/.test(pushKey)) throw new Error('--push-key is the public half of the key for notifications, as --new-push-key shows it');
  const network = { name: 'devnet', rpc, genesis: DEVNET.genesis, program: DEVNET.program, site: siteFrom(site), feeWallet, ...(pushKey && { pushKey }) };
  const { files, headers } = await pageFiles(network);
  const service = await build({ entryPoints: [join(import.meta.dirname, 'vercel.mjs')], absWorkingDir: join(import.meta.dirname, '..'), bundle: true, format: 'esm', write: false, platform: 'node', target: 'node24', define: { __NETWORK__: JSON.stringify(network) }, logLevel: 'error' });
  const settings = {
    $schema: 'https://openapi.vercel.sh/vercel.json', framework: null, installCommand: '', buildCommand: '', outputDirectory: 'public',
    functions: { 'api/site.mjs': { maxDuration: 120 } },
    rewrites: [{ source: '/mail/:id/:box', destination: '/api/site?to=/mail/:id/:box' }, { source: '/carry', destination: '/api/site?to=/carry' }, ...(pushKey ? ['/phone', '/notify'].map((source) => ({ source, destination: `/api/site?to=${source}` })) : [])],
    headers: [{ source: '/(.*)', headers: Object.entries({ ...headers, 'strict-transport-security': 'max-age=63072000' }).map(([key, value]) => ({ key, value })) }],
  };
  return { network, public: files, policy: headers['content-security-policy'], all: { ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`public/${name}`, text])), 'api/site.mjs': service.outputFiles[0].text, 'vercel.json': JSON.stringify(settings, null, 2), 'package.json': JSON.stringify({ private: true, type: 'module', engines: { node: '24.x' } }) } };
}
/** Is the page that is online the one that this source makes? Returns the names of the files that are not, and of the policy if the page came with another one. */
export async function differences(options) {
  const { network, public: files, policy } = await hostedFiles(options), other = [];
  for (const [name, text] of Object.entries(files)) {
    const there = await fetch(`${network.site}/${name === 'index.html' ? '' : name}`, { redirect: 'error', signal: AbortSignal.timeout(15_000) }).then(async (r) => { if (name === 'index.html' && r.headers.get('content-security-policy') !== policy) other.push('content-security-policy'); return r.ok ? r.text() : null; }).catch(() => null);
    if (there !== text) other.push(name);
  }
  return other;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const { values: o } = parseArgs({ options: { site: { type: 'string' }, check: { type: 'string' }, 'fee-wallet': { type: 'string' }, 'new-fee-wallet': { type: 'string' }, 'push-key': { type: 'string' }, 'new-push-key': { type: 'string' }, out: { type: 'string', default: 'hosted-site' } } });
    if (o['new-fee-wallet']) {
      if (existsSync(o['new-fee-wallet'])) throw new Error('There is a file with this name already. Nothing was made');
      console.log(`${(await savedWallet(o['new-fee-wallet'])).address}\n\nThe file holds its key. It belongs in the host's secret setting FEE_WALLET and nowhere else. Send this address test SOL only.`);
    } else if (o['new-push-key']) {
      const key = newPushKey();
      writeFileSync(o['new-push-key'], key, { mode: 0o600, flag: 'wx' });
      console.log(`${publicPushKey(key)}\n\nThis is the public half, for --push-key. The file holds the private one. It belongs in the host's secret setting PUSH_KEY and nowhere else.`);
    } else if (o.check) {
      const other = await differences({ site: o.check, feeWallet: o['fee-wallet'], pushKey: o['push-key'] });
      console.log(other.length ? `NOT the same as this source: ${other.join(', ')}` : 'The page that is online is the one that this source makes.');
      process.exitCode = other.length ? 1 : 0;
    } else {
      const { all } = await hostedFiles({ site: o.site, feeWallet: o['fee-wallet'], pushKey: o['push-key'] }), out = resolve(o.out);
      // Only a folder that this made before is replaced.
      if (existsSync(out) && !existsSync(join(out, 'api/site.mjs'))) throw new Error(`${out} is there and is not from this command. Name another folder with --out`);
      for (const part of ['public', 'api']) rmSync(join(out, part), { recursive: true, force: true });
      for (const [name, text] of Object.entries(all)) { mkdirSync(join(out, name, '..'), { recursive: true }); writeFileSync(join(out, name), text); console.log(`${createHash('sha256').update(text).digest('hex')}  ${name}`); }
      console.log(`\nWritten to ${out}. Nothing was sent. What to do next is in site/DEPLOY.md`);
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
