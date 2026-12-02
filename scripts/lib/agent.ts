// Agent runs (tasks.md 3.2): copperhead driven as a subprocess, the way a user
// runs it, against a materialized sandbox.
//
// The runner never calls a model itself. It hands the task's request to
// `copperhead do` with the model under test, and copperhead's own provider
// routing serves it: `claude-code:<id>` runs the model through the Claude
// Agent SDK on the machine's saved Claude Code login, with no API key, exactly
// as `copperhead do --model claude-code:<id>` does for a user. Grading then
// reads the sandbox, the diff and the transcript like any other run.
//
// The subprocess handling follows thegoodengineer's runner in copperbench
// PR #1 (src/runner/run.ts): the turn cap goes to copperhead's own
// `--max-turns`, and the wall-clock cap, which copperhead does not have, is
// enforced here by killing the run's whole process group.

import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import type { Transcript } from './evidence.ts';

// ---------------------------------------------------------------------------
// Model routes
// ---------------------------------------------------------------------------

export type Segment = 'api-frontier' | 'api-cheap' | 'open-weight-hosted' | 'open-weight-self-hosted' | 'saved-login';

export interface ModelRoute {
  /** The id passed to copperhead's `--model`, verbatim. */
  id: string;
  /** copperhead's provider for that id. */
  provider: string;
  segment: Segment;
  pinning: 'strong' | 'weak';
}

/**
 * The saved-login routes copperhead serves without an API key
 * (`resolveModel` in copperhead's src/config.ts). Each reports `null` cost and
 * weak pinning (STANDARD.md section 10): the login, not the run, decides which
 * build of the model answers, and its token accounting is the CLI's.
 */
const SAVED_LOGIN = ['claude-code', 'codex', 'cursor'] as const;

/** One priced model in pricing.json (STANDARD.md section 10), USD per 1M tokens. */
export interface PriceEntry {
  segment: Segment;
  pinning: 'strong' | 'weak';
  input: number | null;
  output: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  /** Rates for a turn whose input exceeds `aboveTokens`. */
  longContext?: { aboveTokens: number; input: number; output: number; cacheRead?: number | null; cacheWrite?: number | null };
  /** Hostname suffixes the prices hold for; a compat run on any other host is refused. */
  hostSuffixes?: string[];
  /**
   * The OpenAI API the compat endpoint is reached over: `chat` (Chat
   * Completions, the default) or `responses`. Part of the endpoint the entry
   * names: some reasoning models take function tools only on `responses`.
   */
  api?: 'chat' | 'responses';
  /**
   * How the runner gets the endpoint's credential. `env` (the default): the
   * key is already in the variable COPPERHEAD_API_KEY_ENV names. `gcloud-adc`:
   * the endpoint takes a short-lived OAuth token (Vertex AI), which the runner
   * mints from Application Default Credentials before every run, so each run
   * starts with a fresh token however long the matrix is. copperhead reads
   * the token once, so a single run that outlives it (ADC_TOKEN_LIFETIME_SEC)
   * ends in provider-error and is recorded unscoreable, never as a model
   * failure; the plan warns when a task's wall-clock cap allows that. The
   * token goes only into copperhead's environment, never into a record or a
   * log.
   */
  auth?: 'env' | 'gcloud-adc';
  /**
   * Why copperhead's figures cannot price this route, when they cannot. Such a
   * run records a null cost rather than a figure known to be wrong; the
   * leaderboard shows no cost for it.
   */
  uncostedBecause?: string;
}

/**
 * The environment a compat run's copperhead gets: the endpoint, the name of
 * the key's variable, and the API, each set explicitly. The API comes from the
 * price entry, so an exported COPPERHEAD_COMPAT_API cannot change what a
 * recorded run measured.
 */
export function compatEnv(base: NodeJS.ProcessEnv, baseURL: string, keyEnv: string, price: PriceEntry | undefined): NodeJS.ProcessEnv {
  return { ...base, COPPERHEAD_BASE_URL: baseURL, COPPERHEAD_API_KEY_ENV: keyEnv, COPPERHEAD_COMPAT_API: price?.api ?? 'chat' };
}

