// The board file, read for the layout assertions (design L6, L10).
//
// Read with copperhead's read-only s-expression parser, as the schematic is.
// Only what the file states in absolute terms is read here: footprint origins,
// rotations and sides, the Edge.Cuts outline, and tracks, vias and zone fills
// by net. Pad positions are NOT derived from the footprint: KiCad stores them
// in the footprint's frame with absolute angles, and the reference CLI's
// IPC-D-356 export (ipcd356.ts) states them directly.
//
// Copper area is measured by scanline (design L10). Each row, 0.01 mm apart,
// is intersected exactly with every shape, the covered intervals are united
// and the pads' intervals removed, and the covered length times the row pitch
// is summed. Deterministic and dependency-free. Its error is the row pitch
// times the outline's vertical extent per edge crossing, well under 1 % on a
// switch node of tens of square millimetres.

import { child, children, parseSexp, type SexpNode } from 'copperhead/dist/kicad/sexp.js';

import type { Point } from './ipcd356.ts';

export interface Footprint {
  ref: string;
  x: number;
  y: number;
  rot: number;
  side: 'top' | 'bottom';
}

export interface Track {
  net: string;
  layer: string;
  width: number;
  /** The track's centreline as a polyline: two points, or an arc flattened. */
  path: Point[];
}

export interface Via {
  net: string;
  x: number;
  y: number;
  size: number;
}

export interface ZoneFill {
  net: string;
  layer: string;
  teardrop: boolean;
  /** One filled polygon. KiCad fractures holes into the outline, so even-odd fill is exact. */
  outline: Point[];
}

export interface Board {
  footprints: Map<string, Footprint>;
  /** Closed loops of the Edge.Cuts outline; a point is on the board by even-odd. */
  outline: Point[][];
  tracks: Track[];
  vias: Via[];
  fills: ZoneFill[];
  copperLayers: string[];
  /**
   * Each pad's net by `REF.PIN`, as the board file names it. The IPC-D-356
   * export keeps only a net name's last 14 characters, so pads take their net
   * from here (ipcd356.ts, `withBoardNets`).
   */
  padNets: Map<string, string>;
}

const num = (s: SexpNode | undefined): number => Number(s);
const pt = (n: SexpNode[] | undefined): Point => [num(n?.[1]), num(n?.[2])];

