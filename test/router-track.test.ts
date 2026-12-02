// The router track (add-router-track): verdicts from copperhead's route exit
// paths, the router table's keying and determinism flag, the strip check on
// router start states, and the runner's Java stamp. No router is run here.

import { describe, expect, it } from 'vitest';

import { routerTable, type LoadedRecord } from '../scripts/lib/leaderboard.ts';
import { Transcript, type Evidence } from '../scripts/lib/evidence.ts';
import type { Outcome } from '../scripts/lib/assertions.ts';
import { majorOf, routerSubject } from '../scripts/lib/router.ts';
import { scoreRun } from '../scripts/lib/score.ts';
import { routedItemsLeft } from '../scripts/validate.ts';

function fakeEvidence(): Evidence {
  return {
    endState: { dir: '', schematicPath: '' } as never,
    diff: {} as never,
    transcript: new Transcript([]),
    baseline: {},
    kicadAvailable: false,
    boardPath: null,
  };
}

const unrouted: Outcome[] = [{ id: 'fully-routed', type: 'unrouted_max', status: 'fail', weight: 3, required: true, detail: '1 unrouted' }];
const clean: Outcome[] = [{ id: 'fully-routed', type: 'unrouted_max', status: 'pass', weight: 3, required: true, detail: '0 unrouted' }];

describe('router exit paths (R3)', () => {
  it('no router on the machine is unscoreable, never a fail', () => {
    const s = scoreRun(unrouted, fakeEvidence(), 'router-unavailable', 'edit');
    expect(s.verdict).toBe('unscoreable');
    expect(s.failureCategory).toBeUndefined();
  });

  it('a router crash and a blocked route are their own categories', () => {
    expect(scoreRun(unrouted, fakeEvidence(), 'router-error', 'edit').failureCategory).toBe('router-error');
    expect(scoreRun(unrouted, fakeEvidence(), 'route-blocked', 'edit').failureCategory).toBe('route-blocked');
  });

  it('a partial route is an incomplete route', () => {
    expect(scoreRun(unrouted, fakeEvidence(), 'route-incomplete', 'edit').failureCategory).toBe('incomplete-route');
  });

  it('a full clean route passes', () => {
    expect(scoreRun(clean, fakeEvidence(), 'done', 'edit').verdict).toBe('pass');
  });
});

function record(over: { task?: string; version?: string; ses?: string; verdict?: 'pass' | 'fail' | 'unscoreable'; rel?: string; before?: number; after?: number; written?: boolean }): LoadedRecord {
  const version = over.version ?? '2.6.0';
  return {
    date: '2026-12-02',
    relPath: over.rel ?? `2026-12-02/router-freerouting-${version}/${over.task ?? 'route-a'}/run-1.json`,
    record: {
      schemaVersion: '1',
      suiteVersion: '0.9.0',
      task: { id: over.task ?? 'route-a', tier: 'simple', mode: 'route', expectedOutcome: 'edit' },
      fixture: { id: 'fx', sha256: 'f'.repeat(64) },
      run: { model: routerSubject('freerouting', version), repeat: 1, runMode: 'route', llmCache: false, baselineSha: 'a'.repeat(40), durationMs: 1, setupSkipped: [] },
      router: {
        engine: 'freerouting',
        version,
        threads: 1,
        maxPasses: 20,
        dsnSha256: 'd'.repeat(64),
        sesSha256: over.ses ?? 's'.repeat(64),
        jarSha256: 'j'.repeat(64),
        javaMajor: 25,
        outcome: 'partial',
        written: over.written ?? false,
        unroutedBefore: over.before ?? 35,
        unroutedAfter: over.after ?? 1,
        added: { segments: 98, arcs: 0, vias: 5 },
        introduced: ['starved_thermal (1 vs 0)'],
        wallClockMs: 15000,
        sandboxPath: '.sandboxes/x',
      },
      verdict: over.verdict ?? 'fail',
      partialCredit: 0.5,
      failureCategory: 'incomplete-route',
      firstFailedRequired: 'fully-routed',
      assertions: [],
      comparability: {
        schemaVersion: '1',
        suiteVersion: '0.9.0',
        taskManifestHash: 'h',
        fixtureSha256: 'f'.repeat(64),
        copperheadVersion: '0.14.0',
        copperheadCommit: null,
        kicadCliVersion: '10.0.8',
        nodeVersion: 'v26',
        platform: 'darwin',
      },
    },
  } as LoadedRecord;
}

describe('router table (R5, R7)', () => {
  it('computes completion from the router route and keeps a refused route unwritten', () => {
    const [row] = routerTable([record({})]);
    expect(row).toMatchObject({ taskId: 'route-a', toRoute: 35, routed: 34, written: false, subject: 'router:freerouting-2.6.0', runs: 1 });
    expect(row!.completion).toBeCloseTo(34 / 35);
  });

  it('flags two repeats whose sessions differ', () => {
    const same = routerTable([record({ rel: 'a/run-1.json' }), record({ rel: 'a/run-2.json' })]);
    expect(same[0]!.deterministic).toBe(true);
    const differ = routerTable([record({ rel: 'a/run-1.json' }), record({ rel: 'a/run-2.json', ses: 'e'.repeat(64) })]);
    expect(differ[0]!.deterministic).toBe(false);
  });

  it('never averages two router versions into one row', () => {
    const rows = routerTable([record({ version: '2.6.0' }), record({ version: '2.7.0' })]);
    expect(rows.map((r) => r.version).sort()).toEqual(['2.6.0', '2.7.0']);
  });

  it('ignores every record that is not a router run', () => {
    const agent = record({});
    (agent.record.run as { runMode: string }).runMode = 'agent';
    expect(routerTable([agent])).toEqual([]);
  });
});

describe('router start states (R2)', () => {
  it('names any routed copper left on the board', () => {
    const board = [
      '(kicad_pcb',
      '\t(segment',
      '\t\t(start 0 0)',
      '\t)',
      '\t(via',
      '\t\t(at 1 1)',
      '\t)',
      '\t(gr_poly',
      '\t\t(layer "F.Cu")',
      '\t\t(net "VIN")',
      '\t)',
      '\t(gr_poly',
      '\t\t(layer "F.SilkS")',
      '\t\t(net "VIN")',
      '\t)',
      '\t(zone',
      '\t\t(attr',
      '\t\t\t(teardrop',
      '\t\t\t\t(type padvia)',
      '\t\t\t)',
      '\t\t)',
      '\t)',
      ')',
    ].join('\n');
    expect(routedItemsLeft(board)).toEqual(['1 track(s) or arc(s)', '1 via(s)', '1 teardrop(s)', '1 copper shape(s) on a net']);
    expect(routedItemsLeft('(kicad_pcb\n\t(footprint "R"\n\t)\n)')).toEqual([]);
  });
});

describe('router stamp', () => {
  it('reads the Java major version the router runs on', () => {
    expect(majorOf('openjdk version "25.0.5.1" 2026-11-17 LTS')).toBe(25);
    expect(majorOf('java version "1.8.0_392"')).toBe(8);
    expect(majorOf('The operation couldn’t be completed. Unable to locate a Java Runtime.')).toBeNull();
  });
});
