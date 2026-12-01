// Layout measurements behind the placement and routing assertions (design
// L7, L8, L10, L12). Pure functions over a parsed board and the reference
// CLI's pads, so each can be tested on a hand-built case and on the fixture.

import { insideLoops, scanArea, trackShapes, type Board, type Footprint, type Shape } from './board.ts';
import { padOutline, type Pad, type Point } from './ipcd356.ts';

// ---------------------------------------------------------------------------
// Pad-to-pad copper gap
// ---------------------------------------------------------------------------

function segDistance(p: Point, q: Point, a: Point, b: Point): number {
  const pointSeg = (c: Point, s: Point, e: Point): number => {
    const dx = e[0] - s[0];
    const dy = e[1] - s[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((c[0] - s[0]) * dx + (c[1] - s[1]) * dy) / len2));
    return Math.hypot(c[0] - (s[0] + t * dx), c[1] - (s[1] + t * dy));
  };
  const cross = (o: Point, u: Point, v: Point) => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]);
  const d1 = cross(a, b, p);
  const d2 = cross(a, b, q);
  const d3 = cross(p, q, a);
  const d4 = cross(p, q, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(pointSeg(p, a, b), pointSeg(q, a, b), pointSeg(a, p, q), pointSeg(b, p, q));
}

/** Plan-view gap between two pads' copper outlines; zero when they touch or overlap. */
export function padGap(a: Pad, b: Pad): number {
  const pa = padOutline(a);
  const pb = padOutline(b);
  if (pa.some((p) => insideLoops(p, [pb])) || pb.some((p) => insideLoops(p, [pa]))) return 0;
  let best = Infinity;
  for (let i = 0; i < pa.length; i++) {
    for (let j = 0; j < pb.length; j++) {
      best = Math.min(best, segDistance(pa[i]!, pa[(i + 1) % pa.length]!, pb[j]!, pb[(j + 1) % pb.length]!));
      if (best === 0) return 0;
    }
  }
  return best;
}

/** The gap between two pins: the nearest pair of their pads. */
export function pinGap(a: Pad[], b: Pad[]): number {
  let best = Infinity;
  for (const p of a) for (const q of b) best = Math.min(best, padGap(p, q));
  return best;
}

export interface SpanEdge {
  from: string;
  to: string;
  gap: number;
}

/**
 * The minimum spanning tree of copper gaps over a set of pins (Prim's
 * algorithm): the least conductor any route joining them needs. For two pins
 * it is their gap.
 */
export function spanTree(pins: Map<string, Pad[]>, names: string[]): { total: number; edges: SpanEdge[] } {
  const inTree = new Set<string>([names[0]!]);
  const edges: SpanEdge[] = [];
  const gaps = new Map<string, number>();
  const gapOf = (x: string, y: string): number => {
    const key = x < y ? `${x}|${y}` : `${y}|${x}`;
    if (!gaps.has(key)) gaps.set(key, pinGap(pins.get(x)!, pins.get(y)!));
    return gaps.get(key)!;
  };
  while (inTree.size < names.length) {
    let best: SpanEdge | undefined;
    for (const x of inTree) {
      for (const y of names) {
        if (inTree.has(y)) continue;
        const g = gapOf(x, y);
        if (best === undefined || g < best.gap) best = { from: x, to: y, gap: g };
      }
    }
    edges.push(best!);
    inTree.add(best!.to);
  }
  return { total: edges.reduce((a, e) => a + e.gap, 0), edges };
}

// ---------------------------------------------------------------------------
// Loop area through pad centres
// ---------------------------------------------------------------------------

/**
 * The area a closed outline encloses, counting every region it winds around
 * (nonzero rule). A self-crossing outline therefore cannot cancel its own
 * lobes: turning a capacitor end for end does not shrink a loop on paper.
 */
export function enclosedArea(points: Point[]): number {
  return scanArea([{ kind: 'polygon', pts: points, rule: 'nonzero' }]);
}

