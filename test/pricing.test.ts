// Priced API routes (D24, STANDARD.md section 10), offline. A compat route
// runs only when pricing.json prices it, and a run's cost comes from
// copperhead's run-end figures, turn by turn.

import { describe, expect, it } from 'vitest';

import { compatEnv, costOfRun, loadPricing, priceCoversHost, priceOf, routeOf, type PriceEntry, type PriceTable } from '../scripts/lib/agent.ts';
import { REPO } from './helpers.ts';

const SOL: PriceEntry = {
  segment: 'api-frontier',
  pinning: 'strong',
  input: 4,
  output: 20,
  cacheRead: 0.4,
  cacheWrite: 5,
  longContext: { aboveTokens: 272_000, input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 },
};
const TABLE: PriceTable = { tableVersion: 't', models: { 'compat:gpt-5.6-sol': SOL, $comment: 'x' } };

describe('priced compat routes', () => {
  it('routes a compat id that pricing.json prices, with the segment and pinning the entry gives', () => {
    expect(routeOf('compat:gpt-5.6-sol', TABLE)).toEqual({ id: 'compat:gpt-5.6-sol', provider: 'openai-compat', segment: 'api-frontier', pinning: 'strong' });
  });

  it('refuses a compat id with no price, and a bare compat', () => {
    expect(routeOf('compat:gpt-9', TABLE)).toHaveProperty('unsupported');
    expect(routeOf('compat:', TABLE)).toHaveProperty('unsupported');
    expect(routeOf('compat:gpt-5.6-sol')).toHaveProperty('unsupported');
  });

  it('prices every compat route the checked-in table names', () => {
    const table = loadPricing(REPO);
    const ids = Object.keys(table.models).filter((k) => k.startsWith('compat:'));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const entry = priceOf(table, id);
      expect(entry?.input, id).toBeTypeOf('number');
      expect(entry?.output, id).toBeTypeOf('number');
      expect(routeOf(id, table)).not.toHaveProperty('unsupported');
    }
  });
});

describe('the cost of a run', () => {
  it('prices cached and written input at their own rates when copperhead reports them', () => {
    // 100k in, of which 60k cached and 10k written; 5k out.
    const end = { perTurn: [{ turn: 1, in: 100_000, out: 5_000, cached: 60_000, written: 10_000 }] };
    const cost = costOfRun(end, SOL);
    // 30k uncached x $4 + 60k x $0.40 + 10k x $5 + 5k x $20, per 1M
    expect(cost?.exact).toBe(true);
    expect(cost?.usd).toBeCloseTo(0.12 + 0.024 + 0.05 + 0.1, 6);
  });

  it('prices unreported input at the dearest rate it could have been billed at, and calls the figure an upper bound', () => {
    // copperhead 0.13.0 reports neither cached nor written tokens. Azure bills a
    // cache write above input ($5 against $4 per 1M), so an unreported token
    // is bounded by the write rate, not the input rate.
    const end = { tokensIn: 100_000, tokensOut: 5_000, perTurn: [{ turn: 1, in: 100_000, out: 5_000 }] };
    const cost = costOfRun(end, SOL);
    expect(cost).toMatchObject({ exact: false, bound: 'upper' });
    expect(cost?.usd).toBeCloseTo(0.5 + 0.1, 6);
    // A real bill at any mix of uncached and written input is never above it.
    const billed = (0.5 * 100_000 * 4 + 0.5 * 100_000 * 5 + 5_000 * 20) / 1_000_000;
    expect(billed).toBeLessThanOrEqual(cost?.usd as number);
  });

  it('is exact when cached and written tokens are both reported', () => {
    expect(costOfRun({ perTurn: [{ turn: 1, in: 1_000, out: 0, cached: 0, written: 0 }] }, SOL)).toMatchObject({ exact: true, bound: null, reason: null });
  });

  it('prices a turn past the long-context threshold at the long-context rates', () => {
    const end = { perTurn: [{ turn: 1, in: 300_000, out: 1_000, cached: 0, written: 0 }, { turn: 2, in: 100_000, out: 1_000, cached: 0, written: 0 }] };
    // turn 1: 300k x $8 + 1k x $30; turn 2: 100k x $4 + 1k x $20
    expect(costOfRun(end, SOL)?.usd).toBeCloseTo(2.4 + 0.03 + 0.4 + 0.02, 6);
  });

  it('falls back to the run totals when there is no per-turn breakdown, at the short-context rate and marked inexact', () => {
    // A million tokens over a whole run says nothing about any one turn's size.
    expect(costOfRun({ tokensIn: 1_000_000, tokensOut: 0, cachedTokensIn: 1_000_000, cacheWriteTokensIn: 0 }, SOL)).toMatchObject({ usd: 0.4, exact: false, bound: 'approximate' });
    const { longContext: _long, ...flat } = SOL;
    expect(costOfRun({ tokensIn: 1_000_000, tokensOut: 0, cachedTokensIn: 1_000_000, cacheWriteTokensIn: 0 }, flat)).toMatchObject({ usd: 0.4, exact: true });
  });

  it('has no figure for a run that wrote no run-end', () => {
    expect(costOfRun(undefined, SOL)).toBeNull();
  });

  it('prices written tokens as input where the endpoint has no cache-write rate', () => {
    const mini: PriceEntry = { segment: 'api-cheap', pinning: 'strong', input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: null };
    expect(costOfRun({ perTurn: [{ turn: 1, in: 1_000_000, out: 0, cached: 0, written: 1_000_000 }] }, mini)).toMatchObject({ usd: 0.75, exact: true });
  });
});

