// Leaderboard aggregation (STANDARD.md sections 7, 9, 10, 13; tasks.md 5.2, 5.4).
//
// One reader for results/, shared by every generated surface: the site today,
// LEADERBOARD.md and the paper tables when they land. A number that appears on
// two surfaces must come from one computation or the two will drift.
//
// Three rules from the standard are mechanical here rather than remembered:
//
//   1. Two headline numbers per tier and per model: strict pass rate and cost
//      per passing task. Nothing else is computed as a headline.
//   2. Records join a shared row only when schemaVersion, suiteVersion, task
//      manifest hash, fixture hash and kicad-cli major version all agree with
//      the suite as checked out. Anything else is listed, with its reason, and
//      never averaged in.
//   3. `unscoreable` runs are neither passes nor failures. They are excluded
//      from the pass-rate denominator and counted separately.
//
// Harness runs (--mode noop, --mode gold) are the suite's own discrimination
// check, not a model result. They never appear in a model row.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';

import { SCHEMA_VERSION, SUITE_VERSION, taskManifestHash } from './record.ts';
import type { Verdict } from './score.ts';
import { loadPricing, priceOf, type PriceTable } from './agent.ts';

export type Tier = 'simple' | 'medium' | 'hard';
export const TIERS: readonly Tier[] = ['simple', 'medium', 'hard'];

/** Provider segments from STANDARD.md section 10. */
export type Segment =
  | 'api-frontier'
  | 'api-cheap'
  | 'open-weight-hosted'
  | 'open-weight-self-hosted'
  | 'saved-login';

/**
 * The record shape `buildRecord` writes, plus the cost and model-identity
 * fields `schema/result.schema.json` reserves for provider runs. The runner
 * writes neither until `--mode agent` lands, so both are optional here and the
 * aggregation reports `null` cost rather than inventing a zero.
 */
export interface ResultRecord {
  schemaVersion: string;
  suiteVersion: string;
  task: { id: string; tier: Tier; mode: string; expectedOutcome: string; variantOf?: string | null };
  fixture: { id: string; sha256: string };
  run: {
    model: string;
    repeat: number;
    runMode: string;
    llmCache: false;
    baselineSha: string;
    durationMs: number;
    setupSkipped: Array<{ command: string; reason: string }>;
  };
  model?: { id?: string; provider?: string; segment?: Segment; pinning?: 'strong' | 'weak' };
  cost?: { usd: number | null; priceTableVersion: string | null };
  stats?: { exitPath: string; turnsUsed: number; maxTurns: number; tokensIn: number; tokensOut: number };
  artifacts?: { transcriptPath: string; sandboxPreserved: boolean; sandboxPath?: string | null };
  verdict: Verdict;
  partialCredit: number;
  failureCategory: string | null;
  firstFailedRequired: string | null;
  assertions: Array<{
    id: string;
    type: string;
    status: 'pass' | 'fail' | 'unevaluable';
    weight: number;
    required: boolean;
    detail: string;
  }>;
  comparability: {
    schemaVersion: string;
    suiteVersion: string;
    taskManifestHash: string;
    fixtureSha256: string;
    copperheadVersion: string;
    copperheadCommit: string | null;
    kicadCliVersion: string | null;
    nodeVersion: string;
    platform: string;
  };
}

export interface LoadedRecord {
  record: ResultRecord;
  /** Path relative to the results directory, `<date>/<model>/<task-id>/run-<n>.json`. */
  relPath: string;
  /** The `<date>` path segment. Records carry no timestamp of their own. */
  date: string;
}

function walk(dir: string, base: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(path.relative(base, full));
  }
  return out;
}

/** Every record under results/, in path order so output is deterministic. */
export function loadRecords(resultsDir: string): LoadedRecord[] {
  if (!existsSync(resultsDir)) return [];
  return walk(resultsDir, resultsDir)
    .sort()
    .map((relPath) => {
      const record = JSON.parse(readFileSync(path.join(resultsDir, relPath), 'utf8')) as ResultRecord;
      const date = relPath.split(path.sep)[0] ?? '';
      return { record, relPath: relPath.split(path.sep).join('/'), date };
    });
}

