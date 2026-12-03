// The leaderboard aggregation is the one computation every generated surface
// reads, so its rules are pinned here on synthetic records: the two headline
// numbers, the exclusion of unscoreable runs, the segregation of records whose
// stamps disagree and the separation of harness runs from model rows.

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  aggregate,
  aggregateOverall,
  buildLeaderboard,
  frontier,
  harnessTable,
  segregate,
  suiteReference,
  wilsonInterval,
  type LoadedRecord,
  type ResultRecord,
  type Tier,
} from '../scripts/lib/leaderboard.ts';
import { Ajv2020 } from 'ajv/dist/2020.js';

import { SCHEMA_VERSION, SUITE_VERSION } from '../scripts/lib/record.ts';
import { loadRecords } from '../scripts/lib/leaderboard.ts';
import { collectFacts, findRepoRoot } from '../scripts/lib/site-facts.ts';
import { REPO } from './helpers.ts';

const ref = suiteReference(REPO);
const task = [...ref.tasks.entries()][0] as [string, { tier: Tier; manifestHash: string; fixtureSha256: string }];

interface Overrides {
  model?: string;
  runMode?: string;
  verdict?: ResultRecord['verdict'];
  repeat?: number;
  usd?: number | null;
  segment?: NonNullable<ResultRecord['model']>['segment'];
  suiteVersion?: string;
  manifestHash?: string;
  kicad?: string | null;
  date?: string;
  setupSkipped?: string[];
  /** A task id other than the suite's first; aggregation groups by it and never looks it up. */
  taskId?: string;
}

let n = 0;
function rec(o: Overrides = {}): LoadedRecord {
  n += 1;
  const [firstId, t] = task;
  const taskId = o.taskId ?? firstId;
  const model = o.model ?? 'model-a';
  const record: ResultRecord = {
    schemaVersion: SCHEMA_VERSION,
    suiteVersion: o.suiteVersion ?? SUITE_VERSION,
    task: { id: taskId, tier: t.tier, mode: 'do', expectedOutcome: 'edit' },
    fixture: { id: 'fx', sha256: t.fixtureSha256 },
    run: {
      model,
      repeat: o.repeat ?? 1,
      runMode: o.runMode ?? 'agent',
      llmCache: false,
      baselineSha: 'x',
      durationMs: 1,
      setupSkipped: (o.setupSkipped ?? []).map((command) => ({ command, reason: 'unavailable' })),
    },
    verdict: o.verdict ?? 'pass',
    partialCredit: 1,
    failureCategory: null,
    firstFailedRequired: null,
    assertions: [{ id: 'a', type: 'net_present', status: 'pass', weight: 1, required: true, detail: '' }],
    comparability: {
      schemaVersion: SCHEMA_VERSION,
      suiteVersion: o.suiteVersion ?? SUITE_VERSION,
      taskManifestHash: o.manifestHash ?? t.manifestHash,
      fixtureSha256: t.fixtureSha256,
      copperheadVersion: '0.8.1',
      copperheadCommit: null,
      kicadCliVersion: o.kicad === undefined ? '9.0.2' : o.kicad,
      nodeVersion: 'v24',
      platform: 'linux-x64',
    },
  };
  if (o.usd !== undefined) record.cost = { usd: o.usd, priceTableVersion: '1' };
  if (o.segment !== undefined) record.model = { id: model, segment: o.segment, pinning: 'strong' };
  const date = o.date ?? '2026-09-06';
  return { record, relPath: `${date}/${model}/${taskId}/run-${n}.json`, date };
}

