// The page's files and the headers that go with them, the same on this computer and on a host.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

// What an iPhone needs to put the page on the Home Screen as an app, which is the only way to get a notification there.
const APP = { name: 'Agent vault', short_name: 'Agent vault', id: '/', start_url: '/', scope: '/', display: 'standalone', background_color: '#fdf6ee', theme_color: '#fdf6ee' };

/** Without `network.pushKey` the page has no notifications, and its files and its policy have nothing about them but one sentence. */
export async function pageFiles(network) {
  const read = (name) => readFileSync(join(import.meta.dirname, name), 'utf8'), push = Boolean(network.pushKey);
  const html = push ? read('index.html').replace('</title>', '</title>\n<link rel="manifest" href="/manifest.json">\n<meta name="apple-mobile-web-app-title" content="Agent vault">') : read('index.html'), style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const bundle = await build({ entryPoints: [join(import.meta.dirname, 'page.mjs')], bundle: true, format: 'esm', minify: true, write: false, platform: 'browser', target: 'es2022', logLevel: 'error' });
  const policy = ["default-src 'none'", "script-src 'self'", `style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`, `connect-src 'self' ${new URL(network.rpc).origin}`,
    "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'", ...(push ? ['trusted-types guard-worker', "worker-src 'self'", "manifest-src 'self'"] : ["trusted-types 'none'"])].join('; ');
  return {
    files: { 'index.html': html, 'page.js': bundle.outputFiles[0].text, 'network.json': JSON.stringify(network), ...(push && { 'push-worker.js': read('push-worker.js'), 'manifest.json': JSON.stringify(APP) }) },
    headers: { 'content-security-policy': policy, 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin', 'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  };
}
