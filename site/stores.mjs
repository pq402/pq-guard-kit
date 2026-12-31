// What the page's services have to remember between two requests. Five operations, so that any store with an expiry can stand behind them:
//   putNew(key, value, seconds)  keeps a text if the key is free. True if it was free
//   put(key, value, seconds)     keeps a text, also in place of another one
//   get(key)                     the text, or null
//   drop(key)                    forgets it
//   add(key, seconds)            counts one up and returns the new count. The count ends `seconds` after its first one
// Everything has an end. Nothing here is ever a key, a secret of a link or an IP address.

/** In this process alone: for the page on your own computer, for the tests, and as the second line of the hosted page. */
export function memoryStore({ max = 10_000, now = Date.now } = {}) {
  const kept = new Map(), live = (key) => { const x = kept.get(key); return x && x.end > now() ? x : null; };
  const set = (key, value, seconds) => {
    if (!kept.has(key) && kept.size >= max) { for (const [k, x] of kept) if (x.end <= now()) kept.delete(k); if (kept.size >= max) throw new Error('The store is full'); }
    kept.set(key, { value, end: now() + seconds * 1000 });
  };
  return {
    async putNew(key, value, seconds) { if (live(key)) return false; set(key, value, seconds); return true; },
    async put(key, value, seconds) { set(key, value, seconds); },
    async drop(key) { kept.delete(key); },
    async get(key) { return live(key)?.value ?? null; },
    async add(key, seconds) { const x = live(key); if (x) return ++x.value; set(key, 1, seconds); return 1; },
  };
}

/** Redis over HTTPS, as Upstash and others offer it. The store itself deletes what is over. No library is needed. */
export function redisStore({ url, token, prefix = 'guard1/' }) {
  if (!/^https:\/\//.test(url ?? '') || !token) throw new Error('The store has no address or no token');
  const ask = async (path, body) => {
    const response = await fetch(url.replace(/\/$/, '') + path, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
    const answer = await response.json(), bad = (Array.isArray(answer) ? answer : [answer]).find((x) => x.error !== undefined);
    if (!response.ok || bad) throw new Error('The store refused');
    return answer;
  };
  return {
    putNew: async (key, value, seconds) => (await ask('', ['SET', prefix + key, value, 'EX', seconds, 'NX'])).result === 'OK',
    put: async (key, value, seconds) => { await ask('', ['SET', prefix + key, value, 'EX', seconds]); },
    drop: async (key) => { await ask('', ['DEL', prefix + key]); },
    get: async (key) => (await ask('', ['GET', prefix + key])).result ?? null,
    // The key is made together with its end, in one step. A count that lost its end would refuse for ever.
    add: async (key, seconds) => Number((await ask('/multi-exec', [['SET', prefix + key, 0, 'EX', seconds, 'NX'], ['INCR', prefix + key]]))[1].result),
  };
}
