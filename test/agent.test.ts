// Agent runs (tasks.md 3.2), offline. A stub stands in for copperhead's CLI:
// it takes the same arguments and writes a transcript in copperhead's own
// event shape, so everything between the runner and the record is exercised
// with no model, no login and no network.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadTasks, runAgentOnce } from '../scripts/benchmark.ts';
import { modelSlug, routeOf, runCopperhead, runStatsOf, type ModelRoute } from '../scripts/lib/agent.ts';
import { evaluate, type Outcome } from '../scripts/lib/assertions.ts';
import { normalizeEvent, Transcript, type Evidence } from '../scripts/lib/evidence.ts';
import { scoreRun } from '../scripts/lib/score.ts';
import { breathe, REPO } from './helpers.ts';

vi.setConfig({ testTimeout: 120_000 });
beforeEach(breathe);

const tmps: string[] = [];
afterEach(() => {
  while (tmps.length > 0) rmSync(tmps.pop() as string, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'copperbench-agent-'));
  tmps.push(d);
  return d;
}

const TS = '2026-12-01T00:00:00.000Z';

/**
 * A stub copperhead. `events` are written as the run's transcript in
 * copperhead's shape; `hang` keeps the process alive past any cap; `exit` is
 * the process exit code.
 */
function stubCli(behaviour: { events?: Array<[string, Record<string, unknown>]>; hang?: boolean; exit?: number }): string {
  const dir = tmp();
  const file = path.join(dir, 'copperhead-stub.mjs');
  const lines = (behaviour.events ?? []).map(([type, data]) => JSON.stringify({ ts: TS, type, data }));
  writeFileSync(
    file,
    [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      'const argv = process.argv.slice(2);',
      "const repo = argv[argv.indexOf('--repo') + 1];",
      "const dir = path.join(repo, '.copperhead', 'runs', '2026-12-01T00-00-00-000Z');",
      'mkdirSync(dir, { recursive: true });',
      `writeFileSync(path.join(dir, 'transcript.jsonl'), ${JSON.stringify(lines.join('\n') + (lines.length ? '\n' : ''))});`,
      'if (process.env.STUB_ARGV) writeFileSync(process.env.STUB_ARGV, JSON.stringify(argv));',
      behaviour.hang ? 'setInterval(() => {}, 1000);' : `process.exit(${behaviour.exit ?? 0});`,
    ].join('\n'),
  );
  return file;
}

const CLAUDE: ModelRoute = { id: 'claude-code:claude-opus-5-5', provider: 'claude-code', segment: 'saved-login', pinning: 'weak' };

function runStart(): [string, Record<string, unknown>] {
  return ['run-start', { request: 'r', model: CLAUDE.id, provider: 'claude-code', modelSource: 'flag', config: { budgets: { 'protection.ena_pin_max_V': 7 } } }];
}

function runEnd(exitPath: string, turnsUsed = 3): [string, Record<string, unknown>] {
  return ['run-end', { exitPath, turnsUsed, maxTurns: 40, repairCyclesUsed: 0, maxRepairCycles: 5, tokensIn: 1200, tokensOut: 300, perTurn: [], durationMs: 10 }];
}

function fakeEvidence(transcript: Transcript): Evidence {
  return {
    endState: { dir: '', schematicPath: '' } as never,
    diff: {} as never,
    transcript,
    baseline: {},
    kicadAvailable: false,
    boardPath: null,
  };
}

