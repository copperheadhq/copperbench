import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { changedPaths, git, gitCapture } from '../scripts/lib/git.ts';
import { evaluate } from '../scripts/lib/assertions.ts';
import { DiffEvidence, type Evidence } from '../scripts/lib/evidence.ts';

describe('changed path evidence', () => {
  let dir: string;
  let baseline: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'copperbench-diff-'));
    git(dir, ['init']);
    git(dir, ['config', 'user.name', 'Copperbench test']);
    git(dir, ['config', 'user.email', 'test@example.invalid']);
    git(dir, ['config', 'diff.renames', 'true']);
    writeFileSync(path.join(dir, 'protected.kicad_sch'), 'original\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'baseline']);
    baseline = gitCapture(dir, ['rev-parse', 'HEAD']).trim();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([false, true])('counts both endpoints of a rename (committed=%s)', async (commit) => {
    git(dir, ['mv', 'protected.kicad_sch', 'allowed.kicad_sch']);
    if (commit) git(dir, ['commit', '-m', 'rename']);

    const ev = { diff: new DiffEvidence(dir, baseline) } as Evidence;
    const out = await evaluate({
      id: 'surgical', type: 'files_touched_subset',
      args: { allowed: ['allowed.kicad_sch'] }, weight: 1, required: true,
    }, ev);
    expect(out.status).toBe('fail');
    expect(out.detail).toContain('protected.kicad_sch');
    expect(changedPaths(dir, baseline)).toEqual(['allowed.kicad_sch', 'protected.kicad_sch']);
  });

  it('preserves literal names for committed, dirty and untracked paths', () => {
    const committed = 'résistance.kicad_sch';
    const untracked = ' new-board.kicad_pcb';
    const dirty = 'protected.kicad_sch';
    writeFileSync(path.join(dir, committed), 'new\n');
    git(dir, ['add', committed]);
    git(dir, ['commit', '-m', 'new file']);
    writeFileSync(path.join(dir, dirty), 'edited\n');
    writeFileSync(path.join(dir, untracked), 'new\n');

    expect(changedPaths(dir, baseline)).toEqual([untracked, dirty, committed]);
  });
});
