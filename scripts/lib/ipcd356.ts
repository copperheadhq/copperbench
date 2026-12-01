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
  /** Rotation in degrees, counter-clockwise as seen from the top. */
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
 */
export function parseIpcD356(text: string): Pad[] {
  const scale = unitScale(text);

  // Net names longer than the 14-character field are aliased (`NNAME1`).
  const aliases = new Map<string, string>();
  for (const m of text.matchAll(/^P\s+(NNAME\d+)\s+(.+)$/gm)) aliases.set(m[1]!, m[2]!.trim());

  const pads: Pad[] = [];
  for (const line of text.split(/\r?\n/)) {
    const type = line.slice(0, 3);
    if (type !== '317' && type !== '327') continue;
    const rawNet = line.slice(3, 17).trim();
    const ref = line.slice(17, 23).trim();
    if (ref === 'VIA' || ref === '') continue;
    const pin = /^\s*-\s*(\S+)/.exec(line.slice(23))?.[1];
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
  // Rotate in the IPC frame (Y up, counter-clockwise), then flip Y.
  const a = (p.rot * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [
    [-p.w / 2, -p.h / 2],
    [p.w / 2, -p.h / 2],
    [p.w / 2, p.h / 2],
    [-p.w / 2, p.h / 2],
  ].map(([u, v]) => [p.x + (u! * c - v! * s), p.y - (u! * s + v! * c)] as Point);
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
 * on a copy of the project, and parse it. Undefined when the board will not
 * export, which a caller reports as a failure of the run.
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
    return parseIpcD356(readFileSync(out, 'utf8'));
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
