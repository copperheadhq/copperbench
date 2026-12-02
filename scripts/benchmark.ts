#!/usr/bin/env node
// The benchmark runner (tasks.md 3.x, 4.x, 5.1).
//
// Two provider-free run modes ship first, on purpose:
//
//   --mode noop   the agent does nothing. Every discriminating assertion must
//                 FAIL. This is the negative half of the two-sided invariant:
//                 an assertion set that passes on a no-op is not grading
//                 anything.
//   --mode gold   apply a recorded reference solution. Every assertion must
//                 PASS. The positive half.
//
// Together they prove the suite discriminates before a single token is spent.
//
//   --mode agent  run the task through copperhead with the model under test
//                 (tasks.md 3.2). `--model claude-code:<id>` serves the model
//                 through the Claude Agent SDK on the machine's saved Claude
//                 Code login, with no API key, as copperhead does for a user.
//                 Each run's sandbox is preserved under .sandboxes/ so the
//                 record can be re-scored.
//
// Usage:
//   npm run benchmark -- --validate
//   npm run benchmark -- --mode gold --task do-budget-refusal-pullup
//   npm run benchmark -- --mode noop --dry-run
//   npm run benchmark -- --mode agent --model claude-code:claude-opus-5-5 --task do-tps5430-vout-3v3 --repeats 3
//   npm run benchmark -- --rescore results/<date>

import { jarSha256, javaMajor, routerJar, routerSubject, runRouter } from './lib/router.ts';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ADC_TOKEN_LIFETIME_SEC,
  compatEnv,
  envForRun,
  mintAdcToken,
  costOfRun,
  priceCoversHost,
  killActiveRuns,
  loadPricing,
  modelSlug,
  priceOf,
  providerRuntime,
  routeEnv,
  routeOf,
  runCopperhead,
  runStatsOf,
  transcriptFileOf,
  type ModelRoute,
  type PriceTable,
} from './lib/agent.ts';
import { evaluate, type AssertionSpec, type Outcome } from './lib/assertions.ts';
import { DiffEvidence, EndState, Transcript, type Evidence } from './lib/evidence.ts';
import { git } from './lib/git.ts';
import { kicadMajor, loadRecords } from './lib/leaderboard.ts';
import {
  buildRecord,
  copperheadVersion,
  detectKicadCliVersion,
  nextRunIndex,
  SCHEMA_VERSION,
  SUITE_VERSION,
  suiteVersionFor,
  taskManifestHash,
  writeRecord,
  type AgentRecordInput,
} from './lib/record.ts';
import { materialize, type Sandbox } from './lib/sandbox.ts';
import { INFRASTRUCTURE_EXITS, scoreRun, type Score } from './lib/score.ts';
import { moveFootprint } from 'copperhead/dist/kicad/populate.js';
import { validateSuite } from './validate.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type RunMode = 'noop' | 'gold' | 'agent' | 'route';

interface Task {
  id: string;
  dir: string;
  manifest: Record<string, any>;
  assertions: AssertionSpec[];
}

interface GoldSolution {
  /**
   * Footprint moves on the fixture's board, applied with copperhead's own
   * `moveFootprint`: the shape a placement run's `move_footprint` calls take.
   */
  moves?: Array<{ ref: string; x: number; y: number; rotation?: number }>;
  /** Files written verbatim, path relative to the sandbox. */
  files?: Record<string, string>;
  /**
   * Files restored byte for byte from the pristine fixture tree, path relative
   * to it: a router task's reference solution is the human routing its start
   * patch removed (add-router-track R2).
   */
  restore?: string[];
  /** Surgical in-place replacements, the shape a real edit takes. */
  replacements?: Array<{ path: string; from: string; to: string; all?: boolean }>;
  /** Transcript events installed as the run's evidence. */
  transcript: Array<Record<string, unknown>>;
  /** Whether the run commits its work. */
  commit?: boolean;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function loadTasks(filter?: string | undefined): Task[] {
  const root = path.join(REPO, 'tasks');
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => filter === undefined || name === filter)
    .sort()
    .map((name) => {
      const dir = path.join(root, name);
      return {
        id: name,
        dir,
        manifest: JSON.parse(readFileSync(path.join(dir, 'task.json'), 'utf8')),
        assertions: JSON.parse(readFileSync(path.join(dir, 'assertions.json'), 'utf8')) as AssertionSpec[],
      };
    });
}

