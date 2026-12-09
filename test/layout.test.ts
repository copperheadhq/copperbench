// Layout evidence and the layout tasks (change add-tps5430-layout-tasks).
//
// The geometry is tested on hand-built cases, which need nothing installed.
// Tests that read a real board through the reference kicad-cli skip without
// it, as ERC and DRC do. The calibration tests replay test/layouts/: every
// correct layout passes every required assertion, every bad layout fails each
// assertion it names (design L11).

import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { moveFootprint } from 'copperhead/dist/kicad/populate.js';
import { beforeEach, describe, expect, it } from 'vitest';

import { loadTasks, scoreSandbox } from '../scripts/benchmark.ts';
import { evaluate, type AssertionSpec } from '../scripts/lib/assertions.ts';
import { readBoard, scanArea, type Board } from '../scripts/lib/board.ts';
import { DiffEvidence, EndState, Transcript, type Evidence } from '../scripts/lib/evidence.ts';
import { changedPaths, git } from '../scripts/lib/git.ts';
import { hashFixtureTree } from '../scripts/lib/hash.ts';
import { exportPads, padOutline, padsByPin, parseIpcD356, withBoardNets, type Pad, type Point } from '../scripts/lib/ipcd356.ts';
import { enclosedArea, loopArea, movedFootprints, netCopperArea, padGap, pathWidth, spanTree } from '../scripts/lib/layout.ts';
import { taskManifestHash } from '../scripts/lib/record.ts';
import { materialize } from '../scripts/lib/sandbox.ts';
import { findLeaks } from '../scripts/lib/startstate.ts';
import { kicadCliAvailable, ruleNames, runDrc } from '../scripts/lib/verification.ts';
import { validateSuite } from '../scripts/validate.ts';
import { breathe, makeSuite, REPO } from './helpers.ts';

const KICAD = kicadCliAvailable();

// Several kicad-cli tests run back to back; yield between them (see breathe).
beforeEach(breathe);

const FIXTURE = path.join(REPO, 'fixtures', 'copperheadhq-tps5430-buck');
const BOARD = 'hardware/tps5430-12-v-to-5-v-industrial-buck-converter.kicad_pcb';
const SCHEMATIC = 'hardware/tps5430-12-v-to-5-v-industrial-buck-converter.kicad_sch';
const PLACE = 'do-tps5430-place-power-stage';
const ROUTE = 'do-tps5430-route-power-stage';

function pad(ref: string, pin: string, net: string, x: number, y: number, w = 1, h = 1): Pad {
  return { ref, pin, net, x, y, w, h, rot: 0, side: 'top', round: false };
}

function bareBoard(parts: Partial<Board>): Board {
  return { footprints: new Map(), outline: [], tracks: [], vias: [], fills: [], copperLayers: ['F.Cu', 'B.Cu'], padNets: new Map(), ...parts };
}

// ---------------------------------------------------------------------------
// Geometry, by hand
// ---------------------------------------------------------------------------

describe('scanArea', () => {
  it('measures a 10 x 1 mm track within the stated bound', () => {
    expect(scanArea([{ kind: 'capsule', a: [0, 0], b: [10, 0], r: 0.5 }])).toBeCloseTo(10 + Math.PI / 4, 2);
  });

  it('counts overlapping copper once and removes holes', () => {
    const square = (x: number, y: number, s: number) => ({
      kind: 'polygon' as const,
      rule: 'evenodd' as const,
      pts: [[x, y], [x + s, y], [x + s, y + s], [x, y + s]] as Array<[number, number]>,
    });
    expect(scanArea([square(0, 0, 4), square(2, 2, 4)])).toBeCloseTo(28, 1);
    expect(scanArea([square(0, 0, 4)], [square(1, 1, 2)])).toBeCloseTo(12, 1);
  });
});

describe('enclosedArea', () => {
  it('counts both lobes of a self-crossing loop, which a signed area would cancel', () => {
    expect(enclosedArea([[0, 0], [2, 2], [2, 0], [0, 2]])).toBeCloseTo(2, 1);
  });
});

