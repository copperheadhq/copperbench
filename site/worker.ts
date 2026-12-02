// The Worker in front of the website's static assets (wrangler.jsonc).
//
// Every path is a static file from site/dist, served by Cloudflare's asset
// router without running this script, except /paper.pdf
// (assets.run_worker_first), which this Worker answers.
//
// The paper cannot be one of those files: paper/main.pdf is derived and
// gitignored, and the site's build machine has no LaTeX. So
// .github/workflows/paper.yml builds it on main and force-pushes it, as
// copperbench.pdf, to the orphan branch `paper-pdf` (PAPER_PDF_SOURCE). This
// Worker fetches that build and serves it from copperbench.org as an inline
// PDF: a reader gets the paper in the browser's viewer rather than GitHub's
// file page, and gets a new build within about ten minutes of it being pushed
// (GitHub's raw cache and this one, PAPER_CACHE_SECONDS each), with no site
// redeploy.

import { PAPER_PATH, servePaper, type Env } from './paper-route.ts';

// Only the default export: the runtime reads every named export of this module
// as an entry point.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === PAPER_PATH) return servePaper(request, env);
    return env.ASSETS.fetch(request);
  },
};
