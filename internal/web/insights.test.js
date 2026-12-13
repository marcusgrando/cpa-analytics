import { expect, test } from 'bun:test';
import { costBridge, cyclePace, modelCapacity, cycleStats, trafficRates, shortCycles } from './insights.js';

const hour = 3600000;
const week = 168 * hour;

test('volume, composition, input, output, cache and service tier reconcile with the period change', () => {
  const base = { model: 'a', effort: 'high', input: 4, output: 6, records: 2 };
  const prev = { requests: 2, records: 2, mix: [base], cost_usd: 9, cost_by_tier: [{ cost_usd: 9, standard_cost_usd: 8 }] };
  const curr = {
    requests: 4,
    records: 4,
    mix: [
      { ...base, input: 6, output: 5 },
      { ...base, effort: 'low', input: 2, output: 3 },
    ],
    cost_usd: 15,
    cost_by_tier: [{ cost_usd: 15, standard_cost_usd: 13 }],
  };
  const b = costBridge(curr, prev);
  expect(b).toEqual({ volume: 10, records: 0, mix: -5, input: 2, output: -1, cache: -1, tier: 1 });
  expect(Object.values(b).reduce((s, v) => s + v, 0)).toBe(6);
  expect(costBridge({ ...curr, cost_quality: { unpriced_tokens: 1 } }, prev)).toBeNull();
  expect(costBridge(curr, { ...prev, requests: 0 })).toBeNull();
});

test('risk uses only comparable completed weeks at this point in the cycle', () => {
  const now = 12 * week,
    end = now + week / 2;
  const p = (t, used, reset = end) => ({ t, weekly_pct: used, weekly_reset: reset });
  const history = [1, 2, 3, 4, 5]
    .flatMap(n => {
      const reset = end - n * week;
      return [p(reset - week + hour, 1, reset), p(reset - week / 2, 30, reset), p(reset - hour, n < 3 ? 90 : 50, reset)];
    })
    .sort((a, b) => a.t - b.t);
  const current = [p(now - 24 * hour, 26), p(now - 6 * hour, 32), p(now - 3 * hour, 35), p(now - hour, 40), p(now, 50)];
  const stats = cyclePace([...history, ...current], now);
  expect(stats.rates).toEqual([10, 5, 3, 1]);
  expect(stats.typical).toBe(30);
  expect(stats.exhausted).toBe(2);
  expect(stats.exhausted / stats.weeks).toBe(0.4);
  expect(cyclePace([...history, p(now, 10)], now).exhausted).toBe(0);
  expect(cyclePace([...history.slice(3), ...current], now)).toMatchObject({ weeks: 4, exhausted: 2 });
  expect(cyclePace(current, now)).toMatchObject({ weeks: 0, typical: null, exhausted: null });
  expect(cyclePace([...history, p(now, 20)], now).rates).toEqual([null, null, null, null]);
  expect(cyclePace([...history, p(now, 20, end - week)], now).exhausted).toBeNull();
});

test('one or two comparable weeks are enough and an incomplete week does not count', () => {
  const now = 12 * week;
  const cycle = (n, level, final) => {
    const reset = now + week / 2 - n * week;
    return [
      { t: reset - week + hour, weekly_pct: 2, weekly_reset: reset },
      { t: reset - week / 2, weekly_pct: level, weekly_reset: reset },
      { t: reset - hour, weekly_pct: final, weekly_reset: reset },
    ];
  };
  const current = { t: now, weekly_pct: 50, weekly_reset: now + week / 2 };
  const recent = cycle(1, 20, 70);
  const older = cycle(2, 35, 60);
  expect(cyclePace([...older.slice(1), ...recent, current], now))
    .toMatchObject({ weeks: 1, typical: 20, exhausted: 1 });
  expect(cyclePace([...older, ...recent, current], now))
    .toMatchObject({ weeks: 2, typical: 27.5, exhausted: 1 });
});

test('five-hour cycles keep the highest observation and never project over a reset', () => {
  const pts = [
    { t: hour, used: 10, reset: 5 * hour },
    { t: 2 * hour, used: 50, reset: 5 * hour },
    { t: 6 * hour, used: 25, reset: 10 * hour },
  ];
  expect(shortCycles(pts, 6 * hour)).toEqual([
    { reset: 5 * hour, peak: 50, projected: null },
    { reset: 10 * hour, peak: 25, projected: null },
  ]);
  expect(shortCycles(pts.slice(0, 2), 2 * hour)[0].projected).toBe(100);
});

test('a short window projects from two distinct readings even in the first half hour', () => {
  const first = { t: hour, used: 10, reset: 5 * hour };
  const latest = { ...first, t: 1.5 * hour, used: 15 };
  expect(shortCycles([first, latest], latest.t)[0].projected).toBe(50);
  expect(shortCycles([first, { ...latest, t: hour }], hour)[0].projected).toBeNull();
});

test('capacity uses comparable model prices, normal weeks and an explicit reset scenario', () => {
  const m = { requests: 10, cost_usd: 5, unpriced_tokens: 0 };
  expect(modelCapacity(m, 100, 0.5)).toEqual({ normal: 200, withReset: 300 });
  expect(modelCapacity({ ...m, unpriced_tokens: 4 }, 100, 0)).toBeNull();
  expect(modelCapacity(m, null, 0)).toBeNull();
  const cycle = { used_pct: 40, early: false, usd_per_pct: 3, ended_at: week, last_reading_at: week - hour };
  const stats = cycleStats([cycle, cycle, cycle, { ...cycle, early: true }], 0);
  expect(stats.spare).toBe(true);
  expect(cycleStats([cycle, cycle, { ...cycle, last_reading_at: week - 25 * hour }], 0).spare).toBe(false);
  expect(cycleStats([cycle, cycle, cycle], null).spare).toBe(false);
  expect(stats.values).toEqual([300, 300, 300, 300]);
  expect(cycleStats([cycle, cycle, cycle], 1).spare).toBe(false);
  expect(cycleStats([cycle, cycle, { ...cycle, early: true }], 0).spare).toBe(false);
});

test('rates use wall time including inactive minutes and distinguish missing observations', () => {
  expect(trafficRates([{ calls: 10, tokens: 200, failed: 2 }], 2 * 60000)).toEqual({ rpm: 5, tpm: 100, failed: 0.2 });
  expect(trafficRates([], hour).failed).toBeNull();
});

test('a zero reset or a gap across cycles cannot create a pace or a risk estimate', () => {
  const now = 12 * week;
  const points = [
    { t: now - hour, weekly_pct: 90, weekly_reset: now - 1 },
    { t: now, weekly_pct: 98, weekly_reset: now + week },
  ];
  expect(cyclePace(points, now).rates).toEqual([null, null, null, null]);
  expect(shortCycles([{ t: now, used: 70, reset: 0 }], now)).toEqual([]);
  expect(
    shortCycles(
      [
        { t: now - 3 * hour, used: 20, reset: now + hour },
        { t: now - 2 * hour, used: 35, reset: now + hour },
      ],
      now,
    )[0].projected,
  ).toBeNull();
});
