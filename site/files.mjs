// The page's files and the headers that go with them, the same on this computer and on a host.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

export async function pageFiles(network) {
  const html = readFileSync(join(import.meta.dirname, 'index.html'), 'utf8'), style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const bundle = await build({ entryPoints: [join(import.meta.dirname, 'page.mjs')], bundle: true, format: 'esm', minify: true, write: false, platform: 'browser', target: 'es2022', logLevel: 'error' });
  const policy = ["default-src 'none'", "script-src 'self'", `style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`, `connect-src 'self' ${new URL(network.rpc).origin}`,
    "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'"].join('; ');
  return {
    files: { 'index.html': html, 'page.js': bundle.outputFiles[0].text, 'network.json': JSON.stringify(network) },
    headers: { 'content-security-policy': policy, 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin', 'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  };
}