describe('aggregate', () => {
  it('computes strict pass rate over scoreable runs and cost per pass over passes', () => {
    const rows = aggregate([
      rec({ verdict: 'pass', usd: 1 }),
      rec({ verdict: 'fail', usd: 3 }),
      rec({ verdict: 'pass', usd: 2 }),
    ])[task[1].tier];
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.runs).toBe(3);
    expect(row.strictPassRate).toBeCloseTo(2 / 3);
    // Total USD across all runs, including the failed one, divided by passes.
    expect(row.costPerPass).toBeCloseTo(6 / 2);
  });

  it('excludes unscoreable runs from the rate and counts them separately', () => {
    const row = aggregate([rec({ verdict: 'pass' }), rec({ verdict: 'unscoreable' })])[task[1].tier][0]!;
    expect(row.strictPassRate).toBe(1);
    expect(row.unscoreable).toBe(1);
    expect(row.runs).toBe(2);
  });

  it('reports null rather than zero cost when any run is uncosted', () => {
    const row = aggregate([rec({ usd: 1 }), rec({ usd: null })])[task[1].tier][0]!;
    expect(row.costUsd).toBeNull();
    expect(row.costPerPass).toBeNull();
  });

  it('never places a harness run in a model row', () => {
    const tiers = aggregate([rec({ runMode: 'gold', model: 'harness:gold' }), rec({ runMode: 'noop', model: 'harness:noop' })]);
    expect(Object.values(tiers).flat()).toHaveLength(0);
  });

  it('orders by pass rate, then cheapest pass, with unknowns last', () => {
    const rows = aggregate([
      rec({ model: 'cheap', verdict: 'pass', usd: 1 }),
      rec({ model: 'dear', verdict: 'pass', usd: 5 }),
      rec({ model: 'loser', verdict: 'fail' }),
      rec({ model: 'blocked', verdict: 'unscoreable' }),
    ])[task[1].tier];
    expect(rows.map((r) => r.model)).toEqual(['cheap', 'dear', 'loser', 'blocked']);
  });
});

describe('aggregateOverall', () => {
  it('puts every task in one row per model, with cost, time and output tokens per run', () => {
    const a = rec({ verdict: 'pass', usd: 1 });
    const b = rec({ verdict: 'fail', usd: 3 });
    a.record.run.durationMs = 60_000;
    b.record.run.durationMs = 180_000;
    a.record.stats = { exitPath: 'done', turnsUsed: 1, maxTurns: 40, tokensIn: 10, tokensOut: 1_000 };
    b.record.stats = { exitPath: 'done', turnsUsed: 1, maxTurns: 40, tokensIn: 10, tokensOut: 3_000 };
    const [row] = aggregateOverall([a, b, rec({ runMode: 'gold', model: 'harness:gold' })]);
    expect(row).toMatchObject({ model: 'model-a', runs: 2, passes: 1, strictPassRate: 0.5, costPerTask: 2, costPerPass: 4, meanDurationMs: 120_000, meanTokensOut: 2_000 });
  });

  it('describes time and tokens over scoreable runs only, as the score does', () => {
    const a = rec({ verdict: 'pass' });
    const cut = rec({ verdict: 'unscoreable' });
    a.record.run.durationMs = 600_000;
    cut.record.run.durationMs = 3_000;
    a.record.stats = { exitPath: 'done', turnsUsed: 9, maxTurns: 40, tokensIn: 10, tokensOut: 9_000 };
    cut.record.stats = { exitPath: 'provider-error', turnsUsed: 0, maxTurns: 40, tokensIn: 0, tokensOut: 0 };
    const [row] = aggregateOverall([a, cut]);
    expect(row?.meanDurationMs).toBe(600_000);
    expect(row?.meanTokensOut).toBe(9_000);
  });

  it('counts runs per task from the records, not from the repeat index', () => {
    // Two days, each starting again at run-1: two runs of the task, not one.
    const day1 = rec({ verdict: 'pass', date: '2026-12-01', repeat: 1 });
    const day2 = rec({ verdict: 'pass', date: '2026-12-02', repeat: 1 });
    expect(aggregateOverall([day1, day2])[0]?.minRunsPerTask).toBe(2);
    expect(aggregateOverall([day1])[0]?.minRunsPerTask).toBe(1);
  });

  it('counts the costed runs, so a partly costed row is told apart from an uncosted one', () => {
    const [row] = aggregateOverall([rec({ usd: 1 }), rec({ usd: null })]);
    expect(row?.costUsd).toBeNull();
    expect(row?.costedRuns).toBe(1);
  });

  it('leaves output tokens unknown when no run recorded them, rather than zero', () => {
    const [row] = aggregateOverall([rec({ verdict: 'pass' })]);
    expect(row?.meanTokensOut).toBeNull();
    expect(row?.costPerTask).toBeNull();
  });
});

