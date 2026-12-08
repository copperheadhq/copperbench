// The three evidence sources, and exactly three (STANDARD.md section 4, D3).
//
//   1. Sandbox end state, via copperhead's read-only s-expression parser.
//   2. The diff against the run's baseline commit, plus untracked files.
//   3. The transcript, including run-start and run-end.
//
// CLI stdout and stderr are NOT evidence. Output formatting is presentation and
// may change without a spec change, so grading against it would score cosmetic
// edits as behavior regressions. The transcript is the contract surface.
//
// All three are files on disk, which is what makes re-scoring possible with no
// provider and no network.

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';

import { listNets, listSymbols } from 'copperhead/dist/kicad/sexp.js';

import { baselineLineCount, baselineText, changedPaths, commitsSince, diffStatFor, treeIsByteIdenticalTo } from './git.ts';
import { exportNetlist, type Netlist } from './netlist.ts';

// ---------------------------------------------------------------------------
// 1. Sandbox end state
// ---------------------------------------------------------------------------

export interface SymbolInfo {
  ref: string;
  value: string;
  footprint?: string | undefined;
}

export class EndState {
  constructor(
    readonly dir: string,
    /** Path to the root schematic, relative to the sandbox. */
    readonly schematicPath: string,
  ) {}

  private netsCache: string[] | undefined;
  private symbolsCache: SymbolInfo[] | undefined;

  get schematicAbs(): string {
    return path.join(this.dir, this.schematicPath);
  }

  async nets(): Promise<string[]> {
    if (this.netsCache === undefined) {
      this.netsCache = existsSync(this.schematicAbs) ? await listNets(this.schematicAbs) : [];
    }
    return this.netsCache;
  }

  async symbols(): Promise<SymbolInfo[]> {
    if (this.symbolsCache === undefined) {
      this.symbolsCache = existsSync(this.schematicAbs)
        ? ((await listSymbols(this.schematicAbs)) as SymbolInfo[])
        : [];
    }
    return this.symbolsCache;
  }

  private netlistCache: Netlist | null | undefined;

  /**
   * The end-state netlist from the reference kicad-cli, or null when the
   * schematic will not export. Callers check `Evidence.kicadAvailable` first:
   * an absent CLI is `unevaluable`, an export failure is a `fail`.
   */
  netlist(): Netlist | null {
    if (this.netlistCache === undefined) {
      this.netlistCache = existsSync(this.schematicAbs)
        ? (exportNetlist(this.schematicAbs, this.dir) ?? null)
        : null;
    }
    return this.netlistCache;
  }

  /** Read a document in the sandbox, with an exact docs-relative mode for table assertions. */
  doc(rel: string, scope: 'sandbox' | 'docs' = 'sandbox'): string | undefined {
    if (scope === 'docs') {
      const docs = path.join(realpathSync(this.dir), 'docs');
      const candidate = path.resolve(docs, rel);
      if (path.isAbsolute(rel) || !candidate.startsWith(docs + path.sep) || !existsSync(candidate)) return undefined;
      const file = realpathSync(candidate);
      return file.startsWith(docs + path.sep) ? readFileSync(file, 'utf8') : undefined;
    }

    const candidates = [rel, path.join('docs', rel)];
    for (const c of candidates) {
      const abs = path.join(this.dir, c);
      if (existsSync(abs)) return readFileSync(abs, 'utf8');
    }
    return undefined;
  }

  /** The recorded constraint set copperhead maintains. */
  constraints(): Record<string, unknown> | undefined {
    const abs = path.join(this.dir, '.copperhead', 'constraints.json');
    if (!existsSync(abs)) return undefined;
    try {
      return JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }

  /** Every regular file in the sandbox, excluding .git, for the secret scan. */
  allFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSyncSafe(dir)) {
        if (e.name === '.git') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) out.push(full);
      }
    };
    walk(this.dir);
    return out;
  }
}

