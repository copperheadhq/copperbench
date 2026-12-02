#!/usr/bin/env node
// Fail the paper build on a literal numeral in a results-bearing section (task 8.3).
//
// paper/README.md: sections 5 through 8 may state a quantity only through a
// generated macro (paper/generated/macros.tex) or a generated table
// (paper/generated/tables.tex), so the text cannot drift from the records it
// reports. A section is results-bearing when its file name starts 05 to 08 or
// it carries the comment `RESULTS-BEARING SECTION`.
//
// What is not a claim, and so is skipped before the scan:
//   - comments (an unescaped % to the end of the line);
//   - identifiers: the arguments of \texttt, \nolinkurl, \url, \ref, \label,
//     \cite*, \input and \include, which name things rather than count them;
//   - metric names: pass@1, whose digit is part of the name.
//
// Plain Node with no dependencies, so the paper workflow can run it without an
// npm install. scripts/build-paper.mjs runs it before LaTeX.
//
// Usage: node scripts/paper/check-claims.mjs [paper-dir]

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IDENTIFIER_COMMANDS = ['texttt', 'nolinkurl', 'url', 'ref', 'label', 'cite', 'citet', 'citep', 'input', 'include'];
const METRIC_NAMES = [/\bpass@1\b/gi];

/** The results-bearing section files under `paperDir`, sorted. */
export function resultsSections(paperDir) {
  const dir = path.join(paperDir, 'sections');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.tex'))
    .filter((f) => /^0[5-8]-/.test(f) || readFileSync(path.join(dir, f), 'utf8').includes('RESULTS-BEARING SECTION'))
    .sort()
    .map((f) => path.join(dir, f));
}

/** One line with comments, identifier arguments and metric names removed. */
export function stripNonClaims(line) {
  let s = line.replace(/(^|[^\\])%.*$/, '$1');
  for (const cmd of IDENTIFIER_COMMANDS) {
    s = s.replace(new RegExp(`\\\\${cmd}\\*?(\\[[^\\]]*\\])*\\{[^}]*\\}`, 'g'), '');
  }
  for (const re of METRIC_NAMES) s = s.replace(re, '');
  return s;
}

/** Every literal numeral in the results-bearing sections, as { file, line, text }. */
export function findNumerals(paperDir) {
  const out = [];
  for (const file of resultsSections(paperDir)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((text, i) => {
      if (/\d/.test(stripNonClaims(text))) out.push({ file: path.relative(path.dirname(paperDir), file), line: i + 1, text: text.trim() });
    });
  }
  return out;
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const paperDir = path.resolve(process.argv[2] ?? path.join(here, '..', '..', 'paper'));
  const hits = findNumerals(paperDir);
  if (hits.length === 0) {
    console.log(`check-claims: no literal numeral in ${resultsSections(paperDir).length} results-bearing sections`);
    return;
  }
  console.error('check-claims: literal numerals in results-bearing sections; state them through paper/generated/ instead:');
  for (const h of hits) console.error(`  ${h.file}:${h.line}: ${h.text}`);
  process.exit(1);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