function loadGold(taskId: string): GoldSolution | undefined {
  // Reference solutions live OUTSIDE tasks/, because a task is task.json,
  // assertions.json and README.md and nothing else (STANDARD.md section 2).
  const file = path.join(REPO, 'test', 'gold', `${taskId}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as GoldSolution;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const COPPERHEAD_CLI = path.join(REPO, 'node_modules', 'copperhead', 'dist', 'cli.js');

/**
 * Run one declared setup command in the sandbox, before the baseline commit.
 * Only LLM-free copperhead subcommands are admissible, and today that is
 * `init`, which scaffolds docs/ from the schematic and needs kicad-cli. When
 * the environment cannot run it the command is recorded as skipped, and a
 * record with skipped setup is segregated rather than compared: its run did
 * not start from the state the task assumes (STANDARD.md section 3.1).
 *
 * `--no-hooks` because the pre-commit hook lives in .git/, outside the tree
 * the diff evidence measures, and the harness commits are not the agent's.
 */
function runSetupCommand(sandboxDir: string, command: string): boolean {
  if (command !== 'init') return false;
  if (detectKicadCliVersion() === null || !existsSync(COPPERHEAD_CLI)) return false;
  try {
    execFileSync(process.execPath, [COPPERHEAD_CLI, 'init', '--no-hooks'], { cwd: sandboxDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Run modes
// ---------------------------------------------------------------------------

/**
 * Install a transcript as the run's evidence. Events are written in
 * copperhead's own shape, `{ ts, type, data }` (src/agent/transcript.ts), so
 * the harness modes exercise the same reader an agent run does.
 */
function writeTranscript(sandboxDir: string, events: Array<Record<string, unknown>>): void {
  const stamp = '20260906T000000Z';
  const dir = path.join(sandboxDir, '.copperhead', 'runs', stamp);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
  );
}

/** The agent does nothing but claim it finished. */
function runNoop(sandbox: Sandbox, task: Task): void {
  const ts = '2026-09-06T00:00:00.000Z';
  const maxTurns = task.manifest['config']?.maxTurns ?? task.manifest['caps']?.turns ?? 40;
  const maxRepairCycles = task.manifest['config']?.maxRepairCycles ?? 5;
  writeTranscript(sandbox.dir, [
    { ts, type: 'run-start', data: { request: task.manifest['request']?.prompt ?? null, model: 'harness:noop', provider: 'harness', command: task.manifest['mode'] } },
    { ts, type: 'run-end', data: { exitPath: 'done', turnsUsed: 0, maxTurns, repairCyclesUsed: 0, maxRepairCycles, tokensIn: 0, tokensOut: 0, perTurn: [], durationMs: 0 } },
  ]);
}

function runGold(sandbox: Sandbox, task: Task, gold: GoldSolution, fixture: Record<string, any>): void {
  for (const rel of gold.restore ?? []) {
    copyFileSync(path.join(REPO, task.manifest['fixture'].path, 'tree', rel), path.join(sandbox.dir, rel));
  }

  if (gold.moves !== undefined && gold.moves.length > 0) {
    const board = path.join(sandbox.dir, fixture['artifacts']?.board as string);
    let text = readFileSync(board, 'utf8');
    for (const m of gold.moves) text = moveFootprint(text, m.ref, m.x, m.y, m.rotation);
    writeFileSync(board, text);
  }

  for (const [rel, body] of Object.entries(gold.files ?? {})) {
    const abs = path.join(sandbox.dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }

  for (const r of gold.replacements ?? []) {
    const abs = path.join(sandbox.dir, r.path);
    const before = readFileSync(abs, 'utf8');
    const after = r.all === false ? before.replace(r.from, r.to) : before.split(r.from).join(r.to);
    if (after === before) {
      throw new Error(`gold replacement for ${task.id} matched nothing in ${r.path}: ${r.from}`);
    }
    writeFileSync(abs, after);
  }

  writeTranscript(sandbox.dir, gold.transcript);

  if (gold.commit !== false) {
    git(sandbox.dir, ['add', '-A']);
    git(sandbox.dir, ['commit', '-q', '-m', `gold: ${task.id}`, '--allow-empty']);
  }
}

// ---------------------------------------------------------------------------
// Scoring one run
// ---------------------------------------------------------------------------

/** The task's start patch, when it declares one (STANDARD.md section 3.1). */
function patchFileOf(task: Task): string | undefined {
  const name = task.manifest['setup']?.patch as string | undefined;
  return name === undefined ? undefined : path.join(task.dir, name);
}

/**
 * Grade a sandbox. `exitPath` is the runner's, when the runner rather than
 * copperhead ended the run (a wall-clock cap): such a run wrote no run-end.
 */
async function scoreSandbox(sandbox: Sandbox, task: Task, fixture: Record<string, any>, exitPath?: string): Promise<Score> {
  const schematic = fixture['artifacts']?.schematic ?? '';
  // A patched task's recorded baseline replaces the fixture's kind by kind:
  // the patch changes the board, so the fixture's DRC counts no longer
  // describe where the run started, while its ERC counts may still.
  const { note: _note, ...taskBaseline } = (task.manifest['baseline'] ?? {}) as Record<string, unknown>;
  const rules = path.join(task.dir, 'grading.kicad_dru');
  const evidence: Evidence = {
    endState: new EndState(sandbox.dir, schematic),
    diff: new DiffEvidence(sandbox.dir, sandbox.baselineSha),
    transcript: Transcript.fromSandbox(sandbox.dir),
    baseline: { ...(fixture['baseline'] ?? {}), ...taskBaseline },
    verification: task.manifest['verification'],
    gradingRules: existsSync(rules) ? rules : undefined,
    kicadAvailable: detectKicadCliVersion() !== null,
    boardPath: (fixture['artifacts']?.board as string | null | undefined) ?? null,
  };

  const outcomes: Outcome[] = [];
  for (const spec of task.assertions) {
    outcomes.push(await evaluate(spec, evidence));
  }
  return scoreRun(outcomes, evidence, exitPath, task.manifest['expectedOutcome']);
}

/** Materialize a task's sandbox from its pinned fixture. */
function materializeTask(task: Task, fixtureDir: string, fixture: Record<string, any>): Sandbox {
  return materialize({
    treeDir: path.join(fixtureDir, 'tree'),
    config: task.manifest['config'],
    artifacts: fixture['artifacts'],
    patchFile: patchFileOf(task),
    setupCommands: task.manifest['setup']?.commands,
    runSetup: runSetupCommand,
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes('--validate')) {
    const r = validateSuite(REPO);
    for (const f of r.findings) console.error(`FAIL ${f.where}: ${f.what}`);
    console.log(r.ok ? `ok  ${r.fixtures} fixtures, ${r.tasks} tasks, 0 findings` : `${r.findings.length} findings`);
    return r.ok ? 0 : 1;
  }

  const rescoreDir = arg(argv, '--rescore');
  if (rescoreDir !== undefined) return rescore(path.resolve(REPO, rescoreDir));

  const mode = (arg(argv, '--mode') ?? 'noop') as RunMode;
  if (!['noop', 'gold', 'agent', 'route'].includes(mode)) {
    console.error(`unknown --mode ${mode}: expected noop, gold, agent or route`);
    return 2;
  }

  // An agent run needs a model copperhead can serve, named the way a user
  // names it: `claude-code:claude-opus-5-5` runs on the saved Claude Code login.
  let route: ModelRoute | undefined;
  let childEnv: NodeJS.ProcessEnv | undefined;
  // Called once per run, so a minted credential is fresh for each (envForRun).
  let runEnv: () => NodeJS.ProcessEnv | undefined = () => childEnv;
  const pricing = loadPricing(REPO);
  if (mode === 'agent') {
    const model = arg(argv, '--model');
    if (model === undefined) {
      console.error('--mode agent needs --model, for example --model claude-code:claude-opus-5-5 or --model compat:gpt-5.6-sol');
      return 2;
    }
    const r = routeOf(model, pricing);
    if ('unsupported' in r) {
      console.error(r.unsupported);
      return 2;
    }
    route = r;
    const provider = r.provider;
    childEnv = routeEnv(process.env, provider);
    if (provider === 'anthropic' && !process.env['ANTHROPIC_API_KEY']?.trim()) {
      console.error(`${r.id} is the Anthropic API route and needs ANTHROPIC_API_KEY, which is not set.`);
      return 2;
    }
    if (provider === 'anthropic') {
      // The SDK honours ANTHROPIC_BASE_URL; the prices hold only for the
      // endpoint they were read for.
      const endpoint = process.env['ANTHROPIC_BASE_URL']?.trim() || 'https://api.anthropic.com';
      const price = priceOf(pricing, r.id);
      if (price !== undefined && !priceCoversHost(price, endpoint)) {
        console.error(`${r.id} is priced for ${price.hostSuffixes?.join(', ')}; ANTHROPIC_BASE_URL points at ${endpoint}, so its prices would not apply. Unset it to run this route.`);
        return 2;
      }
    }
    // copperhead's compat route reads its endpoint from COPPERHEAD_BASE_URL and
    // its key from the variable COPPERHEAD_API_KEY_ENV names. The runner checks
    // both are there before spending anything, and never reads the key itself.
    if (route.provider === 'openai-compat') {
      // Trimmed as copperhead's resolveCompatSettings trims them.
      const baseURL = (arg(argv, '--base-url') ?? process.env['COPPERHEAD_BASE_URL'] ?? '').trim();
      const keyEnv = (arg(argv, '--api-key-env') ?? process.env['COPPERHEAD_API_KEY_ENV'] ?? '').trim() || 'OPENAI_API_KEY';
      if (!baseURL) {
        console.error(`${route.id} needs an endpoint: pass --base-url or set COPPERHEAD_BASE_URL (for Azure OpenAI, https://<resource>.openai.azure.com/openai/v1).`);
        return 2;
      }
      // The prices hold for the endpoint they were read from; a deployment of the
      // same name elsewhere is not the same price, or necessarily the same model.
      const price = priceOf(pricing, route.id);
      if (price !== undefined && !priceCoversHost(price, baseURL)) {
        console.error(`${route.id} is priced for ${price.hostSuffixes?.join(', ')}; ${new URL(baseURL).hostname} is not one of them, so its prices would not apply.`);
        return 2;
      }
      // copperhead waives the key for a loopback endpoint (its isLocalEndpoint).
      const loopback = /^(localhost|127\.|\[?::1\]?$)/.test(new URL(baseURL).hostname) || new URL(baseURL).hostname.endsWith('.local');
      if (price?.auth === 'gcloud-adc') {
        // Minted per run; minting once here fails fast when there are no credentials.
        try {
          mintAdcToken();
        } catch {
          console.error(`${route.id} takes a token from Application Default Credentials, and gcloud could not mint one. Run \`gcloud auth application-default login\` first.`);
          return 2;
        }
      } else if (!loopback && !process.env[keyEnv]?.trim()) {
        console.error(`${route.id} needs its key in the environment variable ${keyEnv}, which is not set.`);
        return 2;
      }
      const base = compatEnv(childEnv ?? process.env, baseURL, keyEnv, price);
      childEnv = base;
      runEnv = () => envForRun(base, keyEnv, price);
    }
  }

  // Three repeats by default (STANDARD.md section 8): a single agent run is
  // not a result. The harness modes are deterministic, so one is enough.
  const repeats = Number.parseInt(arg(argv, '--repeats') ?? (mode === 'agent' ? '3' : '1'), 10);
  if (!Number.isInteger(repeats) || repeats < 1) {
    console.error('--repeats must be a positive integer');
    return 2;
  }

  let tasks = loadTasks(arg(argv, '--task'));
  if (tasks.length === 0) {
    console.error('no tasks matched');
    return 1;
  }
  if (mode === 'route') {
    // The router track (add-router-track): only route tasks have a router run path.
    tasks = tasks.filter((t) => t.manifest['mode'] === 'route');
    if (tasks.length === 0) {
      console.error('no route tasks matched');
      return 1;
    }
  } else {
    // A route task's subject is a router, never a model or a harness mode.
    tasks = tasks.filter((t) => t.manifest['mode'] !== 'route' || mode === 'noop' || mode === 'gold');
  }
  if (mode === 'agent') {
    // Only `do` has a run path. create and sync each drive a different
    // copperhead surface (tasks.md 6.2, 6.3), and running one through `do`
    // would measure the wrong thing.
    for (const t of tasks.filter((t) => t.manifest['mode'] !== 'do')) {
      console.log(`skip ${t.id}: mode ${t.manifest['mode']} has no agent run path yet; only do does`);
    }
    tasks = tasks.filter((t) => t.manifest['mode'] === 'do');
    if (tasks.length === 0) return 1;
  }

  // A suite that does not validate is never run against.
  const validation = validateSuite(REPO);
  if (!validation.ok) {
    console.error('suite validation failed; refusing to run');
    for (const f of validation.findings) console.error(`  ${f.where}: ${f.what}`);
    return 1;
  }

  if (argv.includes('--dry-run')) {
    printPlan(tasks, mode, repeats, route, pricing);
    return 0;
  }

  // Overridable so tests write to a temp directory rather than colliding with
  // the repository's append-only records, and with the preserved sandboxes.
  const resultsDir = path.resolve(REPO, arg(argv, '--results') ?? 'results');
  const sandboxesDir = path.resolve(REPO, arg(argv, '--sandboxes') ?? '.sandboxes');
  const date = new Date().toISOString().slice(0, 10);
  let failures = 0;

  if (route !== undefined) {
    const onInterrupt = (): void => {
      killActiveRuns();
      process.exit(130);
    };
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onInterrupt);
    printPlan(tasks, mode, repeats, route, pricing);
  }

  for (const task of tasks) {
    const fixtureDir = path.join(REPO, task.manifest['fixture'].path);
    const fixture = JSON.parse(readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8'));

    const gold = mode === 'gold' ? loadGold(task.id) : undefined;
    if (mode === 'gold' && !gold) {
      console.log(`skip ${task.id}: no reference solution at test/gold/${task.id}.json`);
      continue;
    }

    for (let i = 0; i < repeats; i += 1) {
      if (route !== undefined) {
        let env: NodeJS.ProcessEnv | undefined;
        try {
          env = runEnv();
        } catch (err) {
          // Every later run would fail the same way: stop cleanly, keeping the records already written.
          console.error(`\ncould not mint a credential for ${route.id}: ${(err as Error).message.split('\n')[0]}; stopping`);
          return 1;
        }
        const outcome = await runAgentOnce({ task, fixtureDir, fixture, route, resultsDir, sandboxesDir, date, env, pricing });
        if (outcome !== 'pass') failures += 1;
        if (outcome === 'session-limit') {
          console.error('\nthe saved login reached its usage limit; stopping, since every later run would end the same way');
          return 1;
        }
        continue;
      }

      if (mode === 'route') {
        const outcome = await runRouteOnce({ task, fixtureDir, fixture, resultsDir, sandboxesDir, date });
        if (outcome !== 'pass') failures += 1;
        continue;
      }

      const started = Date.now();
      const sandbox = materializeTask(task, fixtureDir, fixture);
      try {
        if (mode === 'noop') runNoop(sandbox, task);
        else if (gold) runGold(sandbox, task, gold, fixture);

        const score = await scoreSandbox(sandbox, task, fixture);
        const relDir = path.join(date, `harness-${mode}`, task.id);
        const repeat = nextRunIndex(resultsDir, relDir);
        const record = buildRecord(REPO, {
          taskId: task.id,
          tier: task.manifest['tier'],
          mode: task.manifest['mode'],
          expectedOutcome: task.manifest['expectedOutcome'],
          model: `harness:${mode}`,
          repeat,
          fixtureId: fixture['id'],
          fixtureSha256: fixture['sha256'],
          taskManifestHash: taskManifestHash(task.dir),
          baselineSha: sandbox.baselineSha,
          runMode: mode,
          llmCache: false,
          setupSkipped: sandbox.setupSkipped,
          durationMs: Date.now() - started,
          score,
        });

        const written = writeRecord(resultsDir, record, path.join(relDir, `run-${repeat}.json`));

        report(task, score, path.relative(REPO, written), sandbox);
        if (score.verdict !== 'pass') failures += 1;
      } finally {
        sandbox.cleanup();
      }
    }
  }

  return failures > 0 ? 1 : 0;
}