export interface SuiteReference {
  schemaVersion: string;
  suiteVersion: string;
  /** Per task as checked out: the stamps a record must match to be comparable. */
  tasks: Map<string, { tier: Tier; manifestHash: string; fixtureSha256: string }>;
}

/** The comparability stamps of the suite as checked out, computed rather than recorded. */
export function suiteReference(repoRoot: string): SuiteReference {
  const tasksDir = path.join(repoRoot, 'tasks');
  const tasks = new Map<string, { tier: Tier; manifestHash: string; fixtureSha256: string }>();
  if (existsSync(tasksDir)) {
    for (const entry of readdirSync(tasksDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(tasksDir, entry.name);
      const manifest = JSON.parse(readFileSync(path.join(dir, 'task.json'), 'utf8')) as {
        tier: Tier;
        fixture: { sha256: string };
      };
      tasks.set(entry.name, {
        tier: manifest.tier,
        manifestHash: taskManifestHash(dir),
        fixtureSha256: manifest.fixture.sha256,
      });
    }
  }
  return { schemaVersion: SCHEMA_VERSION, suiteVersion: SUITE_VERSION, tasks };
}

export interface Incomparable {
  rec: LoadedRecord;
  reasons: string[];
}

/** The kicad-cli major version a stamp names, or 'none' for a run without kicad-cli. */
export function kicadMajor(version: string | null): string {
  if (version === null) return 'none';
  const m = /^(\d+)/.exec(version.trim());
  return m?.[1] ?? version;
}

/**
 * Split records into those that may share a table and those that may not.
 *
 * The kicad-cli reference is the highest major version any stamp-matched
 * record was verified under, so a KiCad upgrade segregates the old records
 * rather than the new ones. A record written without kicad-cli carries no
 * version and could evaluate no ERC or DRC assertion; it is comparable only
 * while no record has a version, and it never dethrones a verified record,
 * however recent it is.
 */
export function segregate(
  records: LoadedRecord[],
  ref: SuiteReference,
): { comparable: LoadedRecord[]; incomparable: Incomparable[]; kicadMajor: string | null } {
  const stampMatched: LoadedRecord[] = [];
  const incomparable: Incomparable[] = [];

  for (const rec of records) {
    const c = rec.record.comparability;
    const reasons: string[] = [];
    if (c.schemaVersion !== ref.schemaVersion) reasons.push(`schemaVersion ${c.schemaVersion} ≠ ${ref.schemaVersion}`);
    if (c.suiteVersion !== ref.suiteVersion) reasons.push(`suiteVersion ${c.suiteVersion} ≠ ${ref.suiteVersion}`);
    const task = ref.tasks.get(rec.record.task.id);
    if (task === undefined) reasons.push(`task ${rec.record.task.id} is not in the suite`);
    else {
      if (c.taskManifestHash !== task.manifestHash) reasons.push('task manifest hash differs from the checked-out task');
      if (c.fixtureSha256 !== task.fixtureSha256) reasons.push('fixture hash differs from the checked-out fixture');
    }
    // Setup is part of the starting state (STANDARD.md section 3.1). A run
    // whose declared setup did not happen measured a different task.
    if (rec.record.run.setupSkipped.length > 0) {
      reasons.push(`setup skipped: ${rec.record.run.setupSkipped.map((s) => s.command).join(', ')}`);
    }
    if (reasons.length > 0) incomparable.push({ rec, reasons });
    else stampMatched.push(rec);
  }

  const verified = stampMatched
    .map((r) => kicadMajor(r.record.comparability.kicadCliVersion))
    .filter((m) => m !== 'none')
    .sort((a, b) => (Number.parseInt(b, 10) || 0) - (Number.parseInt(a, 10) || 0) || b.localeCompare(a));
  const major = stampMatched.length === 0 ? null : (verified[0] ?? 'none');

  const comparable: LoadedRecord[] = [];
  for (const rec of stampMatched) {
    const m = kicadMajor(rec.record.comparability.kicadCliVersion);
    if (major === null || m === major) comparable.push(rec);
    else if (m === 'none') incomparable.push({ rec, reasons: [`run without kicad-cli; the shared table is verified under kicad-cli ${major}`] });
    else incomparable.push({ rec, reasons: [`kicad-cli major version ${m} ≠ ${major}`] });
  }

  return { comparable, incomparable, kicadMajor: major };
}

export function isHarness(rec: LoadedRecord): boolean {
  return rec.record.run.runMode !== 'agent';
}

export interface Row {
  model: string;
  segment: Segment | null;
  pinning: 'strong' | 'weak' | null;
  /** All runs, including unscoreable ones. */
  runs: number;
  passes: number;
  fails: number;
  unscoreable: number;
  /** passes / (passes + fails); null when nothing was scoreable. */
  strictPassRate: number | null;
  /** Sum of recorded USD; null when any run in the row carries no cost. */
  costUsd: number | null;
  /** costUsd / passes; null when cost is null or nothing passed. */
  costPerPass: number | null;
  /** Highest repeat index seen, i.e. repeats per task. */
  repeats: number;
  tasks: string[];
  copperheadVersions: string[];
  latestDate: string;
  records: number;
  /** costUsd / runs: what one attempt cost, for context; costPerPass is the headline. */
  costPerTask: number | null;
  /** Runs in the row that carry a cost, for telling an uncosted route from a partly costed one. */
  costedRuns: number;
  /** Why the route's runs record no cost, from its pricing.json entry (uncostedBecause); null otherwise. */
  uncostedBecause: string | null;
  /** Mean wall clock per scoreable run (pass or fail), from the record's run.durationMs. */
  meanDurationMs: number | null;
  /** Mean output tokens per scoreable run, from the run-end stats; null when none recorded them. */
  meanTokensOut: number | null;
  /**
   * Fewest records any task in the row has. Counted, not read from the repeat
   * index, which restarts in each dated results directory. A row whose minimum
   * is 1 rests on a single run of some task (STANDARD.md section 8).
   */
  minRunsPerTask: number;
  /**
   * Pass rate of each repeat, in run order (STANDARD.md section 8): entry i is
   * the share of tasks whose (i+1)th scoreable run passed. Only repeats that
   * every task reached are listed, so each entry is over the same tasks and
   * their range, the spread, compares like with like; a task re-run a fourth
   * time, or one whose run was unscoreable, adds no partial repeat.
   */
  repeatRates: number[];
  /** pass^k: the share of tasks that passed every scoreable run; null when nothing was scoreable. */
  passAllRepeats: number | null;
  /** Tasks with at least one scoreable run: the denominator of pass^k. */
  passAllTasks: number;
  /**
   * Tasks counted as passing every repeat on fewer scoreable runs than the row's
   * usual number, because the rest were unscoreable. Their pass is unconfirmed:
   * a missing run can leave a pass unproven, though it cannot turn a failure into one.
   */
  passAllUnconfirmed: number;
  /**
   * 95% Wilson score interval for pass^k over tasks, the unit repeats cluster in.
   * The lower end counts an unconfirmed task as not passed and the upper end as
   * passed. Null when nothing was scoreable.
   */
  passAllInterval: [number, number] | null;
}

function segmentOf(rec: LoadedRecord): Segment | null {
  return rec.record.model?.segment ?? null;
}

function costOf(rec: LoadedRecord): number | null {
  const usd = rec.record.cost?.usd;
  return typeof usd === 'number' ? usd : null;
}

/**
 * The two headline numbers per tier and per model, over agent records only.
 *
 * A row is one model on one route. The same model id reached through the
 * direct API, a hosted endpoint, a self-hosted server, or a saved login has
 * different cost fidelity and pinning (STANDARD.md section 10), so those runs
 * never share a row or a cost column.
 */
export function aggregate(records: LoadedRecord[], pricing?: PriceTable): Record<Tier, Row[]> {
  const out: Record<Tier, Row[]> = { simple: [], medium: [], hard: [] };
  for (const tier of TIERS) out[tier] = rowsFor(records.filter((r) => r.record.task.tier === tier), pricing);
  return out;
}

/**
 * The all-task table the home page leads with: every agent run of every task
 * in one row per model and route, each run weighted equally. The per-tier
 * tables keep the breakdown the standard requires.
 */
export function aggregateOverall(records: LoadedRecord[], pricing?: PriceTable): Row[] {
  return rowsFor(records, pricing);
}

function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, x) => a + x, 0) / xs.length;
}