/** Most pad combinations a loop is measured over; past it the loop is not measured at all. */
export const LOOP_COMBINATION_CAP = 4096;

/**
 * The smallest loop through the pins in order, choosing among each pin's
 * pads, or undefined when there are more than LOOP_COMBINATION_CAP choices.
 * Measuring some combinations and not others could miss the smallest loop
 * and fail a correct placement, so the search is exhaustive or not run.
 */
export function loopArea(pins: Map<string, Pad[]>, names: string[]): number | undefined {
  const options = names.map((n) => pins.get(n)!);
  if (options.reduce((n, o) => n * o.length, 1) > LOOP_COMBINATION_CAP) return undefined;
  let combos: Pad[][] = [[]];
  for (const opts of options) combos = combos.flatMap((prefix) => opts.map((p) => [...prefix, p]));
  let best = Infinity;
  for (const combo of combos) best = Math.min(best, enclosedArea(combo.map((p) => [p.x, p.y] as Point)));
  return best;
}

// ---------------------------------------------------------------------------
// Footprints
// ---------------------------------------------------------------------------

/** Pads of `ref` with any corner outside the board outline. */
export function padsOffBoard(board: Board, pads: Pad[], ref: string): Pad[] {
  return pads.filter((p) => p.ref === ref && padOutline(p).some((c) => !insideLoops(c, board.outline)));
}

export interface Move {
  ref: string;
  before: Footprint;
  after: Footprint | undefined;
}

/** Footprints whose origin, rotation or side differ, ignoring `except`. */
export function movedFootprints(before: Board, after: Board, except: string[] = []): Move[] {
  const skip = new Set(except);
  const out: Move[] = [];
  const same = (a: number, b: number) => Math.abs(a - b) < 1e-4;
  const sameAngle = (a: number, b: number) => same(((a % 360) + 360) % 360, ((b % 360) + 360) % 360);
  for (const [ref, f] of before.footprints) {
    if (skip.has(ref)) continue;
    const g = after.footprints.get(ref);
    if (!g || !same(f.x, g.x) || !same(f.y, g.y) || !sameAngle(f.rot, g.rot) || f.side !== g.side) {
      out.push({ ref, before: f, after: g });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Routed copper area
// ---------------------------------------------------------------------------

function circle(x: number, y: number, r: number): Point[] {
  return Array.from({ length: 32 }, (_, i) => [x + r * Math.cos((i * Math.PI) / 16), y + r * Math.sin((i * Math.PI) / 16)] as Point);
}

/**
 * A net's routed copper per layer: its tracks, arcs, vias and zone fills
 * (teardrops included), minus the copper its pads cover on that layer. Pads
 * are fixed by the parts, so leaving them out measures the route alone.
 */
export function netCopperArea(board: Board, pads: Pad[], net: string): { total: number; byLayer: Record<string, number> } {
  const byLayer: Record<string, number> = {};
  let total = 0;
  for (const layer of board.copperLayers) {
    const shapes: Shape[] = [
      ...board.tracks.filter((t) => t.net === net && t.layer === layer).flatMap(trackShapes),
      ...board.fills.filter((f) => f.net === net && f.layer === layer).map((f) => ({ kind: 'polygon' as const, pts: f.outline, rule: 'evenodd' as const })),
      ...board.vias.filter((v) => v.net === net).map((v) => ({ kind: 'polygon' as const, pts: circle(v.x, v.y, v.size / 2), rule: 'evenodd' as const })),
    ];
    if (shapes.length === 0) continue;
    const onLayer = (p: Pad) => p.side === 'both' || (p.side === 'top' ? layer === 'F.Cu' : layer === 'B.Cu');
    const holes: Shape[] = pads
      .filter((p) => p.net === net && onLayer(p))
      .map((p) => ({ kind: 'polygon' as const, pts: padOutline(p), rule: 'evenodd' as const }));
    const a = scanArea(shapes, holes);
    byLayer[layer] = a;
    total += a;
  }
  return { total, byLayer };
}

// ---------------------------------------------------------------------------
// Path width
// ---------------------------------------------------------------------------

function pointToSegment(p: Point, a: Point, b: Point): { d: number; t: number } {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return { d: Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)), t };
}

type Box = [number, number, number, number];
const boxOf = (pts: Point[], grow = 0): Box => {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return [x0 - grow, y0 - grow, x1 + grow, y1 + grow];
};
const boxesMeet = (a: Box, b: Box) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

/** Distance from a point to a polygon's copper: zero inside it. */
function pointPolygonDistance(p: Point, poly: Point[]): number {
  if (insideLoops(p, [poly])) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) best = Math.min(best, pointToSegment(p, poly[i]!, poly[(i + 1) % poly.length]!).d);
  return best;
}

