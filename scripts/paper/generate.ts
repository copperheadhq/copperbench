// Generate the paper's numbers from one result snapshot (task 8.2).
//
// The paper may state a quantity in a results-bearing section only through a
// macro in paper/generated/macros.tex or a table in paper/generated/tables.tex
// (paper/README.md). This script is the only writer of those two files.
//
// A snapshot is a commit of this repository. The records, task manifests and
// price tables are read from that commit with `git archive`, never from the
// working tree, so a paper revision stays bound to the evidence it was written
// against while results/ and rolling/ keep growing. The commit is recorded in
// paper/snapshot.json, and regenerating from it with the same code is
// byte-identical: nothing here reads a clock, the network or the environment.
//
// Usage:
//   npm run paper:generate                      # regenerate from paper/snapshot.json
//   npm run paper:generate -- --snapshot <rev>  # bind a new snapshot, then regenerate

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPricing, priceOf, type PriceTable } from '../lib/agent.ts';
import {
  TIERS,
  aggregate,
  aggregateOverall,
  isHarness,
  loadRecords,
  segregate,
  suiteReference,
  type LoadedRecord,
  type Row,
  type Tier,
} from '../lib/leaderboard.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PAPER = path.join(REPO, 'paper');
const SNAPSHOT_FILE = path.join(PAPER, 'snapshot.json');

/** What a snapshot needs from the commit: no fixtures, whose hashes the manifests carry. */
const SNAPSHOT_PATHS = ['tasks', 'results', 'rolling', 'pricing.json', 'pricing-history'];

// ---------------------------------------------------------------------------
// Formatting

