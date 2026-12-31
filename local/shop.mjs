// A small seller, for trying payments out. It stands in for the PQ402 facilitator, which does not know this kind of payment yet, so
// there is no signed receipt here. Its list of answered payments is in memory, which is enough for a demo only.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, sleep, walletFrom } from '../src/net.mjs';
import { checkVaultPayment, decodeHeader, encodeHeader, HEADER, hex, NETWORK, referenceOf } from '../src/x402.mjs';

export async function savedWallet(file) {
  if (!existsSync(file)) writeFileSync(file, JSON.stringify([...randomBytes(32)]), { mode: 0o600 });
  return walletFrom(Uint8Array.from(JSON.parse(readFileSync(file, 'utf8'))));
}
export async function topUp(chain, address, lamports) {
  if (await chain.balance(address) >= BigInt(lamports)) return;
  await chain.call('requestAirdrop', address, lamports);
  for (let i = 0; i < 60 && await chain.balance(address) < BigInt(lamports); i++) await sleep(250);
}

const PRICES = { '/report': ['5000000', 'The report: 402 is a status code from 1997 that machines now use to pay each other.'], '/expensive': ['500000000', 'You paid half a SOL for this sentence.'] };

export async function startShop({ port, rpc, genesis, program, walletFile, needs = 10_000_000 }) {
  const chain = connect({ rpc, genesis, program }), wallet = await savedWallet(walletFile), answered = new Map();
  await topUp(chain, wallet.address, needs);
  const origin = `http://127.0.0.1:${port}`;
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, origin), entry = PRICES[pathname];
    if (!entry || request.method !== 'GET') { response.writeHead(404).end('There is nothing here. Try /report\n'); return; }
    const [amount, content] = entry, resource = origin + pathname;
    const terms = { scheme: 'exact', network: NETWORK, asset: 'SOL', amount, payTo: wallet.address, maxTimeoutSeconds: 120, extra: { program } };
    const ask = (error) => response.writeHead(402, { [HEADER.required]: encodeHeader({ x402Version: 2, error, resource: { url: resource }, accepts: [terms] }), 'content-type': 'text/plain' }).end(`Payment required: ${error}\n`);
    try {
      const header = request.headers[HEADER.payment.toLowerCase()];
      if (!header) return ask('payment_required');
      const { payload } = decodeHeader(header);
      if (payload?.mode !== NETWORK || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(payload.transaction)) return ask('invalid_payload');
      // Paid before: the same answer again, for the buyer may never have got it. It costs no second payment, and only the buyer has these
      // fields. By reference, not by transaction: the same Falcon signature could be carried by another transaction, though it lands only once.
      const before = answered.get(hex(referenceOf(payload.fields)));
      const answer = (text) => response.writeHead(200, { 'content-type': 'text/plain' }).end(text + '\n');
      if (before) return before.resource === resource ? answer(before.content) : ask('resource_mismatch');
      let tx = null;
      for (let i = 0; i < 90 && !tx; i++) { if (i) await sleep(500); tx = await chain.transaction(payload.transaction, 'finalized'); }
      if (!tx) return ask('transaction_not_finalized');
      const checked = checkVaultPayment(tx, payload.transaction, { program, payTo: wallet.address, amount, resource, fields: payload.fields });
      if (!checked.paid) return ask(checked.reason);
      answered.set(checked.reference, { resource, content });
      answer(content);
    } catch { ask('invalid_payload'); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return origin;
}
