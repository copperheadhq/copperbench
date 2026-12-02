#!/usr/bin/env node
// Serve the built site (site/dist) as Cloudflare does, for the UI checks.
//
// Dependency-free on purpose, like hash-fixture.mjs: it only maps a URL to a
// file. The build writes `format: 'file'` pages, so `/tasks` is `tasks.html`
// and `/` is `index.html`; an unknown path answers 404 with `404.html`, which
// is what the deployed site does. `astro preview` would also serve the build,
// but it re-launches itself in the background under an agent and then
// resolves `--root` twice, so the checks would depend on how they were run.
//
//   node scripts/serve-site.mjs [--port 4483] [--dir site/dist]

import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const port = Number(flag('port', '4483'));
const root = path.resolve(flag('dir', 'site/dist'));

if (!existsSync(path.join(root, 'index.html'))) {
  console.error(`serve-site: no build at ${root}; run \`npm run site\` first`);
  process.exit(1);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
};

const isFile = (p) => existsSync(p) && statSync(p).isFile();

/** The file a URL path names, or null. Never resolves outside the build. */
function resolve(urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath.split('?')[0] ?? '/');
  } catch {
    return null;
  }
  // `/tasks/` is `/tasks`, as Cloudflare serves it.
  const base = path.join(root, path.normalize(rel)).replace(/[\\/]+$/, '') || root;
  if (base !== root && !base.startsWith(root + path.sep)) return null;
  for (const candidate of [base, `${base}.html`, path.join(base, 'index.html')]) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

createServer((req, res) => {
  const file = resolve(req.url ?? '/');
  const notFound = path.join(root, '404.html');
  // A build without a 404 page still answers 404, plainly, rather than
  // throwing inside the handler and taking the server down.
  const body = file ?? (isFile(notFound) ? notFound : null);
  const type = body === null ? 'text/plain; charset=utf-8' : (TYPES[path.extname(body)] ?? 'application/octet-stream');
  res.writeHead(file === null ? 404 : 200, { 'content-type': type, 'cache-control': 'no-store' });
  if (req.method === 'HEAD') res.end();
  else res.end(body === null ? 'Not found\n' : readFileSync(body));
}).listen(port, '127.0.0.1', () => {
  console.log(`serve-site: ${root} at http://127.0.0.1:${port}/`);
});
