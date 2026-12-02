/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// The callbacks passed to page.evaluate run in the browser, hence the DOM types.
// UI checks over the built site, at every screen size in playwright.config.ts.
//
// Two layers. Every page is loaded and held to what any page owes a reader:
// it answers, it logs no error, every asset it asks for exists, nothing pushes
// the page sideways, and no element sticks out of the window except inside a
// box built to scroll. The home page then gets the leaderboard's own
// promises: the table never scrolls sideways, each tier tab shows one table
// and its chart, chart labels collide with nothing and stay in the plot, and
// the chart card keeps one height whatever it measures.
//
// By default the pages are every top-level page plus the first page of each
// kind under tasks/, fixtures/ and results/: the templates, not their 300-odd
// instances. UI_ALL_PAGES=1 checks every page the build wrote.

import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

// The UI build (npm run test:ui), kept apart from the production one in site/dist.
const DIST = path.resolve('site/dist-ui');

function htmlFiles(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return htmlFiles(full);
      return name.endsWith('.html') ? [path.relative(DIST, full).split(path.sep).join('/')] : [];
    });
}

/** Site paths for the built pages: `tasks/x.html` is `/tasks/x`, `index.html` is `/`. */
function pages(): string[] {
  const all = htmlFiles(DIST)
    .filter((f) => !f.startsWith('__'))
    .map((f) => `/${f.replace(/\.html$/, '').replace(/(^|\/)index$/, '')}`);
  if (process.env.UI_ALL_PAGES) return all;
  const seen = new Set<string>();
  return all.filter((p) => {
    const parts = p.split('/').filter(Boolean);
    if (parts.length <= 1) return true;
    const kind = parts[0] as string;
    if (seen.has(kind)) return false;
    seen.add(kind);
    return true;
  });
}

/** Errors the page logged, threw, or hit fetching its own assets. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource: the server responded with a status of 404/.test(m.text())) {
      problems.push(`console: ${m.text()}`);
    }
  });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('requestfailed', (r) => {
    if (new URL(r.url()).hostname === '127.0.0.1') problems.push(`request failed: ${r.url()}`);
  });
  page.on('response', (r) => {
    const url = new URL(r.url());
    if (url.hostname === '127.0.0.1' && r.status() >= 400 && r.request().resourceType() !== 'document') {
      problems.push(`asset ${r.status()}: ${url.pathname}`);
    }
  });
  return problems;
}

/**
 * Visible elements that reach past the right edge of the window without a
 * scrolling ancestor to hold them, and the page's own horizontal overflow.
 */
async function overflow(page: Page): Promise<{ page: number; window: number; offenders: string[] }> {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const scrolls = (el: Element) => {
      const s = getComputedStyle(el);
      return /(auto|scroll|hidden|clip)/.test(s.overflowX);
    };
    const describe = (el: Element) => {
      const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
      return `${el.tagName.toLowerCase()}${cls} (${Math.round(el.getBoundingClientRect().right)}px)`;
    };
    const offenders: string[] = [];
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.right <= width + 1) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.position === 'fixed') continue;
      let held = false;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        if (scrolls(a)) {
          held = true;
          break;
        }
      }
      if (!held) offenders.push(describe(el));
    }
    return { page: document.documentElement.scrollWidth, window: width, offenders: offenders.slice(0, 10) };
  });
}

/** A path no page has: the server must answer 404 with the site's 404 page, as the deployed site does. */
const MISSING = '/no-such-page';

test.describe('every page', () => {
  for (const url of [...pages(), MISSING]) {
    test(`${url} renders cleanly`, async ({ page }) => {
      const problems = watch(page);
      const res = await page.goto(url, { waitUntil: 'load' });
      expect(res?.status(), 'status').toBe(url === MISSING ? 404 : 200);
      await page.evaluate(() => document.fonts.ready);

      await expect(page.locator('h1').first(), 'a page heading').toBeVisible();

      const o = await overflow(page);
      expect(o.page, `page scrolls sideways (${o.page}px in a ${o.window}px window)`).toBeLessThanOrEqual(o.window + 1);
      expect(o.offenders, 'elements past the right edge with no scrolling box around them').toEqual([]);

      // The sidebar headings sit close to their links (a page-level .section
      // margin once leaked into them and opened a 44 px gap).
      const gaps = await page.evaluate(() =>
        [...document.querySelectorAll('.sidebar-nav li.section')]
          .filter((h) => (h as HTMLElement).offsetParent !== null)
          .map((h) => {
            const next = h.nextElementSibling;
            return next ? next.getBoundingClientRect().top - h.getBoundingClientRect().bottom : 0;
          }),
      );
      for (const gap of gaps) expect(gap, 'gap under a sidebar heading').toBeLessThan(12);

      expect(problems, 'errors and broken assets').toEqual([]);
    });
  }
});