/** How long an Application Default Credentials access token lasts (Google issues them for an hour). */
export const ADC_TOKEN_LIFETIME_SEC = 3600;

/** A Vertex AI access token from Application Default Credentials (`gcloud auth application-default login`). */
export function mintAdcToken(): string {
  const token = execFileSync('gcloud', ['auth', 'application-default', 'print-access-token'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // A gcloud stalled on the network must not hang the runner.
    timeout: 60_000,
  }).trim();
  if (!token) throw new Error('gcloud printed no access token');
  return token;
}

/**
 * The environment for one run: for an entry whose credential is minted
 * (`auth: gcloud-adc`), a fresh token in the key variable; otherwise `env` as
 * it is.
 */
export function envForRun(env: NodeJS.ProcessEnv, keyEnv: string, price: PriceEntry | undefined, mint: () => string = mintAdcToken): NodeJS.ProcessEnv {
  return price?.auth === 'gcloud-adc' ? { ...env, [keyEnv]: mint() } : env;
}

/**
 * Credentials a route must not see. copperhead fails a rate-limited direct
 * Anthropic run over to OpenAI whenever OPENAI_API_KEY is set (its
 * otherProvider), which would put another model's turns in the record; and a
 * saved-login run handed an API key may be served through the key rather than
 * the login it is recorded as. Each route gets an environment without them.
 */
const FOREIGN_KEYS: Record<string, string[]> = {
  // The direct route is keyed by ANTHROPIC_API_KEY alone; a bearer token
  // would be sent beside it.
  anthropic: ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  // The saved login is what a claude-code record names. An API key, a bearer
  // token, another endpoint, or a switch to Bedrock or Vertex would each serve
  // the run through something else. (CLAUDE_CODE_OAUTH_TOKEN stays: it is a
  // subscription login token.)
  'claude-code': ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
  codex: ['OPENAI_API_KEY'],
};

/** `env` without the credentials `provider` must not see (FOREIGN_KEYS). */
export function routeEnv(env: NodeJS.ProcessEnv, provider: string): NodeJS.ProcessEnv {
  const drop = FOREIGN_KEYS[provider];
  if (drop === undefined) return env;
  const out = { ...env };
  for (const k of drop) delete out[k];
  return out;
}

/** Whether a base URL's host is one the price entry was read for. */
export function priceCoversHost(price: PriceEntry, baseURL: string): boolean {
  if (price.hostSuffixes === undefined || price.hostSuffixes.length === 0) return true;
  let host: string;
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return false;
  }
  return price.hostSuffixes.some((s) => host === s.replace(/^\./, '') || host.endsWith(s.startsWith('.') ? s : `.${s}`));
}

export interface PriceTable {
  tableVersion: string;
  models: Record<string, PriceEntry | string>;
}

/** pricing.json as the runner reads it. */
export function loadPricing(repoRoot: string): PriceTable {
  return JSON.parse(readFileSync(path.join(repoRoot, 'pricing.json'), 'utf8')) as PriceTable;
}

/** The price entry for a model id, or undefined when the table has none (or only a comment). */
export function priceOf(pricing: PriceTable | undefined, model: string): PriceEntry | undefined {
  const row = pricing?.models[model];
  return row !== undefined && typeof row !== 'string' ? row : undefined;
}

/**
 * How a model id routes, or why the runner cannot run it.
 *
 * - Saved-login routes (`claude-code:<id>`, `codex:<id>`, `cursor:<id>`) run
 *   on the machine's login and record null cost.
 * - `compat:<id>` is copperhead's OpenAI-compatible route, which reaches Azure
 *   OpenAI and other hosted endpoints through COPPERHEAD_BASE_URL. It runs only
 *   when pricing.json prices that exact id, because an uncosted API record
 *   would sit in the wrong table (D9); the entry names its segment and pinning.
 * - Anything else, a direct API id among them, is refused until it is priced
 *   and routed (tasks.md 3.3).
 */
