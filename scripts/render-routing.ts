// Render the routing showcase (add-router-track R6, tasks.md 6.2).
//
//   npx tsx scripts/render-routing.ts          write site/public/routing/<task>/
//   npx tsx scripts/render-routing.ts --check  regenerate and fail on any drift
//
// For each router task in the router table, three copper views rendered with
// the reference kicad-cli:
//   start.svg   the fixture with its routing stripped (the task's start patch)
//   human.svg   the fixture as its designers routed it
//   routed.svg  the latest run's route, from its preserved sandbox: the routed
//               board copperhead keeps beside its transcript, which holds the
//               route even when copperhead refused to write it
//
// Renders come only from vetted fixtures (FIXTURES.md section 3), so the page
// republishes only what this repository may redistribute. Sandboxes are never
// committed, so `--check` regenerates the routed view only where the run's
// sandbox is present and says when it is not.

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildLeaderboard, type RouterRow } from './lib/leaderboard.ts';
import { patchedCopy } from './lib/startstate.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(REPO, 'site', 'public', 'routing');

/** The copper layers a board routes on: F.Cu, every inner signal layer, B.Cu. */
function copperLayers(board: string): string[] {
  const inner = [...board.matchAll(/\(\d+\s+"(In\d+\.Cu)"\s+signal/g)].map((m) => m[1]!);
  return ['F.Cu', ...inner, 'B.Cu'];
}

/** Render `board` (inside its project directory, so its rules and settings apply) to an SVG. */
function render(board: string, out: string): void {
  const layers = [...copperLayers(readFileSync(board, 'utf8')), 'F.Silkscreen', 'Edge.Cuts'].join(',');
  mkdirSync(path.dirname(out), { recursive: true });
  execFileSync(
    'kicad-cli',
    ['pcb', 'export', 'svg', '--layers', layers, '--mode-single', '--fit-page-to-board', '--exclude-drawing-sheet', '-o', out, board],
    { stdio: 'ignore' },
  );
  // kicad-cli stamps the output's file name and the time into <title>; the rest
  // of the SVG is byte-stable, so a fixed title makes the render reproducible
  const svg = readFileSync(out, 'utf8').replace(/<title>[^<]*<\/title>/, `<title>${path.basename(path.dirname(out))} ${path.basename(out, '.svg')}</title>`);
  writeFileSync(out, svg);
}

/** The route the run made: the routed board beside the newest transcript, else the end-state board. */
function routedBoardOf(sandbox: string, boardRel: string): string | null {
  if (!existsSync(sandbox)) return null;
  const runs = path.join(sandbox, '.copperhead', 'runs');
  const newest = existsSync(runs) ? readdirSync(runs).sort().at(-1) : undefined;
  const kept = newest === undefined ? undefined : path.join(runs, newest, 'routed.kicad_pcb');
  return kept !== undefined && existsSync(kept) ? kept : path.join(sandbox, boardRel);
}

interface Rendered {
  task: string;
  files: Record<string, string>;
  notes: string[];
}

function renderRow(row: RouterRow, into: string): Rendered {
  const task = JSON.parse(readFileSync(path.join(REPO, 'tasks', row.taskId, 'task.json'), 'utf8'));
  const fixtureDir = path.join(REPO, task.fixture.path);
  const boardRel: string = JSON.parse(readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8')).artifacts.board;
  const dir = path.join(into, row.taskId);
  const notes: string[] = [];
  const files: Record<string, string> = {};

  const work = mkdtempSync(path.join(tmpdir(), 'copperbench-render-'));
  try {
    // human: the fixture as vetted, rendered from a copy so nothing writes into fixtures/
    cpSync(path.join(fixtureDir, 'tree'), path.join(work, 'human'), { recursive: true });
    render(path.join(work, 'human', boardRel), (files['human'] = path.join(dir, 'human.svg')));

    // start: the fixture with the task's start patch applied
    const patched = patchedCopy(path.join(fixtureDir, 'tree'), path.join(REPO, 'tasks', row.taskId, task.setup.patch));
    try {
      render(path.join(patched, boardRel), (files['start'] = path.join(dir, 'start.svg')));
    } finally {
      rmSync(patched, { recursive: true, force: true });
    }

    // routed: from the run's preserved sandbox, inside a copy of its project
    const sandbox = path.resolve(REPO, row.sandboxPath);
    const routed = routedBoardOf(sandbox, boardRel);
    if (routed === null) {
      notes.push(`routed view not regenerated: the run's sandbox ${row.sandboxPath} is not on this machine`);
    } else {
      cpSync(path.join(sandbox), path.join(work, 'routed'), { recursive: true, filter: (s) => !s.includes(`${path.sep}.git`) });
      const target = path.join(work, 'routed', boardRel);
      if (routed !== path.join(sandbox, boardRel)) copyFileSync(routed, target);
      render(target, (files['routed'] = path.join(dir, 'routed.svg')));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { task: row.taskId, files, notes };
}

/** The latest run per task: the page shows one route per task, from the newest router version recorded. */
function latestPerTask(rows: RouterRow[]): RouterRow[] {
  const byTask = new Map<string, RouterRow>();
  for (const r of rows) {
    const seen = byTask.get(r.taskId);
    if (seen === undefined || r.relPath > seen.relPath) byTask.set(r.taskId, r);
  }
  return [...byTask.values()];
}

function main(argv: string[]): number {
  const rows = latestPerTask(buildLeaderboard(REPO, path.join(REPO, 'results')).router);
  if (rows.length === 0) {
    console.log('no router records; nothing to render');
    return 0;
  }
  if (!argv.includes('--check')) {
    for (const row of rows) {
      const r = renderRow(row, OUT);
      console.log(`${r.task}: ${Object.keys(r.files).join(', ')}${r.notes.length ? ` (${r.notes.join('; ')})` : ''}`);
    }
    return 0;
  }
  // --check: regenerate into a temporary tree and compare byte for byte
  const tmp = mkdtempSync(path.join(tmpdir(), 'copperbench-render-check-'));
  let drift = 0;
  try {
    for (const row of rows) {
      const r = renderRow(row, tmp);
      for (const note of r.notes) console.log(`note  ${r.task}: ${note}`);
      for (const [view, fresh] of Object.entries(r.files)) {
        const committed = path.join(OUT, row.taskId, `${view}.svg`);
        if (!existsSync(committed)) {
          console.error(`DRIFT ${path.relative(REPO, committed)} is missing`);
          drift += 1;
        } else if (!readFileSync(committed).equals(readFileSync(fresh))) {
          console.error(`DRIFT ${path.relative(REPO, committed)} differs from its regeneration`);
          drift += 1;
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(drift === 0 ? `routing renders match their regeneration (${rows.length} task(s))` : `${drift} render(s) drifted`);
  return drift === 0 ? 0 : 1;
}

process.exit(main(process.argv.slice(2)));
