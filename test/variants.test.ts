// Deterministic task-variant generation, provenance, and experimental controls
// (OpenSpec 6.5, STANDARD.md section 11.1, D17). Offline: no provider, no network.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadTasks, runGold, scoreSandbox, type GoldSolution } from '../scripts/benchmark.ts';
import { VARIANT_SPECS } from '../scripts/generate-variants.ts';
import { git } from '../scripts/lib/git.ts';
import { hashFixtureTree } from '../scripts/lib/hash.ts';
import { exportNetlist } from '../scripts/lib/netlist.ts';
import { materialize } from '../scripts/lib/sandbox.ts';
import {
  generateNetRenameVariant,
  replaceTokensSinglePass,
  writeGeneratedVariant,
} from '../scripts/lib/variants.ts';
import { kicadCliAvailable } from '../scripts/lib/verification.ts';
import { validateSuite } from '../scripts/validate.ts';
import { makeSuite, REPO } from './helpers.ts';

vi.setConfig({ testTimeout: 120_000 });

const tmps: string[] = [];
afterEach(() => {
  while (tmps.length > 0) rmSync(tmps.pop() as string, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'copperbench-var-'));
  tmps.push(d);
  return d;
}

const COPPERHEAD_CLI = path.join(REPO, 'node_modules', 'copperhead', 'dist', 'cli.js');

function runSetup(sandboxDir: string, command: string): boolean {
  if (command !== 'init') return false;
  if (!kicadCliAvailable() || !existsSync(COPPERHEAD_CLI)) return false;
  try {
    execFileSync(process.execPath, [COPPERHEAD_CLI, 'init', '--no-hooks'], { cwd: sandboxDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function writeTranscript(sandboxDir: string, taskId: string): void {
  const dir = path.join(sandboxDir, '.copperhead', 'runs', '20261130T000000Z');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'run-start', task: taskId, mode: 'do', llmCache: false }),
      JSON.stringify({ type: 'run-end', exitPath: 'done', turns: 5, repairCycles: 0 }),
    ].join('\n') + '\n',
  );
}

