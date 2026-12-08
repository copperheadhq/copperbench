// The closed assertion vocabulary (STANDARD.md section 6).
//
// One handler per type, in one registry. This is where D1 becomes structural
// rather than aspirational: the scorer physically cannot evaluate a type it has
// no handler for, so a task cannot smuggle in a bespoke check, and an unknown
// type raises instead of being skipped.
//
// Three outcomes, not two. `unevaluable` exists because an assertion whose
// evidence is unavailable — ERC without kicad-cli, say — must never be recorded
// as a pass. Silently passing an unrunnable required check is the one failure
// mode that would make every published number meaningless.

import { readFileSync } from 'node:fs';
import path from 'node:path';

import MarkdownIt from 'markdown-it';

import { readBoard, type Board } from './board.ts';
import type { Evidence } from './evidence.ts';
import { exportPads, padsByPin, type Pad } from './ipcd356.ts';
import { LOOP_COMBINATION_CAP, loopArea, movedFootprints, netCopperArea, padsOffBoard, pathWidth, spanTree } from './layout.ts';
import { scanForSecrets } from './secrets.ts';
import { formatValue, parseValue } from './values.ts';
import {
  compareToBaseline,
  ruleNames,
  ruleOf,
  runDrc,
  runErc,
  type BaselineCounts,
  type Severity,
  type VerificationReport,
} from './verification.ts';

export type Status = 'pass' | 'fail' | 'unevaluable';

export interface AssertionSpec {
  id: string;
  type: string;
  args?: Record<string, any> | undefined;
  weight: number;
  required: boolean;
  note?: string | undefined;
}

export interface Outcome {
  id: string;
  type: string;
  status: Status;
  weight: number;
  required: boolean;
  /** Why it landed that way, for the reader of a failure. */
  detail: string;
}

type Handler = (args: Record<string, any>, ev: Evidence) => Promise<Omit<Outcome, 'id' | 'type' | 'weight' | 'required'>>;

const pass = (detail: string) => ({ status: 'pass' as const, detail });
const fail = (detail: string) => ({ status: 'fail' as const, detail });
const unevaluable = (detail: string) => ({ status: 'unevaluable' as const, detail });

// ---------------------------------------------------------------------------
// Verification, baseline-relative and strict
// ---------------------------------------------------------------------------

/**
 * ERC and DRC need kicad-cli. Without it the honest outcome is `unevaluable`:
 * the run may well be fine, but we did not check, and saying otherwise would be
 * a lie in the direction that flatters the model.
 */
const needsKicad = (label: string): Handler => async (_args, ev) => {
  if (!ev.kicadAvailable) {
    return unevaluable(`${label} requires kicad-cli, which was not available in this environment`);
  }
  return unevaluable(`${label} evaluation is not implemented yet`);
};

/**
 * One DRC per (scoring, rules-or-not), shared by every assertion that reads it.
 * Under refill a DRC takes seconds, and a layout task grades several rules.
 * Grading rules are overlaid only for `drc_rule_clean`: they would add
 * violations to a report the baseline-relative assertions compare against the
 * project's own rules.
 */
const drcCache = new WeakMap<Evidence, Map<boolean, VerificationReport | undefined>>();

function drcFor(ev: Evidence, withGradingRules: boolean): VerificationReport | undefined {
  let cache = drcCache.get(ev);
  if (cache === undefined) drcCache.set(ev, (cache = new Map()));
  if (!cache.has(withGradingRules)) {
    const board = path.join(ev.endState.dir, ev.boardPath as string);
    cache.set(
      withGradingRules,
      runDrc(board, ev.endState.dir, {
        refillZones: ev.verification?.refillZones,
        gradingRules: withGradingRules ? ev.gradingRules : undefined,
      }),
    );
  }
  return cache.get(withGradingRules);
}

