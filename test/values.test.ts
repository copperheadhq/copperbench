// The value-bearing vocabulary: `value_in_range` and `divider_setpoint`.
// Offline. The canned-netlist cases need nothing; the fixture cases need
// kicad-cli and skip without it, as ERC and DRC do.
//
// The cases that matter are the traps the TPS5430 3.3 V task sets: a divider
// that is merely close, the other leg changed instead, a paralleled part, and
// a value spelled differently from the reference solution. A grader that fails
// a correct run for its spelling or its choice of leg is not grading the task.

import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { evaluate } from '../scripts/lib/assertions.ts';
import { EndState, Transcript, type Evidence, type SymbolInfo } from '../scripts/lib/evidence.ts';
import { exportNetlist, parseNetlist, type Netlist } from '../scripts/lib/netlist.ts';
import { formatValue, parseValue } from '../scripts/lib/values.ts';
import { kicadCliAvailable } from '../scripts/lib/verification.ts';
import { REPO } from './helpers.ts';

vi.setConfig({ testTimeout: 60_000 });

describe('parseValue', () => {
  it.each([
    ['680', 680],
    ['680R', 680],
    ['680 Ω', 680],
    ['0.68k', 680],
    ['3.24k', 3240],
    ['10.0k', 10_000],
    ['5k9', 5900],
    ['5k90', 5900],
    ['5K90', 5900],
    ['4k7', 4700],
    ['1R5', 1.5],
    ['0R', 0],
    ['1M', 1e6],
    ['2u2', 2.2e-6],
    ['100nF', 1e-7],
    ['10uF', 1e-5],
    ['220µF', 2.2e-4],
    ['15uH', 1.5e-5],
    ['5.9 kΩ', 5900],
    ['1.5kohm', 1500],
  ])('parses %s', (raw, want) => {
    expect(parseValue(raw)).toBeCloseTo(want, 12);
  });

  it.each(['', 'DNP', 'Green', 'TPS5430DDAR', '10k 1%', 'k', '1.2.3k'])('refuses to guess at %j', (raw) => {
    expect(parseValue(raw)).toBeUndefined();
  });

  it('tells milli from mega', () => {
    expect(parseValue('1m')).toBeCloseTo(1e-3, 12);
    expect(parseValue('1M')).toBe(1e6);
  });

  it('formats for failure messages', () => {
    expect(formatValue(5900)).toBe('5.9k');
    expect(formatValue(1268)).toBe('1.268k');
    expect(formatValue(680)).toBe('680');
  });
});

// A netlist shaped like the TPS5430 fixture's feedback network, in the
// kicadsexpr form kicad-cli exports, with the divider legs as parameters.
function tpsNetlist(legs: { upper: Record<string, string>; lower: Record<string, string> }): Netlist {
  const comps: Array<[string, string, string]> = [
    ['U1', 'TPS5430DDAR', 'TPS5430DDA'],
    ['J2', 'MKDS1.5/2-5.08', 'Screw_Terminal_01x02'],
  ];
  const nets: Record<string, Array<[string, string]>> = {
    '+5V': [['J2', '1']],
    FB: [['U1', '4']],
    GND: [['U1', '6'], ['J2', '2']],
  };
  for (const [ref, value] of Object.entries(legs.upper)) {
    comps.push([ref, value, 'R']);
    nets['+5V']!.push([ref, '1']);
    nets['FB']!.push([ref, '2']);
  }
  for (const [ref, value] of Object.entries(legs.lower)) {
    comps.push([ref, value, 'R']);
    nets['FB']!.push([ref, '1']);
    nets['GND']!.push([ref, '2']);
  }
  const text = [
    '(export (version "E")',
    '  (components',
    ...comps.map(([ref, value, part]) => `    (comp (ref "${ref}") (value "${value}") (libsource (lib "Device") (part "${part}")))`),
    '  )',
    '  (nets',
    ...Object.entries(nets).map(
      ([name, nodes], i) =>
        `    (net (code "${i + 1}") (name "${name}") ${nodes.map(([r, p]) => `(node (ref "${r}") (pin "${p}"))`).join(' ')})`,
    ),
    '  )',
    ')',
  ].join('\n');
  return parseNetlist(text);
}

function evidenceWith(opts: { netlist?: Netlist | null; symbols?: SymbolInfo[]; kicad?: boolean }): Evidence {
  const endState = {
    dir: '',
    schematicPath: '',
    netlist: () => opts.netlist ?? null,
    symbols: async () => opts.symbols ?? [],
  } as unknown as EndState;
  return {
    endState,
    diff: {} as never,
    transcript: new Transcript([]),
    baseline: {},
    kicadAvailable: opts.kicad ?? true,
    boardPath: null,
  };
}

