// Write a layout task's start patch, and record its starting-state baseline
// (STANDARD.md section 3.1, design L2 to L5).
//
//   npx tsx scripts/make-start-patch.ts do-tps5430-place-power-stage
//
// The output is DATA: the patch is committed beside the task and reviewed like
// any task file, and grading never runs this script. Re-running it on the same
// fixture produces the same patch byte for byte.
//
// What a patch removes is what would otherwise give the answer away (L3):
//   - footprints to place are moved to a staging row below the board, at 0°;
//   - tracks, free vias and teardrops of the nets to unroute, and GND tracks
//     that end on a staged pad;
//   - GND stitching vias in the region the removed copper occupied;
//   - every zone fill, whose cutouts mark old pad and track positions;
//   - lines of docs/ that place a staged part or route an unrouted net: a
//     coordinate, an axis position or a copper area, on a line that names one
//     of them or a loop. Lines that only locate what stays (the outline, the
//     mounting holes, the connectors) are kept: the board shows those anyway.
//
// The board is edited by splicing whole blocks out of its text, and footprints
// are moved with copperhead's own `moveFootprint`, so every byte the patch does
// not mean to change is kept.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { moveFootprint } from 'copperhead/dist/kicad/populate.js';
import { child, children, parseSexp, type SexpNode } from 'copperhead/dist/kicad/sexp.js';

import { git, gitCapture } from './lib/git.ts';
import { readBoard } from './lib/board.ts';
import { parseIpcD356, withBoardNets, type Pad } from './lib/ipcd356.ts';
import { findLeaks } from './lib/startstate.ts';
import { runDrc, type VerificationReport } from './lib/verification.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface StartSpec {
  fixture: string;
  /** Footprints moved to the staging row, with their nets unrouted. */
  stage: string[];
  /** Nets whose copper is removed outright (tracks, vias, teardrops). */
  unroute: string[];
  /**
   * GND stitching vias are removed within this distance of the staged pads'
   * original positions, or of the removed tracks.
   */
  viaClearance: number;
  /**
   * Router tasks (add-router-track, R2): strip everything a human routed,
   * board-wide. Every track, arc and via, every teardrop, every copper shape
   * on a net, and every zone fill; footprints, pour outlines, rule areas and
   * no-net copper shapes stay.
   */
  stripRouting?: boolean;
}

const POWER_STAGE = ['U1', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'D3', 'L1', 'R2', 'R3'];

const routerTask = (fixture: string): StartSpec => ({ fixture, stage: [], unroute: [], viaClearance: 0, stripRouting: true });

const SPECS: Record<string, StartSpec> = {
  'route-microphone-board': routerTask('antmicro-microphone-board'),
  'route-tps5430-buck': routerTask('copperheadhq-tps5430-buck'),
  'route-dmxsun-baseboard': routerTask('openlighting-dmxsun-baseboard'),
  'route-mikoto': routerTask('zhiayang-mikoto'),
  'do-tps5430-place-power-stage': {
    fixture: 'copperheadhq-tps5430-buck',
    stage: POWER_STAGE,
    // Every net a staged pad is on, except GND, whose copper is mostly the pours.
    unroute: ['VIN_BUCK', 'SW', '/BOOT', 'FB', '+5V', 'EN'],
    viaClearance: 1.5,
  },
  'do-tps5430-route-power-stage': {
    fixture: 'copperheadhq-tps5430-buck',
    stage: [],
    unroute: ['SW', '/BOOT', 'FB'],
    viaClearance: 2.0,
  },
};

/** Staging positions: small parts in one row, large ones in the next, all at 0°. */
function stagingSlots(refs: string[], pads: Pad[]): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  const extent = (ref: string) => {
    const xs = pads.filter((p) => p.ref === ref).flatMap((p) => [p.x - Math.max(p.w, p.h) / 2, p.x + Math.max(p.w, p.h) / 2]);
    const ys = pads.filter((p) => p.ref === ref).flatMap((p) => [p.y - Math.max(p.w, p.h) / 2, p.y + Math.max(p.w, p.h) / 2]);
    return Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  };
  const small = refs.filter((r) => extent(r) < 8);
  const large = refs.filter((r) => extent(r) >= 8);
  small.forEach((r, i) => out.set(r, [104 + 9 * i, 150]));
  large.forEach((r, i) => out.set(r, [107 + 17 * i, 164]));
  return out;
}

interface Block {
  start: number;
  end: number;
  node: SexpNode[];
}

