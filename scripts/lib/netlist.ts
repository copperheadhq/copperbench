// Connectivity evidence: the netlist the reference kicad-cli exports from the
// end-state schematic (STANDARD.md section 4, source 1).
//
// Why kicad-cli and not copperhead's own `pinNets`: copperhead describes its
// resolver as "not a full netlister", and it is not one. Before 0.13.0 it
// also recognized power symbols only under the `power:` library prefix, so on
// a project with its own power library (the TPS5430 fixture's
// `copperhead_power:`) it lost every power rail; a grader that tracks
// copperhead's resolver inherits each such gap the day it ships. KiCad's own
// netlister resolves labels, power symbols, junctions and hierarchy the way
// the ERC and DRC this suite already trusts do, so it is the oracle here too,
// and like them it makes the assertion `unevaluable` when kicad-cli is absent.
//
// Parsing reuses copperhead's read-only s-expression reader, so the scorer's
// dependency on copperhead internals does not widen beyond that module.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { child, children, parseSexp, type SexpNode } from 'copperhead/dist/kicad/sexp.js';

export interface NetlistComponent {
  ref: string;
  value: string;
  /** Library part name, e.g. `R` from `Device:R`. */
  part: string;
}

export interface Netlist {
  components: Map<string, NetlistComponent>;
  /** `REF.PIN` to net name, for every pin KiCad placed on a net. */
  pinNet: Map<string, string>;
  /** Net name to the `REF.PIN` nodes on it. */
  nets: Map<string, string[]>;
}

function atom(node: SexpNode | undefined, index = 1): string | undefined {
  if (!Array.isArray(node)) return undefined;
  const v = node[index];
  return typeof v === 'string' ? v : undefined;
}

/** Parse a `kicadsexpr` netlist export. Exported for tests. */
export function parseNetlist(text: string): Netlist {
  const roots = parseSexp(text);
  const exportNode = roots.find((r) => Array.isArray(r) && r[0] === 'export');
  if (!Array.isArray(exportNode)) throw new Error('not a kicadsexpr netlist: no (export ...) root');

  const components = new Map<string, NetlistComponent>();
  for (const comp of children(child(exportNode, 'components') ?? [], 'comp')) {
    const ref = atom(child(comp, 'ref'));
    if (ref === undefined) continue;
    components.set(ref, {
      ref,
      value: atom(child(comp, 'value')) ?? '',
      part: atom(child(child(comp, 'libsource') ?? [], 'part')) ?? '',
    });
  }

  const pinNet = new Map<string, string>();
  const nets = new Map<string, string[]>();
  for (const net of children(child(exportNode, 'nets') ?? [], 'net')) {
    const name = atom(child(net, 'name'));
    if (name === undefined) continue;
    const nodes: string[] = [];
    for (const node of children(net, 'node')) {
      const ref = atom(child(node, 'ref'));
      const pin = atom(child(node, 'pin'));
      if (ref === undefined || pin === undefined) continue;
      const key = `${ref}.${pin}`;
      nodes.push(key);
      pinNet.set(key, name);
    }
    nets.set(name, nodes);
  }
  return { components, pinNet, nets };
}

/**
 * Export the end-state netlist with kicad-cli, against a COPY of the project
 * for the same reason ERC and DRC run on one: kicad-cli writes project-local
 * state beside what it reads, and the scorer must not appear in its own
 * evidence. Returns undefined when the schematic will not export, which the
 * caller grades as a failure of the run rather than an absence of evidence.
 */
export function exportNetlist(schematicPath: string, projectDir: string): Netlist | undefined {
  const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-net-'));
  const work = path.join(dir, 'project');
  const out = path.join(dir, 'netlist.net');
  try {
    cpSync(projectDir, work, { recursive: true });
    const copied = path.join(work, path.relative(projectDir, schematicPath));
    execFileSync('kicad-cli', ['sch', 'export', 'netlist', '--format', 'kicadsexpr', '-o', out, copied], {
      stdio: 'ignore',
    });
    if (!existsSync(out)) return undefined;
    return parseNetlist(readFileSync(out, 'utf8'));
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