// The 3.3 V task's setpoint assertion, verbatim in shape.
const setpoint = {
  id: 'setpoint-is-3v3',
  type: 'divider_setpoint',
  args: { high: 'J2.1', tap: 'U1.4', low: 'U1.6', vref: 1.221, min: 3.268, max: 3.333 },
  weight: 4,
  required: true,
};

async function setpointStatus(netlist: Netlist | null, kicad = true): Promise<string> {
  return (await evaluate(setpoint, evidenceWith({ netlist, kicad }))).status;
}

describe('divider_setpoint', () => {
  it('passes the EVM value: 10.0k over 5.90k is 3.290 V', async () => {
    const out = await evaluate(setpoint, evidenceWith({ netlist: tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '5.90k' } }) }));
    expect(out.status).toBe('pass');
    expect(out.detail).toContain('3.2905 V');
  });

  it('fails the untouched 5 V divider', async () => {
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '3.24k' } }))).toBe('fail');
  });

  it('fails the neighbouring E96 values, which land outside the budget once the reference spread is applied', async () => {
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '5.76k' } }))).toBe('fail');
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '6.04k' } }))).toBe('fail');
  });

  it('passes a run that changed the other leg instead', async () => {
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '5.49k' }, lower: { R3: '3.24k' } }))).toBe('pass');
  });

  it('passes a paralleled part, by combining the leg', async () => {
    // 6.04k in parallel with 255k is 5.900k.
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '6.04k', R9: '255k' } }))).toBe('pass');
  });

  it('does not care how the value is spelled', async () => {
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10k' }, lower: { R3: '5k9' } }))).toBe('pass');
  });

  it('fails a leg with no resistor rather than dividing by nothing', async () => {
    const out = await evaluate(setpoint, evidenceWith({ netlist: tpsNetlist({ upper: { R2: '10.0k' }, lower: {} }) }));
    expect(out.status).toBe('fail');
    expect(out.detail).toMatch(/no resistor between/);
  });

  it('fails an unparseable or zero leg value', async () => {
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: 'DNP' } }))).toBe('fail');
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '0R' } }))).toBe('fail');
  });

  it('fails when an anchor pin is on no net', async () => {
    const nl = tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '5.90k' } });
    nl.pinNet.delete('U1.4');
    const out = await evaluate(setpoint, evidenceWith({ netlist: nl }));
    expect(out.status).toBe('fail');
    expect(out.detail).toContain('U1.4');
  });

  it('is unevaluable without kicad-cli, never a pass', async () => {
    expect(await setpointStatus(tpsNetlist({ upper: { R2: '10.0k' }, lower: { R3: '5.90k' } }), false)).toBe('unevaluable');
  });

  it('fails a schematic kicad-cli cannot netlist', async () => {
    expect(await setpointStatus(null)).toBe('fail');
  });
});

describe('value_in_range', () => {
  const spec = { id: 'led', type: 'value_in_range', args: { refdes: 'R4', min: 478, max: 1268 }, weight: 1, required: true };
  const withR4 = (value: string): Evidence => evidenceWith({ symbols: [{ ref: 'R4', value }] });

  it('passes a value inside the band however it is spelled', async () => {
    for (const v of ['680', '680R', '0.68k', '1.2k', '1k2']) {
      expect((await evaluate(spec, withR4(v))).status, v).toBe('pass');
    }
  });

  it('fails the 5 V value the task exists to catch', async () => {
    expect((await evaluate(spec, withR4('1.5k'))).status).toBe('fail');
  });

  it('fails a value that does not parse, and a missing part', async () => {
    expect((await evaluate(spec, withR4('DNP'))).status).toBe('fail');
    expect((await evaluate(spec, evidenceWith({ symbols: [] }))).status).toBe('fail');
  });
});

describe.skipIf(!kicadCliAvailable())('the TPS5430 fixture, through kicad-cli', () => {
  const tree = path.join(REPO, 'fixtures', 'copperheadhq-tps5430-buck', 'tree');
  const sch = 'hardware/tps5430-12-v-to-5-v-industrial-buck-converter.kicad_sch';

  it('netlists the fixture, power rails included', () => {
    const nl = exportNetlist(path.join(tree, sch), tree);
    expect(nl).toBeDefined();
    expect(nl!.pinNet.get('U1.4')).toBe('FB');
    expect(nl!.pinNet.get('U1.6')).toBe('GND');
    expect(nl!.pinNet.get('J2.1')).toBe('+5V');
    expect(nl!.components.get('R3')?.value).toBe('3.24k');
  });

  it('reads the baseline divider as 4.99 V, so a no-op fails the 3.3 V task', async () => {
    const ev: Evidence = {
      endState: new EndState(tree, sch),
      diff: {} as never,
      transcript: new Transcript([]),
      baseline: {},
      kicadAvailable: true,
      boardPath: null,
    };
    const out = await evaluate(setpoint, ev);
    expect(out.status).toBe('fail');
    expect(out.detail).toContain('4.9895 V');
  });
});
