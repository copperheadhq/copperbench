// Renders the Open Graph image, site/public/og.png, before a build.
//
// Laid out as GitHub's repository card is: the owner and the repository name,
// the description under them, the mark on its dark tile at the right, a row of
// counts, and a colour bar along the bottom. The counts are read from the
// repository (tasks/, fixtures/, the assertions, the suite version), and the
// last one, in copper, is the top row of the home page's ranked table, so the
// card cannot drift from what the site lists. The script runs under tsx
// because that aggregation is TypeScript.
//
// X draws the page's title in a pill over the card's lower-left corner, so no
// text is set below SAFE_BOTTOM; only the copper bar runs under the pill.
//
// Text is set in the same Inter the page uses, decoded from the Fontsource
// woff2 files already in node_modules, so the image needs no system font and
// renders the same on Cloudflare's build image as here. The mark is read from
// public/mark.svg, the asset the page and the favicon share. The output is
// derived and gitignored, unlike the icons beside it, because it is cheap to
// regenerate and would otherwise drift from the counts it shows.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Resvg } from '@resvg/resvg-js';

import { buildLeaderboard } from '../scripts/lib/leaderboard.ts';
import { escape, fontAttrs, loadFaces, measure, wrap } from './og/type.mjs';

const SITE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SITE, '..');
const OUT = path.join(SITE, 'public', 'og.png');

const WIDTH = 1200;
const HEIGHT = 630;
const LEFT = 80;
const SAFE_BOTTOM = 540;
const DY = 15;
const OWNER_SIZE = 80;
const NAME_SIZE = 80;

// GitHub's card colours: slate text, a lighter grey for the description and labels.
const INK = '#2f363d';
const GREY = '#6e7681';
const COPPER = '#b87333';
// The leader's panel: copper at about a tenth on white, with a light copper edge.
const HIGHLIGHT = { fill: '#f8eee5', border: '#e6c6a8' };
// The ground of copperheadhq's GitHub avatar.
const TILE = '#15181c';

const OWNER = 'copperheadhq/';
const NAME = 'copperbench';
const DESCRIPTION = 'Benchmarking LLM agents on real hardware design.';

const inter = (weight) => path.join(ROOT, 'node_modules', '@fontsource', 'inter', 'files', `inter-latin-${weight}-normal.woff2`);
const fonts = loadFaces({
  regular: { family: 'Inter', weight: 400, file: inter(400) },
  bold: { family: 'Inter', weight: 700, file: inter(700) },
});

// Line icons on a 24-unit grid, stroked in the stat's colour.
const ICONS = {
  tasks: '<path d="M10 6h11M10 12h11M10 18h11"/><path d="M3 6l1.5 1.5L7 4.5M3 12l1.5 1.5L7 10.5M3 18l1.5 1.5L7 16.5"/>',
  fixtures: '<rect x="6" y="6" width="12" height="12" rx="1.5"/><path d="M9.5 2.5V6M14.5 2.5V6M9.5 18v3.5M14.5 18v3.5M2.5 9.5H6M2.5 14.5H6M18 9.5h3.5M18 14.5h3.5"/>',
  assertions: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16.2 9.5"/>',
  suite: '<path d="M3 4h8.5l9 9-7.5 7.5-9-9V4z"/><circle cx="7.5" cy="8" r="1.3"/>',
  leader: '<path d="M7.5 3.5h9v6a4.5 4.5 0 0 1-9 0v-6z"/><path d="M7.5 5.5H4.5a3 3 0 0 0 3.6 5.2M16.5 5.5h3a3 3 0 0 1-3.6 5.2"/><path d="M12 14v4M8 20.5h8"/>',
};

function counts() {
  const board = buildLeaderboard(ROOT, path.join(ROOT, 'results'));
  const dirsWith = (dir, file) => readdirSync(path.join(ROOT, dir)).filter((d) => existsSync(path.join(ROOT, dir, d, file)));
  const tasks = dirsWith('tasks', 'task.json');
  const assertions = tasks.reduce((sum, id) => {
    const parsed = JSON.parse(readFileSync(path.join(ROOT, 'tasks', id, 'assertions.json'), 'utf8'));
    return sum + (Array.isArray(parsed) ? parsed : parsed.assertions).length;
  }, 0);
  const plural = (n, word) => (n === 1 ? word : `${word}s`);
  return [
    { icon: 'tasks', value: String(tasks.length), label: plural(tasks.length, 'Task') },
    { icon: 'fixtures', value: String(dirsWith('fixtures', 'fixture.json').length), label: 'Boards' },
    { icon: 'assertions', value: String(assertions), label: 'Checks' },
    { icon: 'suite', value: board.suiteVersion, label: 'Suite version' },
    ...leader(board),
  ];
}

/**
 * The leading model: the top row of the all-task table the home page leads
 * with (aggregateOverall), skipped while it has no scoreable run. The shown
 * name drops the route prefix (claude-code:, openai:). With no comparable
 * agent run yet there is no leader, and the row ends at the suite version.
 */
