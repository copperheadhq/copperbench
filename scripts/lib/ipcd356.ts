// Pad geometry from the reference kicad-cli's IPC-D-356 netlist (design L6).
//
// KiCad stores a footprint's pad positions in the footprint's own frame and
// its pad angles as absolute, a convention copperhead's `move_footprint` had
// to get right and a grader re-deriving it would inherit any mistake from.
// IPC-D-356 is KiCad's own statement of where every pad is: an absolute
// centre, a size, a rotation, a side and a net, per pad. Like the netlist
// export behind `divider_setpoint`, it runs on a COPY of the sandbox, because
// kicad-cli writes project-local state beside what it reads.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { readBoard } from './board.ts';

export type Point = [number, number];

export interface Pad {
  ref: string;
  pin: string;
  net: string;
  /** Centre in board coordinates, millimetres, Y down as in the board file. */
  x: number;
  y: number;
  /** Size in the pad's own frame, before rotation, in millimetres. */
  w: number;
  h: number;
  /**
   * Rotation in degrees as kicad-cli writes it: the KiCad angle negated, so a
   * pad KiCad turns 30° counter-clockwise reads 330.
   */
  rot: number;
  /** Copper side: `top`, `bottom`, or `both` for a through-hole pad. */
  side: 'top' | 'bottom' | 'both';
  /** True when the record gives one dimension only: a round pad. */
  round: boolean;
}

/** Millimetres per file unit, from the `P  UNITS` header. */
function unitScale(text: string): number {
  const m = /^P\s+UNITS\s+CUST\s+(\d)/m.exec(text);
  // CUST 0: inches, 0.0001 in per unit. CUST 1: millimetres, 0.001 mm per unit.
  if (!m || m[1] === '0') return 0.00254;
  if (m[1] === '1') return 0.001;
  throw new Error(`unsupported IPC-D-356 units: CUST ${m[1]}`);
}

/**
 * Parse every component pad record (317 through-hole, 327 surface-mount).
 * Vias are skipped: they are copper, but not a pad any assertion names.
 *
 * The columns are IPC-D-356's: the net in 4–17, the reference designator in
 * 21–26, a `-` in 27 and the pin from 28. The net field holds 14 characters,
 * and kicad-cli 10.0.6 keeps a longer name's LAST 14 with no `NNAME` alias
 * record, so a pad's net here is only a hint: `exportPads` replaces it with the
 * board file's (`withBoardNets`).
 */
export function parseIpcD356(text: string): Pad[] {
  const scale = unitScale(text);

  // Some writers alias long net names (`NNAME1`); kicad-cli 10.0.6 does not.
  const aliases = new Map<string, string>();
  for (const m of text.matchAll(/^P\s+(NNAME\d+)\s+(.+)$/gm)) aliases.set(m[1]!, m[2]!.trim());

  const pads: Pad[] = [];
  for (const line of text.split(/\r?\n/)) {
    const type = line.slice(0, 3);
    if (type !== '317' && type !== '327') continue;
    const rawNet = line.slice(3, 17).trim();
    const ref = line.slice(20, 26).trim();
    if (ref === 'VIA' || ref === '' || line[26] !== '-') continue;
    const pin = /^(\S+)/.exec(line.slice(27))?.[1];
    const geo = /A(\d\d)X([+-]\d+)Y([+-]\d+)X(\d+)Y(\d+)R(\d+)/.exec(line);
    if (pin === undefined || geo === null) continue;

    const [, access, x, y, w, h, rot] = geo as unknown as string[];
    const wMm = Number(w) * scale;
    const hMm = Number(h) * scale;
    pads.push({
      ref,
      pin,
      net: aliases.get(rawNet) ?? rawNet,
      x: Number(x) * scale,
      // IPC-D-356 measures Y upward; the board file measures it downward.
      y: -Number(y) * scale,
      w: wMm,
      h: hMm === 0 ? wMm : hMm,
      rot: Number(rot),
      side: access === '01' ? 'top' : access === '02' ? 'bottom' : 'both',
      round: hMm === 0,
    });
  }
  return pads;
}

/**
 * The pad's outline as a polygon in board coordinates. A round pad becomes a
 * 32-gon; a rounded or oval pad is taken as its bounding rectangle, which the
 * assertions that use it state.
 */
export function padOutline(p: Pad): Point[] {
  if (p.round) {
    const r = p.w / 2;
    return Array.from({ length: 32 }, (_, i) => {
      const a = (2 * Math.PI * i) / 32;
      return [p.x + r * Math.cos(a), p.y + r * Math.sin(a)] as Point;
    });
  }
  // KiCad turns a pad by θ counter-clockwise on screen, which with Y down maps
  // (u, v) to (u cos θ + v sin θ, −u sin θ + v cos θ). kicad-cli writes R = −θ,
  // so in terms of R it is (u cos R − v sin R, u sin R + v cos R).
  const a = (p.rot * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [
    [-p.w / 2, -p.h / 2],
    [p.w / 2, -p.h / 2],
    [p.w / 2, p.h / 2],
    [-p.w / 2, p.h / 2],
  ].map(([u, v]) => [p.x + (u! * c - v! * s), p.y + (u! * s + v! * c)] as Point);
}

/** Pads with each net replaced by the board file's for its `REF.PIN`, where the board names one. */
export function withBoardNets(pads: Pad[], padNets: Map<string, string>): Pad[] {
  return pads.map((p) => {
    const net = padNets.get(`${p.ref}.${p.pin}`);
    return net === undefined ? p : { ...p, net };
  });
}

/** Pads grouped by `REF.PIN`. A pin may have several pads (an exposed pad with thermal vias). */
export function padsByPin(pads: Pad[]): Map<string, Pad[]> {
  const out = new Map<string, Pad[]>();
  for (const p of pads) {
    const key = `${p.ref}.${p.pin}`;
    const list = out.get(key);
    if (list) list.push(p);
    else out.set(key, [p]);
  }
  return out;
}

/**
 * Export the end-state board's IPC-D-356 netlist with the reference kicad-cli
 * on a copy of the project, and parse it, with each pad's net taken from the
 * board file. Undefined when the board will not export, which a caller
 * reports as a failure of the run.
 */
export function exportPads(boardPath: string, projectDir: string): Pad[] | undefined {
  const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-d356-'));
  const work = path.join(dir, 'project');
  const out = path.join(dir, 'board.d356');
  try {
    cpSync(projectDir, work, { recursive: true });
    const copied = path.join(work, path.relative(projectDir, boardPath));
    execFileSync('kicad-cli', ['pcb', 'export', 'ipcd356', '-o', out, copied], { stdio: 'ignore' });
    if (!existsSync(out)) return undefined;
    return withBoardNets(parseIpcD356(readFileSync(out, 'utf8')), readBoard(readFileSync(boardPath, 'utf8')).padNets);
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
