import { describe, expect, it } from 'vitest';
import { PAPER_CACHE_SECONDS, servePaper, type Env } from '../site/paper-route.ts';
import worker from '../site/worker.ts';

const SOURCE = 'https://raw.githubusercontent.com/copperheadhq/copperbench/paper-pdf/copperbench.pdf';
const env = (assets: (r: Request) => Promise<Response> = async () => new Response('asset')): Env => ({
  ASSETS: { fetch: assets },
  PAPER_PDF_SOURCE: SOURCE,
});
const pdf = () => new Response('%PDF-1.5 ...', { headers: { 'content-type': 'application/octet-stream', 'content-length': '12', etag: '"abc"' } });

describe('site/worker.ts: the paper at /paper.pdf', () => {
  it('serves the built PDF inline, as a PDF, with the upstream length and etag', async () => {
    const seen: string[] = [];
    const res = await servePaper(new Request('https://copperbench.org/paper.pdf'), env(), async (url) => {
      seen.push(url);
      return pdf();
    });
    expect(seen).toEqual([SOURCE]);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe('inline; filename="copperbench.pdf"');
    expect(res.headers.get('cache-control')).toBe(`public, max-age=${PAPER_CACHE_SECONDS}`);
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(await res.text()).toBe('%PDF-1.5 ...');
  });

  it('answers HEAD with the headers and no body', async () => {
    const res = await servePaper(new Request('https://copperbench.org/paper.pdf', { method: 'HEAD' }), env(), async () => pdf());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(await res.text()).toBe('');
  });

  it('says the paper is unavailable when its build is, and caches nothing', async () => {
    const res = await servePaper(new Request('https://copperbench.org/paper.pdf'), env(), async () => new Response('nope', { status: 404 }));
    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toMatch(/answered 404/);
  });

  it('refuses methods other than GET and HEAD', async () => {
    const res = await servePaper(new Request('https://copperbench.org/paper.pdf', { method: 'POST' }), env(), async () => pdf());
    expect(res.status).toBe(405);
  });

  it('hands every other path to the static assets', async () => {
    const asked: string[] = [];
    const res = await worker.fetch(new Request('https://copperbench.org/rolling'), env(async (r) => {
      asked.push(new URL(r.url).pathname);
      return new Response('asset');
    }));
    expect(asked).toEqual(['/rolling']);
    expect(await res.text()).toBe('asset');
  });
});
