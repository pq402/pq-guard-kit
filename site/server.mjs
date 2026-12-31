// The owner's page and its two services on this computer. Only programs on this computer can reach it, so it has no limits.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { savedWallet, topUp } from '../local/shop.mjs';
import { connect } from '../src/net.mjs';
import { pageFiles } from './files.mjs';
import { createService } from './service.mjs';
import { memoryStore } from './stores.mjs';

const TYPES = { html: 'text/html', js: 'text/javascript', json: 'application/json' };

export async function serveSite({ port, network, walletFile, needs = 1_000_000_000 }) {
  const wallet = await savedWallet(walletFile);
  await topUp(connect(network), wallet.address, needs);
  const { files, headers } = await pageFiles(network), service = createService({ network, wallet, store: memoryStore() });
  const server = createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://x'), name = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (request.method === 'GET' && Object.hasOwn(files, name)) return void response.writeHead(200, { ...headers, 'content-type': `${TYPES[name.split('.').pop()]}; charset=utf-8` }).end(files[name]);
      const answer = await service(new Request(`http://127.0.0.1${pathname}`, { method: request.method, ...(!['GET', 'HEAD'].includes(request.method) && { body: Readable.toWeb(request), duplex: 'half' }) }));
      response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
    } catch { response.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return `http://127.0.0.1:${port}`;
}