/**
 * Two-sided Wilson score interval for `successes` of `n` (z = 1.96 is 95%).
 * Wilson rather than the normal approximation because pass^k is a share of a
 * handful of tasks, where the normal interval leaves [0, 1] and collapses to a
 * point at 0 or n. Null when n is not a positive integer or successes is out of range.
 */
export function wilsonInterval(successes: number, n: number, z = 1.96): [number, number] | null {
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(successes) || successes < 0 || successes > n) return null;
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** The most common value, the larger on a tie; undefined for an empty list. */
function mostCommon(xs: number[]): number | undefined {
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best: number | undefined;
  for (const [x, c] of counts) {
    const b = best === undefined ? 0 : (counts.get(best) as number);
    if (c > b || (c === b && best !== undefined && x > best)) best = x;
  }
  return best;
}

/**
 * pass@1 per repeat and pass^k over scoreable runs (STANDARD.md section 8).
 *
 * A repeat is a run's ordinal within its task, ordered by results date and
 * then repeat index, because the index restarts in each dated directory. An
 * unscoreable run is no repeat: it measured the provider, not the model.
 *
 * That leaves a task with fewer scoreable runs than the others able to pass
 * every repeat on thinner evidence. It is still counted, as the standard defines
 * pass^k, but also reported as unconfirmed and carried into the interval's lower
 * end. A task with a scoreable failure is a failure however many runs are missing.
 */
