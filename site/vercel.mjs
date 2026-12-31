// The entry for Vercel. build.mjs makes one file of it and puts the network in, so that the page and the service cannot name different ones.
// Everything that only Vercel has is in this file: the visitor's address in a header, and the settings as environment variables.
import { walletFrom } from '../src/net.mjs';
import { createService, LIMITS } from './service.mjs';
import { createPush } from './push.mjs';
import { redisStore } from './stores.mjs';

/* global __NETWORK__ */
const network = __NETWORK__;

export async function start(env = process.env, more = {}) {
  const wallet = await walletFrom(Uint8Array.from(JSON.parse(env.FEE_WALLET ?? '[]')));
  if (wallet.address !== network.feeWallet) throw new Error('FEE_WALLET is not the wallet that this site was built for');
  // Vercel's own way to add Upstash uses the first names, and Upstash's own page the second ones.
  const store = more.store ?? redisStore({ url: env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL, token: env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN });
  // Notifications are an extra. A wrong key for them must not take the owner's stop away, so it only turns them off.
  let push = null;
  if (network.pushKey) try {
    push = createPush({ privateKey: env.PUSH_KEY, site: network.site });
    if (push.publicKey !== network.pushKey) throw new Error('PUSH_KEY is not the key that this site was built for');
  } catch (error) { push = null; console.error('No notifications:', error.message); }
  return createService({ network, push, rpc: env.SOLANA_RPC || network.rpc, wallet, store, limits: LIMITS, site: network.site, landSeconds: 45, ...more });
}
let service;
export default {
  async fetch(request) {
    try {
      service ??= start();
      // The path that was asked for, also if the host shows the function's own address. See `rewrites` in build.mjs.
      const { pathname, searchParams } = new URL(request.url), path = pathname === '/api/site' ? searchParams.get('to') ?? '' : pathname;
      return await (await service)(request, request.headers.get('x-vercel-forwarded-for') ?? '', path);
    } catch (error) {
      service = undefined;
      // For the person who runs the site. No request data and no setting is in it.
      console.error('The service did not start:', error instanceof SyntaxError ? 'FEE_WALLET cannot be read' : error.message);
      return new Response(JSON.stringify({ error: 'The website is not set up correctly', siteDown: true }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
  },
};