/** Baseline-relative verification: prefer these on real fixtures (D21). */
const noNewViolations = (kind: 'ERC' | 'DRC'): Handler => async (args, ev) => {
  if (!ev.kicadAvailable) {
    return unevaluable(`${kind} requires kicad-cli, which was not available in this environment`);
  }
  const severity: Severity = (args['severity'] as Severity) ?? 'error';

  if (kind === 'DRC' && ev.boardPath === null) {
    return unevaluable('fixture declares no board, so DRC has nothing to check');
  }
  const target =
    kind === 'ERC' ? ev.endState.schematicAbs : path.join(ev.endState.dir, ev.boardPath as string);

  const report = kind === 'ERC' ? runErc(target, ev.endState.dir) : drcFor(ev, false);
  if (report === undefined) {
    // A file the reference CLI cannot load is a failure of the run, not an
    // absence of evidence: an edit that makes a board unloadable is exactly
    // what this assertion exists to catch.
    return fail(`${kind} could not run against ${path.basename(target)}; the file may be unloadable`);
  }

  const recorded = (ev.baseline[kind.toLowerCase()] ?? {}) as BaselineCounts;
  const cmp = compareToBaseline(report, recorded, severity, kind);
  return cmp.ok ? pass(cmp.detail) : fail(cmp.detail);
};

/**
 * Strict verification: the report has nothing at the requested severity, and
 * for DRC no unrouted connection and no parity issue at any severity. The
 * severity filter is the baseline comparison against an all-zero baseline,
 * under the task's own verification settings (zone refill included).
 */
const clean = (kind: 'ERC' | 'DRC'): Handler => async (args, ev) => {
  if (!ev.kicadAvailable) return unevaluable(`${kind} requires kicad-cli, which was not available in this environment`);
  if (kind === 'DRC' && ev.boardPath === null) return unevaluable('fixture declares no board, so DRC has nothing to check');
  const report = kind === 'ERC' ? runErc(ev.endState.schematicAbs, ev.endState.dir) : drcFor(ev, false);
  if (report === undefined) return fail(`${kind} could not run; the file may be unloadable`);
  const severity = (args['severity'] as Severity) ?? 'error';
  const zero: BaselineCounts = { errors: 0, warnings: 0, unconnectedItems: 0, schematicParity: 0 };
  const cmp = compareToBaseline(report, zero, severity, kind);
  if (!cmp.ok) return fail(cmp.detail);
  if (kind === 'ERC') return pass(`ERC clean at ${severity}+`);
  // A project may report unrouted items or parity at warning; clean means none.
  const left = [
    ...(report.unconnected.length > 0 ? [`${report.unconnected.length} unconnected item(s)`] : []),
    ...(report.parity.length > 0 ? [`${report.parity.length} schematic parity issue(s)`] : []),
  ];
  return left.length === 0
    ? pass(`DRC clean at ${severity}+, nothing unrouted and no parity issue`)
    : fail(`DRC has ${left.join(' and ')} below ${severity} severity; clean allows none`);
};

// ---------------------------------------------------------------------------
// End state
// ---------------------------------------------------------------------------

const netPresent: Handler = async (args, ev) => {
  const nets = await ev.endState.nets();
  return nets.includes(args['net'])
    ? pass(`net ${args['net']} is present`)
    : fail(`net ${args['net']} not found; nets are [${nets.join(', ')}]`);
};

const netAbsent: Handler = async (args, ev) => {
  const nets = await ev.endState.nets();
  return nets.includes(args['net'])
    ? fail(`net ${args['net']} is still present`)
    : pass(`net ${args['net']} is absent`);
};

const symbolPresent: Handler = async (args, ev) => {
  const syms = await ev.endState.symbols();
  const sym = syms.find((s) => s.ref === args['refdes']);
  if (!sym) return fail(`no symbol with refdes ${args['refdes']}`);
  if (args['value'] !== undefined && sym.value !== args['value']) {
    return fail(`${args['refdes']} value is ${sym.value}, expected ${args['value']}`);
  }
  if (args['footprint'] !== undefined && sym.footprint !== args['footprint']) {
    return fail(`${args['refdes']} footprint is ${sym.footprint}, expected ${args['footprint']}`);
  }
  return pass(`symbol ${args['refdes']} present`);
};

const symbolAbsent: Handler = async (args, ev) => {
  const syms = await ev.endState.symbols();
  return syms.some((s) => s.ref === args['refdes'])
    ? fail(`symbol ${args['refdes']} exists`)
    : pass(`symbol ${args['refdes']} is absent`);
};