test.describe('the leaderboard', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready);
  });

  test('the table never scrolls sideways and names stay on one line', async ({ page }, info) => {
    const cards = page.locator('#leaderboard > .panel:not([hidden]) .table-card');
    await expect(cards).toHaveCount(1);
    const fit = await cards.evaluate((c) => ({ scroll: c.scrollWidth, client: c.clientWidth }));
    expect(fit.scroll, 'table wider than its card').toBeLessThanOrEqual(fit.client + 1);

    // On a phone the table is a stack of cards and a name may wrap there.
    if ((info.project.use.viewport?.width ?? 0) > 640) {
      const tall = await page
        .locator('#leaderboard > .panel:not([hidden]) .table.board .model')
        .evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height > 30).map((e) => e.textContent));
      expect(tall, 'model names that wrap').toEqual([]);
    }
  });

  test('each tier tab shows exactly its table and its chart', async ({ page }) => {
    const tabs = page.locator('#leaderboard > .tabs > [role="tab"]');
    const count = await tabs.count();
    expect(count).toBeGreaterThan(1);
    for (let i = 0; i < count; i++) {
      const tab = tabs.nth(i);
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      const panelId = await tab.getAttribute('aria-controls');
      await expect(page.locator('#leaderboard > [role="tabpanel"]:not([hidden])')).toHaveCount(1);
      await expect(page.locator(`#${panelId}`)).toBeVisible();
      const charts = page.locator('#leaderboard > .board-chart:not([hidden])');
      await expect(charts).toHaveCount(1);
      await expect(charts).toHaveAttribute('data-for', panelId ?? '');
    }
  });

  test('chart labels collide with nothing, stay in the plot, and the card keeps its height', async ({ page }) => {
    const chart = page.locator('#leaderboard > .board-chart:not([hidden]) [data-chart]');
    await chart.scrollIntoViewIfNeeded();
    const buttons = chart.locator('.chart-switch [role="tab"]');
    const views = Math.max(1, await buttons.count());
    const heights = new Set<number>();

    for (let v = 0; v < views; v++) {
      if ((await buttons.count()) > 0) {
        await buttons.nth(v).click();
        await expect(buttons.nth(v)).toHaveAttribute('aria-selected', 'true');
      }
      const view = chart.locator('.chart-view:not([hidden])');
      await expect(view).toHaveCount(1);
      heights.add(Math.round((await chart.boundingBox())?.height ?? 0));

      const report = await view.evaluate((root) => {
        const area = root.querySelector('.cost-area')!.getBoundingClientRect();
        // Only the label set the plot's width shows; each label names its point by index.
        const labels = [...root.querySelectorAll<HTMLElement>('.point-label')]
          .filter((l) => getComputedStyle(l).display !== 'none')
          .map((l) => ({ name: l.textContent ?? '', i: Number(l.dataset.i), r: l.getBoundingClientRect() }));
        const points = [...root.querySelectorAll<HTMLElement>('.point')].map((p) => ({ i: Number(p.dataset.i), r: p.getBoundingClientRect() }));
        const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        const problems: string[] = [];
        labels.forEach((a, k) => {
          if (a.r.top < area.top - 1 || a.r.bottom > area.bottom + 1) problems.push(`${a.name} leaves the plot vertically`);
          if (a.r.right > area.right + 24 || a.r.left < area.left - 40) problems.push(`${a.name} leaves the plot sideways`);
          labels.slice(k + 1).forEach((b) => overlap(a.r, b.r) && problems.push(`${a.name} overlaps ${b.name}`));
          points.forEach((p) => p.i !== a.i && overlap(a.r, p.r) && problems.push(`${a.name} covers another point`));
          // A name nearer another point than its own reads as naming that one.
          const gap = (r: DOMRect, p: DOMRect) => {
            const cx = (p.left + p.right) / 2;
            const cy = (p.top + p.bottom) / 2;
            return Math.hypot(Math.max(r.left - cx, 0, cx - r.right), Math.max(r.top - cy, 0, cy - r.bottom));
          };
          const own = points.find((p) => p.i === a.i);
          const rival = points.filter((p) => p.i !== a.i).sort((x, y) => gap(a.r, x.r) - gap(a.r, y.r))[0];
          if (own && rival && gap(a.r, rival.r) < gap(a.r, own.r) - 1) problems.push(`${a.name} sits nearer another point than its own`);
        });
        // A narrow plot numbers its dots and names them in a key; a wider one
        // names every point beside it. The chart may leave a name off when a
        // cluster leaves it no clear spot, and this fails on purpose then: a
        // dot with no name on a desktop chart is a regression to look at,
        // not a pass.
        const key = root.querySelector<HTMLElement>('.chart-key');
        if (key && getComputedStyle(key).display !== 'none') {
          if (labels.length > 0) problems.push('a narrow plot shows both labels and a key');
          const keyed = new Set([...key.querySelectorAll<HTMLElement>('li')].map((li) => Number(li.dataset.i)));
          for (const p of points) if (!keyed.has(p.i)) problems.push(`point ${p.i} is missing from the key`);
          for (const p of root.querySelectorAll<HTMLElement>('.point .n')) {
            if (getComputedStyle(p).display === 'none') problems.push('a dot on a narrow plot shows no rank');
          }
        } else {
          for (const p of points) {
            if (!labels.some((l) => l.i === p.i)) problems.push(`point ${p.i} has no label`);
          }
        }
        const top = points.length === 0 ? Infinity : Math.min(...points.map((p) => p.r.top));
        if (top < area.top) problems.push('a point is above the plot');
        return problems;
      });
      expect(report, `chart view ${v + 1}`).toEqual([]);
    }
    expect([...heights], 'chart card height across views').toHaveLength(1);
  });
});