describe('repeats (STANDARD.md section 8)', () => {
  it('reports each repeat\'s pass rate and the share of tasks passed on every repeat', () => {
    const runs = [
      rec({ taskId: 't1', repeat: 1, verdict: 'pass' }),
      rec({ taskId: 't1', repeat: 2, verdict: 'pass' }),
      rec({ taskId: 't1', repeat: 3, verdict: 'pass' }),
      rec({ taskId: 't2', repeat: 1, verdict: 'pass' }),
      rec({ taskId: 't2', repeat: 2, verdict: 'fail' }),
      rec({ taskId: 't2', repeat: 3, verdict: 'pass' }),
    ];
    const [row] = aggregateOverall(runs);
    expect(row?.repeatRates).toEqual([1, 0.5, 1]);
    expect(row?.passAllRepeats).toBe(0.5);
    expect(row?.strictPassRate).toBeCloseTo(5 / 6);
  });

  it('orders repeats by results date before the repeat index, which restarts each day', () => {
    const [row] = aggregateOverall([
      rec({ taskId: 't1', repeat: 1, verdict: 'fail', date: '2026-12-02' }),
      rec({ taskId: 't1', repeat: 1, verdict: 'pass', date: '2026-12-01' }),
    ]);
    expect(row?.repeatRates).toEqual([1, 0]);
  });

  it('counts an unscoreable run as no repeat at all', () => {
    const [row] = aggregateOverall([
      rec({ taskId: 't1', repeat: 1, verdict: 'unscoreable' }),
      rec({ taskId: 't1', repeat: 2, verdict: 'pass' }),
      rec({ taskId: 't2', repeat: 1, verdict: 'fail' }),
      rec({ taskId: 't2', repeat: 2, verdict: 'pass' }),
    ]);
    // t1 has one scoreable run, so only the first repeat covers both tasks.
    expect(row?.repeatRates).toEqual([0.5]);
    expect(row?.passAllRepeats).toBe(0.5);
  });

  it('lists only the repeats every task reached, so a lone re-run cannot stretch the spread', () => {
    const runs = ['t1', 't2', 't3'].flatMap((taskId) => [1, 2, 3].map((repeat) => rec({ taskId, repeat, verdict: 'pass' })));
    const [row] = aggregateOverall([...runs, rec({ taskId: 't1', repeat: 4, verdict: 'fail' })]);
    expect(row?.repeatRates).toEqual([1, 1, 1]);
    expect(row?.passAllRepeats).toBeCloseTo(2 / 3);
  });

  it('leaves pass^k unknown when nothing was scoreable', () => {
    const [row] = aggregateOverall([rec({ verdict: 'unscoreable' })]);
    expect(row?.repeatRates).toEqual([]);
    expect(row?.passAllRepeats).toBeNull();
    expect(row?.passAllTasks).toBe(0);
    expect(row?.passAllInterval).toBeNull();
  });
});