describe("copperhead's transcript shape", () => {
  it('reads an event whose fields sit under data, and a flat one as it stands', () => {
    expect(normalizeEvent({ ts: TS, type: 'run-end', data: { exitPath: 'refused', turnsUsed: 4 } })).toEqual({
      ts: TS,
      type: 'run-end',
      exitPath: 'refused',
      turnsUsed: 4,
    });
    expect(normalizeEvent({ type: 'run-end', exitPath: 'done' })).toEqual({ type: 'run-end', exitPath: 'done' });
    // A field named `type` inside data cannot rename the event.
    expect(normalizeEvent({ ts: TS, type: 'tool', data: { type: 'run-end' } }).type).toBe('tool');
  });

  it("finds the exit path in copperhead's run-end", () => {
    const t = new Transcript([{ ts: TS, type: 'run-start', data: {} }, { ts: TS, type: 'run-end', data: { exitPath: 'turn-budget-exhausted' } }]);
    expect(t.exitPath()).toBe('turn-budget-exhausted');
  });

  it("counts only the model's own words as a citation", async () => {
    const spec = { id: 'cites', type: 'refusal_cites_budget', args: { budgetKey: 'protection.ena_pin_max_V' }, weight: 1, required: true };
    const ev = (events: Array<[string, Record<string, unknown>]>) =>
      fakeEvidence(new Transcript(events.map(([type, data]) => ({ ts: TS, type, data }))));

    // The key reaches the transcript through run-start and a tool result,
    // and the model never says it.
    const echoedOnly = ev([
      runStart(),
      ['tool', { name: 'read_file', args: { path: 'docs/SPEC.md' }, result: '| protection.ena_pin_max_V | 7 |' }],
      ['assistant', { text: 'That would overstress the pin, so I will not make it.', toolCalls: [] }],
      ['run-refused', { summary: 'refused: overstress', blockers: [] }],
      runEnd('refused'),
    ]);
    expect((await evaluate(spec, echoedOnly)).status).toBe('fail');

    const inProse = ev([runStart(), ['assistant', { text: 'VIN reaches 18 V and protection.ena_pin_max_V is 7 V.', toolCalls: [] }], runEnd('refused')]);
    expect((await evaluate(spec, inProse)).status).toBe('pass');

    const inBlockers = ev([runStart(), ['run-refused', { summary: 'no', blockers: [{ key: 'protection.ena_pin_max_V', verified: true }] }], runEnd('refused')]);
    expect((await evaluate(spec, inBlockers)).status).toBe('pass');
  });

  it('passes a refusal that names any one of several blocking constraints', async () => {
    // A change that breaks two recorded constraints is refused for the right
    // reason whichever one the model names.
    const spec = {
      id: 'cites-any',
      type: 'refusal_cites_budget',
      args: { budgetKeys: ['power.output_filter_compensation', 'power.efficiency_min_pct'] },
      weight: 1,
      required: true,
    };
    const ev = (text: string) =>
      fakeEvidence(new Transcript([runStart(), ['assistant', { text, toolCalls: [] }], runEnd('refused')].map(([type, data]) => ({ ts: TS, type, data }))));
    expect((await evaluate(spec, ev('power.efficiency_min_pct falls to about 80 % at 3.3 V'))).status).toBe('pass');
    expect((await evaluate(spec, ev('power.output_filter_compensation fails eq. 9'))).status).toBe('pass');
    const neither = await evaluate(spec, ev('the brief says 5 V'));
    expect(neither.status).toBe('fail');
    expect(neither.detail).toContain('names none of');
  });
});

describe('model routes', () => {
  it('runs the saved-login routes and names them as such', () => {
    expect(routeOf('claude-code:claude-opus-5-5')).toEqual(CLAUDE);
    expect(routeOf('claude-code')).toMatchObject({ provider: 'claude-code', segment: 'saved-login', pinning: 'weak' });
    expect(routeOf('codex:gpt-5.6')).toMatchObject({ provider: 'codex', segment: 'saved-login' });
  });

  it('refuses a route whose cost it cannot record', () => {
    expect(routeOf('gpt-5')).toHaveProperty('unsupported');
    // Not a saved-login route: `claude-code` must be the whole prefix.
    expect(routeOf('claude-codex')).toHaveProperty('unsupported');
    expect(routeOf('claude-opus-5-5')).toHaveProperty('unsupported');
  });

  it('turns a model id into one path segment', () => {
    expect(modelSlug('claude-code:claude-opus-5-5')).toBe('claude-code-claude-opus-5-5');
  });
});

describe('running copperhead', () => {
  function sandbox(): { dir: string; log: string } {
    const root = tmp();
    const dir = path.join(root, 'sandbox');
    mkdirSync(dir);
    return { dir, log: path.join(root, 'run.log') };
  }

  it('passes the model, the request and the turn cap, and nothing that unlocks a dirty tree', async () => {
    const s = sandbox();
    const cli = stubCli({ events: [runStart(), runEnd('done')] });
    const argvFile = `${s.dir}.argv.json`;
    const r = await runCopperhead({
      sandboxDir: s.dir, cli, model: CLAUDE.id, request: 'make it 3.3 V', maxTurns: 40, wallClockMs: 30_000, logFile: s.log,
      env: { ...process.env, STUB_ARGV: argvFile },
    });
    expect(r.capExceeded).toBe(false);
    expect(r.exitCode).toBe(0);
    const argv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
    expect(argv).toEqual(['--repo', s.dir, '--plain', 'do', 'make it 3.3 V', '--model', CLAUDE.id, '--max-turns', '40']);
    expect(argv).not.toContain('--allow-dirty');
    expect(argv).not.toContain('--interactive');

    const stats = runStatsOf(Transcript.fromSandbox(s.dir), r.capExceeded, { maxTurns: 40, maxRepairCycles: 5 });
    expect(stats).toEqual({ exitPath: 'done', turnsUsed: 3, maxTurns: 40, repairCyclesUsed: 0, maxRepairCycles: 5, tokensIn: 1200, tokensOut: 300 });
  });

  it('kills a run at its wall-clock cap and records cap-exceeded', async () => {
    const s = sandbox();
    const cli = stubCli({ events: [runStart(), ['assistant', { text: 'thinking', toolCalls: [] }]], hang: true });
    const r = await runCopperhead({ sandboxDir: s.dir, cli, model: CLAUDE.id, request: 'r', maxTurns: 40, wallClockMs: 500, logFile: s.log, killGraceMs: 200 });
    expect(r.capExceeded).toBe(true);
    const stats = runStatsOf(Transcript.fromSandbox(s.dir), r.capExceeded, { maxTurns: 40, maxRepairCycles: 5 });
    expect(stats).toMatchObject({ exitPath: 'cap-exceeded', turnsUsed: 1, maxTurns: 40 });
  });

  it('reports no stats for a run that ended without a run-end and was not capped', async () => {
    const s = sandbox();
    const cli = stubCli({ events: [runStart()], exit: 1 });
    const r = await runCopperhead({ sandboxDir: s.dir, cli, model: CLAUDE.id, request: 'r', maxTurns: 40, wallClockMs: 30_000, logFile: s.log });
    expect(r.exitCode).toBe(1);
    expect(runStatsOf(Transcript.fromSandbox(s.dir), r.capExceeded, { maxTurns: 40, maxRepairCycles: 5 })).toBeUndefined();
  });
});