/** Blocks opened by exactly `open` (a whole line) and closed by `close`. */
function blocks(lines: string[], open: string, close: string): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== open) continue;
    let j = i + 1;
    while (j < lines.length && lines[j] !== close) j++;
    out.push({ start: i, end: j, node: parseSexp(lines.slice(i, j + 1).join('\n'))[0] as SexpNode[] });
    i = j;
  }
  return out;
}

const netOf = (n: SexpNode[]) => String(child(n, 'net')?.[1] ?? '');
const xy = (n: SexpNode[] | undefined): [number, number] => [Number(n?.[1]), Number(n?.[2])];

function distToSegment(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function transformBoard(text: string, spec: StartSpec, pads: Pad[]): { text: string; removed: Record<string, number> } {
  const removed: Record<string, number> = { segments: 0, arcs: 0, vias: 0, teardrops: 0, fills: 0, copperShapes: 0 };
  if (spec.stripRouting) return stripRouting(text, removed);
  const unroute = new Set(spec.unroute);
  const staged = pads.filter((p) => spec.stage.includes(p.ref));

  let lines = text.split('\n');
  const drop = new Set<number>();
  const dropBlock = (b: Block) => {
    for (let k = b.start; k <= b.end; k++) drop.add(k);
  };

  // A GND track that ends on a staged pad is part of the layout being removed:
  // left in place it marks where the pad was and shorts whatever lands on it.
  const nearStagedPad = (p: [number, number]) =>
    staged.some((q) => Math.abs(p[0] - q.x) <= q.w / 2 + 0.05 && Math.abs(p[1] - q.y) <= Math.max(q.w, q.h) / 2 + 0.05);
  const removedTracks: Array<[[number, number], [number, number]]> = [];
  const tracks = (['\t(segment', '\t(arc'] as const).flatMap((tag) =>
    blocks(lines, tag, '\t)').map((b) => ({ b, key: tag === '\t(segment' ? 'segments' : 'arcs', ends: [xy(child(b.node, 'start')), xy(child(b.node, 'end'))] })),
  );
  const take = (t: (typeof tracks)[number]) => {
    dropBlock(t.b);
    removed[t.key]! += 1;
    removedTracks.push([t.ends[0]!, t.ends[1]!]);
  };
  const pending = tracks.filter((t) => {
    const net = netOf(t.b.node);
    if (unroute.has(net) || (net === 'GND' && t.ends.some(nearStagedPad))) {
      take(t);
      return false;
    }
    return true;
  });
  // Follow each removed GND track to its end: a GND track continuing from it
  // would mark where the removed one ran.
  const same = (p: [number, number], q: [number, number]) => Math.abs(p[0] - q[0]) < 1e-6 && Math.abs(p[1] - q[1]) < 1e-6;
  for (let grew = true; grew; ) {
    grew = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const t = pending[i]!;
      if (netOf(t.b.node) !== 'GND') continue;
      if (!t.ends.some((e) => removedTracks.some(([a, c]) => same(e, a) || same(e, c)))) continue;
      take(t);
      pending.splice(i, 1);
      grew = true;
    }
  }

  for (const b of blocks(lines, '\t(via', '\t)')) {
    const net = netOf(b.node);
    const at = xy(child(b.node, 'at'));
    const nearStaged = staged.some((p) => Math.hypot(at[0] - p.x, at[1] - p.y) <= spec.viaClearance + Math.max(p.w, p.h) / 2);
    const nearTrack = removedTracks.some(([a, c]) => distToSegment(at, a, c) <= spec.viaClearance);
    if (unroute.has(net) || (net === 'GND' && (nearStaged || nearTrack))) {
      dropBlock(b);
      removed['vias']! += 1;
    }
  }

  for (const z of blocks(lines, '\t(zone', '\t)')) {
    const teardrop = child(child(z.node, 'attr') ?? [], 'teardrop') !== undefined;
    const outline = ((child(child(z.node, 'polygon') ?? [], 'pts') ?? []).slice(1) as SexpNode[][]).map((p) => xy(p));
    const onRemovedCopper =
      outline.some((p) => removedTracks.some(([a, c]) => distToSegment(p, a, c) <= 0.5)) || outline.some(nearStagedPad);
    if (teardrop && (unroute.has(netOf(z.node)) || (netOf(z.node) === 'GND' && onRemovedCopper))) {
      dropBlock(z);
      removed['teardrops']! += 1;
      continue;
    }
    // Strip the fills, keep the zone: the scorer refills on its copy.
    const inner = lines.slice(z.start, z.end + 1);
    for (const f of blocks(inner, '\t\t(filled_polygon', '\t\t)')) {
      for (let k = f.start; k <= f.end; k++) drop.add(z.start + k);
      removed['fills']! += 1;
    }
  }

  lines = lines.filter((_, i) => !drop.has(i));
  let out = lines.join('\n');

  const slots = stagingSlots(spec.stage, pads);
  for (const ref of spec.stage) {
    const [x, y] = slots.get(ref)!;
    out = moveFootprint(out, ref, x, y, 0);
  }
  return { text: out, removed };
}