describe('the interval on pass^k', () => {
  const lo = (x: [number, number] | null) => (x as [number, number])[0];
  const hi = (x: [number, number] | null) => (x as [number, number])[1];

  it('is the Wilson score interval, which stays inside [0, 1] at the ends', () => {
    // Reference values from the closed form at z = 1.96.
    expect(lo(wilsonInterval(7, 7))).toBeCloseTo(0.6457, 3);
    expect(hi(wilsonInterval(7, 7))).toBe(1);
    expect(lo(wilsonInterval(3, 3))).toBeCloseTo(0.4385, 3);
    expect(lo(wilsonInterval(0, 3))).toBe(0);
    expect(hi(wilsonInterval(0, 3))).toBeCloseTo(0.5615, 3);
    expect(lo(wilsonInterval(1, 3))).toBeCloseTo(0.0615, 3);
    expect(hi(wilsonInterval(1, 3))).toBeCloseTo(0.7923, 3);
  });

  it('is unknown rather than invented for an empty or impossible count', () => {
    expect(wilsonInterval(0, 0)).toBeNull();
    expect(wilsonInterval(4, 3)).toBeNull();
    expect(wilsonInterval(-1, 3)).toBeNull();
    expect(wilsonInterval(1, 2.5)).toBeNull();
  });

  it('is taken over tasks, not runs, so repeats of one task add no confidence', () => {
    const runs = ['t1', 't2', 't3'].flatMap((taskId) => [1, 2, 3].map((repeat) => rec({ taskId, repeat, verdict: 'pass' })));
    const [row] = aggregateOverall(runs);
    expect(row?.passAllTasks).toBe(3);
    expect(row?.passAllRepeats).toBe(1);
    expect(row?.passAllInterval).toEqual(wilsonInterval(3, 3));
    expect(row?.passAllUnconfirmed).toBe(0);
  });

  it('keeps a tied pair of rows apart by their evidence, not their rate', () => {
    const rows = aggregateOverall([
      ...['t1', 't2'].flatMap((taskId) => [1, 2, 3].map((repeat) => rec({ model: 'few', taskId, repeat, verdict: 'pass' }))),
      ...['t1', 't2', 't3', 't4', 't5', 't6'].flatMap((taskId) => [1, 2, 3].map((repeat) => rec({ model: 'many', taskId, repeat, verdict: 'pass' }))),
    ]);
    const few = rows.find((r) => r.model === 'few');
    const many = rows.find((r) => r.model === 'many');
    expect(few?.passAllRepeats).toBe(1);
    expect(many?.passAllRepeats).toBe(1);
    expect(lo(many?.passAllInterval ?? null)).toBeGreaterThan(lo(few?.passAllInterval ?? null));
  });

  it('flags a task that passed every repeat it has, when it has fewer than the others', () => {
    const [row] = aggregateOverall([
      rec({ taskId: 't1', repeat: 1, verdict: 'unscoreable' }),
      rec({ taskId: 't1', repeat: 2, verdict: 'pass' }),
      rec({ taskId: 't2', repeat: 1, verdict: 'pass' }),
      rec({ taskId: 't2', repeat: 2, verdict: 'pass' }),
    ]);
    // pass^k keeps the standard's definition, so both tasks count as passed ...
    expect(row?.passAllRepeats).toBe(1);
    // ... but one of them rests on a single run, and the interval says so.
    expect(row?.passAllUnconfirmed).toBe(1);
    expect(lo(row?.passAllInterval ?? null)).toBeCloseTo(lo(wilsonInterval(1, 2)), 10);
    expect(hi(row?.passAllInterval ?? null)).toBeCloseTo(hi(wilsonInterval(2, 2)), 10);
  });

  it('never lets a missing run rescue a task that has a scoreable failure', () => {
    const [row] = aggregateOverall([
      rec({ taskId: 't1', repeat: 1, verdict: 'unscoreable' }),
      rec({ taskId: 't1', repeat: 2, verdict: 'fail' }),
      rec({ taskId: 't2', repeat: 1, verdict: 'pass' }),
      rec({ taskId: 't2', repeat: 2, verdict: 'pass' }),
    ]);
    expect(row?.passAllRepeats).toBe(0.5);
    expect(row?.passAllUnconfirmed).toBe(0);
  });

  it('does not call the rest short because one task was re-run a fourth time', () => {
    const runs = ['t1', 't2', 't3'].flatMap((taskId) => [1, 2, 3].map((repeat) => rec({ taskId, repeat, verdict: 'pass' })));
    const [row] = aggregateOverall([...runs, rec({ taskId: 't1', repeat: 4, verdict: 'pass' })]);
    expect(row?.passAllUnconfirmed).toBe(0);
    expect(row?.passAllInterval).toEqual(wilsonInterval(3, 3));
  });
});


describe('frontier', () => {
  it('keeps the rows nothing beats on both pass rate and cost per pass, cheapest first', () => {
    const rows = aggregateOverall([
      rec({ model: 'cheap', verdict: 'pass', usd: 1 }),
      rec({ model: 'cheap', verdict: 'fail', usd: 1 }),
      rec({ model: 'dear-better', verdict: 'pass', usd: 5 }),
      rec({ model: 'dear-worse', verdict: 'pass', usd: 9 }),
      rec({ model: 'dear-worse', verdict: 'fail', usd: 9 }),
      rec({ model: 'login', verdict: 'pass', usd: null }),
    ]);
    expect(frontier(rows).map((r) => r.model)).toEqual(['cheap', 'dear-better']);
  });

  it('never places an uncosted row on the frontier, however well it scores', () => {
    const rows = aggregateOverall([rec({ model: 'login', verdict: 'pass', usd: null }), rec({ model: 'api', verdict: 'fail', usd: 1 })]);
    expect(frontier(rows)).toEqual([]);
  });

  it('takes any burden where less is better, such as wall-clock time', () => {
    const fast = rec({ model: 'fast', verdict: 'fail' });
    const slow = rec({ model: 'slow', verdict: 'pass' });
    const slower = rec({ model: 'slower', verdict: 'pass' });
    fast.record.run.durationMs = 1_000;
    slow.record.run.durationMs = 5_000;
    slower.record.run.durationMs = 9_000;
    expect(frontier(aggregateOverall([fast, slow, slower]), 'meanDurationMs').map((r) => r.model)).toEqual(['fast', 'slow']);
  });
});

