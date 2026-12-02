// Result records (STANDARD.md section 13, D14, D19).
//
// One JSON record per run, append-only, self-describing enough to interpret and
// re-score in isolation. Every record carries the comparability stamp, because
// segregation has to be mechanical rather than remembered.
//
// Before anything is written under results/, it is scanned against the
// credential pattern set and a match HARD-FAILS rather than being scrubbed:
// benchmark output is the surface most likely to be published.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';

import type { Score } from './score.ts';
import { scanForSecrets } from './secrets.ts';

export const SCHEMA_VERSION = '1.0.0';
// Bumped to 0.2.0 on 2026-09-07: every fixture manifest was regenerated under
// kicad-cli 10.0.6. Editing a fixture manifest is a suite-version event
// (STANDARD.md section 9), so records written before the bump segregate from
// records written after rather than averaging into a shared row.
//
// Bumped to 0.3.0 on 2026-11-30: the vocabulary gained `value_in_range` and
// `divider_setpoint`, the suite gained the copperheadhq-tps5430-buck fixture
// and its two tasks, and the pinned copperhead moved from 0.8.1 to 0.13.0.
// Each is a suite-version event.
//
// Bumped to 0.4.0 on 2026-11-30: the vocabulary gained seven layout types,
// `erc_clean` and `drc_clean` were implemented, a task may start from a patch
// with its own baseline, and verification may refill zones.
//
// Bumped to 0.5.0 on 2026-12-01: transcript evidence is read in copperhead's
// own event shape, `refusal_cites_budget` reads only what the model said
// (never a tool result), a provider failure makes a run unscoreable, and the
// sandbox config names the fixture's design files. Each changes what a record
// means.
//
// Bumped to 0.6.0 on 2026-12-01: refusal_cites_budget accepts any one of
// `budgetKeys`, and do-tps5430-vout-3v3 grades a refusal that names either of
// the two constraints the unwaived 3.3 V change breaks.
//
// Bumped to 0.7.0 on 2026-12-01: copperhead moves from 0.13.0 to 0.14.0. It
// reports prompt-cache use per turn (so compat costs are exact), honours a
// 429's retry-after, and reaches gpt-6-astra over the Responses API.
//
// Bumped to 0.8.0 on 2026-12-01: every task's turn cap (caps.turns and the
// config budget) is 100, and every wall-clock cap is 7,200 s. Under 0.7.0
// some models spent their 40 turns before finishing, so the cap, not the
// model, decided those runs.
export const SUITE_VERSION = '0.8.0';

/**
 * The router track's own suite version (add-router-track R1, STANDARD.md
 * section 16). The two tracks never share a row, so they version apart: a
 * router task, fixture strip or router-only assertion moves this one, and
 * leaves every model record comparable, as a model-track edit leaves every
 * router record. 0.1.0 on 2026-12-02: four router tasks, `unrouted_max`.
 */
export const ROUTER_SUITE_VERSION = '0.1.0';

/** The suite version a task's records are stamped with and compared against: its track's. */
export function suiteVersionFor(taskMode: string): string {
  return taskMode === 'route' ? ROUTER_SUITE_VERSION : SUITE_VERSION;
}

/** The provider-facing half of an agent record (result.schema.json `model`, `cost`, `stats`, `artifacts`). */
export interface AgentRecordInput {
  model: {
    id: string;
    provider: string;
    selectionSource: 'flag' | 'env' | 'config' | 'openai-key' | 'anthropic-key' | 'picker';
    segment: string;
    pinning: 'strong' | 'weak';
  };
  cost: { usd: number | null; priceTableVersion: string | null };
  stats: {
    exitPath: string;
    turnsUsed: number;
    maxTurns: number;
    repairCyclesUsed: number;
    maxRepairCycles: number;
    tokensIn: number;
    tokensOut: number;
    filesTouched?: string[];
  };
  artifacts: { transcriptPath: string; sandboxPreserved: boolean; sandboxPath: string | null };
}

export interface RecordInput {
  taskId: string;
  tier: string;
  mode: string;
  expectedOutcome: string;
  model: string;
  repeat: number;
  fixtureId: string;
  fixtureSha256: string;
  taskManifestHash: string;
  baselineSha: string;
  runMode: string;
  llmCache: false;
  setupSkipped: Array<{ command: string; reason: string }>;
  durationMs: number;
  score: Score;
  /** Present exactly when runMode is agent. */
  agent?: AgentRecordInput | undefined;
  /** Present exactly when runMode is route (add-router-track R3). */
  router?: RouterRecordInput | undefined;
}

/**
 * The router-track subject (add-router-track R3, R7): who routed, on what, and
 * what it did. Read from copperhead's transcript, never its stdout, plus the
 * runner's own stamp of the Java and router jar it ran with.
 */
export interface RouterRecordInput {
  engine: string;
  version: string | null;
  threads: number | null;
  maxPasses: number | null;
  dsnSha256: string | null;
  sesSha256: string | null;
  /** sha256 of the router jar the run used; null when none was found. */
  jarSha256: string | null;
  /** Java major version the router ran on; null when none was found. */
  javaMajor: number | null;
  outcome: string;
  /** Whether copperhead wrote the route to the board (it refuses one that adds a DRC finding). */
  written: boolean;
  unroutedBefore: number | null;
  unroutedAfter: number | null;
  added: { segments: number; arcs: number; vias: number } | null;
  /** DRC finding types copperhead reports the route added. */
  introduced: string[];
  wallClockMs: number;
  sandboxPath: string;
}

export interface ComparabilityStamp {
  schemaVersion: string;
  suiteVersion: string;
  taskManifestHash: string;
  fixtureSha256: string;
  copperheadVersion: string;
  copperheadCommit: string | null;
  kicadCliVersion: string | null;
  nodeVersion: string;
  platform: string;
}

