#!/usr/bin/env node
// Generates (or checks) committed deterministic task variants (OpenSpec 6.5).
//
// Usage:
//   npx tsx scripts/generate-variants.ts
//   npx tsx scripts/generate-variants.ts --check

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  generateNetRenameVariant,
  writeGeneratedVariant,
  type NetRenameVariantSpec,
} from './lib/variants.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const VARIANT_SPECS: readonly NetRenameVariantSpec[] = [
  {
    baseTaskId: 'do-rename-net',
    variantTaskId: 'do-rename-net-select',
    sourceFromNet: 'DATA',
    sourceToNet: 'PDM_DATA',
    targetFromNet: 'SELECT',
    targetToNet: 'PDM_CHSEL',
    siblingNets: ['DATA'],
    targetRoleNote: 'the PDM microphone channel-select strap net',
  },
];

function main(argv: string[]): number {
  const checkOnly = argv.includes('--check');
  let stale = 0;

  for (const spec of VARIANT_SPECS) {
    const generated = generateNetRenameVariant(REPO, spec);
    if (checkOnly) {
      for (const [rel, expected] of Object.entries(generated.files)) {
        const abs = path.join(REPO, rel);
        if (!existsSync(abs) || readFileSync(abs, 'utf8') !== expected) {
          console.error(`STALE ${rel}`);
          stale += 1;
        }
      }
    } else {
      const written = writeGeneratedVariant(REPO, generated);
      for (const rel of written) console.log(`wrote ${rel}`);
    }
  }

  if (checkOnly) {
    if (stale > 0) {
      console.error(`${stale} generated variant file(s) out of date`);
      return 1;
    }
    console.log(`ok  ${VARIANT_SPECS.length} variant spec(s) up to date`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