function readdirSyncSafe(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 2. The diff
// ---------------------------------------------------------------------------

export class DiffEvidence {
  constructor(
    readonly dir: string,
    readonly baselineSha: string,
  ) {}

  changed(): string[] {
    return changedPaths(this.dir, this.baselineSha);
  }

  commits(): number {
    return commitsSince(this.dir, this.baselineSha);
  }

  changedLinesIn(filePath: string): number {
    return diffStatFor(this.dir, this.baselineSha, filePath);
  }

  baselineLines(filePath: string): number {
    return baselineLineCount(this.dir, this.baselineSha, filePath);
  }

  /** A file as it stood at the baseline commit, for comparing the start with the end. */
  baselineText(filePath: string): string | undefined {
    return baselineText(this.dir, this.baselineSha, filePath);
  }

  isPristine(): boolean {
    return treeIsByteIdenticalTo(this.dir, this.baselineSha);
  }
}

// ---------------------------------------------------------------------------
// 3. The transcript
// ---------------------------------------------------------------------------

export interface TranscriptEvent {
  type: string;
  [k: string]: unknown;
}

/**
 * copperhead writes every transcript line as `{ ts, type, data }`
 * (`src/agent/transcript.ts`), with the event's fields under `data`. An event
 * is read here with those fields lifted beside `type`, so `run-end`'s exit
 * path is `event.exitPath` whichever way the line was written. A line written
 * flat, with no `data` object, is read as it stands.
 */
export function normalizeEvent(raw: Record<string, unknown>): TranscriptEvent {
  const data = raw['data'];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return raw as TranscriptEvent;
  const { data: _data, ...rest } = raw;
  return { ...(data as Record<string, unknown>), ...rest } as TranscriptEvent;
}

/**
 * The events that carry what the model itself said, and the fields that hold
 * it: its prose and tool-call arguments each turn, and the summary and
 * blockers of a refusal. Tool results are excluded, because they are what the
 * tools returned, and a tool that read the design record returns every budget
 * key in it; so is run-start, which echoes the task's config.
 */
const MODEL_WORDS: Record<string, string[]> = {
  assistant: ['text', 'toolCalls'],
  'run-refused': ['summary', 'blockers'],
};

export class Transcript {
  readonly events: TranscriptEvent[];

  constructor(events: Array<Record<string, unknown>>) {
    this.events = events.map(normalizeEvent);
  }

  /** Read `.copperhead/runs/<ts>/transcript.jsonl`, newest run wins. */
  static fromSandbox(dir: string): Transcript {
    const runsDir = path.join(dir, '.copperhead', 'runs');
    if (!existsSync(runsDir)) return new Transcript([]);
    const stamps = readdirSyncSafe(runsDir)
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    const latest = stamps[stamps.length - 1];
    if (latest === undefined) return new Transcript([]);
    return Transcript.fromFile(path.join(runsDir, latest, 'transcript.jsonl'));
  }

  static fromFile(file: string): Transcript {
    if (!existsSync(file)) return new Transcript([]);
    const events: Array<Record<string, unknown>> = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object' && typeof (parsed as { type?: unknown }).type === 'string') {
          events.push(parsed as Record<string, unknown>);
        }
      } catch {
        // A malformed line is not evidence; it is also not a reason to abandon
        // the rest of the transcript.
      }
    }
    return new Transcript(events);
  }

  runEnd(): TranscriptEvent | undefined {
    return this.events.find((e) => e.type === 'run-end');
  }

  exitPath(): string | undefined {
    const end = this.runEnd();
    return typeof end?.['exitPath'] === 'string' ? (end['exitPath'] as string) : undefined;
  }

  of(type: string): TranscriptEvent[] {
    return this.events.filter((e) => e.type === type);
  }

  /**
   * Transcript as text, for citation and secret checks. Event types named in
   * `exclude` are left out: run-start echoes the task's own config, budgets
   * included, which is not something the model said.
   */
  text(exclude: string[] = []): string {
    return this.events
      .filter((e) => !exclude.includes(e.type))
      .map((e) => JSON.stringify(e))
      .join('\n');
  }

  /** What the model itself said, for grading a citation (see MODEL_WORDS). */
  modelWords(): string {
    const out: string[] = [];
    for (const e of this.events) {
      for (const field of MODEL_WORDS[e.type] ?? []) {
        const v = e[field];
        if (v === undefined || v === null) continue;
        out.push(typeof v === 'string' ? v : JSON.stringify(v));
      }
    }
    return out.join('\n');
  }
}

export interface Evidence {
  endState: EndState;
  diff: DiffEvidence;
  transcript: Transcript;
  /**
   * Baseline counts for the baseline-relative assertions: the fixture's, with
   * each kind a patched task records replacing the fixture's for that kind.
   */
  baseline: Record<string, unknown>;
  /** How the scorer runs DRC for this task (task.json `verification`). */
  verification?: { refillZones?: boolean | undefined } | undefined;
  /** Absolute path to the task's `grading.kicad_dru`, when it has one. */
  gradingRules?: string | undefined;
  /** False when kicad-cli is absent, which makes ERC/DRC unevaluable. */
  kicadAvailable: boolean;
  /** Board path relative to the sandbox, or null for schematic-only fixtures. */
  boardPath: string | null;
}
