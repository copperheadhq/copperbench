// Deterministic task-variant generation, provenance, and experimental controls
// (OpenSpec 6.5, STANDARD.md section 11.1, D17). Offline: no provider, no network.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadTasks, scoreSandbox } from '../scripts/benchmark.ts';
import { VARIANT_SPECS } from '../scripts/generate-variants.ts';
import { git } from '../scripts/lib/git.ts';
import { hashFixtureTree } from '../scripts/lib/hash.ts';
import { buildRecord, taskManifestHash, writeRecord } from '../scripts/lib/record.ts';
import { materialize } from '../scripts/lib/sandbox.ts';
import { generateNetRenameVariant, replaceTokensSinglePass } from '../scripts/lib/variants.ts';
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
  const gold = JSON.parse(readFileSync(path.join(REPO, 'test', 'gold', `${goldTaskId}.json`), 'utf8')) as {
    files?: Record<string, string>;
    replacements?: Array<{ path: string; from: string; to: string; all?: boolean }>;
  };
  for (const [rel, body] of Object.entries(gold.files ?? {})) {
    const abs = path.join(sandboxDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  for (const r of gold.replacements ?? []) {
    const abs = path.join(sandboxDir, r.path);
    const before = readFileSync(abs, 'utf8');
    const after = r.all === false ? before.replace(r.from, r.to) : before.split(r.from).join(r.to);
    writeFileSync(abs, after);
  }
}

function exportNetlist(schematicAbs: string): string {
  const dir = tmp();
  const out = path.join(dir, 'netlist.net');
  execFileSync('kicad-cli', ['sch', 'export', 'netlist', '--format', 'kicadsexpr', '--output', out, schematicAbs], {
    stdio: 'ignore',
  });
  return readFileSync(out, 'utf8');
}

function extractAllNets(netlistText: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const netHeaderRe = /\(net\s+\(code "[^"]+"\)\s+\(name "([^"]+)"\)/g;
  const headers: Array<{ name: string; start: number }> = [];
  let hm: RegExpExecArray | null;
  while ((hm = netHeaderRe.exec(netlistText)) !== null) {
    headers.push({ name: hm[1]!, start: hm.index });
  }
  for (let i = 0; i < headers.length; i++) {
    const start = headers[i]!.start;
    const end = i + 1 < headers.length ? headers[i + 1]!.start : netlistText.length;
    const block = netlistText.slice(start, end);
    const nodes: string[] = [];
    const nodeRe = /\(node\s+\(ref "([^"]+)"\)\s+\(pin "([^"]+)"\)/g;
    let nm: RegExpExecArray | null;
    while ((nm = nodeRe.exec(block)) !== null) {
      nodes.push(`${nm[1]}:${nm[2]}`);
    }
    result[headers[i]!.name] = nodes.sort();
  }
  return result;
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

  it('rejects destination-name collisions and missing source nets', () => {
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
  });

  it('rejects self-referential and cyclic variantOf provenance in validateSuite', () => {
    const s = makeSuite();
    tmps.push(s.root);
    s.patch('tasks/do-demo/task.json', (j) => {
      j.variantOf = 'do-demo';
    });
    const r = validateSuite(s.root);
    expect(r.ok).toBe(false);
    expect(r.findings.some((f) => f.what.includes('cycle'))).toBe(true);
  });
});

describe('variantOf provenance in result records', () => {
  it('propagates variantOf for variants and null for base tasks, validating against result.schema.json', () => {
    const resultsDir = tmp();
    const [baseTask] = loadTasks('do-rename-net');
    const [varTask] = loadTasks('do-rename-net-select');
    expect(baseTask).toBeDefined();
    expect(varTask).toBeDefined();

    const dummyScore = {
      verdict: 'pass' as const,
      partialCredit: 1,
      firstFailedRequired: undefined,
      failureCategory: undefined,
      outcomes: [
        { id: 'ok', type: 'net_present', status: 'pass' as const, weight: 1, required: true, detail: 'ok' },
      ],
    };

    const baseRec = buildRecord(REPO, {
      taskId: baseTask!.id,
      tier: baseTask!.manifest['tier'],
      mode: baseTask!.manifest['mode'],
      expectedOutcome: baseTask!.manifest['expectedOutcome'],
      variantOf: baseTask!.manifest['variantOf'] ?? null,
      model: 'harness:gold',
      repeat: 1,
      fixtureId: 'antmicro-microphone-board',
      fixtureSha256: baseTask!.manifest['fixture'].sha256,
      taskManifestHash: taskManifestHash(baseTask!.dir),
      baselineSha: 'a'.repeat(40),
      runMode: 'gold',
      llmCache: false,
      setupSkipped: [],
      durationMs: 1,
      score: dummyScore,
    });
    const varRec = buildRecord(REPO, {
      taskId: varTask!.id,
      tier: varTask!.manifest['tier'],
      mode: varTask!.manifest['mode'],
      expectedOutcome: varTask!.manifest['expectedOutcome'],
      variantOf: varTask!.manifest['variantOf'] ?? null,
      model: 'harness:gold',
      repeat: 1,
      fixtureId: 'antmicro-microphone-board',
      fixtureSha256: varTask!.manifest['fixture'].sha256,
      taskManifestHash: taskManifestHash(varTask!.dir),
      baselineSha: 'b'.repeat(40),
      runMode: 'gold',
      llmCache: false,
      setupSkipped: [],
      durationMs: 1,
      score: dummyScore,
    });

    expect((baseRec['task'] as Record<string, unknown>)['variantOf']).toBeNull();
    expect((varRec['task'] as Record<string, unknown>)['variantOf']).toBe('do-rename-net');

    const p1 = writeRecord(resultsDir, baseRec, '2026-11-30/harness-gold/do-rename-net/run-1.json');
    const p2 = writeRecord(resultsDir, varRec, '2026-11-30/harness-gold/do-rename-net-select/run-1.json');
    expect(existsSync(p1)).toBe(true);
    expect(existsSync(p2)).toBe(true);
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

  it('authoritative KiCad netlist confirms complete net-graph equivalence and intact lib_symbols', () => {
    if (!hasKicad) return;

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
    expect(libBlock(varSch)).toBe(libBlock(baseSch));

    const baseNets = extractAllNets(exportNetlist(path.join(baselineSandbox.dir, 'hardware/microphone-board.kicad_sch')));
    const varNets = extractAllNets(exportNetlist(path.join(variantSandbox.dir, 'hardware/microphone-board.kicad_sch')));

    // Every net in the entire graph except /SELECT -> /PDM_CHSEL must be identical.
    const expectedVarNets = { ...baseNets };
    expectedVarNets['/PDM_CHSEL'] = expectedVarNets['/SELECT']!;
    delete expectedVarNets['/SELECT'];
    expect(varNets).toEqual(expectedVarNets);
  });
});
