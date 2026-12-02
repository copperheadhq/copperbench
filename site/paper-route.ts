// The paper route of site/worker.ts, kept out of the Worker's entry module:
// the Workers runtime treats every named export of that module as an entry
// point, so the helpers and constants live here.

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Raw address of the built PDF on the `paper-pdf` branch (wrangler.jsonc vars). */
  PAPER_PDF_SOURCE: string;
}

export const PAPER_PATH = '/paper.pdf';

/**
 * How long the edge and the browser keep a fetched build. GitHub's raw
 * endpoint caches for as long again, so a new build is live within about
 * twice this.
 */
export const PAPER_CACHE_SECONDS = 300;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The paper as an inline PDF, or a 502 that says why it is missing. */
export async function servePaper(request: Request, env: Env, fetcher: Fetch = fetch): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed\n', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  // `cf` is Cloudflare's per-request cache control; other runtimes ignore it.
  // Only a good build is cached: an error from GitHub is retried next request.
  const upstream = await fetcher(env.PAPER_PDF_SOURCE, {
    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': PAPER_CACHE_SECONDS, '300-599': 0 } },
  } as RequestInit);
  if (!upstream.ok) {
    return new Response(`The paper is not available right now (its build answered ${upstream.status}).\n`, {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  // GitHub serves the file as application/octet-stream with nosniff, which a
  // browser downloads; as application/pdf, inline, it opens in the viewer.
  const headers = new Headers({
    'content-type': 'application/pdf',
    'content-disposition': 'inline; filename="copperbench.pdf"',
    'cache-control': `public, max-age=${PAPER_CACHE_SECONDS}`,
    'x-content-type-options': 'nosniff',
  });
  // No content-length: the runtime may have decoded a compressed upstream
  // body, so the upstream length can be wrong; it sets its own.
  for (const h of ['etag', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  if (request.method === 'HEAD') {
    await upstream.body?.cancel();
    return new Response(null, { status: 200, headers });
  }
  return new Response(upstream.body, { status: 200, headers });
}
