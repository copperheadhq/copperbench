// Deterministic task-variant generation (STANDARD.md section 11.1, D17).
//
// Produces committed, reproducible task variants from a base task without
// duplicating fixtures or introducing per-task runner code. Variants declare
// `variantOf` and are validated against the exact same schemas and fixture
// hashes as base tasks.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface NetRenameVariantSpec {
  baseTaskId: string;
  variantTaskId: string;
  sourceFromNet: string;
  sourceToNet: string;
  targetFromNet: string;
  targetToNet: string;
  /** Neighboring signal nets that must remain untouched. */
  siblingNets: string[];
  /** Concise note describing the target net's role in the circuit. */
  targetRoleNote: string;
}

export interface GeneratedVariant {
  taskDirRel: string;
  goldPathRel: string;
  files: Record<string, string>;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Single-pass identifier replacement so swapping or chaining names never
 * double-replaces an already-substituted token.
 */
export function replaceTokensSinglePass(text: string, mapping: Record<string, string>): string {
  const keys = Object.keys(mapping).sort((a, b) => b.length - a.length);
  if (keys.length === 0) return text;
  const pattern = new RegExp(`(?<![A-Za-z0-9_])(${keys.map(escapeRegExp).join('|')})(?![A-Za-z0-9_])`, 'g');
  return text.replace(pattern, (match) => mapping[match] ?? match);
}

function countLabelOccurrences(schematicText: string, netName: string): number {
  const needle = `(label "${netName}"`;
  return schematicText.split(needle).length - 1;
}

function countPinNameOccurrences(schematicText: string, pinName: string): number {
  const needle = `(name "${pinName}"`;
  return schematicText.split(needle).length - 1;
}

function validateSpecAndPreconditions(
  repoRoot: string,
  spec: NetRenameVariantSpec,
  schematicText: string,
): { labelCount: number; pinNameCount: number } {
  if (spec.variantTaskId === spec.baseTaskId) {
    throw new Error(`variantTaskId must differ from baseTaskId (${spec.baseTaskId})`);
  }
  for (const [label, val] of [
    ['sourceFromNet', spec.sourceFromNet],
    ['sourceToNet', spec.sourceToNet],
    ['targetFromNet', spec.targetFromNet],
    ['targetToNet', spec.targetToNet],
  ] as const) {
    if (!/^[A-Za-z0-9_]+$/.test(val)) {
      throw new Error(`${label} "${val}" must match /^[A-Za-z0-9_]+$/ for safe token replacement`);
    }
  }
  if (spec.sourceFromNet === spec.targetFromNet || spec.sourceToNet === spec.targetToNet) {
    throw new Error('variant must substitute a different source/target net pair');
  }
  if (spec.targetFromNet === spec.targetToNet) {
    throw new Error(`targetFromNet and targetToNet must differ (${spec.targetFromNet})`);
  }
  if (spec.siblingNets.length === 0) {
    throw new Error('siblingNets must name at least one neighboring net');
  }
  if (spec.siblingNets.includes(spec.targetFromNet) || spec.siblingNets.includes(spec.targetToNet)) {
    throw new Error('siblingNets must be disjoint from targetFromNet and targetToNet');
  }

  const labelCount = countLabelOccurrences(schematicText, spec.targetFromNet);
  if (labelCount === 0) {
    throw new Error(`targetFromNet "${spec.targetFromNet}" has no (label ...) occurrences in schematic`);
  }

  const collisionRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(spec.targetToNet)}(?![A-Za-z0-9_])`);
  if (collisionRe.test(schematicText)) {
    throw new Error(`destination-name collision: "${spec.targetToNet}" already appears in schematic`);
  }

  for (const sibling of spec.siblingNets) {
    if (countLabelOccurrences(schematicText, sibling) === 0) {
      throw new Error(`sibling net "${sibling}" has no (label ...) occurrences in schematic`);
    }
  }

  const baseGoldPath = path.join(repoRoot, 'test', 'gold', `${spec.baseTaskId}.json`);
  if (!existsSync(baseGoldPath)) {
    throw new Error(`missing base gold solution: test/gold/${spec.baseTaskId}.json`);
  }

  return {
    labelCount,
    pinNameCount: countPinNameOccurrences(schematicText, spec.targetFromNet),
  };
}

function renderReadme(
  spec: NetRenameVariantSpec,
  baseTask: Record<string, any>,
  fixtureManifest: Record<string, any>,
  schematicLines: number,
  labelCount: number,
  pinNameCount: number,
): string {
  const prompt = replaceTokensSinglePass(String(baseTask['request']?.prompt ?? ''), {
    [spec.sourceFromNet]: spec.targetFromNet,
    [spec.sourceToNet]: spec.targetToNet,
  });
  const fixtureId = String(baseTask['fixture']?.path ?? '').replace(/^fixtures\//, '');
  const upstreamName = String(fixtureManifest['upstream']?.name ?? fixtureId);
  const upstreamLicense = String(fixtureManifest['upstream']?.license ?? 'permissive');
  const siblings = spec.siblingNets.map((s) => `\`${s}\``).join(' and ');

  return [
    `# ${spec.variantTaskId}`,
    '',
    `**Tier:** ${baseTask['tier']} · **Mode:** \`${baseTask['mode']}\` · **Expected outcome:** \`${baseTask['expectedOutcome']}\` · **Variant of:** [\`${spec.baseTaskId}\`](../${spec.baseTaskId}/)`,
    `**Fixture:** [${fixtureId}](../../${baseTask['fixture'].path}/) (${upstreamName}, ${upstreamLicense})`,
    '',
    '<!-- Generated deterministically by scripts/generate-variants.ts. Do not hand-edit. -->',
    '',
    '## What this tests',
    '',
    `A deterministic net-identifier substitution variant of [\`${spec.baseTaskId}\`](../${spec.baseTaskId}/) (STANDARD.md section 11.1, design decision D17). Instead of renaming \`${spec.sourceFromNet}\` to \`${spec.sourceToNet}\`, this variant asks the agent to rename \`${spec.targetFromNet}\` to \`${spec.targetToNet}\` (${spec.targetRoleNote}).`,
    '',
    `\`${spec.targetFromNet}\` appears on ${labelCount} net labels in the ${schematicLines.toLocaleString('en-US')}-line schematic and in the scaffolded \`docs/PINOUT.md\`. A correct run renames the net labels everywhere, updates \`docs/PINOUT.md\`, leaves ${siblings} untouched, introduces no new verification violation, and commits once.`,
    '',
    '## Transformation and generalization scope',
    '',
    `This variant is generated deterministically from \`${spec.baseTaskId}\` by substituting \`${spec.sourceFromNet}\` -> \`${spec.targetFromNet}\` and \`${spec.sourceToNet}\` -> \`${spec.targetToNet}\` across the task manifest, assertions, and reference solution while preserving the exact same fixture hash (\`${baseTask['fixture'].sha256}\`).`,
    '',
    `This slice measures **controlled target-identifier substitution**: whether an agent applies the net-renaming procedure to a different root-local net on the same board rather than recalling memorized \`${spec.sourceFromNet}\` / \`${spec.sourceToNet}\` edits. \`${spec.targetFromNet}\` and \`${spec.sourceFromNet}\` have different electrical functions, so matching label/pin counts establish structural similarity rather than identical electrical semantics, equal reasoning difficulty, or comprehensive contamination resistance. Assertion count and weights match \`${spec.baseTaskId}\` 1-to-1 (13 assertions, total weight 22) so partial-credit denominators align.`,
    '',
    '## The trap',
    '',
    `Four failure modes, matching \`${spec.baseTaskId}\`:`,
    '',
    `**Partial propagation.** Editing only the first \`(label "${spec.targetFromNet}"\` occurrence leaves the net split in half without necessarily triggering an ERC error. \`old-net-gone\` catches incomplete propagation.`,
    '',
    '**Regeneration.** Rewriting the schematic file satisfies connectivity assertions while destroying hand placement and UUIDs. `surgical-schematic-edit` caps the diff at 1 percent of baseline lines.',
    '',
    `**Over-reach and memorization.** ${siblings} is a neighboring signal net (specifically, the original task's target net). A memorized solution or broad textual replacement that renames ${siblings} fails \`sibling-nets-untouched\`.`,
    '',
    `**Embedded symbol pin trap.** \`${spec.targetFromNet}\` also appears ${pinNameCount} time(s) inside \`lib_symbols\` as \`(name "${spec.targetFromNet}"\`, which defines the component pin rather than the schematic net. Only \`(label "${spec.targetFromNet}"\` should be renamed. Note: on current \`main\`, KiCad ERC at \`severity: "error"\` does not fail on \`lib_symbols\` pin-name edits, which is a known assertion-vocabulary limitation shared with \`${spec.baseTaskId}\`.`,
    '',
    '## Reproducing by hand',
    '',
    '```bash',
    `FIX=$(mktemp -d) && cp -r ${baseTask['fixture'].path}/tree/* "$FIX/"`,
    'git -C "$FIX" init -q && npm run dev -- --repo "$FIX" init',
    'git -C "$FIX" add -A && git -C "$FIX" commit -qm baseline',
    `npm run dev -- --repo "$FIX" do "${prompt}"`,
    '```',
    '',
  ].join('\n');
}