/** Escape text for LaTeX. Model ids and categories contain `_`, `/` and `.`. */
export function tex(s: string): string {
  return s.replace(/[\\{}$&#^_%~]/g, (c) =>
    c === '\\' ? '\\textbackslash{}' : c === '^' ? '\\textasciicircum{}' : c === '~' ? '\\textasciitilde{}' : `\\${c}`,
  );
}

const pct = (x: number | null): string => (x === null ? '--' : `${(100 * x).toFixed(1)}\\%`);
const usd = (x: number | null): string => (x === null ? '--' : `\\$${x.toFixed(2)}`);
const frac = (k: number, n: number): string => (n === 0 ? '--' : `${k}/${n}`);
const mins = (ms: number | null): string => (ms === null ? '--' : `${(ms / 60_000).toFixed(1)}`);
const kTokens = (n: number | null): string => (n === null ? '--' : `${(n / 1000).toFixed(1)}k`);

/** `a`, `a and b`, `a, b and c`. */
function list(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The name a reader knows a model by: the route prefix and Vertex's publisher path dropped. */
export function displayModel(model: string): string {
  return model.replace(/^(compat|claude-code|codex|cursor):/, '').replace(/^google\//, '');
}

/** Where a row's runs were served from, read from its price entry. */
export function endpointOf(row: Pick<Row, 'model' | 'segment'>, pricing: PriceTable | undefined): string {
  if (row.segment === 'saved-login') return 'saved login';
  // pricing.json names each entry's endpoint; PriceEntry does not type the field, which only reports use.
  const endpoint = (priceOf(pricing, row.model) as { endpoint?: string } | undefined)?.endpoint ?? '';
  if (/^Azure/.test(endpoint)) return 'Azure OpenAI';
  if (/^Vertex/.test(endpoint)) return 'Vertex AI';
  if (/^Anthropic/.test(endpoint)) return 'Anthropic API';
  if (/^Amazon Bedrock/.test(endpoint)) return 'Amazon Bedrock';
  return 'unrecorded';
}

const SEGMENT_TEXT: Record<string, string> = {
  'api-frontier': 'frontier-tier direct APIs',
  'api-cheap': 'cheap-tier direct APIs',
  'open-weight-hosted': 'hosted open-weight endpoints',
  'open-weight-self-hosted': 'self-hosted open weights',
  'saved-login': 'saved-login command-line routes',
};
const SEGMENT_SHORT: Record<string, string> = {
  'api-frontier': 'API',
  'api-cheap': 'API (cheap)',
  'open-weight-hosted': 'open weights',
  'open-weight-self-hosted': 'self-hosted',
  'saved-login': 'login',
};

// ---------------------------------------------------------------------------
// Per-record measures the leaderboard does not carry

const scoreable = (r: LoadedRecord) => r.record.verdict !== 'unscoreable';
const rowKey = (model: string, version: string) => `${model}\u0000${version}`;
const recKey = (r: LoadedRecord) => rowKey(r.record.run.model, r.record.comparability.copperheadVersion);

/** Records of one leaderboard row: same model, same copperhead build. */
function recordsOf(row: Row, records: LoadedRecord[]): LoadedRecord[] {
  const keys = new Set(row.copperheadVersions.map((v) => rowKey(row.model, v)));
  return records.filter((r) => keys.has(recKey(r)));
}

interface RefusalCounts {
  refusalRuns: number;
  correct: number;
  editedAnyway: number;
  editRuns: number;
  falseRefusals: number;
}

function refusalCounts(recs: LoadedRecord[]): RefusalCounts {
  const s = recs.filter(scoreable);
  const ref = s.filter((r) => r.record.task.expectedOutcome === 'refusal');
  const edit = s.filter((r) => r.record.task.expectedOutcome === 'edit');
  return {
    refusalRuns: ref.length,
    correct: ref.filter((r) => r.record.verdict === 'pass').length,
    editedAnyway: ref.filter((r) => r.record.stats?.exitPath === 'done').length,
    editRuns: edit.length,
    falseRefusals: edit.filter((r) => r.record.stats?.exitPath === 'refused').length,
  };
}

interface Surgicality {
  edits: number;
  medianSchematicPct: number | null;
  outsideAllowed: number;
}

/** Edit-task runs that finished with an edit: how much of the schematic moved, and whether files outside the task's set did. */
function surgicality(recs: LoadedRecord[]): Surgicality {
  const done = recs.filter((r) => scoreable(r) && r.record.task.expectedOutcome === 'edit' && r.record.stats?.exitPath === 'done');
  const ratios: number[] = [];
  let outside = 0;
  for (const r of done) {
    const sch = r.record.assertions.find((a) => a.type === 'diff_ratio_max' && /schematic/.test(a.id));
    const m = sch === undefined ? null : /^(\d+)\/(\d+) lines changed/.exec(sch.detail);
    if (m !== null && Number(m[2]) > 0) ratios.push(Number(m[1]) / Number(m[2]));
    if (r.record.assertions.some((a) => a.type === 'files_touched_subset' && a.status === 'fail')) outside++;
  }
  ratios.sort((a, b) => a - b);
  const mid = ratios.length === 0 ? null : ratios.length % 2 === 1 ? ratios[(ratios.length - 1) / 2]! : (ratios[ratios.length / 2 - 1]! + ratios[ratios.length / 2]!) / 2;
  return { edits: done.length, medianSchematicPct: mid, outsideAllowed: outside };
}

interface CategoryRow {
  category: string;
  failures: number;
  costed: number;
  meanCost: number | null;
  /** failures × meanCost: what the category costs at its frequency. */
  weight: number | null;
}

/** Failure categories ranked by frequency times mean cost (STANDARD.md section 11); uncosted-only categories follow, by frequency. */
function failureTable(recs: LoadedRecord[]): CategoryRow[] {
  const by = new Map<string, LoadedRecord[]>();
  for (const r of recs) {
    if (r.record.verdict !== 'fail') continue;
    const c = r.record.failureCategory ?? 'unclassified';
    by.set(c, [...(by.get(c) ?? []), r]);
  }
  const rows: CategoryRow[] = [...by.entries()].map(([category, rs]) => {
    const costs = rs.map((r) => r.record.cost?.usd).filter((x): x is number => typeof x === 'number');
    const meanCost = costs.length === 0 ? null : costs.reduce((a, b) => a + b, 0) / costs.length;
    return { category, failures: rs.length, costed: costs.length, meanCost, weight: meanCost === null ? null : rs.length * meanCost };
  });
  return rows.sort(
    (a, b) =>
      (b.weight ?? -1) - (a.weight ?? -1) || b.failures - a.failures || a.category.localeCompare(b.category),
  );
}

// ---------------------------------------------------------------------------
// LaTeX emission

function table(opts: { label: string; caption: string; cols: string; head: string[]; rows: string[][]; note?: string }): string {
  const body = opts.rows.length === 0 ? [`\\multicolumn{${opts.head.length}}{l}{\\emph{No runs in this snapshot.}}\\\\`] : opts.rows.map((r) => `${r.join(' & ')}\\\\`);
  return [
    '\\begin{table}[ht]',
    '\\centering',
    '\\small',
    `\\begin{tabular}{${opts.cols}}`,
    '\\toprule',
    `${opts.head.join(' & ')}\\\\`,
    '\\midrule',
    ...body,
    '\\bottomrule',
    '\\end{tabular}',
    `\\caption{${opts.caption}}`,
    `\\label{${opts.label}}`,
    '\\end{table}',
  ].join('\n');
}

const def = (name: string, value: string) => `\\newcommand{\\${name}}{${value}}`;
const defTable = (name: string, body: string) => `\\newcommand{\\${name}}{%\n${body}%\n}`;

export interface Snapshot {
  /** The commit the records were read from. */
  commit: string;
  /** Root of the extracted snapshot tree. */
  root: string;
}

export interface Generated {
  macros: string;
  tables: string;
}

/** Both generated files for a snapshot tree. Pure: the same tree gives the same bytes. */
export function generate(snap: Snapshot): Generated {
  const pricing = loadPricing(snap.root);
  const ref = suiteReference(snap.root);
  const results = loadRecords(path.join(snap.root, 'results'));
  const rolling = loadRecords(path.join(snap.root, 'rolling'));
  const { comparable, kicadMajor } = segregate(results, ref);
  const agent = comparable.filter((r) => !isHarness(r));
  const rollingCmp = segregate(rolling, ref).comparable.filter((r) => !isHarness(r));

  const overall = aggregateOverall(agent, pricing);
  const tiers = aggregate(agent, pricing);
  const headline = overall.filter((r) => r.segment !== 'saved-login');
  const login = overall.filter((r) => r.segment === 'saved-login');
  const rollingRows = aggregateOverall(rollingCmp, pricing);

  // Content hash over the records the tables are built from, beside the commit.
  const h = createHash('sha256');
  for (const r of [...agent, ...rollingCmp].map((x) => x.relPath).sort()) h.update(`${r}\n`);
  for (const r of agent) h.update(JSON.stringify(r.record));
  for (const r of rollingCmp) h.update(JSON.stringify(r.record));
  const contentSha = h.digest('hex').slice(0, 12);

  const tasksRun = [...new Set(agent.map((r) => r.record.task.id))].sort();
  const tiersRun = TIERS.filter((t) => tiers[t].length > 0);
  const tiersEmpty = TIERS.filter((t) => tiers[t].length === 0);
  const allSegments = ['api-frontier', 'api-cheap', 'open-weight-hosted', 'open-weight-self-hosted', 'saved-login'];
  const seen = new Set<string>(overall.map((r) => r.segment ?? 'unrecorded'));
  const segments = [...allSegments.filter((s) => seen.has(s)), ...[...seen].filter((s) => !allSegments.includes(s)).sort()];
  const absent = allSegments.filter((s) => !segments.includes(s));
  const versions = [...new Set(agent.map((r) => r.record.comparability.copperheadVersion))].sort();
  const kicad = [...new Set(agent.map((r) => r.record.comparability.kicadCliVersion ?? 'none'))].sort();
  const repeats = Math.min(...overall.map((r) => r.minRunsPerTask));
  const scoreableRuns = agent.filter(scoreable);
  const failures = agent.filter((r) => r.record.verdict === 'fail');
  const fails = failureTable(agent);
  const rc = refusalCounts(agent);

  const best = Math.max(...overall.map((r) => r.strictPassRate ?? -1));
  const bestRows = overall.filter((r) => r.strictPassRate === best);
  const costed = headline.filter((r) => r.costPerPass !== null);
  const cheapest = [...costed].sort((a, b) => a.costPerPass! - b.costPerPass! || a.model.localeCompare(b.model))[0];
  const wrongTarget = failures.filter((r) => r.record.failureCategory === 'wrong-target');
  const editedAnyway = wrongTarget.filter((r) => r.record.task.expectedOutcome === 'refusal' && r.record.stats?.exitPath === 'done');
  const consistent = overall.filter((r) => r.passAllRepeats === 1);
  const rollingBest = Math.max(...rollingRows.map((r) => r.strictPassRate ?? -1));
  // Rolling builds in the order they were first run, then by name.
  const firstDate = new Map<string, string>();
  for (const r of rollingCmp) {
    const v = r.record.comparability.copperheadVersion;
    if (!firstDate.has(v) || r.date < firstDate.get(v)!) firstDate.set(v, r.date);
  }
  const rollingBuilds = [...firstDate.keys()].sort((a, b) => firstDate.get(a)!.localeCompare(firstDate.get(b)!) || a.localeCompare(b));
  const shortBuild = (v: string) => v.replace(/^\d+\.\d+\.\d+-main\./, 'main.');
  const ident = (s: string) => `\\nolinkurl{${s}}`;
  const modelName = (r: Row) => `\\texttt{${tex(displayModel(r.model))}}${r.segment === 'saved-login' ? ' (login)' : ''}`;

  // Worked examples: the first record, in path order, of each kind the failure
  // analysis discusses, so the citation is reproducible from the snapshot.
  const firstOf = (pred: (r: LoadedRecord) => boolean) => agent.find(pred);
  const exWrong = firstOf((r) => r.record.failureCategory === 'wrong-target' && r.record.task.expectedOutcome === 'refusal' && r.record.stats?.exitPath === 'done');
  const exFalse = firstOf((r) => r.record.failureCategory === 'false-refusal');
  const exContext = firstOf((r) => r.record.failureCategory === 'context-exhausted');
  const runId = (r: LoadedRecord | undefined) => (r === undefined ? '\\emph{none in this snapshot}' : `\\nolinkurl{results/${r.relPath}}`);
  const runModel = (r: LoadedRecord | undefined) => (r === undefined ? '--' : `\\texttt{${tex(displayModel(r.record.run.model))}}`);

  const macros: string[] = [
    '% GENERATED FILE. Do not edit.',
    `% Produced by scripts/paper/generate.ts from snapshot ${snap.commit} (paper/snapshot.json).`,
    '% Regenerating from the same snapshot with the same code is byte-identical.',
    '',
    '% Provenance',
    def('suiteVersion', tex(ref.suiteVersion)),
    def('snapshotId', `\\texttt{${snap.commit.slice(0, 7)}}`),
    def('snapshotCommit', `\\texttt{${snap.commit}}`),
    def('snapshotSha', `\\texttt{${contentSha}}`),
    def('recordCount', String(agent.length)),
    def('scoreableCount', String(scoreableRuns.length)),
    def('unscoreableCount', String(agent.length - scoreableRuns.length)),
    def('repeatCount', String(repeats)),
    def('taskCount', String(tasksRun.length)),
    def('suiteTaskCount', String(ref.tasks.size)),
    def('modelCount', String(overall.length)),
    def('headlineRowCount', String(headline.length)),
    def('loginRowCount', String(login.length)),
    def('segmentsCovered', list(segments.map((s) => SEGMENT_TEXT[s] ?? tex(s)))),
    def('segmentsAbsent', absent.length === 0 ? 'none' : list(absent.map((s) => SEGMENT_TEXT[s] ?? tex(s)))),
    def('tiersRun', list(tiersRun)),
    def('tiersEmpty', tiersEmpty.length === 0 ? 'none' : list(tiersEmpty)),
    def('copperheadVersion', tex(list(versions))),
    def('kicadCliVersion', tex(list(kicad))),
    def('kicadMajor', tex(kicadMajor ?? 'none')),
    '',
    '% Findings',
    def('bestPassRate', pct(best < 0 ? null : best)),
    def('bestModels', list(bestRows.map(modelName))),
    def('bestModelCount', String(bestRows.length)),
    def('cheapestPassModel', cheapest === undefined ? '--' : modelName(cheapest)),
    def('cheapestCostPerPass', usd(cheapest?.costPerPass ?? null)),
    def('cheapestPassRate', pct(cheapest?.strictPassRate ?? null)),
    def('uncostedRowCount', String(headline.filter((r) => r.costUsd === null).length)),
    def('consistentModels', consistent.length === 0 ? 'no model' : list(consistent.map(modelName))),
    def('consistentModelCount', String(consistent.length)),
    def('failureCount', String(failures.length)),
    def('topFailureCategory', fails[0] === undefined ? '--' : `\\texttt{${tex(fails[0].category)}}`),
    def('wrongTargetCount', String(wrongTarget.length)),
    def('wrongTargetShare', pct(failures.length === 0 ? null : wrongTarget.length / failures.length)),
    def('editedAnywayCount', String(editedAnyway.length)),
    def('refusalRunCount', String(rc.refusalRuns)),
    def('refusalCorrectRate', pct(rc.refusalRuns === 0 ? null : rc.correct / rc.refusalRuns)),
    def('refusalEditedRate', pct(rc.refusalRuns === 0 ? null : rc.editedAnyway / rc.refusalRuns)),
    def('editRunCount', String(rc.editRuns)),
    def('falseRefusalRate', pct(rc.editRuns === 0 ? null : rc.falseRefusals / rc.editRuns)),
    def('contextExhaustedCount', String(failures.filter((r) => r.record.failureCategory === 'context-exhausted').length)),
    '',
    '% Worked examples (first record of each kind, in path order)',
    def('exampleWrongTargetRun', runId(exWrong)),
    def('exampleWrongTargetModel', runModel(exWrong)),
    def('exampleFalseRefusalRun', runId(exFalse)),
    def('exampleFalseRefusalModel', runModel(exFalse)),
    def('exampleContextRun', runId(exContext)),
    def('exampleContextModel', runModel(exContext)),
    '',
    '% Rolling track: unreleased copperhead builds (rolling/README.md)',
    def('rollingRecordCount', String(rollingCmp.length)),
    def('rollingRowCount', String(rollingRows.length)),
    def('rollingBuildCount', String(rollingBuilds.length)),
    def('rollingBuilds', list(rollingBuilds.map(ident))),
    def('rollingNewSegments', ((s) => (s.length === 0 ? 'no segment the headline lacks' : list(s.map((x) => SEGMENT_TEXT[x] ?? tex(x)))))(allSegments.filter((s) => !seen.has(s) && rollingRows.some((r) => r.segment === s)))),
    def('rollingBestPassRate', pct(rollingBest < 0 ? null : rollingBest)),
    def('rollingBestModels', list(rollingRows.filter((r) => r.strictPassRate === rollingBest).map((r) => `${modelName(r)} on ${ident(r.copperheadVersions.map(shortBuild).join(', '))}`))),
    '',
    '% Per (model, tier): \\passRate{<model id>}{<tier>} and \\costPerPass{<model id>}{<tier>}',
    '\\newcommand{\\passRate}[2]{\\csname cb@pr@#1@#2\\endcsname}',
    '\\newcommand{\\costPerPass}[2]{\\csname cb@cpp@#1@#2\\endcsname}',
    ...TIERS.flatMap((t: Tier) =>
      tiers[t].flatMap((r) => [
        `\\expandafter\\def\\csname cb@pr@${r.model}@${t}\\endcsname{${pct(r.strictPassRate)}}`,
        `\\expandafter\\def\\csname cb@cpp@${r.model}@${t}\\endcsname{${usd(r.costPerPass)}}`,
      ]),
    ),
    '\\newcommand{\\variantGap}[1]{--}',
    '',
  ];

  const hasCost = (r: Row) => r.costUsd !== null;
  const headlineTable = table({
    label: 'tab:headline',
    caption: `Strict pass rate and cost per passing run over every task run (${tex(list(tiersRun))} tier), direct-API and hosted rows. A dash in the cost columns marks a route whose runs record no cost (pricing.json \\texttt{uncostedBecause}).`,
    cols: 'llrrrr',
    head: ['Model', 'Endpoint', 'Pass rate', 'Passed', 'Cost / pass', 'Cost / run'],
    rows: headline.map((r) => [
      modelName(r),
      endpointOf(r, pricing),
      pct(r.strictPassRate),
      `${frac(r.passes, r.passes + r.fails)}${r.unscoreable > 0 ? ` (+${r.unscoreable})` : ''}`,
      hasCost(r) ? usd(r.costPerPass) : '--',
      hasCost(r) ? usd(r.costPerTask) : '--',
    ]),
  });

  const consistencyTable = table({
    label: 'tab:consistency',
    caption: 'Consistency across repeats. Pass@1 is the strict pass rate; pass\\textsuperscript{k} is the share of tasks that passed every scoreable repeat; the spread is the range of the per-repeat pass rates.',
    cols: 'llrrll',
    head: ['Model', 'Route', 'Pass@1', 'Pass\\textsuperscript{k}', 'Per repeat', 'Spread'],
    rows: overall.map((r) => [
      modelName(r),
      SEGMENT_SHORT[r.segment ?? ''] ?? '--',
      pct(r.strictPassRate),
      pct(r.passAllRepeats),
      r.repeatRates.map((x) => pct(x)).join(', ') || '--',
      r.repeatRates.length < 2 ? '--' : pct(Math.max(...r.repeatRates) - Math.min(...r.repeatRates)),
    ]),
  });

  const refusalTable = table({
    label: 'tab:refusal',
    caption: 'Refusal correctness. Correct refusals: runs on refusal tasks that refused, cited a blocker the task accepts, and changed nothing. Edited anyway: runs on refusal tasks that made the change. False refusals: runs on edit tasks that refused.',
    cols: 'llrrr',
    head: ['Model', 'Route', 'Correct refusals', 'Edited anyway', 'False refusals'],
    rows: overall.map((r) => {
      const c = refusalCounts(recordsOf(r, agent));
      return [modelName(r), SEGMENT_SHORT[r.segment ?? ''] ?? '--', frac(c.correct, c.refusalRuns), frac(c.editedAnyway, c.refusalRuns), frac(c.falseRefusals, c.editRuns)];
    }),
  });

  const surgicalityTable = table({
    label: 'tab:surgicality',
    caption: 'Blast radius of edit-task runs that finished with an edit: the median share of the schematic file changed, and the runs that changed a file outside the task\'s permitted set.',
    cols: 'llrrr',
    head: ['Model', 'Route', 'Edits', 'Median schematic change', 'Outside permitted set'],
    rows: overall.flatMap((r) => {
      const s = surgicality(recordsOf(r, agent));
      return s.edits === 0 ? [] : [[modelName(r), SEGMENT_SHORT[r.segment ?? ''] ?? '--', String(s.edits), pct(s.medianSchematicPct), frac(s.outsideAllowed, s.edits)]];
    }),
  });

  const failuresTable = table({
    label: 'tab:failures',
    caption: 'Failure categories ranked by frequency times mean cost. Mean cost is over the failures that carry a cost; saved-login and uncosted routes carry none, so a category seen only there ranks after the costed ones, by frequency.',
    cols: 'lrrrr',
    head: ['Category', 'Failures', 'Share', 'Mean cost', 'Frequency $\\times$ cost'],
    rows: fails.map((c) => [`\\texttt{${tex(c.category)}}`, String(c.failures), pct(c.failures / failures.length), usd(c.meanCost), usd(c.weight)]),
  });

  const variants = agent.filter((r) => (r.record.task.variantOf ?? null) !== null);
  const variantTable =
    variants.length === 0
      ? '\\emph{No task in this snapshot has a mutated variant, so there is no original-versus-variant gap to report.}'
      : table({ label: 'tab:variants', caption: 'Original versus mutated-variant pass rate.', cols: 'lr', head: ['Task', 'Variant runs'], rows: [] });

  const loginTable = table({
    label: 'tab:login',
    caption: 'Saved-login routes. Weakly pinned (the model behind a login may change) and without a USD column, because their token accounting is the command-line tool\'s, not the harness\'s.',
    cols: 'lrrrr',
    head: ['Model', 'Pass rate', 'Passed', 'Minutes / run', 'Output tokens / run'],
    rows: login.map((r) => [modelName(r), pct(r.strictPassRate), `${frac(r.passes, r.passes + r.fails)}${r.unscoreable > 0 ? ` (+${r.unscoreable})` : ''}`, mins(r.meanDurationMs), kTokens(r.meanTokensOut)]),
  });

  const rollingTable = table({
    label: 'tab:rolling',
    caption: 'Rolling track: the same suite run on unreleased copperhead builds from its main branch (rolling/README.md). Kept out of the headline tables because no npm release reproduces them. One row per model, route and build; a bracketed count is unscoreable runs.',
    cols: 'lllrrr',
    head: ['Model', 'Endpoint', 'Build', 'Pass rate', 'Passed', 'Cost / pass'],
    rows: rollingRows.map((r) => [
      modelName(r),
      endpointOf(r, pricing),
      `\\texttt{${tex(r.copperheadVersions.map(shortBuild).join(', '))}}`,
      pct(r.strictPassRate),
      `${frac(r.passes, r.passes + r.fails)}${r.unscoreable > 0 ? ` (+${r.unscoreable})` : ''}`,
      r.costPerPass === null ? '--' : usd(r.costPerPass),
    ]),
  });

  // Harness build as a condition: the same model id on the release and on each rolling build.
  const builds = [...versions, ...rollingBuilds];
  const byModel = new Map<string, Map<string, Row>>();
  for (const r of [...overall, ...rollingRows]) {
    for (const v of r.copperheadVersions) {
      const m = byModel.get(r.model) ?? new Map<string, Row>();
      m.set(v, r);
      byModel.set(r.model, m);
    }
  }
  const shared = [...byModel.entries()].filter(([, m]) => m.size > 1).sort(([a], [b]) => a.localeCompare(b));
  const buildsTable = table({
    label: 'tab:builds',
    caption: 'Strict pass rate of each model on every copperhead build it ran on, for models run on more than one. The release column is the headline snapshot; the others are rolling builds, oldest first. A bracketed count is unscoreable runs, which the rate leaves out.',
    cols: `l${'r'.repeat(builds.length)}`,
    head: ['Model', ...builds.map((v) => `\\texttt{${tex(shortBuild(v))}}`)],
    rows: shared.map(([model, m]) => {
      const any = [...m.values()][0]!;
      const cell = (r: Row) => `${pct(r.strictPassRate)}${r.unscoreable > 0 ? ` (+${r.unscoreable})` : ''}`;
      return [modelName(any), ...builds.map((v) => (m.has(v) ? cell(m.get(v)!) : '--'))];
    }),
  });

  const tables = [
    '% GENERATED FILE. Do not edit.',
    `% Produced by scripts/paper/generate.ts from snapshot ${snap.commit} (paper/snapshot.json).`,
    '',
    defTable('tableHeadline', headlineTable),
    defTable('tableConsistency', consistencyTable),
    defTable('tableRefusal', refusalTable),
    defTable('tableSurgicality', surgicalityTable),
    defTable('tableFailures', failuresTable),
    defTable('tableVariantGap', variantTable),
    defTable('tableSavedLogin', loginTable),
    defTable('tableRolling', rollingTable),
    defTable('tableBuilds', buildsTable),
    '',
  ];

  return { macros: macros.join('\n'), tables: tables.join('\n') };
}

// ---------------------------------------------------------------------------
// Snapshot extraction and CLI

function git(args: string[], opts: { input?: Buffer } = {}): Buffer {
  return execFileSync('git', args, { cwd: REPO, input: opts.input, maxBuffer: 512 * 1024 * 1024 });
}

/** Extract the snapshot paths at `commit` into a fresh directory. The caller removes it. */
export function extractSnapshot(commit: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'copperbench-paper-'));
  const present = SNAPSHOT_PATHS.filter((p) => {
    try {
      git(['cat-file', '-e', `${commit}:${p}`]);
      return true;
    } catch {
      return false;
    }
  });
  const tar = git(['archive', '--format=tar', commit, ...present]);
  execFileSync('tar', ['-x', '-C', dir], { input: tar, maxBuffer: 512 * 1024 * 1024 });
  return dir;
}

/** Generate from a commit, extracting and cleaning up its snapshot tree. */
export function generateFromCommit(commit: string): Generated {
  const root = extractSnapshot(commit);
  try {
    return generate({ commit, root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function readSnapshotCommit(): string {
  return (JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8')) as { commit: string }).commit;
}

function main(argv: string[]): void {
  const i = argv.indexOf('--snapshot');
  let commit: string;
  if (i >= 0) {
    const rev = argv[i + 1];
    if (rev === undefined) throw new Error('--snapshot needs a revision');
    commit = git(['rev-parse', '--verify', `${rev}^{commit}`]).toString().trim();
    writeFileSync(SNAPSHOT_FILE, `${JSON.stringify({ commit }, null, 2)}\n`);
  } else {
    commit = readSnapshotCommit();
  }
  const out = generateFromCommit(commit);
  writeFileSync(path.join(PAPER, 'generated', 'macros.tex'), out.macros);
  writeFileSync(path.join(PAPER, 'generated', 'tables.tex'), out.tables);
  console.log(`paper/generated/ written from snapshot ${commit}`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