describe('segregate', () => {
  it('keeps records whose stamps match the checked-out suite', () => {
    const { comparable, incomparable } = segregate([rec()], ref);
    expect(comparable).toHaveLength(1);
    expect(incomparable).toHaveLength(0);
  });

  it('segregates a suite-version mismatch with its reason', () => {
    const { comparable, incomparable } = segregate([rec({ suiteVersion: '0.0.1' })], ref);
    expect(comparable).toHaveLength(0);
    expect(incomparable[0]?.reasons.join()).toMatch(/suiteVersion/);
  });

  it('segregates a task manifest edit', () => {
    const { incomparable } = segregate([rec({ manifestHash: 'f'.repeat(64) })], ref);
    expect(incomparable[0]?.reasons.join()).toMatch(/manifest hash/);
  });

  it('segregates the older kicad-cli major, not the newer', () => {
    const { comparable, incomparable, kicadMajor } = segregate(
      [rec({ kicad: '8.0.9', date: '2026-01-01' }), rec({ kicad: '9.0.2', date: '2026-09-06' })],
      ref,
    );
    expect(kicadMajor).toBe('9');
    expect(comparable).toHaveLength(1);
    expect(incomparable[0]?.reasons.join()).toMatch(/kicad-cli major version 8/);
  });

  it('segregates a run whose declared setup was skipped', () => {
    // Setup is part of the starting state (STANDARD.md section 3.1): a run
    // that did not get it measured a different task.
    const { comparable, incomparable } = segregate([rec(), rec({ setupSkipped: ['init'] })], ref);
    expect(comparable).toHaveLength(1);
    expect(incomparable[0]?.reasons.join()).toMatch(/setup skipped: init/);
  });

  it('treats a missing kicad-cli as one value rather than a wildcard', () => {
    const { comparable, kicadMajor } = segregate([rec({ kicad: null }), rec({ kicad: null })], ref);
    expect(comparable).toHaveLength(2);
    expect(kicadMajor).toBe('none');
  });

  it('never lets a run without kicad-cli dethrone a verified record, however recent', () => {
    const { comparable, incomparable, kicadMajor } = segregate(
      [rec({ kicad: '10.0.6', date: '2026-01-01' }), rec({ kicad: null, date: '2026-09-06' })],
      ref,
    );
    expect(kicadMajor).toBe('10');
    expect(comparable.map((r) => r.record.comparability.kicadCliVersion)).toEqual(['10.0.6']);
    expect(incomparable[0]?.reasons.join()).toMatch(/without kicad-cli/);
  });

  it('picks the highest verified major regardless of record order', () => {
    const { kicadMajor } = segregate([rec({ kicad: '10.0.6', date: '2026-01-01' }), rec({ kicad: '9.0.2', date: '2026-09-06' })], ref);
    expect(kicadMajor).toBe('10');
  });
});