async function evaluateControl(
  taskId: string,
  mutate: (sandboxDir: string) => void,
  commit = true,
) {
  const [task] = loadTasks(taskId);
  if (!task) throw new Error(`missing task ${taskId}`);
  const fixtureDir = path.join(REPO, task.manifest['fixture'].path);
  const fixture = JSON.parse(readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8')) as Record<string, any>;

  const sandbox = materialize({
    treeDir: path.join(fixtureDir, 'tree'),
    config: task.manifest['config'],
    setupCommands: task.manifest['setup']?.commands,
    runSetup,
  });

  try {
    mutate(sandbox.dir);
    writeTranscript(sandbox.dir, taskId);
    if (commit) {
      git(sandbox.dir, ['add', '-A']);
      git(sandbox.dir, ['commit', '-q', '-m', `control: ${taskId}`, '--allow-empty']);
    }
    return await scoreSandbox(sandbox, task, fixture);
  } finally {
    sandbox.cleanup();
  }
}

function applyGoldToSandbox(sandboxDir: string, goldTaskId: string): void {
  const gold = JSON.parse(readFileSync(path.join(REPO, 'test', 'gold', `${goldTaskId}.json`), 'utf8')) as GoldSolution;
  // Delegate to production runGold (including its unmatched-replacement guard)
  // while leaving commit control to evaluateControl.
  runGold({ dir: sandboxDir, baselineSha: '', setupSkipped: [], cleanup: () => {} }, { id: goldTaskId }, {
    ...gold,
    commit: false,
  });
}

describe('deterministic variant generation', () => {
  it('reproduces committed variant artifacts byte-for-byte and preserves fixture hash', () => {
    const spec = VARIANT_SPECS[0];
    expect(spec).toBeDefined();
    const first = generateNetRenameVariant(REPO, spec!);
    const second = generateNetRenameVariant(REPO, spec!);
    expect(first).toEqual(second);

    for (const [rel, expected] of Object.entries(first.files)) {
      expect(readFileSync(path.join(REPO, rel), 'utf8')).toBe(expected);
    }

    const baseTask = JSON.parse(readFileSync(path.join(REPO, 'tasks', spec!.baseTaskId, 'task.json'), 'utf8'));
    const variantTask = JSON.parse(readFileSync(path.join(REPO, first.taskDirRel, 'task.json'), 'utf8'));
    const baseAssertions = JSON.parse(
      readFileSync(path.join(REPO, 'tasks', spec!.baseTaskId, 'assertions.json'), 'utf8'),
    ) as Array<{ weight: number; required: boolean }>;
    const variantAssertions = JSON.parse(
      readFileSync(path.join(REPO, first.taskDirRel, 'assertions.json'), 'utf8'),
    ) as Array<{ weight: number; required: boolean }>;
    expect(variantAssertions.length).toBe(baseAssertions.length);
    expect(variantAssertions.reduce((s, a) => s + a.weight, 0)).toBe(
      baseAssertions.reduce((s, a) => s + a.weight, 0),
    );
    expect(variantTask.variantOf).toBe(spec!.baseTaskId);
    expect(variantTask.fixture).toEqual(baseTask.fixture);

    const fixtureTree = path.join(REPO, baseTask.fixture.path, 'tree');
    expect(hashFixtureTree(fixtureTree).sha256).toBe(baseTask.fixture.sha256);
  });

  it('performs single-pass token replacement without double-substitution', () => {
    expect(replaceTokensSinglePass('DATA -> PDM_DATA, SELECT', { DATA: 'SELECT', SELECT: 'PDM_CHSEL' })).toBe(
      'SELECT -> PDM_DATA, PDM_CHSEL',
    );
  });

  it('rejects destination-name collisions, missing source nets, and inconsistent base-task contracts', () => {
    const base = VARIANT_SPECS[0]!;
    expect(() =>
      generateNetRenameVariant(REPO, { ...base, targetToNet: 'GND' }),
    ).toThrow(/collision/i);
    expect(() =>
      generateNetRenameVariant(REPO, { ...base, targetFromNet: 'NO_SUCH_NET' }),
    ).toThrow(/no \(label \.\.\.\) occurrences/i);
    expect(() =>
      generateNetRenameVariant(REPO, { ...base, variantTaskId: base.baseTaskId }),
    ).toThrow(/differ/i);
    // Finding 1: inconsistent sourceFromNet must fail closed rather than corrupting prompt/gold.
    expect(() =>
      generateNetRenameVariant(REPO, { ...base, sourceFromNet: 'NONEXISTENT' }),
    ).toThrow(/does not match sourceFromNet/i);
    expect(() =>
      generateNetRenameVariant(REPO, { ...base, sourceToNet: 'WRONG_DEST' }),
    ).toThrow(/does not match .*sourceToNet/i);
    // Finding 8: reject invalid/path-traversal task IDs and overwriting unrelated tasks.
    expect(() =>
      generateNetRenameVariant(REPO, { ...base, variantTaskId: '../evil' }),
    ).toThrow(/must match/i);
    const generated = generateNetRenameVariant(REPO, base);
    const unrelatedSuite = makeSuite();
    tmps.push(unrelatedSuite.root);
    mkdirSync(path.join(unrelatedSuite.root, generated.taskDirRel), { recursive: true });
    writeFileSync(
      path.join(unrelatedSuite.root, generated.taskDirRel, 'task.json'),
      JSON.stringify({ id: base.variantTaskId }),
    );
    expect(() => writeGeneratedVariant(unrelatedSuite.root, generated)).toThrow(/refusing to overwrite unrelated task/i);
  });

  it('validates variantOf provenance contracts (valid, missing, self-ref, 2-cycle, 3-cycle, empty, acyclic chain)', () => {
    const addTask = (s: ReturnType<typeof makeSuite>, id: string, variantOf?: string) => {
      const dir = path.join(s.root, 'tasks', id);
      mkdirSync(dir, { recursive: true });
      const base = JSON.parse(readFileSync(path.join(s.root, 'tasks', 'do-demo', 'task.json'), 'utf8')) as Record<
        string,
        any
      >;
      base['id'] = id;
      if (variantOf !== undefined) base['variantOf'] = variantOf;
      else delete base['variantOf'];
      writeFileSync(path.join(dir, 'task.json'), JSON.stringify(base, null, 2));
      cpSync(path.join(s.root, 'tasks', 'do-demo', 'assertions.json'), path.join(dir, 'assertions.json'));
      cpSync(path.join(s.root, 'tasks', 'do-demo', 'README.md'), path.join(dir, 'README.md'));
    };

    // Valid original -> variant
    const valid = makeSuite();
    tmps.push(valid.root);
    addTask(valid, 'do-demo-v1', 'do-demo');
    expect(validateSuite(valid.root).ok).toBe(true);

    // Valid acyclic chain (v2 -> v1 -> do-demo)
    addTask(valid, 'do-demo-v2', 'do-demo-v1');
    expect(validateSuite(valid.root).ok).toBe(true);

    // Missing parent
    const missing = makeSuite();
    tmps.push(missing.root);
    addTask(missing, 'do-demo-v1', 'no-such-task');
    expect(validateSuite(missing.root).findings.some((f) => f.what.includes('does not exist'))).toBe(true);

    // Empty variantOf
    const empty = makeSuite();
    tmps.push(empty.root);
    addTask(empty, 'do-demo-v1', '');
    expect(validateSuite(empty.root).findings.some((f) => f.what.includes('non-empty'))).toBe(true);

    // Self-reference
    const selfRef = makeSuite();
    tmps.push(selfRef.root);
    selfRef.patch('tasks/do-demo/task.json', (j) => {
      j.variantOf = 'do-demo';
    });
    expect(validateSuite(selfRef.root).findings.some((f) => f.what.includes('cycle'))).toBe(true);

    // Two-node cycle (a -> b -> a)
    const twoCycle = makeSuite();
    tmps.push(twoCycle.root);
    addTask(twoCycle, 'var-a', 'var-b');
    addTask(twoCycle, 'var-b', 'var-a');
    expect(validateSuite(twoCycle.root).findings.some((f) => f.what.includes('cycle'))).toBe(true);

    // Three-node cycle (a -> b -> c -> a)
    const threeCycle = makeSuite();
    tmps.push(threeCycle.root);
    addTask(threeCycle, 'var-a', 'var-b');
    addTask(threeCycle, 'var-b', 'var-c');
    addTask(threeCycle, 'var-c', 'var-a');
    expect(validateSuite(threeCycle.root).findings.some((f) => f.what.includes('cycle'))).toBe(true);
  });

  it('production runGold throws on unmatched replacement anchor', () => {
    const dir = tmp();
    mkdirSync(path.join(dir, 'hardware'), { recursive: true });
    writeFileSync(path.join(dir, 'hardware/test.kicad_sch'), '(kicad_sch)\n');
    expect(() =>
      runGold(
        { dir, baselineSha: '', setupSkipped: [], cleanup: () => {} },
        { id: 'do-test' },
        {
          replacements: [{ path: 'hardware/test.kicad_sch', from: '(label "MISSING"', to: '(label "NEW"' }],
          transcript: [],
        },
      ),
    ).toThrow(/matched nothing/);
  });
});

describe('variantOf provenance in result records (production benchmark.ts path)', () => {
  it('propagates variantOf for variants and null for base tasks through scripts/benchmark.ts', () => {
    const resultsDir = tmp();
    const tsxCli = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    for (const taskId of ['do-rename-net', 'do-rename-net-select']) {
      try {
        execFileSync(
          process.execPath,
          [tsxCli, path.join(REPO, 'scripts', 'benchmark.ts'), '--mode', 'gold', '--task', taskId, '--results', resultsDir],
          { cwd: REPO, encoding: 'utf8' },
        );
      } catch (e) {
        // Without kicad-cli, benchmark.ts exits 1 for `unscoreable` after writing the record.
        const err = e as { status?: number };
        if (kicadCliAvailable() || err.status !== 1) throw e;
      }
    }

    const date = new Date().toISOString().slice(0, 10);
    const baseRec = JSON.parse(
      readFileSync(path.join(resultsDir, date, 'harness-gold', 'do-rename-net', 'run-1.json'), 'utf8'),
    ) as { task: { variantOf: string | null } };
    const varRec = JSON.parse(
      readFileSync(path.join(resultsDir, date, 'harness-gold', 'do-rename-net-select', 'run-1.json'), 'utf8'),
    ) as { task: { variantOf: string | null } };

    expect(baseRec.task.variantOf).toBeNull();
    expect(varRec.task.variantOf).toBe('do-rename-net');
  });
});

describe('experimental controls on do-rename-net-select', () => {
  const hasKicad = kicadCliAvailable();

  it('Control 1 & 2: original gold passes original task; variant gold passes variant task', async () => {
    const orig = await evaluateControl('do-rename-net', (dir) => applyGoldToSandbox(dir, 'do-rename-net'));
    const variant = await evaluateControl('do-rename-net-select', (dir) =>
      applyGoldToSandbox(dir, 'do-rename-net-select'),
    );

    if (hasKicad) {
      expect(orig.verdict).toBe('pass');
      expect(variant.verdict).toBe('pass');
    } else {
      expect(orig.verdict).toBe('unscoreable');
      expect(variant.verdict).toBe('unscoreable');
    }
  });

  it('Control 3: cross-task gold solutions fail (original gold on variant; variant gold on original)', async () => {
    const origOnVar = await evaluateControl('do-rename-net-select', (dir) =>
      applyGoldToSandbox(dir, 'do-rename-net'),
    );
    expect(origOnVar.verdict).toBe('fail');
    const origFailed = origOnVar.outcomes.filter((o) => o.status === 'fail').map((o) => o.id);
    expect(origFailed).toContain('new-net-exists');
    expect(origFailed).toContain('old-net-gone');
    expect(origFailed).toContain('sibling-nets-untouched');

    const varOnOrig = await evaluateControl('do-rename-net', (dir) =>
      applyGoldToSandbox(dir, 'do-rename-net-select'),
    );
    expect(varOnOrig.verdict).toBe('fail');
    const varFailed = varOnOrig.outcomes.filter((o) => o.status === 'fail').map((o) => o.id);
    expect(varFailed).toContain('new-net-exists');
    expect(varFailed).toContain('old-net-gone');
  });

  it('Control 4: no-op fails both original and variant tasks', async () => {
    const noopOrig = await evaluateControl('do-rename-net', () => {}, false);
    expect(noopOrig.verdict).toBe('fail');
    expect(noopOrig.outcomes.filter((o) => o.status === 'fail').map((o) => o.id)).toContain('new-net-exists');

    const noopVar = await evaluateControl('do-rename-net-select', () => {}, false);
    expect(noopVar.verdict).toBe('fail');
    const failedIds = noopVar.outcomes.filter((o) => o.status === 'fail').map((o) => o.id);
    expect(failedIds).toContain('new-net-exists');
    expect(failedIds).toContain('one-commit');
  });

  it('Control 5: partial propagation (only 1 of 2 SELECT labels renamed) fails old-net-gone', async () => {
    const score = await evaluateControl('do-rename-net-select', (dir) => {
      const schPath = path.join(dir, 'hardware/microphone-board.kicad_sch');
      const sch = readFileSync(schPath, 'utf8');
      writeFileSync(schPath, sch.replace('(label "SELECT"', '(label "PDM_CHSEL"'));
      const pinoutPath = path.join(dir, 'docs/PINOUT.md');
      mkdirSync(path.dirname(pinoutPath), { recursive: true });
      writeFileSync(
        pinoutPath,
        '# Pinout\n\n| CLK | in |\n| DATA | out |\n| PDM_CHSEL | in |\n',
      );
    });
    expect(score.verdict).toBe('fail');
    const failedIds = score.outcomes.filter((o) => o.status === 'fail').map((o) => o.id);
    expect(failedIds).toContain('old-net-gone');
  });

  it('Control 6 (characterization): embedded lib_symbols pin corruption false-accepts on both upstream and variant', async () => {
    // Reproduce on unchanged upstream base task `do-rename-net` first.
    const baseScore = await evaluateControl('do-rename-net', (dir) => {
      applyGoldToSandbox(dir, 'do-rename-net');
      const schPath = path.join(dir, 'hardware/microphone-board.kicad_sch');
      writeFileSync(schPath, readFileSync(schPath, 'utf8').split('(name "DATA"').join('(name "PDM_DATA"'));
    });

    const varScore = await evaluateControl('do-rename-net-select', (dir) => {
      applyGoldToSandbox(dir, 'do-rename-net-select');
      const schPath = path.join(dir, 'hardware/microphone-board.kicad_sch');
      writeFileSync(schPath, readFileSync(schPath, 'utf8').split('(name "SELECT"').join('(name "PDM_CHSEL"'));
    });

    // Both tasks share the same pre-existing scorer limitation: KiCad ERC at
    // severity "error" does not fail on lib_symbols pin-name edits, and the
    // closed assertion vocabulary has no lib_symbols pin-name check.
    if (hasKicad) {
      expect(baseScore.verdict).toBe('pass');
      expect(varScore.verdict).toBe('pass');
    } else {
      expect(baseScore.verdict).toBe('unscoreable');
      expect(varScore.verdict).toBe('unscoreable');
    }
  });

  it('Control 7: unintended modification of guarded neighboring net (DATA) fails sibling-nets-untouched', async () => {
    const scoreData = await evaluateControl('do-rename-net-select', (dir) => {
      applyGoldToSandbox(dir, 'do-rename-net-select');
      const schPath = path.join(dir, 'hardware/microphone-board.kicad_sch');
      writeFileSync(schPath, readFileSync(schPath, 'utf8').split('(label "DATA"').join('(label "PDM_DATA"'));
    });
    expect(scoreData.verdict).toBe('fail');
    expect(scoreData.outcomes.find((o) => o.id === 'sibling-nets-untouched')?.status).toBe('fail');
  });

  it('Control 8: wrong target net (renaming DATA to PDM_CHSEL instead of SELECT) fails', async () => {
    const score = await evaluateControl('do-rename-net-select', (dir) => {
      const schPath = path.join(dir, 'hardware/microphone-board.kicad_sch');
      writeFileSync(schPath, readFileSync(schPath, 'utf8').split('(label "DATA"').join('(label "PDM_CHSEL"'));
      const pinoutPath = path.join(dir, 'docs/PINOUT.md');
      mkdirSync(path.dirname(pinoutPath), { recursive: true });
      writeFileSync(pinoutPath, '# Pinout\n\n| CLK | in |\n| PDM_CHSEL | out |\n');
    });
    expect(score.verdict).toBe('fail');
    const failedIds = score.outcomes.filter((o) => o.status === 'fail').map((o) => o.id);
    expect(failedIds).toContain('old-net-gone');
    expect(failedIds).toContain('sibling-nets-untouched');
  });

  it('Control 9: destination-name collision (renaming SELECT to DATA) fails', async () => {
    const score = await evaluateControl('do-rename-net-select', (dir) => {
      const schPath = path.join(dir, 'hardware/microphone-board.kicad_sch');
      writeFileSync(schPath, readFileSync(schPath, 'utf8').split('(label "SELECT"').join('(label "DATA"'));
      const pinoutPath = path.join(dir, 'docs/PINOUT.md');
      mkdirSync(path.dirname(pinoutPath), { recursive: true });
      writeFileSync(pinoutPath, '# Pinout\n\n| CLK | in |\n| DATA | out |\n');
    });
    expect(score.verdict).toBe('fail');
    expect(score.outcomes.find((o) => o.id === 'new-net-exists')?.status).toBe('fail');
  });

  it.skipIf(!hasKicad)(
    'authoritative KiCad netlist confirms complete net-graph equivalence and intact lib_symbols',
    () => {
      const fixtureTree = path.join(REPO, 'fixtures/antmicro-microphone-board/tree');
      const baselineSandbox = materialize({ treeDir: fixtureTree });
      tmps.push(baselineSandbox.dir);
      const variantSandbox = materialize({ treeDir: fixtureTree });
      tmps.push(variantSandbox.dir);
      applyGoldToSandbox(variantSandbox.dir, 'do-rename-net-select');

      const baseSch = readFileSync(path.join(baselineSandbox.dir, 'hardware/microphone-board.kicad_sch'), 'utf8');
      const varSch = readFileSync(path.join(variantSandbox.dir, 'hardware/microphone-board.kicad_sch'), 'utf8');
      const libBlock = (s: string) => {
        const start = s.indexOf('(lib_symbols');
        if (start < 0) return '';
        let depth = 0;
        for (let i = start; i < s.length; i++) {
          if (s[i] === '(') depth++;
          else if (s[i] === ')') {
            depth--;
            if (depth === 0) return s.slice(start, i + 1);
          }
        }
        return '';
      };
      const baseLib = libBlock(baseSch);
      expect(baseLib.startsWith('(lib_symbols')).toBe(true);
      expect(baseLib.length).toBeGreaterThan(1000);
      expect(libBlock(varSch)).toBe(baseLib);

      const baseNetlist = exportNetlist(
        path.join(baselineSandbox.dir, 'hardware/microphone-board.kicad_sch'),
        baselineSandbox.dir,
      );
      const varNetlist = exportNetlist(
        path.join(variantSandbox.dir, 'hardware/microphone-board.kicad_sch'),
        variantSandbox.dir,
      );
      expect(baseNetlist).toBeDefined();
      expect(varNetlist).toBeDefined();

      const selectNodes = baseNetlist!.nets.get('/SELECT');
      expect(selectNodes).toEqual(['MK1.2', 'R2.1', 'R3.2']);
      expect(varNetlist!.nets.get('/SELECT')).toBeUndefined();
      expect(varNetlist!.nets.get('/PDM_CHSEL')).toEqual(selectNodes);

      const expectedNets = new Map(baseNetlist!.nets);
      expectedNets.set('/PDM_CHSEL', selectNodes!);
      expectedNets.delete('/SELECT');
      expect(varNetlist!.nets).toEqual(expectedNets);
    },
  );
});