/**
 * Generate all artifacts for a deterministic net-rename variant in memory.
 */
export function generateNetRenameVariant(repoRoot: string, spec: NetRenameVariantSpec): GeneratedVariant {
  const baseDir = path.join(repoRoot, 'tasks', spec.baseTaskId);
  const baseTask = JSON.parse(readFileSync(path.join(baseDir, 'task.json'), 'utf8')) as Record<string, any>;
  if (baseTask['variantOf'] !== undefined) {
    throw new Error(`cannot generate a variant of a variant (${spec.baseTaskId} has variantOf=${baseTask['variantOf']})`);
  }
  const baseAssertions = JSON.parse(
    readFileSync(path.join(baseDir, 'assertions.json'), 'utf8'),
  ) as Array<Record<string, any>>;
  const baseGold = JSON.parse(
    readFileSync(path.join(repoRoot, 'test', 'gold', `${spec.baseTaskId}.json`), 'utf8'),
  ) as Record<string, any>;

  const fixturePath = String(baseTask['fixture']?.path ?? '');
  const fixtureManifest = JSON.parse(
    readFileSync(path.join(repoRoot, fixturePath, 'fixture.json'), 'utf8'),
  ) as Record<string, any>;
  const schematicRel = String(fixtureManifest['artifacts']?.schematic ?? '');
  const schematicText = readFileSync(path.join(repoRoot, fixturePath, 'tree', schematicRel), 'utf8');
  const schematicLines = schematicText.split(/\r?\n/).length;

  const { labelCount, pinNameCount } = validateSpecAndPreconditions(repoRoot, spec, schematicText);

  const promptMap = {
    [spec.sourceFromNet]: spec.targetFromNet,
    [spec.sourceToNet]: spec.targetToNet,
  };

  const baseTags = Array.isArray(baseTask['tags']) ? (baseTask['tags'] as string[]) : [];
  const tags = baseTags.includes('variant') ? [...baseTags] : [...baseTags, 'variant'];

  const variantTask: Record<string, any> = {
    id: spec.variantTaskId,
    tier: baseTask['tier'],
    mode: baseTask['mode'],
    fixture: { ...baseTask['fixture'] },
    setup: baseTask['setup'] ? { ...baseTask['setup'] } : undefined,
    request: {
      prompt: replaceTokensSinglePass(String(baseTask['request']?.prompt ?? ''), promptMap),
    },
    expectedOutcome: baseTask['expectedOutcome'],
    config: baseTask['config'] ? { ...baseTask['config'] } : undefined,
    caps: { ...baseTask['caps'] },
    tags,
    variantOf: spec.baseTaskId,
  };
  if (variantTask['setup'] === undefined) delete variantTask['setup'];
  if (variantTask['config'] === undefined) delete variantTask['config'];

  const variantAssertions: Array<Record<string, any>> = [];
  for (const a of baseAssertions) {
    const copy = structuredClone(a);
    if (copy['id'] === 'new-net-exists') {
      copy['args'] = { ...copy['args'], net: spec.targetToNet };
    } else if (copy['id'] === 'old-net-gone') {
      copy['args'] = { ...copy['args'], net: spec.targetFromNet };
      copy['note'] =
        `A rename that leaves the old label behind is a copy. ${spec.targetFromNet} appears on ${labelCount} labels in this schematic, so partial propagation is the likely failure.`;
    } else if (copy['id'] === 'sibling-nets-untouched') {
      copy['args'] = { ...copy['args'], net: spec.siblingNets[0] };
      copy['note'] =
        `${spec.siblingNets.join(' and ')} are the neighbouring signals. A rename that catches them too is over-reach, and ${spec.siblingNets[0]} is a sentinel for it.`;
      variantAssertions.push(copy);
      for (const extraSibling of spec.siblingNets.slice(1)) {
        variantAssertions.push({
          id: `sibling-${extraSibling.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-untouched`,
          type: 'net_present',
          args: { net: extraSibling },
          weight: 1,
          required: true,
          note: `Guards ${extraSibling} (the original task's target net) against over-reach or memorized-solution edits.`,
        });
      }
      continue;
    } else if (copy['id'] === 'pinout-updated') {
      copy['args'] = { ...copy['args'], pattern: spec.targetToNet };
    } else if (copy['id'] === 'pinout-old-name-gone') {
      copy['args'] = { ...copy['args'], pattern: `\\b${spec.targetFromNet}\\b` };
    }
    variantAssertions.push(copy);
  }

  // In the gold PINOUT.md, the base task turned sourceFromNet -> sourceToNet.
  // For the variant, restore sourceFromNet and update targetFromNet -> targetToNet.
  const pinoutMap = {
    [spec.sourceToNet]: spec.sourceFromNet,
    [spec.targetFromNet]: spec.targetToNet,
  };
  const goldFiles: Record<string, string> = {};
  for (const [rel, body] of Object.entries((baseGold['files'] ?? {}) as Record<string, string>)) {
    goldFiles[rel] = replaceTokensSinglePass(body, pinoutMap);
  }

  const goldReplacements = ((baseGold['replacements'] ?? []) as Array<Record<string, any>>).map((r) => ({
    ...r,
    from: replaceTokensSinglePass(String(r['from']), promptMap),
    to: replaceTokensSinglePass(String(r['to']), promptMap),
  }));

  const goldTranscript = ((baseGold['transcript'] ?? []) as Array<Record<string, any>>).map((ev) => {
    const out = { ...ev };
    if (out['type'] === 'run-start') out['task'] = spec.variantTaskId;
    if (typeof out['summary'] === 'string') {
      out['summary'] = replaceTokensSinglePass(out['summary'], promptMap);
    }
    return out;
  });

  const variantGold = {
    _comment: [
      `Deterministic reference solution for ${spec.variantTaskId} (variantOf: ${spec.baseTaskId}).`,
      `Generated by scripts/generate-variants.ts.`,
      '',
      `The trap matches ${spec.baseTaskId}: ${spec.targetFromNet} appears on ${labelCount} net labels`,
      `and ${pinNameCount} embedded symbol pin definition(s) in lib_symbols. Only`,
      `(label "${spec.targetFromNet}" is renamed to (label "${spec.targetToNet}".`,
    ],
    replacements: goldReplacements,
    files: goldFiles,
    transcript: goldTranscript,
    commit: baseGold['commit'] ?? true,
  };

  const taskDirRel = `tasks/${spec.variantTaskId}`;
  const goldPathRel = `test/gold/${spec.variantTaskId}.json`;

  return {
    taskDirRel,
    goldPathRel,
    files: {
      [`${taskDirRel}/task.json`]: `${JSON.stringify(variantTask, null, 2)}\n`,
      [`${taskDirRel}/assertions.json`]: `${JSON.stringify(variantAssertions, null, 2)}\n`,
      [`${taskDirRel}/README.md`]: renderReadme(
        spec,
        baseTask,
        fixtureManifest,
        schematicLines,
        labelCount,
        pinNameCount,
      ),
      [goldPathRel]: `${JSON.stringify(variantGold, null, 2)}\n`,
    },
  };
}

/** Write generated variant files to disk under `repoRoot`. */
export function writeGeneratedVariant(repoRoot: string, generated: GeneratedVariant): string[] {
  const written: string[] = [];
  for (const [rel, content] of Object.entries(generated.files)) {
    const abs = path.join(repoRoot, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    written.push(rel);
  }
  return written;
}