/** Distance from a segment to a polygon's copper: zero where they meet. */
function segmentPolygonDistance(a: Point, b: Point, poly: Point[]): number {
  if (insideLoops(a, [poly]) || insideLoops(b, [poly])) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length && best > 0; i++) best = Math.min(best, segDistance(a, b, poly[i]!, poly[(i + 1) % poly.length]!));
  return best;
}

/** Whether two polygons' copper meets: one holds a corner of the other, or their edges cross. */
function polygonsMeet(p: Point[], q: Point[]): boolean {
  const pb = boxOf(p);
  if (!boxesMeet(pb, boxOf(q))) return false;
  if (p.some((v) => insideLoops(v, [q])) || q.some((v) => insideLoops(v, [p]))) return true;
  for (let j = 0; j < q.length; j++) {
    const a = q[j]!;
    const b = q[(j + 1) % q.length]!;
    if (!boxesMeet(pb, boxOf([a, b]))) continue;
    for (let i = 0; i < p.length; i++) if (segDistance(p[i]!, p[(i + 1) % p.length]!, a, b) === 0) return true;
  }
  return false;
}

export interface PathWidth {
  /** The narrowest track on the widest copper path; Infinity when pads, vias and fills alone join them. */
  width: number;
  connected: boolean;
}

/** Spacing of the points tested along a track for where a zone fill meets it. */
const FILL_PROBE_MM = 0.05;

/**
 * The widest copper path between two pins on one net, measured by its
 * narrowest track (a bottleneck path, found by joining tracks widest first).
 * Pads, vias and zone fills join what they touch and are never the
 * bottleneck: their copper is fixed by the parts or poured.
 *
 * Copper joins where it overlaps, as KiCad's connectivity has it. A track is
 * cut wherever something meets it and joined there: another track's end
 * within both half-widths (an end-to-end joint or a T), a pad whose outline
 * its copper reaches, a via its copper reaches, and the first and last points
 * where a fill meets it. A pad joins a fill its outline meets, which takes in
 * thermal spokes, and a via joins a fill or a pad its copper meets.
 */