describe('harnessTable', () => {
  it('keeps the latest record per task and mode', () => {
    const rows = harnessTable([
      rec({ runMode: 'noop', model: 'harness:noop', verdict: 'fail', date: '2026-01-01' }),
      rec({ runMode: 'noop', model: 'harness:noop', verdict: 'unscoreable', date: '2026-09-06' }),
      rec({ runMode: 'gold', model: 'harness:gold', verdict: 'pass' }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.modes['noop']?.verdict).toBe('unscoreable');
    expect(rows[0]?.modes['gold']?.verdict).toBe('pass');
  });
});

describe('the rolling records (D31)', () => {
  const rolling = path.join(REPO, 'rolling');
  const isRolling = (v: string) => /-main\.[0-9a-f]{7,}$/.test(v);

  it('are schema-valid and each names an unreleased build, while results/ names only releases', () => {
    const schema = JSON.parse(readFileSync(path.join(REPO, 'schema/result.schema.json'), 'utf8'));
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
    for (const { record, relPath } of loadRecords(rolling)) {
      expect(validate(record), `${relPath}: ${JSON.stringify(validate.errors)}`).toBe(true);
      expect(isRolling(record.comparability.copperheadVersion), relPath).toBe(true);
      if (record.artifacts?.sandboxPath) expect(record.artifacts.sandboxPath, relPath).toMatch(/^\.sandboxes\/rolling\//);
    }
    for (const { record, relPath } of loadRecords(path.join(REPO, 'results'))) {
      expect(isRolling(record.comparability.copperheadVersion), relPath).toBe(false);
      if (record.artifacts?.sandboxPath) expect(record.artifacts.sandboxPath, relPath).not.toMatch(/^\.sandboxes\/rolling\//);
    }
  });

  it('keep one row per model and build, and each board holds only its own kind of build', () => {
    const rl = buildLeaderboard(REPO, rolling);
    const keys = rl.overall.map((r) => `${r.model} ${r.segment} ${r.copperheadVersions.join(',')}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of rl.overall) {
      expect(r.copperheadVersions).toHaveLength(1);
      expect(r.copperheadVersions.every(isRolling)).toBe(true);
    }
    const facts = collectFacts(REPO);
    for (const r of facts.leaderboard.overall) expect(r.copperheadVersions.some(isRolling)).toBe(false);
    expect(facts.rolling.overall.length).toBe(rl.overall.length);
  });

  it('mark a route uncosted only when none of its runs carries a cost', () => {
    for (const board of [buildLeaderboard(REPO, rolling), buildLeaderboard(REPO, path.join(REPO, 'results'))]) {
      for (const r of board.overall) if (r.costedRuns > 0) expect(r.uncostedBecause, r.model).toBeNull();
    }
  });
});

describe('the checked-in records', () => {
  it('names why a route records no cost, from its price entry, and only for such a route', () => {
    const lb = buildLeaderboard(REPO, path.join(REPO, 'results'));
    const flash = lb.overall.find((r) => r.model === 'compat:google/gemini-3.8-flash');
    const sol = lb.overall.find((r) => r.model === 'compat:gpt-5.6-sol');
    expect(flash?.costedRuns).toBe(0);
    expect(flash?.uncostedBecause).toMatch(/reasoning_tokens/);
    expect(sol?.uncostedBecause).toBeNull();
    expect(sol?.costedRuns).toBe(sol?.runs);
  });

  it('all satisfy schema/result.schema.json', () => {
    // The schema is the record's contract (STANDARD.md section 13). A record
    // on disk that fails it is a record a third party cannot read.
    const schema = JSON.parse(readFileSync(path.join(REPO, 'schema', 'result.schema.json'), 'utf8')) as object;
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
    const records = loadRecords(path.join(REPO, 'results'));
    expect(records.length).toBeGreaterThan(0);
    for (const { record, relPath } of records) {
      expect(validate(record), `${relPath}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });

  it('are segregated only for a stale environment or a superseded suite version', () => {
    // Records from before the reference environment could run kicad-cli and
    // copperhead init are kept, since records are append-only, and listed
    // with that reason rather than averaged in. The suite-version reason joins
    // them from 0.2.0 on: regenerating every fixture baseline under kicad-cli
    // 10.0.6 edited four fixture manifests, which is a suite-version event
    // (STANDARD.md section 9), so everything written under 0.1.0 segregates.
    const lb = buildLeaderboard(REPO, path.join(REPO, 'results'));
    expect(lb.snapshot.records).toBeGreaterThan(0);
    for (const r of lb.incomparable) {
      expect(r.reasons.join(), r.relPath).toMatch(/without kicad-cli|setup skipped|suiteVersion|suite version/i);
    }
    // The point of the bump is segregation, not exclusion: comparable records
    // must still exist, or the page has nothing to show.
    expect(lb.snapshot.records).toBeGreaterThan(lb.incomparable.length);
  });

  it('show a no-op and a reference run for every task', () => {
    const lb = buildLeaderboard(REPO, path.join(REPO, 'results'));
    expect(lb.harness.map((r) => r.taskId).sort()).toEqual([...ref.tasks.keys()].sort());
    for (const row of lb.harness) {
      expect(row.modes['noop']).toBeDefined();
      expect(row.modes['gold']).toBeDefined();
      // The negative half of the invariant: a no-op never passes.
      expect(row.modes['noop']?.verdict).not.toBe('pass');
    }
  });
});

describe('collectFacts', () => {
  it('finds the repository root from any directory inside it', () => {
    expect(findRepoRoot(path.join(REPO, 'site', 'src', 'lib'))).toBe(REPO);
    expect(() => findRepoRoot(tmpdir())).toThrow(/not found/);
  });

  it('reads every quantity the page shows from the repository', () => {
    const facts = collectFacts(REPO);
    expect(facts.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(facts.repoUrl).toMatch(/^https:\/\/github\.com\//);
    expect(facts.tasks.map((t) => t.id)).toEqual([...ref.tasks.keys()].sort());
    expect(facts.fixtures.length).toBeGreaterThan(0);
    for (const f of facts.fixtures) expect(f.license).toBe('Apache-2.0');
    expect(facts.leaderboard.suiteVersion).toBe(SUITE_VERSION);
  });

  it('keeps the editorial status free of numerals', () => {
    // A quantity belongs in a generated cell, not in prose that goes stale.
    for (const e of collectFacts(REPO).status) expect(`${e.title} ${e.text}`).not.toMatch(/\d/);
  });
});
