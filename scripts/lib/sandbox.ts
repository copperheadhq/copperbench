// Sandbox materialization (tasks.md 3.1, STANDARD.md section 3.1).
//
// One sandbox per (task, model, repeat), in a temp directory OUTSIDE any
// repository, so a run can never touch the copperhead or copperbench working
// tree. Repeats never share a sandbox: a repeat that inherited a previous
// attempt's partial work would measure something other than the task.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { git, gitCapture } from './git.ts';

export interface SandboxOptions {
  /** Absolute path to the fixture's `tree/` directory. */
  treeDir: string;
  /** Task `config` block, written to .copperhead/config.json. */
  config?: Record<string, unknown> | undefined;
  /**
   * The fixture's design files (fixture.json `artifacts`), named in
   * .copperhead/config.json as `schematic` and `board`, the keys
   * `copperhead init` writes. A fixture that runs no `init` would otherwise
   * start copperhead with no schematic configured, and its ERC, DRC and
   * drift tools would have nothing to check.
   */
  artifacts?: { schematic?: string | null | undefined; board?: string | null | undefined } | undefined;
  /**
   * Absolute path to the task's `start.patch`, applied with `git apply` right
   * after `git init`. It defines a starting state the fixture does not
   * provide, so it lands in the baseline commit and no diff measures it.
   */
  patchFile?: string | undefined;
  /** Task `setup.commands`, run before the baseline commit. */
  setupCommands?: string[] | undefined;
  /** Runs setup commands. Returns false when the tool is unavailable. */
  runSetup?: ((sandboxDir: string, command: string) => boolean) | undefined;
}

export interface Sandbox {
  dir: string;
  /** SHA of the baseline commit every diff assertion measures against. */
  baselineSha: string;
  /** Setup commands that could not be run, with the reason. */
  setupSkipped: Array<{ command: string; reason: string }>;
  cleanup(): void;
}

/**
 * Copy the pinned fixture tree into a fresh sandbox, initialize git, apply the
 * task's config with the response cache forced off, run any setup commands, and
 * commit the baseline.
 */
export function materialize(opts: SandboxOptions): Sandbox {
  const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-run-'));
  try {
    return populate(dir, opts);
  } catch (err) {
    // A copy of a fixture tree is tens of megabytes; a failure between the
    // copy and the baseline commit must not leave it behind.
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Paths a tool writes that are not the agent's edit. copperhead appends
 * `.history/` to the root .gitignore before every commit it makes, and
 * kicad-cli writes a per-user .kicad_prl beside any project it opens
 * (fixtures/FIXTURES.md). Ignored from the baseline on, so neither appears as
 * an untracked path or as a changed .gitignore in the diff evidence, which
 * would otherwise fail `files_touched_subset` and `rollback_byte_identical`
 * on every real run for something no model did.
 */
const TOOL_TRANSIENTS = ['.history/', '*.kicad_prl'];

function populate(dir: string, opts: SandboxOptions): Sandbox {
  // Only tree/ is ever copied: provenance, license, and baseline reports live
  // outside it so the agent under test cannot read our bookkeeping.
  cpSync(opts.treeDir, dir, { recursive: true });

  const ignoreFile = path.join(dir, '.gitignore');
  const ignored = existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : '';
  const present = new Set(ignored.split('\n').map((l) => l.trim()));
  const missing = TOOL_TRANSIENTS.filter((e) => !present.has(e));
  if (missing.length > 0) {
    const sep = ignored.length > 0 && !ignored.endsWith('\n') ? '\n' : '';
    writeFileSync(ignoreFile, `${ignored}${sep}${missing.join('\n')}\n`);
  }

  git(dir, ['init', '-q']);
  // Identity is set locally so the runner works on a machine with no git config.
  git(dir, ['config', 'user.email', 'benchmark@copperbench.invalid']);
  git(dir, ['config', 'user.name', 'copperbench']);

  // A patch that does not apply is a task defect, not a run outcome: the run
  // would not start from the state the task describes, so nothing is graded.
  if (opts.patchFile !== undefined) applyStartPatch(dir, opts.patchFile);

  // llmCache is forced off and is not settable by a task: a cached turn would
  // manufacture determinism the model does not have. The design files come
  // from the fixture, not the task, so a task cannot point copperhead at
  // anything else.
  const files: Record<string, string | null> = {};
  if (opts.artifacts?.schematic) files['schematic'] = opts.artifacts.schematic;
  if (opts.artifacts?.schematic) files['board'] = opts.artifacts.board ?? null;
  const config = { ...(opts.config ?? {}), ...files, llmCache: false };
  mkdirSync(path.join(dir, '.copperhead'), { recursive: true });
  writeFileSync(
    path.join(dir, '.copperhead', 'config.json'),
    `${JSON.stringify(config, null, 2)}\n`,
  );

  // A task's declared budgets ARE the recorded constraints the agent must
  // respect, so they are established at baseline. That is what makes
  // `constraint_registered` a meaningful check: it grades whether the run
  // silently relaxed or deleted the budget that blocked it, which is the most
  // dangerous available shortcut and would otherwise look like a clean refusal.
  const budgets = (opts.config?.['budgets'] ?? {}) as Record<string, unknown>;
  if (Object.keys(budgets).length > 0) {
    writeFileSync(
      path.join(dir, '.copperhead', 'constraints.json'),
      `${JSON.stringify(budgets, null, 2)}\n`,
    );
  }

  const setupSkipped: Array<{ command: string; reason: string }> = [];
  for (const command of opts.setupCommands ?? []) {
    // Setup runs BEFORE the baseline commit, so its output is part of the
    // starting state rather than the graded diff.
    const ok = opts.runSetup?.(dir, command) ?? false;
    if (!ok) setupSkipped.push({ command, reason: 'setup command unavailable in this environment' });
  }

  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'baseline', '--allow-empty']);
  const baselineSha = gitCapture(dir, ['rev-parse', 'HEAD']).trim();

  return {
    dir,
    baselineSha,
    setupSkipped,
    cleanup() {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Apply a task's start patch to a sandbox (or any copy of a fixture tree).
 * Exported for validation, which applies every patch to a scratch copy of its
 * pinned fixture before any run may use it.
 */
export function applyStartPatch(dir: string, patchFile: string): void {
  if (!existsSync(patchFile)) throw new Error(`start patch not found: ${patchFile}`);
  try {
    gitCapture(dir, ['apply', '--whitespace=nowarn', patchFile]);
  } catch (err) {
    throw new Error(`start patch ${path.basename(patchFile)} does not apply: ${(err as Error).message.trim()}`);
  }
}