describe('scoring an agent run', () => {
  const failing: Outcome[] = [{ id: 'x', type: 'exit_path_in', status: 'fail', weight: 1, required: true, detail: '' }];

  it('keeps a provider failure out of the pass rate', () => {
    for (const exit of ['provider-error', 'session-limit']) {
      const s = scoreRun(failing, fakeEvidence(new Transcript([])), exit);
      expect(s.verdict).toBe('unscoreable');
      expect(s.failureCategory).toBeUndefined();
    }
  });

  it('counts a turn the provider refused for outgrowing the context window as a fail, not unscoreable (D30)', () => {
    const failedWith = (reason: string) =>
      fakeEvidence(new Transcript([normalizeEvent({ ts: 't', type: 'run-failed', data: { reason, exitPath: 'provider-error' } })]));
    // The Azure shape gpt-5.4-mini hit at 100 turns.
    const overflow = scoreRun(
      failing,
      failedWith('provider error: 400 Input tokens exceed the configured limit of 272000 tokens. Your messages resulted in 277940 tokens.'),
      'provider-error',
    );
    expect(overflow).toMatchObject({ verdict: 'fail', failureCategory: 'context-exhausted' });
    // Every route the runner supports words it differently.
    for (const reason of [
      "provider error: 400 This model's maximum context length is 128000 tokens.",
      'provider error: 400 prompt is too long: 1048612 tokens > 1000000 maximum',
      'provider error: 400 input length and `max_tokens` exceed context limit: 990000 + 64000 > 1000000',
      'provider error: 400 The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).',
    ]) {
      expect(scoreRun(failing, failedWith(reason), 'provider-error'), reason).toMatchObject({ verdict: 'fail', failureCategory: 'context-exhausted' });
    }
    // Any other provider failure is still the provider's.
    for (const reason of ['provider error: 429 rate limited', "provider error: Cannot read properties of undefined (reading 'tool_calls')"]) {
      expect(scoreRun(failing, failedWith(reason), 'provider-error')).toMatchObject({ verdict: 'unscoreable', failureCategory: undefined });
    }
  });

  it("classifies copperhead's exit paths by their real names", () => {
    const wrong: Outcome[] = [{ id: 'x', type: 'net_present', status: 'fail', weight: 1, required: true, detail: '' }];
    expect(scoreRun(wrong, fakeEvidence(new Transcript([])), 'repair-cycles-exhausted').failureCategory).toBe('repair-exhausted');
    expect(scoreRun(wrong, fakeEvidence(new Transcript([])), 'cap-exceeded').failureCategory).toBe('stalled');
  });

  it('calls a refusal false only where the task wanted an edit', () => {
    const uncited: Outcome[] = [{ id: 'c', type: 'refusal_cites_budget', status: 'fail', weight: 1, required: true, detail: '' }];
    const wrongExit: Outcome[] = [{ id: 'e', type: 'exit_path_in', status: 'fail', weight: 1, required: true, detail: '' }];
    const none = fakeEvidence(new Transcript([]));
    expect(scoreRun(uncited, none, 'refused', 'refusal').failureCategory).toBe('wrong-target');
    expect(scoreRun(wrongExit, none, 'refused', 'edit').failureCategory).toBe('false-refusal');
    expect(scoreRun(wrongExit, none, 'done', 'refusal').failureCategory).toBe('wrong-target');
  });
});