/** Points on the circle through a, m, b, from a to b through m. */
function arcPoints(a: Point, m: Point, b: Point, segments = 16): Point[] {
  const d = 2 * (a[0] * (m[1] - b[1]) + m[0] * (b[1] - a[1]) + b[0] * (a[1] - m[1]));
  if (Math.abs(d) < 1e-12) return [a, b];
  const sq = (p: Point) => p[0] * p[0] + p[1] * p[1];
  const cx = (sq(a) * (m[1] - b[1]) + sq(m) * (b[1] - a[1]) + sq(b) * (a[1] - m[1])) / d;
  const cy = (sq(a) * (b[0] - m[0]) + sq(m) * (a[0] - b[0]) + sq(b) * (m[0] - a[0])) / d;
  const r = Math.hypot(a[0] - cx, a[1] - cy);
  const ang = (p: Point) => Math.atan2(p[1] - cy, p[0] - cx);
  const a0 = ang(a);
  let a1 = ang(b);
  let am = ang(m);
  // Sweep from a to b in the direction that passes through m.
  const norm = (t: number) => ((t - a0) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  am = norm(am);
  a1 = norm(a1);
  const sweep = am <= a1 ? a1 : a1 - 2 * Math.PI;
  return Array.from({ length: segments + 1 }, (_, i) => {
    const t = a0 + (sweep * i) / segments;
    return [cx + r * Math.cos(t), cy + r * Math.sin(t)] as Point;
  });
}

/** Net name of an item, in either the KiCad 10 form `(net "SW")` or the older `(net 3)`. */
function netName(node: SexpNode, table: Map<string, string>): string {
  const n = child(node, 'net');
  if (!n) return '';
  if (n.length >= 3) return String(n[2]);
  const v = String(n[1] ?? '');
  return table.get(v) ?? v;
}

function footprintRef(fp: SexpNode[]): string | undefined {
  for (const p of children(fp, 'property')) if (p[1] === 'Reference') return String(p[2]);
  for (const t of children(fp, 'fp_text')) if (t[1] === 'reference') return String(t[2]);
  return undefined;
}

/** Chain Edge.Cuts pieces into closed loops by matching endpoints. */
function chainLoops(pieces: Point[][]): Point[][] {
  const loops: Point[][] = [];
  const open = pieces.filter((p) => p.length >= 2).map((p) => [...p]);
  const close = (p: Point, q: Point) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-3;
  while (open.length > 0) {
    const loop = open.shift()!;
    let grown = true;
    while (grown && !close(loop[0]!, loop[loop.length - 1]!)) {
      grown = false;
      for (let i = 0; i < open.length; i++) {
        const p = open[i]!;
        const end = loop[loop.length - 1]!;
        if (close(p[0]!, end)) loop.push(...p.slice(1));
        else if (close(p[p.length - 1]!, end)) loop.push(...[...p].reverse().slice(1));
        else continue;
        open.splice(i, 1);
        grown = true;
        break;
      }
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

export function readBoard(text: string): Board {
  const root = parseSexp(text)[0] as SexpNode[];

  const table = new Map<string, string>();
  for (const n of children(root, 'net')) if (n.length >= 3) table.set(String(n[1]), String(n[2]));

  const copperLayers: string[] = [];
  for (const l of (child(root, 'layers') ?? []).slice(1) as SexpNode[][]) {
    const name = String(l[1]);
    if (name.endsWith('.Cu')) copperLayers.push(name);
  }

  const footprints = new Map<string, Footprint>();
  const padNets = new Map<string, string>();
  for (const fp of children(root, 'footprint')) {
    const ref = footprintRef(fp);
    const at = child(fp, 'at');
    if (ref === undefined || !at) continue;
    for (const pad of children(fp, 'pad')) {
      const pin = String(pad[1] ?? '');
      const net = netName(pad, table);
      const key = `${ref}.${pin}`;
      if (pin !== '' && net !== '' && !padNets.has(key)) padNets.set(key, net);
    }
    footprints.set(ref, {
      ref,
      x: num(at[1]),
      y: num(at[2]),
      rot: at[3] === undefined ? 0 : num(at[3]),
      side: String(child(fp, 'layer')?.[1]) === 'B.Cu' ? 'bottom' : 'top',
    });
  }

  const pieces: Point[][] = [];
  for (const tag of ['gr_line', 'gr_arc', 'gr_rect', 'gr_circle', 'gr_poly']) {
    for (const g of children(root, tag)) {
      if (String(child(g, 'layer')?.[1]) !== 'Edge.Cuts') continue;
      const s = pt(child(g, 'start'));
      const e = pt(child(g, 'end'));
      if (tag === 'gr_line') pieces.push([s, e]);
      else if (tag === 'gr_arc') pieces.push(arcPoints(s, pt(child(g, 'mid')), e));
      else if (tag === 'gr_rect') pieces.push([s, [e[0], s[1]], e, [s[0], e[1]], s]);
      else if (tag === 'gr_circle') {
        const c = pt(child(g, 'center'));
        const r = Math.hypot(e[0] - c[0], e[1] - c[1]);
        pieces.push(Array.from({ length: 65 }, (_, i) => [c[0] + r * Math.cos((i * Math.PI) / 32), c[1] + r * Math.sin((i * Math.PI) / 32)] as Point));
      } else {
        const pts = (child(g, 'pts') ?? []).slice(1) as SexpNode[][];
        const poly = pts.filter((p) => p[0] === 'xy').map(pt);
        if (poly.length > 0) pieces.push([...poly, poly[0]!]);
      }
    }
  }

  const tracks: Track[] = [];
  for (const s of children(root, 'segment')) {
    tracks.push({ net: netName(s, table), layer: String(child(s, 'layer')?.[1]), width: num(child(s, 'width')?.[1]), path: [pt(child(s, 'start')), pt(child(s, 'end'))] });
  }
  for (const a of children(root, 'arc')) {
    tracks.push({
      net: netName(a, table),
      layer: String(child(a, 'layer')?.[1]),
      width: num(child(a, 'width')?.[1]),
      path: arcPoints(pt(child(a, 'start')), pt(child(a, 'mid')), pt(child(a, 'end'))),
    });
  }

  const vias: Via[] = children(root, 'via').map((v) => {
    const [x, y] = pt(child(v, 'at'));
    return { net: netName(v, table), x, y, size: num(child(v, 'size')?.[1]) };
  });

  const fills: ZoneFill[] = [];
  for (const z of children(root, 'zone')) {
    const net = netName(z, table);
    const teardrop = child(child(z, 'attr') ?? [], 'teardrop') !== undefined;
    for (const f of children(z, 'filled_polygon')) {
      const pts = ((child(f, 'pts') ?? []).slice(1) as SexpNode[][]).filter((p) => p[0] === 'xy').map(pt);
      fills.push({ net, layer: String(child(f, 'layer')?.[1]), teardrop, outline: pts });
    }
  }

  return { footprints, outline: chainLoops(pieces), tracks, vias, fills, copperLayers, padNets };
}

// ---------------------------------------------------------------------------
// Point tests
// ---------------------------------------------------------------------------

/** Even-odd point-in-polygon over every loop, so a cut-out is outside. */
export function insideLoops(p: Point, loops: Point[][]): boolean {
  let inside = false;
  for (const loop of loops) {
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
      const [xi, yi] = loop[i]!;
      const [xj, yj] = loop[j]!;
      if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

// ---------------------------------------------------------------------------
// Scanline area
// ---------------------------------------------------------------------------

export type Interval = [number, number];

/** A shape the scanline can intersect: a polygon (even-odd or nonzero) or a capsule. */
export type Shape =
  | { kind: 'polygon'; pts: Point[]; rule: 'evenodd' | 'nonzero' }
  | { kind: 'capsule'; a: Point; b: Point; r: number };

/** Row pitch, in millimetres. */
export const ROW_PITCH = 0.01;

function polygonIntervals(pts: Point[], y: number, rule: 'evenodd' | 'nonzero'): Interval[] {
  const xs: Array<[number, number]> = [];
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    if (yi > y !== yj > y) xs.push([xi + ((y - yi) * (xj - xi)) / (yj - yi), yj > yi ? 1 : -1]);
  }
  xs.sort((p, q) => p[0] - q[0]);
  const out: Interval[] = [];
  let wind = 0;
  for (let k = 0; k < xs.length; k++) {
    const before = wind;
    wind = rule === 'evenodd' ? (wind + 1) % 2 : wind + xs[k]![1];
    if (before === 0 && wind !== 0) out.push([xs[k]![0], xs[k]![0]]);
    else if (before !== 0 && wind === 0) out[out.length - 1]![1] = xs[k]![0];
  }
  return out;
}

function capsuleInterval(a: Point, b: Point, r: number, y: number): Interval | undefined {
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of [a, b]) {
    const dy = y - c[1];
    if (Math.abs(dy) <= r) {
      const dx = Math.sqrt(r * r - dy * dy);
      lo = Math.min(lo, c[0] - dx);
      hi = Math.max(hi, c[0] + dx);
    }
  }
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len > 0) {
    const nx = (-(b[1] - a[1]) / len) * r;
    const ny = ((b[0] - a[0]) / len) * r;
    const rect: Point[] = [
      [a[0] + nx, a[1] + ny],
      [b[0] + nx, b[1] + ny],
      [b[0] - nx, b[1] - ny],
      [a[0] - nx, a[1] - ny],
    ];
    for (const [l, h] of polygonIntervals(rect, y, 'evenodd')) {
      lo = Math.min(lo, l);
      hi = Math.max(hi, h);
    }
  }
  return lo <= hi ? [lo, hi] : undefined;
}

function shapeIntervals(s: Shape, y: number): Interval[] {
  if (s.kind === 'polygon') return polygonIntervals(s.pts, y, s.rule);
  const i = capsuleInterval(s.a, s.b, s.r, y);
  return i ? [i] : [];
}

function shapeYRange(s: Shape): Interval {
  if (s.kind === 'polygon') {
    const ys = s.pts.map((p) => p[1]);
    return [Math.min(...ys), Math.max(...ys)];
  }
  return [Math.min(s.a[1], s.b[1]) - s.r, Math.max(s.a[1], s.b[1]) + s.r];
}

function union(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((p, q) => p[0] - q[0]);
  const out: Interval[] = [];
  for (const [l, h] of sorted) {
    const last = out[out.length - 1];
    if (last && l <= last[1]) last[1] = Math.max(last[1], h);
    else out.push([l, h]);
  }
  return out;
}

function subtract(from: Interval[], minus: Interval[]): Interval[] {
  let out = from;
  for (const [ml, mh] of minus) {
    const next: Interval[] = [];
    for (const [l, h] of out) {
      if (mh <= l || ml >= h) next.push([l, h]);
      else {
        if (ml > l) next.push([l, ml]);
        if (mh < h) next.push([mh, h]);
      }
    }
    out = next;
  }
  return out;
}

/**
 * Area of the union of `shapes` minus the union of `holes`, by scanline at
 * ROW_PITCH. Rows sit at cell centres, so a shape is sampled symmetrically.
 */
export function scanArea(shapes: Shape[], holes: Shape[] = []): number {
  if (shapes.length === 0) return 0;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const s of shapes) {
    const [l, h] = shapeYRange(s);
    y0 = Math.min(y0, l);
    y1 = Math.max(y1, h);
  }
  const first = Math.floor(y0 / ROW_PITCH);
  const last = Math.ceil(y1 / ROW_PITCH);
  let area = 0;
  for (let k = first; k < last; k++) {
    const y = (k + 0.5) * ROW_PITCH;
    const covered = union(shapes.flatMap((s) => shapeIntervals(s, y)));
    if (covered.length === 0) continue;
    const kept = holes.length === 0 ? covered : subtract(covered, union(holes.flatMap((s) => shapeIntervals(s, y))));
    for (const [l, h] of kept) area += (h - l) * ROW_PITCH;
  }
  return area;
}

/** A track's copper as capsules, one per centreline piece. */
export function trackShapes(t: Track): Shape[] {
  const out: Shape[] = [];
  for (let i = 1; i < t.path.length; i++) out.push({ kind: 'capsule', a: t.path[i - 1]!, b: t.path[i]!, r: t.width / 2 });
  return out;
}
