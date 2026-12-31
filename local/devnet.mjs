// Starts the page for the owner and a small shop on this computer, for the vault program that is live on Devnet, Solana's public test
// network. No validator, Rust or Solana tools are needed. Stop it with Ctrl+C.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveSite } from '../site/server.mjs';
import { savedWallet, startShop } from './shop.mjs';
import { checkProgram, connect, DEVNET, sol } from '../src/net.mjs';

const base = Number(process.env.GUARD_PORT ?? 18920), rpc = process.env.GUARD_RPC ?? DEVNET.rpc;
const dir = join(import.meta.dirname, '..', process.env.GUARD_DEVNET ?? '.local-devnet'), at = (name) => join(dir, name);
const network = { name: 'devnet', rpc, genesis: DEVNET.genesis, program: DEVNET.program };

try {
  const chain = connect(network);
  await chain.check();
  console.log('Checking the vault program on Devnet...');
  await checkProgram(chain, DEVNET);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const site = await serveSite({ port: base + 5, network, walletFile: at('site-wallet.json'), needs: 0 });
  // `new` gives this wallet a little of its test SOL, so that a person needs the faucet once and not twice.
  const feeWallet = (await savedWallet(at('site-wallet.json'))).address;
  // A payment is more than an empty address has to hold, so the shop needs no SOL of its own.
  const shop = await startShop({ port: base + 6, ...network, walletFile: at('shop-wallet.json'), needs: 0, vault: process.env.GUARD_SHOP_VAULT });
  writeFileSync(at('network.json'), JSON.stringify({ ...network, site, shop, feeWallet }, null, 2));
  const fees = await chain.balance(feeWallet);
  console.log(`
Ready. Leave this window open.

  Vault program on Devnet    ${DEVNET.program}
                             the published file, and nobody can change it
  Page for the owner         ${site}
  A shop that charges        ${shop}/report${process.env.GUARD_SHOP_VAULT ? `\n  The shop is paid into      ${process.env.GUARD_SHOP_VAULT}, a vault` : ''}
  Pays the network fees of   ${feeWallet}
  what the owner signs       has ${sol(fees)}${fees < 1_000_000n ? '. "new" fills it. If you have a vault already, send it a little test SOL' : ''}

Next, in another window:     node src/cli.mjs new --network devnet
`);
} catch (error) {
  console.error(error.code === 'EADDRINUSE' ? `Another program uses port ${error.port}. Close it, or type: GUARD_PORT=19920 npm run devnet` : error.message);
  process.exit(1);
}
