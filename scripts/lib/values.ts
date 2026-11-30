// Component values as numbers, for the two value-bearing assertion types.
//
// A schematic value field is free text, and designers write the same resistor
// as `5.9k`, `5.90k`, `5k9`, `5K90` or `5.9 kΩ`. String equality would fail a
// correct run for its spelling, which is exactly the cosmetic-edit-as-regression
// failure STANDARD.md section 4 rules out for stdout. So values are parsed, and
// anything that does not parse is reported as unparseable rather than guessed.

const MULTIPLIERS: Record<string, number> = {
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  μ: 1e-6,
  m: 1e-3,
  R: 1,
  r: 1,
  E: 1,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
};

// Units a value may carry after the number. Case matters for the multiplier
// (m is milli, M is mega) but not for the unit word.
const UNIT = /(?:Ω|ω|ohms?|F|H|V|A|W)?$/i;

/**
 * Parse an engineering value to a number in base units, or undefined.
 *
 * Accepted forms, with any trailing unit (`Ω`, `ohm`, `F`, `H`, `V`, `A`, `W`):
 *   `680`, `3.24k`, `10.0k`, `2.2u`, `100nF`, `1M`, `5.9 kΩ`   decimal + multiplier
 *   `4k7`, `5k90`, `1R5`, `0R`, `2u2`                           multiplier as decimal point
 *
 * Tolerances and other annotations (`10k 1%`, `DNP`) do not parse.
 */
export function parseValue(raw: string): number | undefined {
  let s = raw.trim().replace(/\s+/g, '');
  if (s === '') return undefined;
  s = s.replace(UNIT, '');
  if (s === '') return undefined;

  // Multiplier written where the decimal point goes: 4k7, 1R5, 0R, 2u2.
  const infix = /^(\d+)([pnuµμmRrEkKMG])(\d*)$/.exec(s);
  if (infix) {
    const [, whole, mult, frac] = infix as unknown as [string, string, string, string];
    const n = Number(`${whole}.${frac === '' ? '0' : frac}`);
    return n * (MULTIPLIERS[mult] as number);
  }

  // Decimal with an optional trailing multiplier: 3.24k, 680, 10.0k, 100n.
  const plain = /^(\d+(?:\.\d+)?|\.\d+)([pnuµμmkKMG])?$/.exec(s);
  if (plain) {
    const n = Number(plain[1]);
    const mult = plain[2];
    return mult === undefined ? n : n * (MULTIPLIERS[mult] as number);
  }

  return undefined;
}

/** Format a base-unit value for a failure message: 5900 -> 5.9k. */
export function formatValue(v: number): string {
  const abs = Math.abs(v);
  const scales: Array<[number, string]> = [
    [1e9, 'G'],
    [1e6, 'M'],
    [1e3, 'k'],
    [1, ''],
    [1e-3, 'm'],
    [1e-6, 'u'],
    [1e-9, 'n'],
    [1e-12, 'p'],
  ];
  for (const [scale, suffix] of scales) {
    if (abs >= scale) return `${Number((v / scale).toPrecision(4))}${suffix}`;
  }
  return String(v);
}