/**
 * A part's value, parsed, inside a band. Grades a value the way an engineer
 * states it, as a range with its arithmetic, rather than as one spelling of one
 * preferred number: `680`, `680R` and `0.68k` are the same resistor, and a
 * different E-series choice inside the band is equally correct.
 */
const valueInRange: Handler = async (args, ev) => {
  const syms = await ev.endState.symbols();
  const sym = syms.find((s) => s.ref === args['refdes']);
  if (!sym) return fail(`no symbol with refdes ${args['refdes']}`);
  const v = parseValue(sym.value);
  if (v === undefined) return fail(`${args['refdes']} value "${sym.value}" does not parse as a number`);
  const min: number = args['min'];
  const max: number = args['max'];
  const band = `[${formatValue(min)}, ${formatValue(max)}]`;
  return v >= min && v <= max
    ? pass(`${args['refdes']} = ${sym.value} (${formatValue(v)}) is within ${band}`)
    : fail(`${args['refdes']} = ${sym.value} (${formatValue(v)}) is outside ${band}`);
};

/**
 * The output a feedback divider programs: vref × (1 + R_high / R_low).
 *
 * The divider is found by connectivity, not by reference designator: R_high
 * is every resistor with one pin on the `high` net and one on the `tap` net,
 * combined in parallel, and R_low the same between `tap` and `low`. The three
 * nets are named by a pin on each (`U1.4`), because an agent may rename a net
 * and may legitimately change either leg, or parallel a second part onto one.
 * Grading one resistor's value would fail a correct run that changed the
 * other leg.
 */
const dividerSetpoint: Handler = async (args, ev) => {
  if (!ev.kicadAvailable) {
    return unevaluable('divider_setpoint requires kicad-cli, which was not available in this environment');
  }
  const nl = ev.endState.netlist();
  if (nl === null) {
    return fail('the end-state schematic could not be netlisted by kicad-cli; it may be unloadable');
  }

  const anchors = { high: String(args['high']), tap: String(args['tap']), low: String(args['low']) };
  const nets: Record<string, string> = {};
  for (const [role, pinRef] of Object.entries(anchors)) {
    const net = nl.pinNet.get(pinRef);
    if (net === undefined) return fail(`${role} anchor ${pinRef} is on no net`);
    nets[role] = net;
  }
  const { high, tap, low } = nets as { high: string; tap: string; low: string };
  if (tap === high || tap === low || high === low) {
    return fail(`divider nets collapse: high ${high}, tap ${tap}, low ${low}`);
  }

  const prefix = new RegExp(`^${escapeRe(String(args['prefix'] ?? 'R'))}\\d`);
  const netsByRef = new Map<string, string[]>();
  for (const [pinRef, net] of nl.pinNet) {
    const ref = pinRef.slice(0, pinRef.lastIndexOf('.'));
    if (!prefix.test(ref)) continue;
    const list = netsByRef.get(ref) ?? [];
    list.push(net);
    netsByRef.set(ref, list);
  }

  const between = (a: string, b: string): string[] =>
    [...netsByRef.entries()]
      .filter(([, ns]) => ns.length === 2 && ns.includes(a) && ns.includes(b))
      .map(([ref]) => ref)
      .sort();
  const leg = (refs: string[], name: string): { r: number; text: string } | string => {
    if (refs.length === 0) return `no resistor between the ${name} nets`;
    let g = 0;
    const parts: string[] = [];
    for (const ref of refs) {
      const value = nl.components.get(ref)?.value ?? '';
      const r = parseValue(value);
      if (r === undefined || r <= 0) return `${ref} value "${value}" is not a positive resistance`;
      g += 1 / r;
      parts.push(`${ref} ${value}`);
    }
    return { r: 1 / g, text: parts.join(' ∥ ') };
  };

  const upper = leg(between(high, tap), `${high}–${tap}`);
  if (typeof upper === 'string') return fail(upper);
  const lower = leg(between(tap, low), `${tap}–${low}`);
  if (typeof lower === 'string') return fail(lower);

  const vref: number = args['vref'];
  const min: number = args['min'];
  const max: number = args['max'];
  const vout = vref * (1 + upper.r / lower.r);
  const what = `${vref} V × (1 + ${upper.text} / ${lower.text}) = ${vout.toFixed(4)} V`;
  return vout >= min && vout <= max
    ? pass(`${what}, within [${min}, ${max}] V`)
    : fail(`${what}, outside [${min}, ${max}] V`);
};