export function routeOf(model: string, pricing?: PriceTable): ModelRoute | { unsupported: string } {
  const prefix = SAVED_LOGIN.find((p) => model === p || model.startsWith(`${p}:`));
  if (prefix !== undefined) return { id: model, provider: prefix, segment: 'saved-login', pinning: 'weak' };
  // A bare claude-* id is copperhead's direct Anthropic API route, keyed by
  // ANTHROPIC_API_KEY; it runs only when priced (D28).
  if (/^claude-/.test(model)) {
    const price = priceOf(pricing, model);
    if (price === undefined || price.input === null || price.output === null) {
      return { unsupported: `${model} has no price in pricing.json; add the Anthropic API's per-token prices before running it.` };
    }
    return { id: model, provider: 'anthropic', segment: price.segment, pinning: price.pinning };
  }
  if (model.startsWith('compat:') && model.length > 'compat:'.length) {
    const price = priceOf(pricing, model);
    if (price === undefined || price.input === null || price.output === null) {
      return { unsupported: `${model} has no price in pricing.json; add an entry with its endpoint's per-token prices before running it.` };
    }
    return { id: model, provider: 'openai-compat', segment: price.segment, pinning: price.pinning };
  }
  return {
    unsupported:
      `${model} is neither a saved-login route (${SAVED_LOGIN.map((p) => `${p}:<id>`).join(', ')}), a priced claude-<id> ` +
      'Anthropic API route, nor a priced compat:<id> route.',
  };
}

/**
 * A run's cost from copperhead's run-end figures and one price entry. Each
 * turn is priced on its own, so a turn whose input crosses the long-context
 * threshold pays the long-context rates. Cached and written tokens are a
 * subset of input; where copperhead did not report them (0.13.0 never does),
 * every input token is priced at the uncached rate and `exact` is false: the
 * figure is an upper bound.
 */
export interface RunCost {
  usd: number;
  /** True when every figure the price needs was reported. */
  exact: boolean;
  /** Why the figure is not exact; null when it is. */
  bound: 'upper' | 'approximate' | null;
  reason: string | null;
}

export function costOfRun(runEnd: Record<string, unknown> | undefined, price: PriceEntry): RunCost | null {
  if (runEnd === undefined || price.input === null || price.output === null || price.uncostedBecause) return null;
  type TurnFigures = { in: number; out: number; cached: number | undefined; written: number | undefined };
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const perTurn = Array.isArray(runEnd['perTurn']) ? (runEnd['perTurn'] as Array<Record<string, unknown>>) : [];
  const turns: TurnFigures[] =
    perTurn.length > 0
      ? perTurn.map((t) => ({ in: num(t['in']) ?? 0, out: num(t['out']) ?? 0, cached: num(t['cached']), written: num(t['written']) }))
      : [{ in: num(runEnd['tokensIn']) ?? 0, out: num(runEnd['tokensOut']) ?? 0, cached: num(runEnd['cachedTokensIn']), written: num(runEnd['cacheWriteTokensIn']) }];
  let usd = 0;
  // With only run totals, no turn's size is known, so the long-context rates
  // cannot be applied: the figure is approximate, possibly low, for a model
  // that has them.
  const totalsOnly = perTurn.length === 0 && price.longContext !== undefined;
  let unreported = false;
  for (const t of turns) {
    const long = perTurn.length > 0 && price.longContext !== undefined && t.in > price.longContext.aboveTokens ? price.longContext : undefined;
    const rate = { input: long?.input ?? (price.input as number), output: long?.output ?? (price.output as number) };
    const cacheRead = (long ? long.cacheRead : price.cacheRead) ?? rate.input;
    const cacheWrite = (long ? long.cacheWrite : price.cacheWrite) ?? rate.input;
    const cached = Math.min(t.cached ?? 0, t.in);
    const written = Math.min(t.written ?? 0, t.in - cached);
    // Input whose cache treatment was not reported is priced at the dearest
    // rate it could have been billed at: uncached, or written to the cache
    // where the endpoint charges writes above input. That keeps the figure a
    // true upper bound rather than a guess that may land low.
    const writesUnreported = t.written === undefined && price.cacheWrite != null;
    if (t.cached === undefined || writesUnreported) unreported = true;
    const rest = t.in - cached - written;
    const restRate = writesUnreported ? Math.max(rate.input, cacheWrite) : rate.input;
    usd += (rest * restRate + cached * cacheRead + written * cacheWrite + t.out * rate.output) / 1_000_000;
  }
  const out = (bound: RunCost['bound'], reason: string | null): RunCost => ({ usd: Number(usd.toFixed(6)), exact: bound === null, bound, reason });
  if (totalsOnly) return out('approximate', 'copperhead gave only run totals, so no turn could be priced at the long-context rates');
  if (unreported) {
    return out('upper', 'copperhead did not report how input was served from the prompt cache, so unreported input is priced at the dearest rate it could have been billed at');
  }
  return out(null, null);
}