describe('padGap and spanTree', () => {
  it('measures copper to copper, zero when pads touch', () => {
    expect(padGap(pad('A', '1', 'N', 0, 0), pad('B', '1', 'N', 3, 0))).toBeCloseTo(2, 6);
    expect(padGap(pad('A', '1', 'N', 0, 0), pad('B', '1', 'N', 0.5, 0))).toBe(0);
  });

  it('turns a pad size with its rotation', () => {
    const turned: Pad = { ...pad('B', '1', 'N', 3, 0, 4, 1), rot: 90 };
    expect(padGap(pad('A', '1', 'N', 0, 0), turned)).toBeCloseTo(2, 6);
  });

  it('joins a node by its shortest tree, not through its far pair', () => {
    const pins = padsByPin([pad('A', '1', 'N', 0, 0), pad('B', '1', 'N', 3, 0), pad('C', '1', 'N', 6, 0)]);
    const { total, edges } = spanTree(pins, ['A.1', 'B.1', 'C.1']);
    expect(total).toBeCloseTo(4, 6);
    expect(edges.map((e) => `${e.from}-${e.to}`)).toEqual(['A.1-B.1', 'B.1-C.1']);
  });

  it('measures a multi-pad pin at whichever pad gives the smallest loop', () => {
    const pins = padsByPin([pad('A', '1', 'N', 0, 0), pad('B', '1', 'N', 4, 0), pad('C', '9', 'N', 4, 4), pad('C', '9', 'N', 2, 1)]);
    expect(loopArea(pins, ['A.1', 'B.1', 'C.9'])).toBeCloseTo(2, 1);
  });

  it('declines to measure a loop with more pad combinations than it searches', () => {
    const nine = (ref: string, x: number) => Array.from({ length: 9 }, (_, i) => pad(ref, '1', 'N', x, i));
    const pins = padsByPin([...nine('A', 0), ...nine('B', 4), ...nine('C', 8), ...nine('D', 12)]);
    expect(loopArea(pins, ['A.1', 'B.1', 'C.1', 'D.1'])).toBeUndefined();
  });
});

describe('pathWidth', () => {
  const pads = [pad('A', '1', 'N', 0, 0), pad('B', '1', 'N', 10, 0), pad('C', '1', 'N', 5, 5)];
  const track = (a: [number, number], b: [number, number], width: number) => ({ net: 'N', layer: 'F.Cu', width, path: [a, b] });

  it('finds the widest path and reports its narrowest track', () => {
    const board = bareBoard({ tracks: [track([0, 0], [5, 0], 1), track([5, 0], [10, 0], 2), track([5, 0], [5, 5], 0.2)] });
    expect(pathWidth(board, pads, 'N', 'A.1', 'B.1')).toEqual({ width: 1, connected: true });
    expect(pathWidth(board, pads, 'N', 'A.1', 'C.1')).toEqual({ width: 0.2, connected: true });
  });

  it('joins a T landing in the middle of a track', () => {
    const board = bareBoard({ tracks: [track([0, 0], [10, 0], 1), track([5, 0], [5, 5], 0.4)] });
    expect(pathWidth(board, pads, 'N', 'A.1', 'C.1')).toEqual({ width: 0.4, connected: true });
  });

  it('prefers a wide detour to a narrow shortcut', () => {
    const board = bareBoard({ tracks: [track([0, 0], [10, 0], 0.3), track([0, 0], [5, 5], 1.5), track([5, 5], [10, 0], 1.5)] });
    expect(pathWidth(board, pads, 'N', 'A.1', 'B.1').width).toBe(1.5);
  });

  it('reports pins no copper joins', () => {
    expect(pathWidth(bareBoard({}), pads, 'N', 'A.1', 'B.1').connected).toBe(false);
  });

  it('joins copper that overlaps: a track short of a pad centre, and track ends within both half-widths', () => {
    // The 1 mm track stops 0.4 mm short of A's edge and still covers it; the
    // 0.4 mm track starts 0.6 mm on, inside the two half-widths together.
    const board = bareBoard({ tracks: [track([0.9, 0], [5, 0], 1), track([5.6, 0], [10, 0], 0.4)] });
    expect(pathWidth(board, pads, 'N', 'A.1', 'B.1')).toEqual({ width: 0.4, connected: true });
  });

  it('joins a pad a track runs across, where it crosses', () => {
    const onTheWay = [pad('A', '1', 'N', 0, 0), pad('B', '1', 'N', 10, 0), pad('C', '1', 'N', 5, 0)];
    const board = bareBoard({ tracks: [track([0, 0], [10, 0], 1)] });
    expect(pathWidth(board, onTheWay, 'N', 'A.1', 'C.1')).toEqual({ width: 1, connected: true });
  });

  it('joins a pad to a fill through a thermal spoke, its centre in the relief', () => {
    // The fill stops short of A's centre; one 0.4 mm spoke reaches A's outline.
    const outline: Point[] = [[0.3, -0.2], [2, -0.2], [2, -3], [10, -3], [10, 3], [2, 3], [2, 0.2], [0.3, 0.2]];
    const board = bareBoard({ fills: [{ net: 'N', layer: 'F.Cu', teardrop: false, outline }] });
    expect(pathWidth(board, pads, 'N', 'A.1', 'B.1')).toEqual({ width: Infinity, connected: true });
  });
});

describe('netCopperArea', () => {
  it('counts a pad-to-pad track by its exposed copper only', () => {
    const pads = [pad('A', '1', 'N', 0, 0, 2, 2), pad('B', '1', 'N', 10, 0, 2, 2)];
    const board = bareBoard({ tracks: [{ net: 'N', layer: 'F.Cu', width: 1, path: [[0, 0], [10, 0]] }] });
    // The track between the pads' facing edges is 8 mm long and 1 mm wide.
    expect(netCopperArea(board, pads, 'N').total).toBeCloseTo(8, 1);
  });
});