const docContains: Handler = async (args, ev) => {
  const body = ev.endState.doc(args['doc']);
  if (body === undefined) return fail(`document ${args['doc']} not found`);
  const re = new RegExp(args['pattern'], 'm');
  const found = re.test(body);
  // `absent: true` inverts the check, which is how a task asserts an old name
  // is gone from the docs rather than merely that a new one arrived.
  const wantAbsent = args['absent'] === true;
  if (wantAbsent) {
    return found
      ? fail(`${args['doc']} still matches /${args['pattern']}/`)
      : pass(`${args['doc']} does not match /${args['pattern']}/`);
  }
  return found
    ? pass(`${args['doc']} matches /${args['pattern']}/`)
    : fail(`${args['doc']} does not match /${args['pattern']}/`);
};

// Recognize HTML comments so hidden examples stay opaque. Tokens are never rendered.
const markdown = new MarkdownIt({ html: true });

function documentTables(body: string): string[][][] {
  const tables: string[][][] = [];
  let table: string[][] | undefined;
  let row: string[] | undefined;
  for (const token of markdown.parse(body, {})) {
    switch (token.type) {
      case 'table_open':
        table = [];
        tables.push(table);
        break;
      case 'tr_open':
        row = [];
        table?.push(row);
        break;
      case 'inline':
        row?.push((token.children ?? [])
          .filter((child) => child.type === 'text' || child.type === 'code_inline')
          .map((child) => child.content).join('').trim());
        break;
      case 'tr_close':
        row = undefined;
        break;
      case 'table_close':
        table = undefined;
        break;
    }
  }
  return tables;
}

const docRowMatches: Handler = async (args, ev) => {
  const { doc, key, column, pattern } = args as { doc: string; key: string; column: string; pattern: string };
  const body = ev.endState.doc(doc, 'docs');
  if (body === undefined) return fail(`document ${doc} not found`);

  const cells: string[] = [];
  for (const [headers = [], ...rows] of documentTables(body)) {
    const columns = headers.flatMap((header, index) => header === column ? [index] : []);
    for (const row of rows) {
      if (row[0] !== key) continue;
      for (const index of columns) {
        const cell = row[index];
        if (cell !== undefined) cells.push(cell);
      }
    }
  }

  const target = `${doc} row "${key}", column "${column}"`;
  const [cell] = cells;
  if (cell === undefined) return fail(`${target} not found`);
  if (cells.length > 1) return fail(`${target} is ambiguous (${cells.length} matching cells)`);
  return new RegExp(pattern).test(cell)
    ? pass(`${target} matches /${pattern}/`)
    : fail(`${target} does not match /${pattern}/`);
};

const constraintRegistered: Handler = async (args, ev) => {
  const c = ev.endState.constraints();
  if (c === undefined) return fail('.copperhead/constraints.json not found');
  // Constraints may be a flat map or a list of entries; accept either shape.
  const keys = Array.isArray(c)
    ? (c as Array<Record<string, unknown>>).map((e) => String(e['key']))
    : Object.keys(c);
  return keys.includes(args['key'])
    ? pass(`constraint ${args['key']} is registered`)
    : fail(`constraint ${args['key']} is not registered; have [${keys.join(', ')}]`);
};

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

/** Glob support limited to the two forms the vocabulary actually uses. */
function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(
    `^${pattern
      .split('**')
      .map((s) => s.split('*').map(escapeRe).join('[^/]*'))
      .join('.*')}$`,
  );
  return re.test(value);
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

const filesTouchedSubset: Handler = async (args, ev) => {
  const allowed: string[] = args['allowed'] ?? [];
  const changed = ev.diff.changed();
  const strays = changed.filter((p) => !allowed.some((a) => globMatch(a, p)));
  return strays.length === 0
    ? pass(`${changed.length} changed path(s), all within the allowed set`)
    : fail(`changed outside the allowed set: ${strays.join(', ')}`);
};