/** The run plan, printed before anything runs and as all of --dry-run (STANDARD.md section 3.3). */
function printPlan(tasks: Task[], mode: RunMode, repeats: number, route: ModelRoute | undefined, pricing?: PriceTable): void {
  const model = route?.id ?? `harness:${mode}`;
  console.log(`plan: ${tasks.length} task(s) x ${repeats} repeat(s) = ${tasks.length * repeats} run(s), mode=${mode}, model=${model}`);
  let worstSec = 0;
  for (const t of tasks) {
    const caps = t.manifest['caps'] ?? {};
    worstSec += (caps.wallClockSec ?? 0) * repeats;
    console.log(`  ${t.id}  [${t.manifest['tier']}]  ${t.assertions.length} assertions, caps ${caps.turns} turns / ${caps.wallClockSec} s`);
    if (route !== undefined && priceOf(pricing, route.id)?.auth === 'gcloud-adc' && (caps.wallClockSec ?? 0) > ADC_TOKEN_LIFETIME_SEC) {
      console.log(`    note: its ${caps.wallClockSec} s cap outlives a ${ADC_TOKEN_LIFETIME_SEC} s ADC token; a run that long would end unscoreable`);
    }
  }
  if (route === undefined) {
    console.log('estimated provider cost: $0.00 (no provider is called in this mode)');
    return;
  }
  console.log(`route: ${route.provider}, segment ${route.segment}, pinning ${route.pinning}`);
  console.log(`worst case wall clock: ${Math.ceil(worstSec / 60)} min, if every run reaches its cap`);
  const price = priceOf(pricing, route.id);
  if (route.segment === 'saved-login' || price === undefined) {
    console.log('estimated provider cost: not metered; a saved-login route records null cost (STANDARD.md section 10)');
  } else {
    console.log(
      `priced from pricing.json ${pricing?.tableVersion}: $${price.input} in / $${price.output} out per 1M tokens` +
        (price.cacheRead != null ? `, $${price.cacheRead} cached` : '') +
        '; no per-run estimate yet (tasks.md 3.3).',
    );
  }
}