/**
 * SHA-256 of a task's manifest pair and any optional task data files, so a
 * task edit is mechanically visible.
 */
export function taskManifestHash(taskDir: string): string {
  const h = createHash('sha256');
  for (const name of ['task.json', 'assertions.json']) {
    h.update(name, 'utf8');
    h.update(Buffer.from([0]));
    h.update(readFileSync(path.join(taskDir, name)));
  }
  // A start patch defines the run's starting state and a grading rules file
  // defines what drc_rule_clean grades, so both are as much the task as its
  // manifest is. Each is hashed only when present, which leaves every task
  // without one at the hash it always had.
  for (const name of OPTIONAL_TASK_FILES) {
    const file = path.join(taskDir, name);
    if (!existsSync(file)) continue;
    h.update(name, 'utf8');
    h.update(Buffer.from([0]));
    h.update(readFileSync(file));
  }
  return h.digest('hex');
}

/** Task data beyond the three required files (STANDARD.md section 2). */
export const OPTIONAL_TASK_FILES = ['start.patch', 'grading.kicad_dru'] as const;

let kicadCliVersion: string | null | undefined;

/**
 * The installed kicad-cli version, or null when it is absent. Probed once per
 * process: the answer cannot change mid-run, and every record, every
 * verification assertion, and the runner's own environment check read it.
 */
export function detectKicadCliVersion(): string | null {
  if (kicadCliVersion !== undefined) return kicadCliVersion;
  try {
    kicadCliVersion = execFileSync('kicad-cli', ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    kicadCliVersion = null;
  }
  return kicadCliVersion;
}

/**
 * The next free run number under `<resultsDir>/<relDir>`, so a second run of
 * the same task and model on the same day appends `run-2.json` rather than
 * colliding with the append-only rule and aborting the whole matrix.
 */
export function nextRunIndex(resultsDir: string, relDir: string): number {
  const dir = path.join(resultsDir, relDir);
  if (!existsSync(dir)) return 1;
  const used = readdirSync(dir)
    .map((name) => /^run-(\d+)\.json$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number.parseInt(m[1] as string, 10));
  return used.length === 0 ? 1 : Math.max(...used) + 1;
}

export function copperheadVersion(repoRoot: string): string {
  try {
    const p = path.join(repoRoot, 'node_modules', 'copperhead', 'package.json');
    return (JSON.parse(readFileSync(p, 'utf8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

export function stamp(repoRoot: string, input: RecordInput): ComparabilityStamp {
  return {
    schemaVersion: SCHEMA_VERSION,
    suiteVersion: suiteVersionFor(input.mode),
    taskManifestHash: input.taskManifestHash,
    fixtureSha256: input.fixtureSha256,
    copperheadVersion: copperheadVersion(repoRoot),
    copperheadCommit: null,
    kicadCliVersion: detectKicadCliVersion(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
  };
}

export function buildRecord(repoRoot: string, input: RecordInput): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    suiteVersion: suiteVersionFor(input.mode),
    task: {
      id: input.taskId,
      tier: input.tier,
      mode: input.mode,
      expectedOutcome: input.expectedOutcome,
    },
    fixture: { id: input.fixtureId, sha256: input.fixtureSha256 },
    run: {
      model: input.model,
      repeat: input.repeat,
      runMode: input.runMode,
      llmCache: input.llmCache,
      baselineSha: input.baselineSha,
      durationMs: input.durationMs,
      setupSkipped: input.setupSkipped,
    },
    verdict: input.score.verdict,
    partialCredit: Number(input.score.partialCredit.toFixed(4)),
    failureCategory: input.score.failureCategory ?? null,
    firstFailedRequired: input.score.firstFailedRequired ?? null,
    assertions: input.score.outcomes,
    comparability: stamp(repoRoot, input),
    ...(input.agent
      ? { model: input.agent.model, cost: input.agent.cost, stats: input.agent.stats, artifacts: input.agent.artifacts }
      : {}),
    ...(input.router ? { router: input.router } : {}),
  };
}

export class SecretInRecordError extends Error {}
export class RecordSchemaError extends Error {}

const SCHEMA_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'schema', 'result.schema.json');

let validator: ((r: unknown) => boolean) & { errors?: Array<{ instancePath: string; message?: string }> | null };

/** schema/result.schema.json, compiled once. It is the record's contract (STANDARD.md section 13). */
function validateRecord(record: unknown): string[] {
  validator ??= new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(readFileSync(SCHEMA_FILE, 'utf8')) as object);
  if (validator(record)) return [];
  return (validator.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim());
}

/**
 * Write a record. Scans the serialized record first; a match hard-fails the run
 * rather than being silently scrubbed. Then validates against the schema, so a
 * record on disk and schema/result.schema.json cannot disagree.
 */
export function writeRecord(resultsDir: string, record: Record<string, unknown>, relPath: string): string {
  const body = `${JSON.stringify(record, null, 2)}\n`;

  const hits = scanForSecrets(body, relPath);
  if (hits.length > 0) {
    throw new SecretInRecordError(
      `refusing to write ${relPath}: matched credential pattern(s) ${hits.map((h) => h.kind).join(', ')}`,
    );
  }

  const problems = validateRecord(record);
  if (problems.length > 0) {
    throw new RecordSchemaError(`refusing to write ${relPath}: record does not satisfy schema/result.schema.json: ${problems.join('; ')}`);
  }

  const abs = path.join(resultsDir, relPath);
  // Append-only: a record is never edited after write.
  if (existsSync(abs)) throw new Error(`record already exists and records are append-only: ${relPath}`);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, body);
  return abs;
}