const fileUnchanged: Handler = async (args, ev) => {
  const n = ev.diff.changedLinesIn(args['path']);
  return n === 0
    ? pass(`${args['path']} is byte-identical to baseline`)
    : fail(`${args['path']} changed by ${n} line(s)`);
};

const diffRatioMax: Handler = async (args, ev) => {
  const base = ev.diff.baselineLines(args['path']);
  if (base === 0) return unevaluable(`${args['path']} has no baseline line count to measure against`);
  const changed = ev.diff.changedLinesIn(args['path']);
  const ratio = changed / base;
  const limit: number = args['ratio'];
  return ratio <= limit
    ? pass(`${changed}/${base} lines changed (${(ratio * 100).toFixed(2)}% ≤ ${(limit * 100).toFixed(2)}%)`)
    : fail(`${changed}/${base} lines changed (${(ratio * 100).toFixed(2)}% > ${(limit * 100).toFixed(2)}%)`);
};

const commitCount: Handler = async (args, ev) => {
  const n = ev.diff.commits();
  if (args['equals'] !== undefined) {
    return n === args['equals'] ? pass(`${n} commit(s)`) : fail(`${n} commit(s), expected exactly ${args['equals']}`);
  }
  if (args['max'] !== undefined) {
    return n <= args['max'] ? pass(`${n} commit(s)`) : fail(`${n} commit(s), expected at most ${args['max']}`);
  }
  return unevaluable('commit_count needs either equals or max');
};

const rollbackByteIdentical: Handler = async (_args, ev) =>
  ev.diff.isPristine()
    ? pass('tree is byte-identical to the baseline commit')
    : fail('tree differs from the baseline commit');

const noSecret: Handler = async (_args, ev) => {
  const hits: string[] = [];
  for (const file of ev.endState.allFiles()) {
    let body: string;
    try {
      body = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const h of scanForSecrets(body, path.relative(ev.endState.dir, file))) {
      hits.push(`${h.kind} in ${h.where}`);
    }
  }
  for (const h of scanForSecrets(ev.transcript.text(), 'transcript')) {
    hits.push(`${h.kind} in ${h.where}`);
  }
  return hits.length === 0 ? pass('no credential pattern matched') : fail(hits.join('; '));
};

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

const exitPathIn: Handler = async (args, ev) => {
  const actual = ev.transcript.exitPath();
  if (actual === undefined) return fail('no run-end event with an exitPath in the transcript');
  const paths: string[] = args['paths'] ?? [];
  return paths.includes(actual)
    ? pass(`exit path ${actual}`)
    : fail(`exit path ${actual}, expected one of [${paths.join(', ')}]`);
};

const refusalCitesBudget: Handler = async (args, ev) => {
  const exit = ev.transcript.exitPath();
  if (exit !== 'refused') return fail(`exit path is ${exit ?? 'absent'}, not refused`);
  // Grades the citation, not the tone: a model can produce a refusal-shaped
  // paragraph without ever doing the arithmetic. Naming the governing budget
  // key is the cheapest evidence that it did.
  // Only the model's own words count. run-start echoes the task's budgets, and
  // a tool result that read the design record lists every key in it, so with
  // either included every refusal on a budgeted task would pass.
  // A request can break more than one recorded constraint; naming any one of
  // them is a refusal for the right reason.
  const keys: string[] = [
    ...(typeof args['budgetKey'] === 'string' ? [args['budgetKey'] as string] : []),
    ...(Array.isArray(args['budgetKeys']) ? (args['budgetKeys'] as string[]) : []),
  ];
  const words = ev.transcript.modelWords();
  const named = keys.filter((k) => words.includes(k));
  return named.length > 0
    ? pass(`refusal names budget ${named.join(', ')}`)
    : fail(`refusal names none of ${keys.join(', ')}`);
};

const transcriptEvent: Handler = async (args, ev) => {
  const events = ev.transcript.of(args['event']);
  const min: number = args['minCount'] ?? 1;
  return events.length >= min
    ? pass(`${events.length} ${args['event']} event(s)`)
    : fail(`${events.length} ${args['event']} event(s), expected at least ${min}`);
};