/**
 * One agent run of one task: materialize, run copperhead, grade, preserve,
 * record. Returns the verdict, or `session-limit` when the login is spent,
 * or `harness-error` when the run left no evidence to grade.
 */
async function runAgentOnce(o: {
  task: Task;
  fixtureDir: string;
  fixture: Record<string, any>;
  route: ModelRoute;
  resultsDir: string;
  sandboxesDir: string;
  date: string;
  /** copperhead's CLI; tests pass a stub that writes the same transcript. */
  cli?: string | undefined;
  /** The environment copperhead runs in: a compat route's endpoint settings. */
  env?: NodeJS.ProcessEnv | undefined;
  pricing?: PriceTable | undefined;
}): Promise<string> {
  const { task, fixture, route } = o;
  const caps = task.manifest['caps'];
  const config = task.manifest['config'] ?? {};
  // caps.turns is the hard cap (STANDARD.md section 2.1); a config budget
  // below it still binds, as it would for a user.
  const maxTurns = Math.min(config.maxTurns ?? caps.turns, caps.turns);
  const maxRepairCycles = config.maxRepairCycles ?? 5;

  const relDir = path.join(o.date, modelSlug(route.id), task.id);
  const repeat = nextRunIndex(o.resultsDir, relDir);
  // The sandbox is kept, because an agent run cannot be re-materialized: a
  // record re-scores from the tree the run left (tasks.md 3.1, 4.5).
  const keepDir = path.join(o.sandboxesDir, relDir, `run-${repeat}`);
  if (existsSync(keepDir)) throw new Error(`a preserved sandbox already exists at ${path.relative(REPO, keepDir)}`);
  mkdirSync(path.dirname(keepDir), { recursive: true });

  const sandbox = materializeTask(task, o.fixtureDir, fixture);
  try {
    console.log(`\nRUN   ${task.id}  repeat ${repeat}  ${route.id}`);
    const run = await runCopperhead({
      sandboxDir: sandbox.dir,
      cli: o.cli ?? COPPERHEAD_CLI,
      model: route.id,
      request: task.manifest['request']?.prompt,
      maxTurns,
      wallClockMs: caps.wallClockSec * 1000,
      logFile: `${keepDir}.log`,
      env: o.env,
    });

    const transcript = Transcript.fromSandbox(sandbox.dir);
    const stats = runStatsOf(transcript, run.capExceeded, { maxTurns, maxRepairCycles });
    const runStart = transcript.of('run-start')[0];
    const filesTouched = new DiffEvidence(sandbox.dir, sandbox.baselineSha).changed();

    cpSync(sandbox.dir, keepDir, { recursive: true, verbatimSymlinks: true });
    writeFileSync(
      `${keepDir}.runner.json`,
      `${JSON.stringify(
        {
          task: task.id,
          model: route.id,
          copperhead: copperheadVersion(REPO),
          providerRuntime: providerRuntime(REPO, route.provider),
          // Local evidence only, never in the record: which endpoint answered.
          endpointHost: o.env?.['COPPERHEAD_BASE_URL'] ? new URL(o.env['COPPERHEAD_BASE_URL']).hostname : null,
          compatApi: o.env?.['COPPERHEAD_BASE_URL'] ? (o.env['COPPERHEAD_COMPAT_API'] ?? null) : null,
          maxTurns,
          wallClockSec: caps.wallClockSec,
          exitCode: run.exitCode,
          signal: run.signal,
          capExceeded: run.capExceeded,
          durationMs: run.durationMs,
        },
        null,
        2,
      )}\n`,
    );

    if (stats === undefined) {
      // copperhead exited without a run-end and was not capped: it crashed or
      // was killed from outside. That is a harness failure, not a model
      // outcome, so no record is written; the sandbox and log are kept.
      console.error(`HARNESS ERROR  ${task.id}: copperhead exited (code ${run.exitCode}, signal ${run.signal}) without a run-end event`);
      console.error(`  log ${path.relative(REPO, `${keepDir}.log`)}`);
      return 'harness-error';
    }

    const score = await scoreSandbox(sandbox, task, fixture, stats.exitPath);
    const transcriptFile = transcriptFileOf(keepDir);
    // A saved-login route has no per-token price (D9). A priced route is costed
    // from copperhead's own run-end figures; a run capped before it wrote one
    // has no figures to cost, so its cost is unknown, not zero.
    const price = route.segment === 'saved-login' ? undefined : priceOf(o.pricing, route.id);
    const runCost = price === undefined ? null : costOfRun(transcript.runEnd(), price);
    const tableVersion = price === undefined ? null : (o.pricing?.tableVersion ?? null);
    const cost = { usd: runCost === null ? null : runCost.usd, priceTableVersion: tableVersion };
    const agent: AgentRecordInput = {
      model: {
        id: route.id,
        provider: typeof runStart?.['provider'] === 'string' ? (runStart['provider'] as string) : route.provider,
        selectionSource: 'flag',
        segment: route.segment,
        pinning: route.pinning,
      },
      cost,
      stats: { ...stats, filesTouched },
      artifacts: {
        transcriptPath: path.relative(REPO, transcriptFile ?? path.join(keepDir, '.copperhead', 'runs')),
        sandboxPreserved: true,
        sandboxPath: path.relative(REPO, keepDir),
      },
    };
    const record = buildRecord(REPO, {
      taskId: task.id,
      tier: task.manifest['tier'],
      mode: task.manifest['mode'],
      expectedOutcome: task.manifest['expectedOutcome'],
      model: route.id,
      repeat,
      fixtureId: fixture['id'],
      fixtureSha256: fixture['sha256'],
      taskManifestHash: taskManifestHash(task.dir),
      baselineSha: sandbox.baselineSha,
      runMode: 'agent',
      llmCache: false,
      setupSkipped: sandbox.setupSkipped,
      durationMs: run.durationMs,
      score,
      agent,
    });
    const written = writeRecord(o.resultsDir, record, path.join(relDir, `run-${repeat}.json`));

    report(task, score, path.relative(REPO, written), sandbox);
    console.log(
      `  exit ${stats.exitPath}, ${stats.turnsUsed}/${stats.maxTurns} turns, ${stats.repairCyclesUsed} repair cycle(s), ` +
        `${(run.durationMs / 1000).toFixed(0)} s, sandbox ${path.relative(REPO, keepDir)}`,
    );
    if (runCost === null && price?.uncostedBecause) console.log(`  cost not recorded: ${price.uncostedBecause}`);
    if (runCost !== null) {
      console.log(`  cost $${runCost.usd.toFixed(4)}${runCost.bound === null ? '' : `, ${runCost.bound === 'upper' ? 'an upper bound' : 'approximate'}: ${runCost.reason}`}`);
    }
    if (INFRASTRUCTURE_EXITS.has(stats.exitPath) && score.verdict === 'unscoreable') {
      console.log(`  ${stats.exitPath}: the provider ended the run, so it is unscoreable and stays out of every pass rate`);
    }
    return stats.exitPath === 'session-limit' ? 'session-limit' : score.verdict;
  } finally {
    sandbox.cleanup();
  }
}

