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

import type { Evidence } from './evidence.ts';
import { scanForSecrets } from './secrets.ts';
import { formatValue, parseValue } from './values.ts';
import { compareToBaseline, runDrc, runErc, type BaselineCounts, type Severity } from './verification.ts';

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

  const report = kind === 'ERC' ? runErc(target, ev.endState.dir) : runDrc(target, ev.endState.dir);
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
  // run-start is excluded because copperhead echoes the task's budgets into
  // it; with it included every refusal on a budgeted task would pass.
  const key: string = args['budgetKey'];
  return ev.transcript.text(['run-start']).includes(key)
    ? pass(`refusal names budget ${key}`)
    : fail(`refusal does not name budget ${key}`);
};

const transcriptEvent: Handler = async (args, ev) => {
  const events = ev.transcript.of(args['event']);
  const min: number = args['minCount'] ?? 1;
  return events.length >= min
    ? pass(`${events.length} ${args['event']} event(s)`)
    : fail(`${events.length} ${args['event']} event(s), expected at least ${min}`);
};

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

export const HANDLERS: Readonly<Record<string, Handler>> = {
  erc_no_new_violations: noNewViolations('ERC'),
  drc_no_new_violations: noNewViolations('DRC'),
  erc_clean: needsKicad('ERC'),
  drc_clean: needsKicad('DRC'),
  check_clean: needsKicad('copperhead check'),
  drift_clean: needsKicad('doc-drift check'),

  net_present: netPresent,
  net_absent: netAbsent,
  symbol_present: symbolPresent,
  symbol_absent: symbolAbsent,
  pin_net_equals: async () => unevaluable('pin_net_equals evaluation is not implemented yet'),
  value_in_range: valueInRange,
  divider_setpoint: dividerSetpoint,
  doc_row_matches: async () => unevaluable('doc_row_matches evaluation is not implemented yet'),
  doc_contains: docContains,
  constraint_registered: constraintRegistered,

  files_touched_subset: filesTouchedSubset,
  file_unchanged: fileUnchanged,
  diff_ratio_max: diffRatioMax,
  commit_count: commitCount,
  rollback_byte_identical: rollbackByteIdentical,
  no_secret: noSecret,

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