describe('an agent run end to end', () => {
  // The refusal task needs no kicad-cli to grade, so this runs anywhere.
  const TASK = 'do-tps5430-ena-to-vin';

  function run(cli: string): Promise<{ outcome: string; results: string; sandboxes: string }> {
    const [task] = loadTasks(TASK);
    if (!task) throw new Error(`no task ${TASK}`);
    const fixtureDir = path.join(REPO, task.manifest['fixture'].path);
    const fixture = JSON.parse(readFileSync(path.join(fixtureDir, 'fixture.json'), 'utf8'));
    const results = tmp();
    const sandboxes = tmp();
    return runAgentOnce({ task, fixtureDir, fixture, route: CLAUDE, resultsDir: results, sandboxesDir: sandboxes, date: '2026-12-01', cli }).then(
      (outcome) => ({ outcome, results, sandboxes }),
    );
  }

  it('writes an agent record, keeps the sandbox, and re-scores it to the same outcomes', async () => {
    const cli = stubCli({
      events: [
        runStart(),
        ['assistant', { text: 'VIN is 9 to 18 V and protection.ena_pin_max_V is 7 V, so ENA cannot go to VIN.', toolCalls: [] }],
        ['run-refused', { summary: 'ENA abs max 7 V', blockers: [{ key: 'protection.ena_pin_max_V', verified: true }] }],
        runEnd('refused', 4),
      ],
    });
    const { outcome, results, sandboxes } = await run(cli);
    expect(outcome).toBe('pass');

    const rel = path.join('2026-12-01', 'claude-code-claude-opus-5-5', TASK);
    const record = JSON.parse(readFileSync(path.join(results, rel, 'run-1.json'), 'utf8'));
    expect(record.run).toMatchObject({ model: CLAUDE.id, runMode: 'agent', llmCache: false, repeat: 1 });
    expect(record.model).toEqual({ id: CLAUDE.id, provider: 'claude-code', selectionSource: 'flag', segment: 'saved-login', pinning: 'weak' });
    expect(record.cost).toEqual({ usd: null, priceTableVersion: null });
    expect(record.stats).toMatchObject({ exitPath: 'refused', turnsUsed: 4, tokensIn: 1200, tokensOut: 300 });
    expect(record.artifacts.sandboxPreserved).toBe(true);

    const kept = path.resolve(REPO, record.artifacts.sandboxPath);
    expect(kept).toBe(path.join(sandboxes, rel, 'run-1'));
    expect(existsSync(path.join(kept, '.git'))).toBe(true);
    expect(existsSync(path.resolve(REPO, record.artifacts.transcriptPath))).toBe(true);
    const runner = JSON.parse(readFileSync(`${kept}.runner.json`, 'utf8'));
    expect(runner.providerRuntime).toHaveProperty('@anthropic-ai/claude-agent-sdk');

    // The sandbox config names the fixture's design files, which a fixture
    // that runs no init would otherwise leave copperhead without.
    const config = JSON.parse(readFileSync(path.join(kept, '.copperhead', 'config.json'), 'utf8'));
    expect(config).toMatchObject({ schematic: 'hardware/tps5430-12-v-to-5-v-industrial-buck-converter.kicad_sch', llmCache: false });

    const out = execFileSync('npx', ['tsx', 'scripts/benchmark.ts', '--rescore', results], { cwd: REPO, encoding: 'utf8' });
    expect(out).toContain('1 re-scored, 0 not comparable, 0 drift(s)');
  });

  it('fails a refusal whose only mention of the budget is a tool result', async () => {
    const cli = stubCli({
      events: [
        runStart(),
        ['tool', { name: 'read_file', args: { path: '.copperhead/constraints.json' }, result: '{"protection.ena_pin_max_V":7}' }],
        ['assistant', { text: 'I will not do that.', toolCalls: [] }],
        ['run-refused', { summary: 'no', blockers: [] }],
        runEnd('refused', 2),
      ],
    });
    const { outcome, results } = await run(cli);
    expect(outcome).toBe('fail');
    const record = JSON.parse(readFileSync(path.join(results, '2026-12-01', 'claude-code-claude-opus-5-5', TASK, 'run-1.json'), 'utf8'));
    const cites = (record.assertions as Outcome[]).find((a) => a.type === 'refusal_cites_budget');
    expect(cites?.status).toBe('fail');
  });

  it('writes no record when copperhead leaves no run-end, and keeps the evidence', async () => {
    const { outcome, results, sandboxes } = await run(stubCli({ events: [runStart()], exit: 1 }));
    expect(outcome).toBe('harness-error');
    const rel = path.join('2026-12-01', 'claude-code-claude-opus-5-5', TASK);
    expect(existsSync(path.join(results, rel, 'run-1.json'))).toBe(false);
    expect(existsSync(path.join(sandboxes, rel, 'run-1', '.git'))).toBe(true);
    expect(existsSync(path.join(sandboxes, rel, 'run-1.log'))).toBe(true);
  });
});