/** A net reference: a code other than 0, or a non-empty name (20231120 graphics name their net). */
const onNet = (n: SexpNode[]): boolean => {
  const net = child(n, 'net')?.[1];
  return net !== undefined && net !== '0' && net !== '';
};

/** Router start state (R2): every routed item out, every fill out, the rest byte for byte. */
function stripRouting(text: string, removed: Record<string, number>): { text: string; removed: Record<string, number> } {
  const lines = text.split('\n');
  const drop = new Set<number>();
  const dropBlock = (b: Block): void => {
    for (let k = b.start; k <= b.end; k++) drop.add(k);
  };
  for (const [tag, key] of [['\t(segment', 'segments'], ['\t(arc', 'arcs'], ['\t(via', 'vias']] as const) {
    for (const b of blocks(lines, tag, '\t)')) {
      dropBlock(b);
      removed[key]! += 1;
    }
  }
  for (const tag of ['\t(gr_poly', '\t(gr_line', '\t(gr_rect', '\t(gr_circle', '\t(gr_arc', '\t(gr_curve']) {
    for (const b of blocks(lines, tag, '\t)')) {
      const layer = String(child(b.node, 'layer')?.[1] ?? '');
      if (layer.endsWith('.Cu') && onNet(b.node)) {
        dropBlock(b);
        removed['copperShapes']! += 1;
      }
    }
  }
  for (const z of blocks(lines, '\t(zone', '\t)')) {
    if (child(child(z.node, 'attr') ?? [], 'teardrop') !== undefined) {
      dropBlock(z);
      removed['teardrops']! += 1;
      continue;
    }
    const inner = lines.slice(z.start, z.end + 1);
    for (const f of blocks(inner, '\t\t(filled_polygon', '\t\t)')) {
      for (let k = f.start; k <= f.end; k++) drop.add(z.start + k);
      removed['fills']! += 1;
    }
  }
  return { text: lines.filter((_, i) => !drop.has(i)).join('\n'), removed };
}

/** Coordinates in the board's range, or copper areas, in a line of the record. */
const COORDINATE = /\(\s*1\d\d(?:\.\d+)?\s*[,/ ]\s*(?:1\d\d(?:\.\d+)?)/;
const AXIS = /\b(?:at\s+)?[xy]\s*[=≈]?\s*1\d\d(?:\.\d+)?\b/;
const AREA = /mm²|mm2\b|cm²/;

const WITHHELD = '*(Layout detail withheld from this benchmark task.)*';

/**
 * Whether a line of the record is about what the task removed: it names a
 * staged part, an unrouted net, a part with a pad on one (a route is written
 * pin to pin), or a loop.
 */
function concerns(line: string, names: string[]): boolean {
  const named = names.some((n) => new RegExp(`(?<![\\w+])${n.replace(/[+]/g, '\\+')}(?![\\w])`).test(line));
  return named || /\b(?:loop|switch node|commutation)\b/i.test(line);
}

function redactDocs(dir: string, names: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  const docs = path.join(dir, 'docs');
  if (!existsSync(docs)) return counts;
  for (const name of readdirSync(docs).filter((f) => f.endsWith('.md')).sort()) {
    const file = path.join(docs, name);
    const lines = readFileSync(file, 'utf8').split('\n');
    let n = 0;
    const out = lines.map((line) => {
      if (!(COORDINATE.test(line) || AXIS.test(line) || AREA.test(line)) || !concerns(line, names)) return line;
      n += 1;
      // Keep the line's list or quote prefix so the document's structure stands.
      const prefix = /^(\s*(?:[-*+]|\d+\.|>)\s+)/.exec(line)?.[1] ?? (line.startsWith('|') ? '' : '');
      if (line.startsWith('|')) {
        // A table row keeps its cell count; every cell past the first is withheld.
        const cells = line.split('|');
        return cells.map((c, i) => (i <= 1 || i === cells.length - 1 ? c : ' withheld ')).join('|');
      }
      return `${prefix}${WITHHELD}`;
    });
    if (n > 0) {
      writeFileSync(file, out.join('\n'));
      counts[name] = n;
    }
  }
  return counts;
}

function countsOf(report: VerificationReport): Record<string, unknown> {
  const by = (items: Array<{ type: string; severity: string }>, sev: string) => {
    const out: Record<string, number> = {};
    for (const v of items.filter((x) => x.severity === sev)) out[v.type] = (out[v.type] ?? 0) + 1;
    return out;
  };
  const errorTypes = by(report.violations, 'error');
  const warningTypes = by(report.violations, 'warning');
  // Parity is allowlisted by type across severities, so a type reported at
  // both error and warning counts both.
  const parityTypes = by(report.parity, 'error');
  for (const [t, n] of Object.entries(by(report.parity, 'warning'))) parityTypes[t] = (parityTypes[t] ?? 0) + n;
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, n) => a + n, 0);
  return {
    errors: sum(errorTypes),
    ...(sum(errorTypes) > 0 ? { errorTypes } : {}),
    warnings: sum(warningTypes),
    ...(sum(warningTypes) > 0 ? { warningTypes } : {}),
    unconnectedItems: report.unconnected.length,
    schematicParity: report.parity.length,
    ...(report.parity.length > 0 ? { schematicParityTypes: parityTypes } : {}),
  };
}