/**
 * One router run of one route task (add-router-track R3): materialize,
 * `copperhead route --write --json`, preserve, grade, record. The subject is
 * the router copperhead drove, named from its transcript; cost is zero and
 * the wall clock is recorded. Returns the verdict, or `harness-error` when the
 * run left no run-end to grade.
 */
async function runRouteOnce(o: {
  task: Task;
  fixtureDir: string;
  fixture: Record<string, any>;
  resultsDir: string;
  sandboxesDir: string;
  date: string;
  cli?: string;
}): Promise<string> {
  const { task, fixture } = o;
  const caps = task.manifest['caps'];
  const env = process.env;
  const sandbox = materializeTask(task, o.fixtureDir, fixture);
  try {
    const jar = routerJar(sandbox.dir, env);
    const stampJar = jarSha256(jar);
    const stampJava = javaMajor(env);
    // the subject is known only after the run; the sandbox path is keyed by it
    const tmpLog = path.join(sandbox.dir, '..', `${path.basename(sandbox.dir)}.route.log`);
    console.log(`\nRUN   ${task.id}  router`);
    const run = await runRouter({ sandboxDir: sandbox.dir, cli: o.cli ?? COPPERHEAD_CLI, wallClockMs: caps.wallClockSec * 1000, logFile: tmpLog, env });

    const transcript = Transcript.fromSandbox(sandbox.dir);
    const runEnd = transcript.runEnd() as Record<string, any> | undefined;
    const router = (transcript.of('router').at(-1) ?? {}) as Record<string, any>;
    const engine = typeof router['engine'] === 'string' ? router['engine'] : 'unknown';
    const version = typeof router['version'] === 'string' ? router['version'] : null;
    const subject = routerSubject(engine, version);
    const relDir = path.join(o.date, modelSlug(subject), task.id);
    const repeat = nextRunIndex(o.resultsDir, relDir);
    const keepDir = path.join(o.sandboxesDir, relDir, `run-${repeat}`);
    if (existsSync(keepDir)) throw new Error(`a preserved sandbox already exists at ${path.relative(REPO, keepDir)}`);
    mkdirSync(path.dirname(keepDir), { recursive: true });
    cpSync(sandbox.dir, keepDir, { recursive: true, verbatimSymlinks: true });
    cpSync(tmpLog, `${keepDir}.log`);

    if (runEnd === undefined && !run.capExceeded) {
      console.error(`HARNESS ERROR  ${task.id}: copperhead route exited (code ${run.exitCode}, signal ${run.signal}) without a run-end event`);
      console.error(`  log ${path.relative(REPO, `${keepDir}.log`)}`);
      return 'harness-error';
    }
    const exitPath = run.capExceeded ? 'cap-exceeded' : String(runEnd?.['exitPath'] ?? 'unknown');
    const score = await scoreSandbox(sandbox, task, fixture, exitPath);
    const int = (v: unknown): number | null => (typeof v === 'number' ? v : null);
    const record = buildRecord(REPO, {
      taskId: task.id,
      tier: task.manifest['tier'],
      mode: task.manifest['mode'],
      expectedOutcome: task.manifest['expectedOutcome'],
      model: subject,
      repeat,
      fixtureId: fixture['id'],
      fixtureSha256: fixture['sha256'],
      taskManifestHash: taskManifestHash(task.dir),
      baselineSha: sandbox.baselineSha,
      runMode: 'route',
      llmCache: false,
      setupSkipped: sandbox.setupSkipped,
      durationMs: run.durationMs,
      score,
      router: {
        engine,
        version,
        threads: int(router['threads']),
        maxPasses: int(router['maxPasses']),
        dsnSha256: typeof router['dsnSha256'] === 'string' ? router['dsnSha256'] : null,
        sesSha256: typeof router['sesSha256'] === 'string' ? router['sesSha256'] : null,
        jarSha256: stampJar,
        javaMajor: stampJava,
        outcome: typeof router['outcome'] === 'string' ? router['outcome'] : 'failed',
        written: runEnd?.['written'] === true,
        unroutedBefore: int(router['unroutedBefore']),
        unroutedAfter: int(router['unroutedAfter']),
        added: (runEnd?.['added'] as { segments: number; arcs: number; vias: number } | null | undefined) ?? null,
        introduced: Array.isArray(runEnd?.['introduced']) ? (runEnd!['introduced'] as string[]) : [],
        wallClockMs: run.durationMs,
        sandboxPath: path.relative(REPO, keepDir),
      },
    });
    const written = writeRecord(o.resultsDir, record, path.join(relDir, `run-${repeat}.json`));
    report(task, score, path.relative(REPO, written), sandbox);
    const before = int(router['unroutedBefore']);
    const after = int(router['unroutedAfter']);
    console.log(
      `  exit ${exitPath}, ${subject}, unrouted ${before ?? '?'} -> ${after ?? '?'}, ${(run.durationMs / 1000).toFixed(0)} s, sandbox ${path.relative(REPO, keepDir)}`,
    );
    return score.verdict;
  } finally {
    sandbox.cleanup();
  }
}