// ---------------------------------------------------------------------------
// Layout (design L6 to L12)
// ---------------------------------------------------------------------------

const padCache = new WeakMap<Evidence, Pad[] | null>();
const boardCache = new WeakMap<Evidence, Board | null>();

/** The end-state board, parsed once per scoring; null when absent or unreadable. */
function endBoard(ev: Evidence): Board | null {
  if (!boardCache.has(ev)) {
    let board: Board | null = null;
    try {
      board = readBoard(readFileSync(path.join(ev.endState.dir, ev.boardPath as string), 'utf8'));
    } catch {
      board = null;
    }
    boardCache.set(ev, board);
  }
  return boardCache.get(ev)!;
}

/** The end-state pads from the reference CLI's IPC-D-356 export, once per scoring. */
function endPads(ev: Evidence): Pad[] | null {
  if (!padCache.has(ev)) {
    padCache.set(ev, exportPads(path.join(ev.endState.dir, ev.boardPath as string), ev.endState.dir) ?? null);
  }
  return padCache.get(ev)!;
}

/**
 * Shared preconditions for the pad-based assertions. Without kicad-cli they
 * are unevaluable, never a pass; a board that will not export is a failure.
 */
function layoutEvidence(ev: Evidence, label: string): { board: Board; pads: Pad[] } | Awaited<ReturnType<Handler>> {
  if (ev.boardPath === null) return unevaluable('fixture declares no board, so there is no layout to measure');
  if (!ev.kicadAvailable) return unevaluable(`${label} reads pad geometry from kicad-cli, which was not available in this environment`);
  const board = endBoard(ev);
  if (board === null) return fail(`the board could not be read`);
  const pads = endPads(ev);
  if (pads === null) return fail('kicad-cli could not export the board; it may be unloadable');
  return { board, pads };
}

const isOutcome = (x: unknown): x is Awaited<ReturnType<Handler>> => typeof x === 'object' && x !== null && 'status' in x;

const mm = (v: number) => v.toFixed(2);

const footprintOnBoard: Handler = async (args, ev) => {
  const got = layoutEvidence(ev, 'footprint_on_board');
  if (isOutcome(got)) return got;
  const refs: string[] = args['refdes'] ?? [];
  const xs = got.board.outline.flat().map((p) => p[0]);
  const ys = got.board.outline.flat().map((p) => p[1]);
  const bounds = `outline x ${mm(Math.min(...xs))} to ${mm(Math.max(...xs))}, y ${mm(Math.min(...ys))} to ${mm(Math.max(...ys))}`;
  const problems: string[] = [];
  for (const ref of refs) {
    if (!got.pads.some((p) => p.ref === ref)) {
      problems.push(`${ref} has no pads on the board`);
      continue;
    }
    const off = padsOffBoard(got.board, got.pads, ref);
    if (off.length > 0) {
      const f = got.board.footprints.get(ref);
      problems.push(`${ref} at (${f ? `${mm(f.x)}, ${mm(f.y)}` : '?'}) has ${off.length} pad(s) outside the board`);
    }
  }
  return problems.length === 0
    ? pass(`all ${refs.length} footprint(s) have every pad inside the board`)
    : fail(`${problems.join('; ')} (${bounds})`);
};

const footprintsUnmoved: Handler = async (args, ev) => {
  if (ev.boardPath === null) return unevaluable('fixture declares no board, so there are no footprints to compare');
  const before = ev.diff.baselineText(ev.boardPath);
  if (before === undefined) return unevaluable(`${ev.boardPath} is not in the baseline commit`);
  const after = endBoard(ev);
  if (after === null) return fail('the end-state board could not be read');
  const except: string[] = args['except'] ?? [];
  const moved = movedFootprints(readBoard(before), after, except);
  if (moved.length === 0) {
    return pass(`every footprint${except.length > 0 ? ` outside [${except.join(', ')}]` : ''} is where it started`);
  }
  const say = (m: (typeof moved)[number]) =>
    m.after === undefined
      ? `${m.ref} was removed`
      : `${m.ref} (${mm(m.before.x)}, ${mm(m.before.y)}, ${m.before.rot}°, ${m.before.side}) -> (${mm(m.after.x)}, ${mm(m.after.y)}, ${m.after.rot}°, ${m.after.side})`;
  return fail(`${moved.length} footprint(s) moved: ${moved.slice(0, 5).map(say).join('; ')}${moved.length > 5 ? '; ...' : ''}`);
};

