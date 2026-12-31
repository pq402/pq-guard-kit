// Stands in for the host and its store. It takes the folder that site/build.mjs makes, follows the rewrites and headers of vercel.json, and
// sends each request to the next of several copies of the function, which share no memory. It is not Vercel: it shows what the files do if
// Vercel does what its documentation says.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { hostedFiles } from '../site/build.mjs';

/** Redis over HTTPS at https://store.test, for the commands that the page's services use. Anything else is an error. */
export function fakeStore(now = Date.now) {
  const kept = new Map(), fake = { kept, down: false, commands: 0 }, real = globalThis.fetch;
  const run = ([name, key, ...rest]) => {
    fake.commands++;
    const x = kept.get(key), live = x && (x.end === null || x.end > now()) ? x : null;
    if (name === 'GET' && !rest.length) return { result: live?.value ?? null };
    if (name === 'INCR' && !rest.length) { const v = String(Number(live?.value ?? 0) + 1); kept.set(key, { value: v, end: live?.end ?? null }); return { result: Number(v) }; }
    if (name === 'SET' && rest.length === 4 && rest[1] === 'EX' && rest[2] > 0 && rest[3] === 'NX') { if (live) return { result: null }; kept.set(key, { value: String(rest[0]), end: now() + rest[2] * 1000 }); return { result: 'OK' }; }
    if (name === 'SET' && rest.length === 3 && rest[1] === 'EX' && rest[2] > 0) { kept.set(key, { value: String(rest[0]), end: now() + rest[2] * 1000 }); return { result: 'OK' }; }
    if (name === 'DEL' && !rest.length) return { result: Number(kept.delete(key)) };
    return { error: 'ERR unknown command' };
  };
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://store.test')) return real(url, init);
    if (fake.down) throw new TypeError('fetch failed');
    if (init.headers.authorization !== 'Bearer store-token') return Response.json({ error: 'WRONGPASS' }, { status: 401 });
    const body = JSON.parse(init.body), path = new URL(url).pathname;
    return path === '/multi-exec' ? Response.json(body.map(run)) : Response.json(run(body));
  };
  fake.close = () => { globalThis.fetch = real; };
  return fake;
}

/** `showsPath` false: the function sees its own address and not the one that was asked for. */
export async function fakeHost({ dir, port, rpc, feeWallet, pushKey, copies = 3, showsPath = true }) {
  const site = `http://127.0.0.1:${port}`, { all } = await hostedFiles({ site, feeWallet, rpc, pushKey }), settings = JSON.parse(all['vercel.json']);
  for (const [name, text] of Object.entries(all)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), text); }
  const functions = [];
  for (let i = 0; i < copies; i++) functions.push((await import(`${join(dir, 'api/site.mjs')}?copy=${port}-${i}`)).default);
  const host = { site, all, seen: [], ip: '203.0.113.7', turn: 0, down: false }, TYPES = { html: 'text/html', js: 'text/javascript', json: 'application/json' };
  const server = createServer(async (q, a) => {
    let body = ''; for await (const p of q) body += p;
    host.seen.push({ method: q.method, url: q.url, headers: q.headers, body });
    if (host.down) return a.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>');
    const { pathname } = new URL(q.url, site), extra = Object.fromEntries(settings.headers.flatMap((h) => h.headers.map((x) => [x.key, x.value])));
    const file = `public/${pathname === '/' ? 'index.html' : pathname.slice(1)}`;
    if (q.method === 'GET' && Object.hasOwn(all, file)) return a.writeHead(200, { ...extra, 'content-type': `${TYPES[file.split('.').pop()]}; charset=utf-8` }).end(all[file]);
    for (const { source, destination } of settings.rewrites) {
      const names = [], m = new RegExp(`^${source.replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; })}$`).exec(pathname);
      if (!m) continue;
      const to = destination.replace(/:(\w+)/g, (_, n) => m[names.indexOf(n) + 1]);
      // The host writes the visitor's address over whatever the visitor sent.
      const answer = await functions[host.turn++ % copies].fetch(new Request(site + (showsPath ? q.url : to), { method: q.method, headers: { ...q.headers, 'x-vercel-forwarded-for': host.ip }, ...(!['GET', 'HEAD'].includes(q.method) && { body }) }));
      return a.writeHead(answer.status, { ...extra, ...Object.fromEntries(answer.headers) }).end(await answer.text());
    }
    a.writeHead(404, extra).end();
  });
  await new Promise((r, x) => server.once('error', x).listen(port, '127.0.0.1', r));
  host.close = () => { server.close(); server.closeAllConnections(); };
  return host;
}