export function pathWidth(board: Board, pads: Pad[], net: string, from: string, to: string): PathWidth {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = x;
    while (parent.get(c) !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  const join = (a: string, b: string) => parent.set(find(a), find(b));

  const onLayer = (p: Pad, layer: string) => p.side === 'both' || (p.side === 'top' ? layer === 'F.Cu' : layer === 'B.Cu');
  const netPads = pads.filter((p) => p.net === net).map((p) => ({ p, outline: padOutline(p), id: `pad:${p.ref}.${p.pin}` }));
  const tracks = board.tracks
    .filter((t) => t.net === net)
    .flatMap((t) => t.path.slice(1).map((b, i) => ({ a: t.path[i]!, b, width: t.width, layer: t.layer })));
  const vias = board.vias.filter((v) => v.net === net).map((v, k) => ({ ...v, id: `via:${k}` }));
  const fills = board.fills.filter((f) => f.net === net).map((f, k) => ({ ...f, id: `fill:${k}`, box: boxOf(f.outline) }));

  // Each track piece is cut wherever something meets it, so a joint in the
  // middle of a track joins there rather than at the track's ends.
  interface Edge { u: string; v: string; width: number }
  const edges: Edge[] = [];
  const nodeAt = (layer: string, p: Point) => `${layer}@${p[0].toFixed(4)},${p[1].toFixed(4)}`;
  const along = (t: { a: Point; b: Point }, at: number): Point => [t.a[0] + at * (t.b[0] - t.a[0]), t.a[1] + at * (t.b[1] - t.a[1])];
  tracks.forEach((t, i) => {
    const half = t.width / 2;
    const cuts: Array<{ t: number; node: string; joins?: string }> = [
      { t: 0, node: nodeAt(t.layer, t.a) },
      { t: 1, node: nodeAt(t.layer, t.b) },
    ];
    const cutAt = (at: number, joins: string) => cuts.push({ t: at, node: nodeAt(t.layer, along(t, at)), joins });
    tracks.forEach((o, j) => {
      if (i === j || o.layer !== t.layer) return;
      for (const e of [o.a, o.b]) {
        const { d, t: at } = pointToSegment(e, t.a, t.b);
        if (d <= half + o.width / 2 + 1e-6) cuts.push({ t: at, node: nodeAt(t.layer, along(t, at)), joins: nodeAt(o.layer, e) });
      }
    });
    for (const { p, outline, id } of netPads) {
      if (onLayer(p, t.layer) && segmentPolygonDistance(t.a, t.b, outline) <= half + 1e-6) cutAt(pointToSegment([p.x, p.y], t.a, t.b).t, id);
    }
    for (const v of vias) {
      const { d, t: at } = pointToSegment([v.x, v.y], t.a, t.b);
      if (d <= half + v.size / 2 + 1e-6) cutAt(at, v.id);
    }
    const trackBox = boxOf([t.a, t.b], half);
    for (const f of fills) {
      if (f.layer !== t.layer || !boxesMeet(trackBox, f.box)) continue;
      const steps = Math.max(1, Math.ceil(Math.hypot(t.b[0] - t.a[0], t.b[1] - t.a[1]) / FILL_PROBE_MM));
      const touching: number[] = [];
      for (let k = 0; k <= steps; k++) if (pointPolygonDistance(along(t, k / steps), f.outline) <= half + 1e-6) touching.push(k / steps);
      if (touching.length > 0) {
        cutAt(touching[0]!, f.id);
        cutAt(touching[touching.length - 1]!, f.id);
      }
    }
    cuts.sort((x, y) => x.t - y.t);
    for (const c of cuts) if (c.joins !== undefined) join(c.node, c.joins);
    for (let k = 1; k < cuts.length; k++) edges.push({ u: cuts[k - 1]!.node, v: cuts[k]!.node, width: t.width });
  });

  // Joints that are not the bottleneck: pads, vias and fills meeting.
  for (const f of fills) {
    for (const { p, outline, id } of netPads) if (onLayer(p, f.layer) && polygonsMeet(outline, f.outline)) join(f.id, id);
    for (const v of vias) if (pointPolygonDistance([v.x, v.y], f.outline) <= v.size / 2) join(f.id, v.id);
  }
  for (const v of vias) for (const { outline, id } of netPads) if (pointPolygonDistance([v.x, v.y], outline) <= v.size / 2) join(v.id, id);
  // Pads of one pin are one node: an exposed pad and its thermal vias.
  for (const { p, id } of netPads) join(id, `pin:${p.ref}.${p.pin}`);

  const src = `pin:${from}`;
  const dst = `pin:${to}`;
  if (find(src) === find(dst)) return { width: Infinity, connected: true };
  edges.sort((x, y) => y.width - x.width);
  for (const e of edges) {
    join(e.u, e.v);
    if (find(src) === find(dst)) return { width: e.width, connected: true };
  }
  return { width: 0, connected: false };
}