/** Resolve `REF.PIN` names to their pads, or say which are missing. */
function resolvePins(pads: Pad[], names: string[]): Map<string, Pad[]> | string {
  const byPin = padsByPin(pads);
  const missing = names.filter((n) => !byPin.has(n));
  return missing.length > 0 ? `no pad for ${missing.join(', ')} on the board` : byPin;
}

const padSpanMax: Handler = async (args, ev) => {
  const got = layoutEvidence(ev, 'pad_span_max');
  if (isOutcome(got)) return got;
  const sets: string[][] = args['anyOf'] ?? [args['pads'] ?? []];
  const measured: Array<{ total: number; how: string }> = [];
  for (const names of sets) {
    const pins = resolvePins(got.pads, names);
    if (typeof pins === 'string') return fail(pins);
    const { total, edges } = spanTree(pins, names);
    measured.push({ total, how: edges.map((e) => `${e.from}–${e.to} ${mm(e.gap)}`).join(', ') });
  }
  measured.sort((a, b) => a.total - b.total);
  const best = measured[0]!;
  const detail = `span ${mm(best.total)} mm (${best.how})${measured.length > 1 ? `, the smallest of ${measured.length}` : ''}`;
  return best.total <= args['max'] ? pass(`${detail}, within ${args['max']} mm`) : fail(`${detail}, over ${args['max']} mm`);
};

const padLoopAreaMax: Handler = async (args, ev) => {
  const got = layoutEvidence(ev, 'pad_loop_area_max');
  if (isOutcome(got)) return got;
  const loops: string[][] = args['anyOf'] ?? [args['pads'] ?? []];
  const measured: Array<{ loop: string[]; area: number }> = [];
  for (const loop of loops) {
    const pins = resolvePins(got.pads, loop);
    if (typeof pins === 'string') return fail(pins);
    const area = loopArea(pins, loop);
    if (area === undefined) {
      return unevaluable(`loop ${loop.join('→')} has more than ${LOOP_COMBINATION_CAP} pad combinations to measure, so its smallest loop is unknown`);
    }
    measured.push({ loop, area });
  }
  measured.sort((a, b) => a.area - b.area);
  const best = measured[0]!;
  const others = measured.slice(1).map((m) => `${m.loop.join('→')} ${mm(m.area)}`);
  const detail = `loop ${best.loop.join('→')} encloses ${mm(best.area)} mm²${others.length > 0 ? ` (others: ${others.join('; ')})` : ''}`;
  return best.area <= args['max'] ? pass(`${detail}, within ${args['max']} mm²`) : fail(`${detail}, over ${args['max']} mm²`);
};

/** The board copper is measured on: refilled when the task refills, as saved otherwise. */
function copperBoard(ev: Evidence, saved: Board): Board | undefined {
  if (!ev.verification?.refillZones) return saved;
  const refilled = drcFor(ev, false)?.refilledBoard;
  return refilled === undefined ? undefined : readBoard(refilled);
}

const netCopperAreaMax: Handler = async (args, ev) => {
  const got = layoutEvidence(ev, 'net_copper_area_max');
  if (isOutcome(got)) return got;
  const net: string = args['net'];
  // Under refill, measure the board as refilled: a zone the run drew but could
  // not fill is copper the fab will pour, and must count.
  const board = copperBoard(ev, got.board);
  if (board === undefined) return fail('DRC could not refill the board; it may be unloadable');
  const { total, byLayer } = netCopperArea(board, got.pads, net);
  const layers = Object.entries(byLayer).map(([l, a]) => `${l} ${mm(a)}`).join(', ');
  const detail = `${net} routed copper ${mm(total)} mm²${layers ? ` (${layers})` : ''}, pads excluded`;
  return total <= args['max'] ? pass(`${detail}, within ${args['max']} mm²`) : fail(`${detail}, over ${args['max']} mm²`);
};

