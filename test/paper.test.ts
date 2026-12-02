import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a dependency-free .mjs script, untyped on purpose (the paper workflow runs it without an install).
import { findNumerals, stripNonClaims } from '../scripts/paper/check-claims.mjs';
import { displayModel, generateFromSpec, readSnapshotSpec, snapshotVersions, tex } from '../scripts/paper/generate.ts';

const REPO = path.resolve(__dirname, '..');

/** A throwaway paper/ with one results-bearing section and one that is not. */
function paperWith(results: string, other = 'Released in 2026 with 7 tasks.'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paper-check-'));
  mkdirSync(path.join(dir, 'sections'));
  writeFileSync(path.join(dir, 'sections', '06-results.tex'), results);
  writeFileSync(path.join(dir, 'sections', '09-threats.tex'), other);
  return dir;
}

describe('check-claims (task 8.3)', () => {
  it('names the file, line and text of a literal numeral in a results-bearing section', () => {
    const dir = paperWith('\\section{Results}\nThe best model passed 7 of 9 runs.\n');
    try {
      expect(findNumerals(dir)).toEqual([{ file: path.join(path.basename(dir), 'sections', '06-results.tex'), line: 2, text: 'The best model passed 7 of 9 runs.' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves sections that do not bear results alone', () => {
    const dir = paperWith('Every figure is \\bestPassRate{}.');
    try {
      expect(findNumerals(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips comments, identifiers and the pass@1 metric name, and nothing else', () => {
    expect(stripNonClaims('Rate \\bestPassRate{} % 100 percent, said once')).not.toMatch(/\d/);
    expect(stripNonClaims('See \\nolinkurl{results/2026-12-01/run-7.json} and \\ref{sec:a1} \\citep{x2024}')).not.toMatch(/\d/);
    expect(stripNonClaims('\\texttt{gpt-5.6-sol} has a Pass@1 of \\passRate{x}{medium}')).not.toMatch(/\d/);
    expect(stripNonClaims('an escaped \\% sign then 42')).toMatch(/\d/);
    expect(stripNonClaims('pass@10 is a different metric')).toMatch(/\d/);
  });

  it('passes on the paper as committed', () => {
    expect(findNumerals(path.join(REPO, 'paper'))).toEqual([]);
  });
});

describe('generate (task 8.2)', () => {
  it('escapes LaTeX specials and shortens route prefixes', () => {
    expect(tex('a_b 50% $1 & #2 ~x^y {z}')).toBe('a\\_b 50\\% \\$1 \\& \\#2 \\textasciitilde{}x\\textasciicircum{}y \\{z\\}');
    expect(displayModel('compat:google/gemini-4-argon')).toBe('gemini-4-argon');
    expect(displayModel('claude-code:claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(displayModel('compat:us.amazon.ergo-1.0')).toBe('us.amazon.ergo-1.0');
  });

  // The committed paper/generated/ must be what the pinned snapshot produces,
  // or the paper reports numbers its records do not. Skipped in a clone
  // without that commit (a shallow CI checkout).
  it('reads the suite and schema versions from the snapshot\'s own code', () => {
    expect(snapshotVersions("export const SCHEMA_VERSION = '1.0.0';\nexport const SUITE_VERSION = '0.7.0';")).toEqual({ schemaVersion: '1.0.0', suiteVersion: '0.7.0' });
    expect(() => snapshotVersions('nothing here')).toThrow(/SUITE_VERSION/);
  });

  const spec = readSnapshotSpec();
  let present = true;
  try {
    execFileSync('git', ['cat-file', '-e', `${spec.commit}^{commit}`], { cwd: REPO, stdio: 'ignore' });
  } catch {
    present = false;
  }

  it.skipIf(!present)('refuses a pinned example that is not the failure the prose describes', () => {
    const wrong = { ...spec, examples: { ...spec.examples, falseRefusal: { ...spec.examples['falseRefusal']!, category: 'wrong-target' } } };
    expect(() => generateFromSpec(wrong)).toThrow(/is false-refusal, not wrong-target/);
  }, 120_000);

  it.skipIf(!present)('regenerates paper/generated/ byte for byte from paper/snapshot.json', () => {
    const a = generateFromSpec(spec);
    const b = generateFromSpec(spec);
    expect(b).toEqual(a);
    expect(a.macros).toBe(readFileSync(path.join(REPO, 'paper', 'generated', 'macros.tex'), 'utf8'));
    expect(a.tables).toBe(readFileSync(path.join(REPO, 'paper', 'generated', 'tables.tex'), 'utf8'));
  }, 120_000);
});