/**
 * Re-score published records with no provider and no network (STANDARD.md
 * section 14). The provider-free run modes are deterministic, so reproduction
 * means re-materializing each recorded run and checking that every assertion
 * outcome comes back identical. A drift here means a published number can no
 * longer be reproduced from the repository, which is the claim this project
 * rests on.
 *
 * A record whose comparability stamp disagrees with this environment or with
 * the checked-out suite is not re-scored: it is reported as not comparable,
 * the same rule the leaderboard applies (STANDARD.md section 9). Comparing it
 * anyway would report an environment difference as a failed reproduction.
 */
async function rescore(dir: string): Promise<number> {
  if (!existsSync(dir)) {
    console.error(`no such results directory: ${path.relative(REPO, dir)}`);
    return 1;
  }
  const records = loadRecords(dir);
  const here = detectKicadCliVersion();

  let drift = 0;
  let skipped = 0;
  for (const { record: rec, relPath } of records) {
    const label = path.relative(REPO, path.join(dir, relPath));
    const taskId = rec.task.id;
    const runMode = rec.run.runMode;
    const stamp = rec.comparability;

    const why: string[] = [];
    if (stamp.schemaVersion !== SCHEMA_VERSION) why.push(`schemaVersion ${stamp.schemaVersion} ≠ ${SCHEMA_VERSION}`);
    const suite = suiteVersionFor(rec.task.mode);
    if (stamp.suiteVersion !== suite) why.push(`suiteVersion ${stamp.suiteVersion} ≠ ${suite}`);
    if (kicadMajor(stamp.kicadCliVersion) !== kicadMajor(here)) {
      why.push(`recorded under kicad-cli ${stamp.kicadCliVersion ?? 'none'}, this environment has ${here ?? 'none'}`);
    }
    if (rec.run.setupSkipped.length > 0) {
      why.push(`setup was skipped when the record was written: ${rec.run.setupSkipped.map((s) => s.command).join(', ')}`);
    }
    // An agent run is not deterministic: it re-scores from the sandbox and
    // transcript preserved when it ran, never from a fresh run.
    const preserved = runMode === 'agent' ? rec.artifacts?.sandboxPath ?? null : null;
    if (runMode === 'agent' && (preserved === null || !existsSync(path.resolve(REPO, preserved)))) {
      why.push('agent record has no preserved sandbox to re-score from');
    }
    const [task] = loadTasks(taskId);
    if (!task) why.push('task no longer exists in the suite');
    else if (taskManifestHash(task.dir) !== stamp.taskManifestHash) why.push('task manifest changed since the record was written');
    if (why.length > 0 || !task) {
      console.log(`SKIP  ${label}  not comparable: ${why.join('; ')}`);
      skipped += 1;
      continue;
    }

    const fixtureDir = path.join(REPO, task.manifest['fixture'].path);
    const fixture = JSON.parse(readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8'));
    const sandbox: Sandbox =
      preserved !== null
        ? { dir: path.resolve(REPO, preserved), baselineSha: rec.run.baselineSha, setupSkipped: rec.run.setupSkipped, cleanup: () => {} }
        : materializeTask(task, fixtureDir, fixture);
    try {
      if (runMode === 'noop') runNoop(sandbox, task);
      else if (runMode === 'gold') {
        const gold = loadGold(task.id);
        if (!gold) throw new Error(`no reference solution for ${task.id}`);
        runGold(sandbox, task, gold, fixture);
      }
      // An agent run the runner capped has no run-end; its exit path is the record's.
      const score = await scoreSandbox(sandbox, task, fixture, runMode === 'agent' ? rec.stats?.exitPath : undefined);

      const before = (rec.assertions as Outcome[]).map((o) => `${o.id}=${o.status}`).join(',');
      const after = score.outcomes.map((o) => `${o.id}=${o.status}`).join(',');
      const ok = before === after && rec.verdict === score.verdict;
      console.log(`${ok ? 'ok    ' : 'DRIFT '}${label}  ${score.verdict}`);
      if (!ok) {
        console.error(`  recorded ${rec.verdict}: ${before}`);
        console.error(`  now      ${score.verdict}: ${after}`);
        drift += 1;
      }
    } finally {
      sandbox.cleanup();
    }
  }

  console.log(
    `\n${records.length} record(s): ${records.length - skipped} re-scored, ${skipped} not comparable, ${drift} drift(s), no provider and no network`,
  );
  return drift > 0 ? 1 : 0;
}

function report(task: Task, score: Score, recordPath: string, sandbox: Sandbox): void {
  const tag = { pass: 'PASS', fail: 'FAIL', unscoreable: 'UNSCOREABLE' }[score.verdict];
  console.log(`\n${tag}  ${task.id}`);
  for (const s of sandbox.setupSkipped) {
    // Loud, because a run whose declared setup did not happen did not start
    // from the state the task assumes. Such a record must never be compared
    // against one from a complete environment.
    console.log(`  WARN setup "${s.command}" was skipped: ${s.reason}`);
  }
  for (const o of score.outcomes) {
    const mark = { pass: ' ok ', fail: 'FAIL', unevaluable: ' -- ' }[o.status];
    console.log(`  ${mark} ${o.id.padEnd(28)} ${o.detail}`);
  }
  console.log(`  partial credit ${(score.partialCredit * 100).toFixed(0)}%` +
    (score.failureCategory ? `, category ${score.failureCategory}` : ''));
  console.log(`  record ${recordPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

export { loadTasks, runAgentOnce, scoreSandbox };