describe('the API a compat run speaks', () => {
  it('comes from the price entry, never from the environment the runner was started in', () => {
    const table = loadPricing(REPO);
    const astra = priceOf(table, 'compat:gpt-6-astra');
    const sol = priceOf(table, 'compat:gpt-5.6-sol');
    expect(astra?.api).toBe('responses');
    expect(sol?.api).toBeUndefined();
    const exported = { COPPERHEAD_COMPAT_API: 'responses', PATH: '/bin' };
    const base = 'https://copperhead.openai.azure.com/openai/v1';
    expect(compatEnv(exported, base, 'AZURE_OPENAI_API_KEY', sol)).toMatchObject({
      COPPERHEAD_BASE_URL: base,
      COPPERHEAD_API_KEY_ENV: 'AZURE_OPENAI_API_KEY',
      COPPERHEAD_COMPAT_API: 'chat',
      PATH: '/bin',
    });
    expect(compatEnv({}, base, 'AZURE_OPENAI_API_KEY', astra).COPPERHEAD_COMPAT_API).toBe('responses');
  });
});

describe('the endpoint a price holds for', () => {
  const azure: PriceEntry = { ...SOL, hostSuffixes: ['.openai.azure.com', '.cognitiveservices.azure.com'] };

  it('covers the Azure hosts it names and nothing else', () => {
    expect(priceCoversHost(azure, 'https://copperhead.openai.azure.com/openai/v1')).toBe(true);
    expect(priceCoversHost(azure, 'https://copperhead.cognitiveservices.azure.com/openai/v1')).toBe(true);
    expect(priceCoversHost(azure, 'https://openrouter.ai/api/v1')).toBe(false);
    expect(priceCoversHost(azure, 'https://evil-openai.azure.com.example/v1')).toBe(false);
    expect(priceCoversHost(azure, 'not a url')).toBe(false);
  });

  it('names its hosts for every Azure entry in the checked-in table', () => {
    const table = loadPricing(REPO);
    for (const [id, entry] of Object.entries(table.models)) {
      if (typeof entry === 'string' || !id.startsWith('compat:')) continue;
      expect(entry.hostSuffixes?.length, id).toBeGreaterThan(0);
    }
  });
});
