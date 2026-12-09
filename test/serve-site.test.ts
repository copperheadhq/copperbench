import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';

import { REPO } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'copperbench-preview-'));
let server: ChildProcess | undefined;
let baseUrl: URL;

beforeAll(async () => {
  mkdirSync(path.join(root, 'tasks'));
  writeFileSync(path.join(root, 'index.html'), '<h1>Home</h1>');
  writeFileSync(path.join(root, '404.html'), '<h1>Not found</h1>');
  writeFileSync(path.join(root, 'tasks.html'), '<link rel="stylesheet" href="./styles.css"><h1>Tasks</h1>');
  writeFileSync(path.join(root, 'tasks', 'do-rename-net.html'), '<h1>Rename net</h1>');
  writeFileSync(path.join(root, 'styles.css'), 'h1 { color: inherit; }');
  writeFileSync(path.join(root, 'paper.pdf'), '%PDF-1.7');
  const preview = spawn(process.execPath, [path.join(REPO, 'scripts', 'serve-site.mjs'), '--port', '0', '--dir', root]);
  server = preview;
  const [stdout] = await once(preview.stdout, 'data');
  const address = String(stdout).match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
  if (!address) throw new Error(`Missing preview address in ${stdout}`);
  baseUrl = new URL(address);
});

afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const closed = once(server, 'exit');
    server.kill();
    await closed;
  }
  rmSync(root, { recursive: true, force: true });
});

it('redirects task pages to the canonical route with their query intact', async () => {
  const page = await fetch(new URL('/tasks/?q=wire%20width&current=3', baseUrl), { redirect: 'manual' });
  expect(page.status).toBe(307);
  expect(page.headers.get('location')).toBe('/tasks?q=wire%20width&current=3');

  const nested = await fetch(new URL('/tasks/do-rename-net//', baseUrl), { method: 'HEAD', redirect: 'manual' });
  expect(nested.status).toBe(307);
  expect(nested.headers.get('location')).toBe('/tasks/do-rename-net');
  expect(await nested.text()).toBe('');

  const canonical = await fetch(new URL('/tasks/', baseUrl));
  expect(new URL(canonical.url).pathname).toBe('/tasks');
  expect(await canonical.text()).toContain('<h1>Tasks</h1>');
  const stylesheet = await fetch(new URL('./styles.css', canonical.url));
  expect(stylesheet.status).toBe(200);
  expect(stylesheet.headers.get('content-type')).toContain('text/css');
});

it('serves the root and direct assets and leaves unknown paths at 404', async () => {
  const home = await fetch(new URL('/?route=task', baseUrl), { redirect: 'manual' });
  expect(home.status).toBe(200);
  expect(await home.text()).toBe('<h1>Home</h1>');
  const paper = await fetch(new URL('/paper.pdf', baseUrl), { redirect: 'manual' });
  expect(paper.status).toBe(200);
  expect(await paper.text()).toBe('%PDF-1.7');

  for (const pathname of ['/missing-task/', '/styles.css/', '/paper.pdf/']) {
    const missing = await fetch(new URL(pathname, baseUrl), { redirect: 'manual' });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('location')).toBeNull();
  }
});

it('serves the 404 page when a rebuild temporarily removes the index', async () => {
  const index = path.join(root, 'index.html');
  const moved = path.join(root, 'index.previous.html');
  renameSync(index, moved);
  try {
    const unavailable = await fetch(baseUrl);
    expect(unavailable.status).toBe(404);
    expect(await unavailable.text()).toBe('<h1>Not found</h1>');
  } finally {
    renameSync(moved, index);
  }

  const rebuilt = await fetch(baseUrl);
  expect(rebuilt.status).toBe(200);
  expect(await rebuilt.text()).toBe('<h1>Home</h1>');
});