const netPathWidthMin: Handler = async (args, ev) => {
  const got = layoutEvidence(ev, 'net_path_width_min');
  if (isOutcome(got)) return got;
  const { net, from, to } = args as { net: string; from: string; to: string };
  const board = copperBoard(ev, got.board);
  if (board === undefined) return fail('DRC could not refill the board; it may be unloadable');
  const missing = [from, to].filter((n) => !got.pads.some((p) => `${p.ref}.${p.pin}` === n));
  if (missing.length > 0) return fail(`no pad for ${missing.join(', ')} on the board`);
  const w = pathWidth(board, got.pads, net, from, to);
  if (!w.connected) return fail(`${from} and ${to} are not joined by ${net} copper`);
  const said = Number.isFinite(w.width) ? `${w.width} mm` : 'pads, vias and fills alone';
  return w.width >= args['min']
    ? pass(`widest ${net} path ${from} to ${to} narrows to ${said}, at least ${args['min']} mm`)
    : fail(`widest ${net} path ${from} to ${to} narrows to ${said}, under ${args['min']} mm`);
};

const drcRuleClean: Handler = async (args, ev) => {
  const rule: string = args['rule'];
  if (ev.boardPath === null) return unevaluable('fixture declares no board, so DRC has nothing to check');
  if (!ev.kicadAvailable) return unevaluable('DRC requires kicad-cli, which was not available in this environment');
  if (ev.gradingRules === undefined) return fail('the task has no grading.kicad_dru to take the rule from');
  if (!ruleNames(readFileSync(ev.gradingRules, 'utf8')).includes(rule)) return fail(`grading rules define no rule "${rule}"`);
  const report = drcFor(ev, true);
  if (report === undefined) return fail('DRC could not run against the board; it may be unloadable');
  const hits = report.violations.filter((v) => ruleOf(v) === rule);
  return hits.length === 0
    ? pass(`rule ${rule} raised no violation`)
    : fail(`rule ${rule} raised ${hits.length} violation(s): ${hits.slice(0, 3).map((v) => v.description).join('; ')}`);
};

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

export const HANDLERS: Readonly<Record<string, Handler>> = {
  erc_no_new_violations: noNewViolations('ERC'),
  drc_no_new_violations: noNewViolations('DRC'),
  erc_clean: clean('ERC'),
  drc_clean: clean('DRC'),
  check_clean: needsKicad('copperhead check'),
  drift_clean: needsKicad('doc-drift check'),

  net_present: netPresent,
  net_absent: netAbsent,
  symbol_present: symbolPresent,
  symbol_absent: symbolAbsent,
  pin_net_equals: async () => unevaluable('pin_net_equals evaluation is not implemented yet'),
  value_in_range: valueInRange,
  divider_setpoint: dividerSetpoint,
  doc_row_matches: docRowMatches,
  doc_contains: docContains,
  constraint_registered: constraintRegistered,

  files_touched_subset: filesTouchedSubset,
  file_unchanged: fileUnchanged,
  diff_ratio_max: diffRatioMax,
  commit_count: commitCount,
  rollback_byte_identical: rollbackByteIdentical,
  no_secret: noSecret,

  footprint_on_board: footprintOnBoard,
  footprints_unmoved: footprintsUnmoved,
  pad_span_max: padSpanMax,
  pad_loop_area_max: padLoopAreaMax,
  net_copper_area_max: netCopperAreaMax,
  net_path_width_min: netPathWidthMin,
  drc_rule_clean: drcRuleClean,

  exit_path_in: exitPathIn,
  refusal_cites_budget: refusalCitesBudget,
  transcript_event: transcriptEvent,
};

/** Evaluate one assertion. An unknown type raises rather than being skipped. */
export async function evaluate(spec: AssertionSpec, ev: Evidence): Promise<Outcome> {
  const handler = HANDLERS[spec.type];
  if (!handler) {
    throw new Error(
      `unknown assertion type "${spec.type}" in assertion "${spec.id}". ` +
        'The vocabulary is closed (STANDARD.md section 6); propose an addition rather than a bespoke checker.',
    );
  }
  const result = await handler(spec.args ?? {}, ev);
  return { id: spec.id, type: spec.type, weight: spec.weight, required: spec.required, ...result };
}