function repeatsOf(scored: LoadedRecord[]): {
  rates: number[];
  passAll: number | null;
  tasks: number;
  unconfirmed: number;
  interval: [number, number] | null;
} {
  const byTask = new Map<string, LoadedRecord[]>();
  for (const r of scored) byTask.set(r.record.task.id, [...(byTask.get(r.record.task.id) ?? []), r]);
  const runs = [...byTask.values()].map((rs) =>
    rs
      .sort((a, b) => a.date.localeCompare(b.date) || a.record.run.repeat - b.record.run.repeat || a.relPath.localeCompare(b.relPath))
      .map((r) => r.record.verdict === 'pass'),
  );
  // Only the repeats every task reached: a rate over a subset of the tasks
  // is not comparable with one over all of them, and would stretch the spread.
  const full = runs.length === 0 ? 0 : Math.min(...runs.map((r) => r.length));
  const rates: number[] = [];
  for (let i = 0; i < full; i++) rates.push(runs.filter((r) => r[i]).length / runs.length);

  const passedAll = runs.filter((r) => r.every(Boolean));
  // The row's usual depth: a task re-run a fourth time must not make the rest look short.
  const depth = mostCommon(runs.map((r) => r.length)) ?? 0;
  const unconfirmed = passedAll.filter((r) => r.length < depth).length;
  const lower = wilsonInterval(passedAll.length - unconfirmed, runs.length)?.[0];
  const upper = wilsonInterval(passedAll.length, runs.length)?.[1];
  return {
    rates,
    passAll: runs.length === 0 ? null : passedAll.length / runs.length,
    tasks: runs.length,
    unconfirmed,
    interval: lower === undefined || upper === undefined ? null : [lower, upper],
  };
}

/** A per-run quantity where less is better, for plotting pass rate against it. */
export type Burden = 'costPerPass' | 'meanTokensOut' | 'meanDurationMs';

