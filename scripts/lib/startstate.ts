// Starting states defined by a task's start patch (STANDARD.md section 3.1).
//
// Two checks run before any run may use a patch: it applies cleanly to its
// pinned fixture, and the patched tree does not carry the answer (design L3).
// A layout task whose starting state still says where its unplaced parts were,
// or how its unrouted nets ran, measures reading rather than layout.

import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { readBoard } from './board.ts';
import type { Point } from './ipcd356.ts';
import { git } from './git.ts';
import { applyStartPatch } from './sandbox.ts';

/**
 * Copy a fixture tree to a scratch directory and apply a start patch to it.
 * The caller removes the directory. Throws when the patch does not apply.
 */
export function patchedCopy(treeDir: string, patchFile: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-start-'));
  try {
    cpSync(treeDir, dir, { recursive: true });
    git(dir, ['init', '-q']);
    applyStartPatch(dir, patchFile);
    rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    return dir;
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export interface Leak {
  /** Path relative to the starting state. */
  file: string;
  /** What the matched text gives away. */
  what: string;
}

/** A number as the record may write it: 128 also as 128.0, 131.4 also as 131.40. */
function numberPattern(v: number): string {
  const s = String(Number(v.toFixed(6)));
  const [int, frac] = s.split('.');
  const neg = int!.startsWith('-') ? '-' : '';
  const digits = neg ? int!.slice(1) : int!;
  return frac === undefined ? `${neg}${digits}(?:\\.0+)?` : `${neg}${digits}\\.${frac}0*`;
}

function pairPattern([x, y]: Point): RegExp {
  return new RegExp(`(?<![\\d.])${numberPattern(x)}[\\s,]+${numberPattern(y)}(?![\\d])`);
}

function textFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && statSync(full).size < 64 * 1024 * 1024) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/**
 * Coordinates the patch removed, searched for anywhere in the starting state:
 * the original origin of every footprint the patch moved, and both ends of
 * every track it removed.
 */
export function findLeaks(fixtureBoardText: string, patchedDir: string, boardRel: string): Leak[] {
  const before = readBoard(fixtureBoardText);
  const after = readBoard(readFileSync(path.join(patchedDir, boardRel), 'utf8'));

  const clues: Array<{ at: Point; what: string }> = [];
  for (const [ref, f] of before.footprints) {
    const g = after.footprints.get(ref);
    if (g && (g.x !== f.x || g.y !== f.y)) clues.push({ at: [f.x, f.y], what: `${ref}'s original position (${f.x}, ${f.y})` });
  }
  const kept = new Set(after.tracks.map((t) => JSON.stringify([t.net, t.layer, t.path])));
  // A removed track that ended on a part which stays put (a connector pin, a
  // test point) points at something the starting state shows anyway.
  const seen = new Set<string>(
    [...after.footprints.values()]
      .filter((g) => {
        const f = before.footprints.get(g.ref);
        return f !== undefined && f.x === g.x && f.y === g.y;
      })
      .map((g) => `${g.x},${g.y}`),
  );
  for (const t of before.tracks) {
    if (kept.has(JSON.stringify([t.net, t.layer, t.path]))) continue;
    for (const p of [t.path[0]!, t.path[t.path.length - 1]!]) {
      const key = `${p[0]},${p[1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      clues.push({ at: p, what: `an end of a removed ${t.net} track (${p[0]}, ${p[1]})` });
    }
  }

  const leaks: Leak[] = [];
  const files = textFiles(patchedDir).map((f) => ({ rel: path.relative(patchedDir, f), text: readFileSync(f, 'utf8') }));
  for (const c of clues) {
    const re = pairPattern(c.at);
    for (const f of files) if (re.test(f.text)) leaks.push({ file: f.rel, what: c.what });
  }
  return leaks;
}