/** A model id as one path segment of results/<date>/<model>/: `claude-code:claude-opus-5-5` → `claude-code-claude-opus-5-5`. */
export function modelSlug(model: string): string {
  return model.replace(/[^A-Za-z0-9._-]+/g, '-');
}

// ---------------------------------------------------------------------------
// Running copperhead
// ---------------------------------------------------------------------------

export interface AgentRunOptions {
  /** The materialized sandbox: copperhead's working directory and `--repo`. */
  sandboxDir: string;
  /** copperhead's dist/cli.js. Tests substitute a stub that speaks the same transcript. */
  cli: string;
  model: string;
  request: string;
  maxTurns: number;
  wallClockMs: number;
  /** copperhead's stdout and stderr, kept for debugging. Never evidence (STANDARD.md section 4). */
  logFile: string;
  env?: NodeJS.ProcessEnv | undefined;
  /** Grace between SIGTERM and SIGKILL when the wall-clock cap fires. */
  killGraceMs?: number | undefined;
}

export interface AgentRunResult {
  /** True when the runner killed the run at its wall-clock cap. */
  capExceeded: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
}

/** Signal a process group, ignoring one that has already gone. */
function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already exited.
  }
}

/**
 * Process groups of runs in flight. A run is detached into its own group, so
 * interrupting the runner would otherwise leave it running against a sandbox
 * nobody will score.
 */
const live = new Set<number>();

/** Kill every run in flight. The runner calls this when it is interrupted. */
export function killActiveRuns(): void {
  for (const pid of live) killGroup(pid, 'SIGKILL');
  live.clear();
}

/**
 * Run `copperhead do` once. copperhead is told the model, the request and the
 * turn cap, and nothing else: no `--allow-dirty` (STANDARD.md section 3.3),
 * no `--interactive`, and stdin closed, which keeps copperhead's
 * budget-extension prompt off because it asks only on a TTY. `--plain`
 * selects copperhead's log-style output, which reads cleanly in the log file.
 */
export function runCopperhead(opts: AgentRunOptions): Promise<AgentRunResult> {
  return spawnCapped(
    [opts.cli, '--repo', opts.sandboxDir, '--plain', 'do', opts.request, '--model', opts.model, '--max-turns', String(opts.maxTurns)],
    opts,
  );
}

/**
 * Run copperhead (`node <cli> ...args`) in its own process group under a
 * wall-clock cap: SIGTERM at the cap, SIGKILL after the grace, and whatever
 * the run left behind is killed when it exits. Shared by agent runs and router
 * runs (add-router-track), so both are capped the same way.
 */
export function spawnCapped(
  args: string[],
  opts: { sandboxDir: string; logFile: string; wallClockMs: number; env?: NodeJS.ProcessEnv | undefined; killGraceMs?: number | undefined },
): Promise<AgentRunResult> {
  const log = openSync(opts.logFile, 'w');
  const started = Date.now();
  const child = spawn(process.execPath, args, {
    cwd: opts.sandboxDir,
    env: opts.env ?? process.env,
    stdio: ['ignore', log, log],
    // Its own process group, so the cap reaches kicad-cli and the Claude Code
    // process the Agent SDK spawns, not just copperhead.
    detached: true,
  });

  if (child.pid !== undefined) live.add(child.pid);

  return new Promise((resolve, reject) => {
    let capExceeded = false;
    let escalate: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      capExceeded = true;
      if (child.pid === undefined) return;
      killGroup(child.pid, 'SIGTERM');
      escalate = setTimeout(() => killGroup(child.pid as number, 'SIGKILL'), opts.killGraceMs ?? 10_000);
    }, opts.wallClockMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      if (child.pid !== undefined) live.delete(child.pid);
      closeSync(log);
      reject(err);
    });
    child.on('exit', (exitCode, signal) => {
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      // Anything copperhead left running belongs to a run that is over.
      if (child.pid !== undefined) {
        killGroup(child.pid, 'SIGKILL');
        live.delete(child.pid);
      }
      closeSync(log);
      resolve({ capExceeded, exitCode, signal, durationMs: Date.now() - started });
    });
  });
}