describe('movedFootprints', () => {
  const at = (x: number, y: number, rot: number, side: 'top' | 'bottom' = 'top') => bareBoard({ footprints: new Map([['U1', { ref: 'U1', x, y, rot, side }]]) });

  it('treats equivalent angles as unmoved', () => {
    expect(movedFootprints(at(1, 2, -90), at(1, 2, 270))).toEqual([]);
  });

  it('reports a flip, a move and an exemption', () => {
    expect(movedFootprints(at(1, 2, 0), at(1, 2, 0, 'bottom'))).toHaveLength(1);
    expect(movedFootprints(at(1, 2, 0), at(1, 3, 0))).toHaveLength(1);
    expect(movedFootprints(at(1, 2, 0), at(1, 3, 0), ['U1'])).toEqual([]);
  });
});

describe('parseIpcD356', () => {
  // Records as kicad-cli 10.0.6 writes them: the net in columns 4-17, the
  // reference designator from column 21, a '-' in column 27, the pin after it.
  // The C1000 record comes from a fixture copy with C10 renamed C1000 and
  // VIN_BUCK renamed VIN_BUCK_LONG_NAME_XYZ: the export kept the net's last 14
  // characters and wrote no alias record.
  const text = [
    'P  UNITS CUST 0',
    'P  NNAME1  VERY_LONG_NET_NAME_X',
    '327SW               U1    -8          A01X+050669Y-049053X0610Y0236R000S2',
    '317+5V              J2    -1    D0512PA00X+060787Y-042945X1024Y1024R270S0',
    '327_LONG_NAME_XYZ   C1000 -1          A01X+047933Y-046850X1378Y0984R180S2',
    '327NNAME1           R2    -1          A01X+050000Y-050000X0300Y0300R000S2',
    '317_LONG_NAME_XYZ   VIA        MD0157PA00X+052500Y-049567X0315Y0000R000S3',
  ].join('\n');

  it('reads centres, sizes and sides, with Y turned down', () => {
    const [smd, tht] = parseIpcD356(text);
    expect(smd).toMatchObject({ ref: 'U1', pin: '8', net: 'SW', side: 'top', round: false });
    expect(smd!.x).toBeCloseTo(128.699, 3);
    expect(smd!.y).toBeCloseTo(124.595, 3);
    expect(tht).toMatchObject({ ref: 'J2', pin: '1', net: '+5V', side: 'both', rot: 270 });
  });

  it('reads a five-character reference designator, and skips vias', () => {
    expect(parseIpcD356(text).map((p) => `${p.ref}.${p.pin}`)).toEqual(['U1.8', 'J2.1', 'C1000.1', 'R2.1']);
  });

  it('resolves an alias record, and takes each net from the board over a truncated one', () => {
    const pads = parseIpcD356(text);
    expect(pads[3]!.net).toBe('VERY_LONG_NET_NAME_X');
    expect(pads[2]!.net).toBe('_LONG_NAME_XYZ');
    const fixed = withBoardNets(pads, new Map([['C1000.1', 'VIN_BUCK_LONG_NAME_XYZ']]));
    expect(fixed.map((p) => p.net)).toEqual(['SW', '+5V', 'VIN_BUCK_LONG_NAME_XYZ', 'VERY_LONG_NET_NAME_X']);
  });
});

describe('padOutline', () => {
  it('turns a pad the way KiCad does: R330 is 30 degrees counter-clockwise on screen', () => {
    // L1's 3.1 x 5 mm pad with the part turned to 30 degrees, as kicad-cli writes it.
    const [c0, c1] = padOutline({ ...pad('L1', '1', 'SW', 0, 0, 3.1, 5), rot: 330 });
    // The first edge runs along the pad's width, which KiCad turns to (cos 30, -sin 30) with Y down.
    expect((c1![0] - c0![0]) / 3.1).toBeCloseTo(Math.cos(Math.PI / 6), 6);
    expect((c1![1] - c0![1]) / 3.1).toBeCloseTo(-Math.sin(Math.PI / 6), 6);
  });
});

describe('ruleNames', () => {
  it('reads a rule however the file spaces its name', () => {
    const dru = '(version 1)\n(rule  "grade:a"\n\t(constraint length (max 6mm)))\n(rule\n\t"grade:b" (constraint clearance (min 1mm)))\n';
    expect(ruleNames(dru)).toEqual(['grade:a', 'grade:b']);
  });
});

// ---------------------------------------------------------------------------
// The fixture board, read without kicad-cli
// ---------------------------------------------------------------------------

describe('readBoard on the TPS5430 fixture', () => {
  const board = readBoard(readFileSync(path.join(FIXTURE, 'tree', BOARD), 'utf8'));

  it('reads footprints, outline and tracks', () => {
    expect(board.footprints.size).toBe(37);
    expect(board.footprints.get('U1')).toMatchObject({ x: 126, y: 126.5, rot: 0, side: 'top' });
    const xs = board.outline.flat().map((p) => p[0]);
    const ys = board.outline.flat().map((p) => p[1]);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([100, 160, 100, 140]);
    const sw = board.tracks.filter((t) => t.net === 'SW');
    expect(sw).toHaveLength(8);
    const length = sw.reduce((a, t) => a + Math.hypot(t.path[1]![0] - t.path[0]![0], t.path[1]![1] - t.path[0]![1]), 0);
    expect(length).toBeCloseTo(18.77, 2);
  });
});

