// Formatting shared by the leaderboard table and its charts, so a number or a
// reason reads the same in both. Nothing here computes a quantity: the rows
// come from scripts/lib/leaderboard.ts.

import type { Row, Segment } from '../../../scripts/lib/leaderboard.ts';
import { plural } from './facts';

export const pct = (x: number | null) => (x === null ? '–' : (x * 100).toFixed(1));
export const usd = (x: number | null) => (x === null ? '–' : x < 0.01 ? '<$0.01' : `$${x.toFixed(2)}`);
export const duration = (ms: number | null) =>
  ms === null
    ? '–'
    : ms < 60_000
      ? `${Math.round(ms / 1000)} s`
      : ms < 3_600_000
        ? `${(ms / 60_000).toFixed(ms < 600_000 ? 1 : 0)} min`
        : `${(ms / 3_600_000).toFixed(1)} h`;
export const tokens = (n: number | null) =>
  n === null ? '–' : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : `${Math.round(n)}`;

const ROUTE: Record<Segment, string> = {
  'api-frontier': 'API',
  'api-cheap': 'API',
  'open-weight-hosted': 'Open weights, hosted',
  'open-weight-self-hosted': 'Open weights, self-hosted',
  'saved-login': 'Subscription login',
};
export const route = (s: Segment | null) => (s === null ? 'route not recorded' : ROUTE[s]);

const UNPRICED = new Set<Segment>(['saved-login', 'open-weight-self-hosted']);

/** Why a row has, or lacks, a cost per pass, in one line. */
export function costTitle(r: Row): string {
  if (r.costPerPass !== null) return `${usd(r.costUsd)} across ${plural(r.runs, 'run')}, ${usd(r.costPerTask)} a run`;
  if (r.segment !== null && UNPRICED.has(r.segment)) return 'No per-token price: a subscription login or a self-hosted model';
  if (r.uncostedBecause !== null) return 'No cost recorded for this route yet (see About)';
  if (r.costUsd === null) return `Cost recorded for ${r.costedRuns} of ${plural(r.runs, 'run')}, so no total`;
  return 'No passing run to divide the cost by';
}

/** Why a row is missing from the cost chart, as a phrase that follows a count of models. */
export function costGap(r: Row): string {
  if (r.segment === 'saved-login') return 'on a subscription login, which has no per-token price';
  if (r.segment === 'open-weight-self-hosted') return 'self-hosted, with no per-token price';
  if (r.uncostedBecause !== null) return 'on a route with no cost recorded yet';
  if (r.costUsd === null) return 'with cost recorded for only some runs';
  return 'with no passing run';
}

/**
 * A model id as the table and chart name it: the last route segment, without
 * a vendor path, so `compat:google/gemini-4-argon` reads `gemini-4-argon`.
 * The full id is the cell's or the point's title.
 */
export const shortModel = (model: string) => model.split(':').at(-1)?.split('/').at(-1) ?? model;

/**
 * Names that tell every row apart: the short name; the route where two rows
 * share it; the full id where that still collides (two API routes, or one
 * model under two vendor paths); and last the full id with its segment and
 * pinning, since rows are split by both.
 */
export function labels(rows: Row[]): string[] {
  const stages: Array<(r: Row) => string> = [
    (r) => shortModel(r.model),
    (r) => `${shortModel(r.model)} (${route(r.segment)})`,
    (r) => r.model,
    (r) => `${r.model} (${r.segment ?? 'no segment'}${r.pinning === null ? '' : `, ${r.pinning} pinning`})`,
  ];
  const last = stages.length - 1;
  const level = rows.map(() => 0);
  const nameAt = (i: number) => stages[level[i] ?? 0]?.(rows[i] as Row) ?? '';
  for (let pass = 0; pass < last; pass++) {
    const names = rows.map((_, i) => nameAt(i));
    const seen = new Map<string, number>();
    for (const n of names) seen.set(n, (seen.get(n) ?? 0) + 1);
    const clash = names.map((n, i) => (seen.get(n) ?? 0) > 1 && (level[i] ?? 0) < last);
    if (!clash.includes(true)) break;
    clash.forEach((c, i) => {
      if (c) level[i] = (level[i] ?? 0) + 1;
    });
  }
  return rows.map((_, i) => nameAt(i));
}

export type Vendor = 'anthropic' | 'google' | 'openai' | 'other';
export const VENDOR_NAME: Record<Vendor, string> = { anthropic: 'Anthropic', google: 'Google', openai: 'OpenAI', other: 'Other' };

/**
 * Who made a model, read from its id for the chart's colours only. Records
 * carry the route (`claude-code`, `openai-compat`), not the maker, and nothing
 * scored depends on this.
 */
export function vendorOf(model: string): Vendor {
  const name = shortModel(model).toLowerCase();
  if (name.startsWith('claude')) return 'anthropic';
  if (name.startsWith('gemini') || name.startsWith('gemma')) return 'google';
  if (name.startsWith('gpt') || /^o\d/.test(name)) return 'openai';
  return 'other';
}