// ---------------------------------------------------------------------------
// Reading the run back
// ---------------------------------------------------------------------------

/** copperhead's exit paths (src/agent/transcript.ts), plus the runner's own `cap-exceeded`. */
export const EXIT_PATHS = [
  'done',
  'refused',
  'turn-budget-exhausted',
  'repair-cycles-exhausted',
  'commit-failed',
  'provider-error',
  'session-limit',
  'stalled',
  'cap-exceeded',
] as const;

export interface RunStats {
  exitPath: (typeof EXIT_PATHS)[number];
  turnsUsed: number;
  maxTurns: number;
  repairCyclesUsed: number;
  maxRepairCycles: number;
  tokensIn: number;
  tokensOut: number;
}

function int(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
}

/**
 * The run's stats, from copperhead's `run-end` event. A run killed at its cap
 * wrote no run-end, so its stats are what the transcript shows: the turns it
 * took (one `assistant` event each) against the caps it ran under. Its token
 * counts are unknown and recorded as 0; saved-login runs carry no cost either
 * way. Returns undefined when the run neither ended nor was capped, which is
 * not a model outcome.
 */
export function runStatsOf(
  transcript: Transcript,
  capExceeded: boolean,
  caps: { maxTurns: number; maxRepairCycles: number },
): RunStats | undefined {
  const end = transcript.runEnd();
  if (end !== undefined && !capExceeded) {
    const exitPath = end['exitPath'];
    if (typeof exitPath !== 'string' || !(EXIT_PATHS as readonly string[]).includes(exitPath)) return undefined;
    return {
      exitPath: exitPath as RunStats['exitPath'],
      turnsUsed: int(end['turnsUsed']),
      maxTurns: Math.max(1, int(end['maxTurns']) || caps.maxTurns),
      repairCyclesUsed: int(end['repairCyclesUsed']),
      maxRepairCycles: int(end['maxRepairCycles']),
      tokensIn: int(end['tokensIn']),
      tokensOut: int(end['tokensOut']),
    };
  }
  if (!capExceeded) return undefined;
  return {
    exitPath: 'cap-exceeded',
    turnsUsed: transcript.of('assistant').length,
    maxTurns: caps.maxTurns,
    repairCyclesUsed: 0,
    maxRepairCycles: caps.maxRepairCycles,
    tokensIn: 0,
    tokensOut: 0,
  };
}

/** The run's transcript file, newest run directory wins (as Transcript.fromSandbox reads it). */
export function transcriptFileOf(sandboxDir: string): string | undefined {
  const runsDir = path.join(sandboxDir, '.copperhead', 'runs');
  if (!existsSync(runsDir)) return undefined;
  const stamps = readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const latest = stamps[stamps.length - 1];
  if (latest === undefined) return undefined;
  const file = path.join(runsDir, latest, 'transcript.jsonl');
  return existsSync(file) ? file : undefined;
}

/**
 * The provider runtime a saved-login route ran on, stamped beside the run's
 * evidence. For `claude-code` that is the Agent SDK, which bundles the Claude
 * Code CLI that serves the model, so it is as much the run's environment as
 * the copperhead version.
 */
export function providerRuntime(repoRoot: string, provider: string): Record<string, string | null> {
  const version = (pkg: string): string | null => {
    try {
      const file = path.join(repoRoot, 'node_modules', ...pkg.split('/'), 'package.json');
      return (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version ?? null;
    } catch {
      return null;
    }
  };
  if (provider === 'claude-code') return { '@anthropic-ai/claude-agent-sdk': version('@anthropic-ai/claude-agent-sdk') };
  if (provider === 'codex') return { '@openai/codex-sdk': version('@openai/codex-sdk') };
  if (provider === 'anthropic') return { '@anthropic-ai/sdk': version('@anthropic-ai/sdk') };
  return {};
}