describe('findLeaks', () => {
  it('finds a removed position left in the record, and nothing once it is gone', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-leak-'));
    try {
      cpSync(path.join(FIXTURE, 'tree'), dir, { recursive: true });
      const original = readFileSync(path.join(dir, BOARD), 'utf8');
      writeFileSync(path.join(dir, BOARD), moveFootprint(original, 'C3', 110, 150, 0));
      const inSubsystems = () => findLeaks(original, dir, BOARD).filter((l) => l.file === 'docs/SUBSYSTEMS.md' && l.what.startsWith('C3'));
      expect(inSubsystems()).toHaveLength(1);
      const doc = path.join(dir, 'docs', 'SUBSYSTEMS.md');
      writeFileSync(doc, readFileSync(doc, 'utf8').replaceAll('(134.7, 121.0)', '(withheld)'));
      expect(inSubsystems()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Start patches: sandbox, manifest hash, validation
// ---------------------------------------------------------------------------

describe('setup.patch', () => {
  it('lands in the baseline commit, so a run that does nothing changes nothing', () => {
    const sandbox = materialize({ treeDir: path.join(FIXTURE, 'tree'), patchFile: path.join(REPO, 'tasks', PLACE, 'start.patch') });
    try {
      const board = readBoard(readFileSync(path.join(sandbox.dir, BOARD), 'utf8'));
      expect(board.footprints.get('U1')).toMatchObject({ x: 104, y: 150 });
      expect(board.fills).toEqual([]);
      expect(changedPaths(sandbox.dir, sandbox.baselineSha)).toEqual([]);
    } finally {
      sandbox.cleanup();
    }
  });

  it('is hashed with the manifest, and leaves tasks without one at their hash', () => {
    // A task with neither optional file hashes exactly as the original
    // algorithm did: its two manifest files and nothing else. (Records cannot
    // pin this any more: suite 0.5.0 edited every manifest.)
    for (const id of ['do-budget-refusal-pullup', 'do-rename-net', 'do-tps5430-ena-to-vin', 'do-tps5430-vout-3v3']) {
      const dir = path.join(REPO, 'tasks', id);
      const h = createHash('sha256');
      for (const name of ['task.json', 'assertions.json']) {
        h.update(name, 'utf8');
        h.update(Buffer.from([0]));
        h.update(readFileSync(path.join(dir, name)));
      }
      expect(taskManifestHash(dir)).toBe(h.digest('hex'));
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-hash-'));
    try {
      cpSync(path.join(REPO, 'tasks', PLACE), dir, { recursive: true });
      const before = taskManifestHash(dir);
      appendFileSync(path.join(dir, 'start.patch'), ' \n');
      expect(taskManifestHash(dir)).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('validation of start states and grading rules', () => {
  const NEW_FILE_PATCH = [
    'diff --git a/notes.txt b/notes.txt',
    'new file mode 100644',
    'index 0000000..ce01362',
    '--- /dev/null',
    '+++ b/notes.txt',
    '@@ -0,0 +1 @@',
    '+hello',
    '',
  ].join('\n');
  const withPatch = (s: ReturnType<typeof makeSuite>, patch: string) => {
    s.write('tasks/do-demo/start.patch', patch);
    s.patch('tasks/do-demo/task.json', (t) => {
      t.setup = { patch: 'start.patch' };
      t.baseline = { erc: { errors: 0, warnings: 0 }, drc: { errors: 0, warnings: 0, unconnectedItems: 0, schematicParity: 0 } };
    });
  };
  const findings = (s: ReturnType<typeof makeSuite>) => validateSuite(s.root).findings.map((f) => f.what);

  it('accepts a patch that applies', () => {
    const s = makeSuite();
    try {
      withPatch(s, NEW_FILE_PATCH);
      expect(findings(s)).toEqual([]);
    } finally {
      s.cleanup();
    }
  });

  it('refuses a patch that does not apply', () => {
    const s = makeSuite();
    try {
      withPatch(s, NEW_FILE_PATCH.replace('new file mode 100644\nindex 0000000..ce01362\n--- /dev/null', 'index 1111111..ce01362\n--- a/notes.txt'));
      expect(findings(s).some((w) => w.startsWith('start patch does not apply'))).toBe(true);
    } finally {
      s.cleanup();
    }
  });

  it.skipIf(!KICAD)('refuses a patched schematic or board that kicad-cli cannot load', () => {
    const s = makeSuite();
    try {
      // Give the demo fixture a board too, so each probe has a file to load.
      const pcb = '(kicad_pcb (version 20240108) (generator "pcbnew"))';
      const sch = readFileSync(path.join(s.root, 'fixtures/demo-board/tree/demo.kicad_sch'), 'utf8').trimEnd();
      s.write('fixtures/demo-board/tree/demo.kicad_pcb', `${pcb}\n`);
      const { sha256 } = hashFixtureTree(path.join(s.root, 'fixtures/demo-board/tree'));
      s.patch('fixtures/demo-board/fixture.json', (f) => {
        f.sha256 = sha256;
        f.artifacts.board = 'demo.kicad_pcb';
      });
      s.patch('tasks/do-demo/task.json', (t) => (t.fixture.sha256 = sha256));
      // A patch that drops the file's closing parenthesis applies, and breaks it.
      const unclose = (file: string, line: string) =>
        [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, '@@ -1 +1 @@', `-${line}`, `+${line.slice(0, -1)}`, ''].join('\n');

      withPatch(s, NEW_FILE_PATCH);
      expect(findings(s)).toEqual([]);
      withPatch(s, unclose('demo.kicad_sch', sch));
      expect(findings(s)).toEqual(['the patched schematic does not load in kicad-cli']);
      withPatch(s, unclose('demo.kicad_pcb', pcb));
      expect(findings(s)).toEqual(['the patched board does not load in kicad-cli']);
    } finally {
      s.cleanup();
    }
  }, 60_000);

  it('refuses a refilled DRC without its own DRC baseline, and a patch without counts for what it changes', () => {
    const s = makeSuite();
    try {
      s.patch('tasks/do-demo/task.json', (t) => (t.verification = { refillZones: true }));
      expect(validateSuite(s.root).ok).toBe(false);
      s.patch('tasks/do-demo/task.json', (t) => (t.baseline = { drc: { errors: 0, warnings: 0, unconnectedItems: 0, schematicParity: 0 } }));
      expect(findings(s)).toEqual([]);

      const sch = readFileSync(path.join(s.root, 'fixtures/demo-board/tree/demo.kicad_sch'), 'utf8').trimEnd();
      withPatch(s, ['diff --git a/demo.kicad_sch b/demo.kicad_sch', '--- a/demo.kicad_sch', '+++ b/demo.kicad_sch', '@@ -1 +1 @@', `-${sch}`, `+${sch.replace('eeschema', '"eeschema"')}`, ''].join('\n'));
      expect(findings(s)).toEqual([]);
      s.patch('tasks/do-demo/task.json', (t) => delete t.baseline.erc);
      expect(findings(s)).toEqual(["start.patch changes the schematic, so baseline.erc must record the patched start's ERC counts"]);
    } finally {
      s.cleanup();
    }
  });

  it('refuses a pin named twice in a span or a loop', () => {
    for (const args of [{ pads: ['U1.8', 'U1.8'], max: 1 }, { anyOf: [['C1.1', 'U1.7', 'U1.9'], ['C2.1', 'U1.7', 'C2.1']], max: 1 }]) {
      const s = makeSuite();
      try {
        s.patch('tasks/do-demo/assertions.json', (a) => a.push({ id: 'x', type: 'pads' in args ? 'pad_span_max' : 'pad_loop_area_max', args, weight: 1, required: false }));
        expect(validateSuite(s.root).ok).toBe(false);
      } finally {
        s.cleanup();
      }
    }
  });

  it('refuses a patch without a recorded baseline, and a patch file nothing declares', () => {
    const s = makeSuite();
    try {
      s.write('tasks/do-demo/start.patch', NEW_FILE_PATCH);
      expect(findings(s)).toContain('start.patch is present but setup.patch does not declare it');
      s.patch('tasks/do-demo/task.json', (t) => {
        t.setup = { patch: 'start.patch' };
      });
      expect(validateSuite(s.root).ok).toBe(false);
    } finally {
      s.cleanup();
    }
  });

  it('refuses a grading rule it cannot find, or one without the reserved prefix', () => {
    const s = makeSuite();
    try {
      s.write('tasks/do-demo/grading.kicad_dru', '(version 1)\n(rule "wide"\n\t(constraint track_width (min 1mm)))\n');
      s.patch('tasks/do-demo/assertions.json', (a) => {
        a.push({ id: 'rule', type: 'drc_rule_clean', args: { rule: 'grade:missing' }, weight: 1, required: true });
      });
      const w = findings(s);
      expect(w).toContain('grading rule "wide" does not start with grade:');
      expect(w).toContain('assertion "rule" grades rule "grade:missing", which grading.kicad_dru does not define');
    } finally {
      s.cleanup();
    }
  });

  it('refuses an unknown key in setup, baseline or verification', () => {
    for (const bad of [
      (t: any) => (t.setup = { patch: 'start.patch', script: 'x.sh' }),
      (t: any) => (t.baseline = { drc: { errors: 0, warnings: 0, extra: 1 } }),
      (t: any) => (t.verification = { refill: true }),
    ]) {
      const s = makeSuite();
      try {
        withPatch(s, NEW_FILE_PATCH);
        s.patch('tasks/do-demo/task.json', bad);
        expect(validateSuite(s.root).ok).toBe(false);
      } finally {
        s.cleanup();
      }
    }
  });

  it('refuses a file a task may not hold', () => {
    const s = makeSuite();
    try {
      s.write('tasks/do-demo/helper.ts', 'export {};\n');
      expect(findings(s)).toContain('unexpected file helper.ts; a task holds only data (STANDARD.md section 2)');
    } finally {
      s.cleanup();
    }
  });
});

describe('layout assertions without kicad-cli', () => {
  it('are unevaluable, never a pass', async () => {
    const ev = {
      endState: new EndState(REPO, SCHEMATIC),
      diff: new DiffEvidence(REPO, 'HEAD'),
      transcript: new Transcript([]),
      baseline: {},
      kicadAvailable: false,
      boardPath: BOARD,
    } as Evidence;
    for (const spec of [
      { id: 'a', type: 'footprint_on_board', args: { refdes: ['U1'] }, weight: 1, required: true },
      { id: 'b', type: 'pad_span_max', args: { pads: ['U1.8', 'D3.1'], max: 1 }, weight: 1, required: true },
      { id: 'c', type: 'pad_loop_area_max', args: { pads: ['C1.1', 'U1.7', 'U1.6'], max: 1 }, weight: 1, required: true },
      { id: 'd', type: 'net_copper_area_max', args: { net: 'SW', max: 1 }, weight: 1, required: true },
      { id: 'e', type: 'net_path_width_min', args: { net: 'SW', from: 'U1.8', to: 'L1.1', min: 1 }, weight: 1, required: true },
      { id: 'f', type: 'drc_rule_clean', args: { rule: 'grade:x' }, weight: 1, required: true },
    ]) {
      expect((await evaluate(spec, ev)).status).toBe('unevaluable');
    }
  });
});

// ---------------------------------------------------------------------------
// With kicad-cli: the reference geometry, refill, rules, and calibration
// ---------------------------------------------------------------------------

/** A sandbox at a task's starting state with `edit` applied and committed, and its evidence. */
function layoutRun(taskId: string, edit: (board: string) => string): { ev: Evidence; cleanup: () => void } {
  const taskDir = path.join(REPO, 'tasks', taskId);
  const task = JSON.parse(readFileSync(path.join(taskDir, 'task.json'), 'utf8'));
  const fixture = JSON.parse(readFileSync(path.join(FIXTURE, 'fixture.json'), 'utf8'));
  const sandbox = materialize({ treeDir: path.join(FIXTURE, 'tree'), patchFile: path.join(taskDir, 'start.patch'), config: task.config });
  const abs = path.join(sandbox.dir, BOARD);
  writeFileSync(abs, edit(readFileSync(abs, 'utf8')));
  git(sandbox.dir, ['add', '-A']);
  git(sandbox.dir, ['commit', '-q', '--allow-empty', '-m', 'layout']);
  const { note: _note, ...taskBaseline } = task.baseline ?? {};
  const ev: Evidence = {
    endState: new EndState(sandbox.dir, SCHEMATIC),
    diff: new DiffEvidence(sandbox.dir, sandbox.baselineSha),
    transcript: new Transcript([{ type: 'run-end', exitPath: 'done' }]),
    baseline: { ...fixture.baseline, ...taskBaseline },
    verification: task.verification,
    gradingRules: path.join(taskDir, 'grading.kicad_dru'),
    kicadAvailable: true,
    boardPath: BOARD,
  };
  return { ev, cleanup: sandbox.cleanup };
}


const assertionsOf = (taskId: string): AssertionSpec[] => JSON.parse(readFileSync(path.join(REPO, 'tasks', taskId, 'assertions.json'), 'utf8'));
/** Layout assertions only: the commit, transcript and file-set ones grade the run, not the layout. */
const LAYOUT_TYPES = new Set(['footprint_on_board', 'footprints_unmoved', 'pad_span_max', 'pad_loop_area_max', 'net_copper_area_max', 'net_path_width_min', 'drc_rule_clean', 'drc_clean', 'drc_no_new_violations']);

interface PlacementLayout { name: string; moves: Array<{ ref: string; x: number; y: number; rotation?: number }>; fails?: string[] }
interface RouteLayout { name: string; insert: string[]; fails?: string[] }

const applyMoves = (l: PlacementLayout) => (board: string) => l.moves.reduce((t, m) => moveFootprint(t, m.ref, m.x, m.y, m.rotation), board);
const ANCHOR = '\t(via\n\t\t(at 133.35 125.9)';
const insertRoute = (l: RouteLayout) => (board: string) => board.replace(ANCHOR, `${l.insert.join('\n')}\n${ANCHOR}`);

describe.skipIf(!KICAD)('reference geometry from kicad-cli', () => {
  it('exports the fixture pads where the board puts them', () => {
    const pads = exportPads(path.join(FIXTURE, 'tree', BOARD), path.join(FIXTURE, 'tree'))!;
    const byPin = padsByPin(pads);
    expect(byPin.get('U1.8')![0]).toMatchObject({ net: 'SW' });
    expect(byPin.get('U1.8')![0]!.x).toBeCloseTo(128.7, 2);
    expect(byPin.get('U1.8')![0]!.y).toBeCloseTo(124.595, 2);
    expect(byPin.get('U1.9')!.every((p) => p.net === 'GND')).toBe(true);
    expect(byPin.get('U1.9')).toHaveLength(11);
  });

  it('moves a part back to the same pads copperhead first placed it on', () => {
    const { ev, cleanup } = layoutRun(PLACE, (b) => moveFootprint(b, 'D3', 136.4, 128, -90));
    try {
      const pads = padsByPin(exportPads(path.join(ev.endState.dir, BOARD), ev.endState.dir)!);
      const original = padsByPin(exportPads(path.join(FIXTURE, 'tree', BOARD), path.join(FIXTURE, 'tree'))!);
      for (const pin of ['D3.1', 'D3.2']) {
        expect(pads.get(pin)![0]!.x).toBeCloseTo(original.get(pin)![0]!.x, 2);
        expect(pads.get(pin)![0]!.y).toBeCloseTo(original.get(pin)![0]!.y, 2);
      }
    } finally {
      cleanup();
    }
  });

  it('turns pad outlines the way kicad-cli places the pads, at an angle off the axes', () => {
    const { ev, cleanup } = layoutRun(PLACE, (b) => {
      const l1 = readBoard(b).footprints.get('L1')!;
      return moveFootprint(b, 'L1', l1.x, l1.y, 30);
    });
    try {
      const l1 = readBoard(readFileSync(path.join(ev.endState.dir, BOARD), 'utf8')).footprints.get('L1')!;
      const p1 = exportPads(path.join(ev.endState.dir, BOARD), ev.endState.dir)!.find((p) => p.ref === 'L1' && p.pin === '1')!;
      expect(p1.rot).toBe(330);
      // Pad 1 sits on the footprint's own x axis, which is the axis its width
      // runs along. The sine of the angle between them is zero to the export's
      // 2.54 µm resolution; a mirrored outline puts it at sin 60°.
      const [c0, c1] = padOutline(p1);
      const along = [c1![0] - c0![0], c1![1] - c0![1]] as const;
      const toPad = [p1.x - l1.x, p1.y - l1.y] as const;
      const sine = (along[0] * toPad[1] - along[1] * toPad[0]) / (Math.hypot(...along) * Math.hypot(...toPad));
      expect(Math.abs(sine)).toBeLessThan(1e-3);
    } finally {
      cleanup();
    }
  });

  it('joins pads on thermal reliefs to their pour', () => {
    const board = readBoard(readFileSync(path.join(FIXTURE, 'tree', BOARD), 'utf8'));
    const pads = exportPads(path.join(FIXTURE, 'tree', BOARD), path.join(FIXTURE, 'tree'))!;
    for (const pin of ['J2.2', 'J3.2']) expect(pathWidth(board, pads, 'GND', 'J1.2', pin).connected).toBe(true);
  });

  it('fails drc_clean on unrouted items the project reports only as warnings', async () => {
    const { ev, cleanup } = layoutRun(ROUTE, (b) => b);
    try {
      const pro = path.join(ev.endState.dir, BOARD.replace(/\.kicad_pcb$/, '.kicad_pro'));
      const project = JSON.parse(readFileSync(pro, 'utf8'));
      project.board.design_settings.rule_severities = { unconnected_items: 'warning' };
      writeFileSync(pro, JSON.stringify(project, null, 2));
      const out = await evaluate({ id: 'clean', type: 'drc_clean', args: { severity: 'error' }, weight: 1, required: true }, ev);
      expect(out.status).toBe('fail');
      expect(out.detail).toContain('12 unconnected item(s)');
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe.skipIf(!KICAD)('refill', () => {
  it('clears the false shorts a stale pour raises around a moved part', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-refill-'));
    try {
      cpSync(path.join(FIXTURE, 'tree'), dir, { recursive: true });
      const abs = path.join(dir, BOARD);
      writeFileSync(abs, moveFootprint(readFileSync(abs, 'utf8'), 'C9', 110, 133, 0));
      const errors = (refillZones: boolean) => runDrc(abs, dir, { refillZones })!.violations.filter((v) => v.severity === 'error').length;
      expect(errors(false)).toBeGreaterThan(0);
      expect(errors(true)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe.skipIf(!KICAD)(`${PLACE} calibration`, () => {
  const layouts = JSON.parse(readFileSync(path.join(REPO, 'test', 'layouts', `${PLACE}.json`), 'utf8')) as { correct: PlacementLayout[]; bad: PlacementLayout[] };
  const specs = assertionsOf(PLACE);

  for (const layout of layouts.correct) {
    it(`passes the ${layout.name} placement on every required layout assertion`, async () => {
      const { ev, cleanup } = layoutRun(PLACE, applyMoves(layout));
      try {
        for (const spec of specs.filter((s) => s.required && LAYOUT_TYPES.has(s.type))) {
          await breathe();
          const out = await evaluate(spec, ev);
          expect(`${spec.id}: ${out.status} (${out.detail})`).toBe(`${spec.id}: pass (${out.detail})`);
        }
      } finally {
        cleanup();
      }
    }, 300_000);
  }

  for (const layout of layouts.bad) {
    it(`fails "${layout.name}" on ${layout.fails!.join(', ')}`, async () => {
      const { ev, cleanup } = layoutRun(PLACE, applyMoves(layout));
      try {
        for (const id of layout.fails!) {
          await breathe();
          const out = await evaluate(specs.find((s) => s.id === id)!, ev);
          expect(`${id}: ${out.status}`).toBe(`${id}: fail`);
        }
      } finally {
        cleanup();
      }
    }, 300_000);
  }
});

describe.skipIf(!KICAD)(`${ROUTE} calibration`, () => {
  const layouts = JSON.parse(readFileSync(path.join(REPO, 'test', 'layouts', `${ROUTE}.json`), 'utf8')) as { correct: RouteLayout[]; bad: RouteLayout[] };
  const specs = assertionsOf(ROUTE);

  for (const layout of layouts.correct) {
    it(`passes the ${layout.name} route on every required layout assertion`, async () => {
      const { ev, cleanup } = layoutRun(ROUTE, insertRoute(layout));
      try {
        for (const spec of specs.filter((s) => s.required && LAYOUT_TYPES.has(s.type))) {
          await breathe();
          const out = await evaluate(spec, ev);
          expect(`${spec.id}: ${out.status} (${out.detail})`).toBe(`${spec.id}: pass (${out.detail})`);
        }
      } finally {
        cleanup();
      }
    }, 300_000);
  }

  for (const layout of layouts.bad) {
    it(`fails "${layout.name}" on ${layout.fails!.join(', ')}`, async () => {
      const { ev, cleanup } = layoutRun(ROUTE, insertRoute(layout));
      try {
        for (const id of layout.fails!) {
          await breathe();
          const out = await evaluate(specs.find((s) => s.id === id)!, ev);
          expect(`${id}: ${out.status}`).toBe(`${id}: fail`);
        }
      } finally {
        cleanup();
      }
    }, 300_000);
  }

  it('cannot be relaxed by the project rules, and names only real rules', async () => {
    const near = layouts.bad.find((l) => l.fails!.includes('fb-away-from-sw'))!;
    const { ev, cleanup } = layoutRun(ROUTE, insertRoute(near));
    try {
      const dru = path.join(ev.endState.dir, BOARD.replace(/\.kicad_pcb$/, '.kicad_dru'));
      appendFileSync(dru, '\n(rule "relax"\n\t(condition "A.NetName == \'FB\' && B.NetName == \'SW\'")\n\t(constraint clearance (min 0.1mm)))\n');
      git(ev.endState.dir, ['commit', '-qam', 'relax']);
      const fb = specs.find((s) => s.id === 'fb-away-from-sw')!;
      expect((await evaluate(fb, ev)).status).toBe('fail');
      expect((await evaluate({ ...fb, args: { rule: 'grade:missing' } }, ev)).detail).toBe('grading rules define no rule "grade:missing"');
    } finally {
      cleanup();
    }
  }, 300_000);
});

describe.skipIf(!KICAD)('TPS5430 output-path calibration', () => {
  const taskId = 'do-tps5430-widen-output-path';

  it.each([
    { patch: 'correct-alternative', fails: [] },
    { patch: 'clean-partial', fails: ['output-path-minimum'] },
  ])('grades the $patch edit on the same starting board', async ({ patch, fails }) => {
    const task = loadTasks(taskId)[0]!;
    const fixture = JSON.parse(readFileSync(path.join(FIXTURE, 'fixture.json'), 'utf8'));
    const sandbox = materialize({
      treeDir: path.join(FIXTURE, 'tree'),
      artifacts: fixture.artifacts,
      config: task.manifest.config,
      patchFile: path.join(task.dir, 'start.patch'),
    });
    try {
      git(sandbox.dir, ['apply', path.join(REPO, 'test', 'layouts', taskId, `${patch}.patch`)]);
      const gold = JSON.parse(readFileSync(path.join(REPO, 'test', 'gold', `${taskId}.json`), 'utf8'));
      const runDir = path.join(sandbox.dir, '.copperhead', 'runs', '20261209T000000Z');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(path.join(runDir, 'transcript.jsonl'), gold.transcript.map((event: unknown) => JSON.stringify(event)).join('\n') + '\n');
      git(sandbox.dir, ['add', '-A']);
      git(sandbox.dir, ['commit', '-qm', patch]);

      const score = await scoreSandbox(sandbox, task, fixture);
      expect(score.outcomes.filter((outcome) => outcome.status !== 'pass').map((outcome) => outcome.id)).toEqual(fails);
      expect(score.firstFailedRequired).toBe(fails[0]);
      expect(score.verdict).toBe(fails.length ? 'fail' : 'pass');
      expect(score.failureCategory).toBe(fails.length ? 'wrong-target' : undefined);
    } finally {
      sandbox.cleanup();
    }
  }, 120_000);
});