function main(taskId: string): void {
  const spec = SPECS[taskId];
  if (!spec) throw new Error(`no start spec for ${taskId}; known: ${Object.keys(SPECS).join(', ')}`);
  const fixtureDir = path.join(REPO, 'fixtures', spec.fixture);
  const fixture = JSON.parse(readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8'));
  const boardRel: string = fixture.artifacts.board;

  const work = mkdtempSync(path.join(tmpdir(), 'copperbench-mkpatch-'));
  try {
    cpSync(path.join(fixtureDir, 'tree'), work, { recursive: true });
    git(work, ['init', '-q']);
    git(work, ['config', 'user.email', 'benchmark@copperbench.invalid']);
    git(work, ['config', 'user.name', 'copperbench']);
    git(work, ['add', '-A']);
    git(work, ['commit', '-q', '-m', 'fixture']);

    const d356 = path.join(work, '..', `${path.basename(work)}.d356`);
    execFileSync('kicad-cli', ['pcb', 'export', 'ipcd356', '-o', d356, path.join(work, boardRel)], { stdio: 'ignore' });
    const pads = withBoardNets(parseIpcD356(readFileSync(d356, 'utf8')), readBoard(readFileSync(path.join(work, boardRel), 'utf8')).padNets);
    rmSync(d356, { force: true });
    for (const f of readdirSync(path.join(work, path.dirname(boardRel)))) {
      if (f.endsWith('.kicad_prl')) rmSync(path.join(work, path.dirname(boardRel), f));
    }

    const boardAbs = path.join(work, boardRel);
    const fixtureBoard = readFileSync(boardAbs, 'utf8');
    const { text, removed } = transformBoard(fixtureBoard, spec, pads);
    writeFileSync(boardAbs, text);
    const onUnrouted = pads.filter((p) => (spec.stripRouting ? p.net !== '' : spec.unroute.includes(p.net))).map((p) => p.ref);
    const unrouted = spec.stripRouting ? [...new Set(pads.map((p) => p.net).filter((n) => n !== ''))] : spec.unroute;
    const names = [...new Set([...spec.stage, ...onUnrouted, ...unrouted.map((n) => n.replace(/^\//, ''))])];
    // A router task's subject reads only the board's geometry through the DSN:
    // no document or schematic can inform it, so its start state leaves the
    // docs as they are and is not leak-checked (add-router-track R2).
    const redacted = spec.stripRouting ? {} : redactDocs(work, names);

    const leaks = spec.stripRouting ? [] : findLeaks(fixtureBoard, work, boardRel);
    if (leaks.length > 0) {
      for (const l of leaks.slice(0, 20)) console.error(`leak  ${l.file}: ${l.what}`);
      throw new Error(`${leaks.length} leak(s) remain; extend the redaction before committing this patch`);
    }

    const patch = gitCapture(work, ['diff', '--no-color', '--no-ext-diff']);
    const taskDir = path.join(REPO, 'tasks', taskId);
    const manifestPath = path.join(taskDir, 'task.json');
    const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : undefined;

    // Measure the baseline the way the scorer will, before writing anything,
    // so a board that will not load leaves the task's files as they were.
    const report = runDrc(boardAbs, work, { refillZones: manifest?.verification?.refillZones === true });
    if (report === undefined) throw new Error('the patched board does not load in kicad-cli; nothing was written');
    const drc = countsOf(report);

    writeFileSync(path.join(taskDir, 'start.patch'), patch);
    if (manifest !== undefined) {
      manifest.baseline = { ...(manifest.baseline ?? {}), drc };
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }

    console.log(JSON.stringify({ task: taskId, removed, redacted, patchLines: patch.split('\n').length, baseline: { drc } }, null, 2));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main(process.argv[2] ?? '');