function leader(board) {
  const top = board.overall.find((r) => r.strictPassRate !== null);
  if (!top) return [];
  return [{ icon: 'leader', value: top.model.replace(/^[a-z-]+:/, ''), label: 'Leader', colour: COPPER, highlight: true }];
}

// The fiducial mark, exactly as public/mark.svg draws it: the file's own
// elements inside its 22.75-unit box, placed and scaled here.
function mark(x, y, size) {
  const svg = readFileSync(path.join(SITE, 'public', 'mark.svg'), 'utf8');
  const inner = svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  return `<g transform="translate(${x} ${y}) scale(${size / 22.75}) translate(-4.625 -4.625)">${inner}</g>`;
}

function page(f) {
  const parts = [`<rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff"/>`];

  // Sizes and baselines follow GitHub's 1200x600 card, moved down by half
  // the extra 30 px this card has.
  parts.push(`<text x="${LEFT}" y="${155 + DY}" ${fontAttrs(f.regular, OWNER_SIZE, INK)}>${escape(OWNER)}</text>`);
  parts.push(`<text x="${LEFT}" y="${251 + DY}" ${fontAttrs(f.bold, NAME_SIZE, INK)}>${escape(NAME)}</text>`);

  // The mark on its dark tile, where GitHub puts the owner's avatar.
  const tile = { x: 920, y: 80 + DY, size: 200 };
  parts.push(`<rect x="${tile.x}" y="${tile.y}" width="${tile.size}" height="${tile.size}" rx="24" fill="${TILE}"/>`);
  parts.push(mark(tile.x + 22, tile.y + 22, tile.size - 44));

  // The description, at most three lines in the column left of the tile.
  const lines = wrap(f.regular, 30, DESCRIPTION, 780);
  if (lines.length > 3) throw new Error(`og: the description takes ${lines.length} lines; the card has room for three`);
  lines.forEach((line, i) => {
    parts.push(`<text x="${LEFT}" y="${340 + DY + 48 * i}" ${fontAttrs(f.regular, 30, GREY)}>${escape(line)}</text>`);
  });

  // The counts: icon and value on one line, the label under the value. The
  // gap between columns is GitHub's 48 px when the row fits, and narrows to
  // end the row at the tile's right edge when it does not.
  const rowY = 485 + DY;
  // A highlighted stat sits on a tinted panel, which pads its column.
  const PAD = 18;
  const stats = counts().map((c) => ({
    ...c,
    pad: c.highlight ? PAD : 0,
    width: 48 + Math.max(measure(c.colour ? f.bold : f.regular, 32, c.value), measure(f.regular, 24, c.label)) + (c.highlight ? 2 * PAD : 0),
  }));
  const content = stats.reduce((sum, c) => sum + c.width, 0);
  const gap = Math.min(48, (tile.x + tile.size - LEFT - content) / (stats.length - 1));
  if (gap < 24) throw new Error(`og: the counts need ${Math.round(content)} px; the row has ${tile.x + tile.size - LEFT}`);
  let x = LEFT;
  for (const c of stats) {
    if (c.highlight) {
      parts.push(`<rect x="${x}" y="${rowY - 27 - PAD}" width="${c.width}" height="${65 + 2 * PAD}" rx="14" fill="${HIGHLIGHT.fill}" stroke="${HIGHLIGHT.border}" stroke-width="1.5"/>`);
    }
    const iconX = x + c.pad;
    const valueX = iconX + 48;
    parts.push(`<g transform="translate(${iconX} ${rowY - 27}) scale(${32 / 24})" fill="none" stroke="${c.colour ?? GREY}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[c.icon]}</g>`);
    parts.push(`<text x="${valueX}" y="${rowY}" ${fontAttrs(c.colour ? f.bold : f.regular, 32, c.colour ?? INK)}>${escape(c.value)}</text>`);
    parts.push(`<text x="${valueX}" y="${rowY + 38}" ${fontAttrs(f.regular, 24, c.colour ?? GREY)}>${escape(c.label)}</text>`);
    x += c.width + gap;
  }
  const bottom = rowY + 38;
  if (bottom > SAFE_BOTTOM) throw new Error(`og: text ends at y=${bottom}, below the ${SAFE_BOTTOM} px line X covers`);

  // The bar along the bottom edge, where GitHub draws the language bar.
  parts.push(`<rect y="${HEIGHT - 24}" width="${WIDTH}" height="24" fill="${COPPER}"/>`);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">\n${parts.join('\n')}\n</svg>`;
}

try {
  await fonts.decode();
  const svg = page(fonts.faces);
  const png = new Resvg(svg, { font: { loadSystemFonts: false, fontFiles: fonts.files, defaultFontFamily: 'Inter' } })
    .render()
    .asPng();
  writeFileSync(OUT, png);
  console.log(`og: ${path.relative(process.cwd(), OUT)} ${WIDTH}x${HEIGHT}, ${png.length} bytes`);
} finally {
  fonts.dispose();
}