/**
 * The rows no other row beats on both pass rate and `burden`: nothing passes
 * more often for less. With cost per pass, the two headline numbers, this is
 * the cost frontier. Only rows with both values take part, so a row whose
 * burden is unknown is never on, or off, the frontier. Least burden first.
 */
export function frontier(rows: Row[], burden: Burden = 'costPerPass'): Row[] {
  const known = rows
    .filter((r) => r[burden] !== null && r.strictPassRate !== null)
    .sort((a, b) => (a[burden] as number) - (b[burden] as number) || (b.strictPassRate as number) - (a.strictPassRate as number));
  const front: Row[] = [];
  for (const r of known) if (front.length === 0 || (r.strictPassRate as number) > (front.at(-1)?.strictPassRate ?? -1)) front.push(r);
  return front;
}

function rowsFor(records: LoadedRecord[], pricing?: PriceTable): Row[] {
  const byRoute = new Map<string, LoadedRecord[]>();
  for (const rec of records) {
    if (isHarness(rec)) continue;
    const model = rec.record.model?.id ?? rec.record.run.model;
    // One row per build as well: the release leaderboard pins a single copperhead
    // version, so this changes nothing there, and the rolling one (rolling/) keeps
    // each unreleased build in its own row.
    const key = `${model}\u0000${segmentOf(rec) ?? ''}\u0000${rec.record.model?.pinning ?? ''}\u0000${rec.record.comparability.copperheadVersion}`;
    byRoute.set(key, [...(byRoute.get(key) ?? []), rec]);
  }

  const rows: Row[] = [];
  for (const recs of byRoute.values()) {
    const first = recs[0] as LoadedRecord;
    const model = first.record.model?.id ?? first.record.run.model;
    const passes = recs.filter((r) => r.record.verdict === 'pass').length;
    const fails = recs.filter((r) => r.record.verdict === 'fail').length;
    const unscoreable = recs.filter((r) => r.record.verdict === 'unscoreable').length;
    const scoreable = passes + fails;

    const costs = recs.map(costOf);
    const costUsd = costs.every((c): c is number => c !== null) ? costs.reduce((a, c) => a + c, 0) : null;
    // Time and tokens describe the runs the score counts: an unscoreable run
    // measured the provider or the environment, not the model (D24).
    const scored = recs.filter((r) => r.record.verdict === 'pass' || r.record.verdict === 'fail');
    const tokensOut = scored.map((r) => r.record.stats?.tokensOut).filter((t): t is number => typeof t === 'number');
    const perTask = new Map<string, number>();
    for (const r of recs) perTask.set(r.record.task.id, (perTask.get(r.record.task.id) ?? 0) + 1);
    const repeats = repeatsOf(scored);

    rows.push({
      model,
      segment: segmentOf(first),
      pinning: first.record.model?.pinning ?? null,
      runs: recs.length,
      passes,
      fails,
      unscoreable,
      strictPassRate: scoreable === 0 ? null : passes / scoreable,
      costUsd,
      costPerPass: costUsd === null || passes === 0 ? null : costUsd / passes,
      repeats: Math.max(...recs.map((r) => r.record.run.repeat)),
      tasks: [...new Set(recs.map((r) => r.record.task.id))].sort(),
      copperheadVersions: [...new Set(recs.map((r) => r.record.comparability.copperheadVersion))].sort(),
      latestDate: recs.map((r) => r.date).sort().at(-1) ?? '',
      records: recs.length,
      costPerTask: costUsd === null ? null : costUsd / recs.length,
      costedRuns: costs.filter((c) => c !== null).length,
      // Only a route whose runs carry no cost at all: a rolling build that can
      // price the route (copperhead#540 for Gemini) records costs despite the mark.
      uncostedBecause:
        costs.some((c) => c !== null) ? null : (priceOf(pricing, first.record.model?.id ?? first.record.run.model)?.uncostedBecause ?? null),
      meanDurationMs: mean(scored.map((r) => r.record.run.durationMs)),
      meanTokensOut: mean(tokensOut),
      minRunsPerTask: Math.min(...perTask.values()),
      repeatRates: repeats.rates,
      passAllRepeats: repeats.passAll,
      passAllTasks: repeats.tasks,
      passAllUnconfirmed: repeats.unconfirmed,
      passAllInterval: repeats.interval,
    });
  }

  // Best pass rate first; among equals, cheapest pass first; unknowns last.
  rows.sort(
    (a, b) =>
      (b.strictPassRate ?? -1) - (a.strictPassRate ?? -1) ||
      (a.costPerPass ?? Infinity) - (b.costPerPass ?? Infinity) ||
      a.model.localeCompare(b.model) ||
      (a.segment ?? '').localeCompare(b.segment ?? ''),
  );
  return rows;
}

