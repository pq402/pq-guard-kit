// A headless Chromium, 375 px wide, for tests that use the owner's page as a person does. `null` if there is none on this computer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sleep } from '../src/net.mjs';

export function chromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  for (const d of existsSync(base) ? readdirSync(base).filter((x) => x.startsWith('chromium_headless_shell')).sort().reverse() : [])
    for (const s of readdirSync(join(base, d))) for (const name of ['chrome-headless-shell', 'headless_shell']) if (existsSync(join(base, d, s, name))) return join(base, d, s, name);
  return null;
}
export async function openBrowser(profile) {
  const browser = spawn(chromium(), ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise((done) => { let out = ''; browser.stderr.on('data', (d) => { out += d; const m = /ws:\/\/(\S+?)\/devtools/.exec(out); if (m) done(m[1]); }); });
  const [tab] = (await (await fetch(`http://${address}/json/list`)).json()).filter((t) => t.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(); let id = 0;
  await new Promise((d) => { ws.onopen = d; });
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { waiting.get(m.id)(m.result); waiting.delete(m.id); } };
  const call = (method, params = {}) => new Promise((done) => { waiting.set(++id, done); ws.send(JSON.stringify({ id, method, params })); });
  for (const d of ['Runtime', 'Page']) await call(`${d}.enable`);
  await call('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  const run = async (expression) => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
  const until = async (expression, seconds = 40) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) if (await run(expression)) return; assert.fail(`${expression} | ${await run('document.body.innerText')}`); };
  const up = (x) => `Boolean(document.getElementById('${x}')?.offsetParent) && !document.getElementById('${x}').disabled`;
  return {
    run, until, up,
    go: async (url) => { await call('Page.navigate', { url: 'about:blank' }); await call('Page.navigate', { url }); },
    text: (x) => run(`document.getElementById('${x}').textContent`),
    press: async (x) => { await until(up(x)); await run(`document.getElementById('${x}').click()`); },
    picture: async () => Buffer.from((await call('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64'),
    close: () => new Promise((done) => { browser.once('exit', done); browser.kill('SIGKILL'); }),
  };
}