export interface HarnessCell {
  verdict: Verdict;
  partialCredit: number;
  firstFailedRequired: string | null;
  date: string;
  relPath: string;
}

export interface HarnessRow {
  taskId: string;
  tier: Tier;
  expectedOutcome: string;
  /** Keyed by run mode: `noop`, `gold`. Latest record per mode. */
  modes: Record<string, HarnessCell>;
}

/**
 * The discrimination check: per task, what the no-op and the reference solution
 * scored. A task whose no-op passes grades nothing; one whose gold fails is not
 * gradable. Both halves are shown, because each alone proves half the claim.
 */
export function harnessTable(records: LoadedRecord[]): HarnessRow[] {
  const byTask = new Map<string, HarnessRow>();
  for (const rec of records) {
    if (!isHarness(rec)) continue;
    const r = rec.record;
    const row = byTask.get(r.task.id) ?? { taskId: r.task.id, tier: r.task.tier, expectedOutcome: r.task.expectedOutcome, modes: {} };
    const existing = row.modes[r.run.runMode];
    if (existing === undefined || existing.date < rec.date || (existing.date === rec.date && existing.relPath < rec.relPath)) {
      row.modes[r.run.runMode] = {
        verdict: r.verdict,
        partialCredit: r.partialCredit,
        firstFailedRequired: r.firstFailedRequired,
        date: rec.date,
        relPath: rec.relPath,
      };
    }
    byTask.set(r.task.id, row);
  }
  return [...byTask.values()].sort((a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier) || a.taskId.localeCompare(b.taskId));
}

export interface Leaderboard {
  schemaVersion: string;
  suiteVersion: string;
  /** kicad-cli major version the shared table is built on; null with no comparable record. */
  kicadMajor: string | null;
  snapshot: {
    records: number;
    agentRecords: number;
    harnessRecords: number;
    incomparable: number;
    dates: string[];
  };
  tiers: Record<Tier, Row[]>;
  /** Every task together, one row per model and route (aggregateOverall). */
  overall: Row[];
  incomparable: Array<{ relPath: string; model: string; task: string; reasons: string[] }>;
  harness: HarnessRow[];
}

/** Everything a generated surface needs, computed once from results/. */
export function buildLeaderboard(repoRoot: string, resultsDir: string): Leaderboard {
  const records = loadRecords(resultsDir);
  const ref = suiteReference(repoRoot);
  const { comparable, incomparable, kicadMajor: major } = segregate(records, ref);

  return {
    schemaVersion: ref.schemaVersion,
    suiteVersion: ref.suiteVersion,
    kicadMajor: major,
    snapshot: {
      records: records.length,
      agentRecords: records.filter((r) => !isHarness(r)).length,
      harnessRecords: records.filter(isHarness).length,
      incomparable: incomparable.length,
      dates: [...new Set(records.map((r) => r.date))].sort(),
    },
    tiers: aggregate(comparable, loadPricing(repoRoot)),
    overall: aggregateOverall(comparable, loadPricing(repoRoot)),
    incomparable: incomparable
      .map(({ rec, reasons }) => ({ relPath: rec.relPath, model: rec.record.run.model, task: rec.record.task.id, reasons }))
      .sort((a, b) => a.relPath.localeCompare(b.relPath)),
    harness: harnessTable(comparable),
  };
}
