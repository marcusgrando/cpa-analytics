import { describe, expect, test } from 'bun:test';
import {
  PLAN_MONTH_DAYS, PLAN_WEEK_DAYS,
  resolvePlanCost, effectiveRangeDays, computeAccountPlanRow, combineAccountGroupRows, groupPlanRows, rankPlanRows, metricScore, planTokenValues, planCostsYAML, groupPlanRateLimits,
} from './plans.js';

describe('plan cost resolution', () => {
  test('prefers session edits over plugin config over built-in defaults', () => {
    const item = { authIndex: 'acc-1', provider: 'claude', plan: 'Max 20x' };
    expect(resolvePlanCost(item, {}, {})).toEqual({ monthlyCost: 200, source: 'default', key: 'claude:Max 20x' });
    expect(resolvePlanCost(item, { 'claude:Max 20x': 180 }, {})).toEqual({ monthlyCost: 180, source: 'config', key: 'claude:Max 20x' });
    expect(resolvePlanCost(item, { 'claude:Max 20x': 180, 'acc-1': 150 }, {})).toEqual({ monthlyCost: 150, source: 'config', key: 'claude:Max 20x' });
    expect(resolvePlanCost(item, { 'acc-1': 150 }, { 'claude:Max 20x': 190 })).toEqual({ monthlyCost: 190, source: 'session', key: 'claude:Max 20x' });
    expect(resolvePlanCost(item, { 'acc-1': 150 }, { 'claude:Max 20x': 190, 'acc-1': 175 })).toEqual({ monthlyCost: 175, source: 'session', key: 'claude:Max 20x' });
  });

  test('normalizes gemini-cli to gemini and marks API keys as pay-as-you-go', () => {
    expect(resolvePlanCost({ authIndex: 'g1', provider: 'gemini-cli', plan: 'Free' }, {}, {})).toEqual({
      monthlyCost: 0, source: 'default', key: 'gemini:Free',
    });
    expect(resolvePlanCost({ authIndex: 'g2', provider: 'gemini-cli', plan: 'Ultra 20x' }, {}, {})).toEqual({
      monthlyCost: 200, source: 'default', key: 'gemini:Ultra 20x',
    });
    expect(resolvePlanCost({ authIndex: 'k1', provider: 'openai', plan: '', isApiKey: true }, {}, {})).toEqual({
      monthlyCost: null, source: 'payg', key: 'openai:Unknown',
    });
  });

  test('built-in default subscription prices reflect current public tiers across providers', () => {
    const cases = [
      ['antigravity', 'Free', 0],
      ['antigravity', 'Plus', 5],
      ['antigravity', 'Pro', 20],
      ['antigravity', 'Ultra 5x', 100],
      ['antigravity', 'Ultra 20x', 200],
      ['antigravity', 'Ultra', 200],
      ['gemini', 'Plus', 5],
      ['gemini', 'Pro', 20],
      ['gemini', 'Ultra 5x', 100],
      ['gemini', 'Ultra 20x', 200],
      ['claude', 'Free', 0],
      ['claude', 'Pro', 20],
      ['claude', 'Max', 100],
      ['claude', 'Max 5x', 100],
      ['claude', 'Max 20x', 200],
      ['claude', 'Ultra', 200],
      ['claude', 'Team', 25],
      ['claude', 'Team Premium', 125],
      ['codex', 'Free', 0],
      ['codex', 'Go', 8],
      ['codex', 'Plus', 20],
      ['codex', 'Pro Lite', 100],
      ['codex', 'Pro', 200],
      ['codex', 'Pro 500', 500],
      ['codex', 'Business', 30],
      ['codex', 'Business Premium', 125],
      ['codex', 'Team', 30],
      ['devin', 'Free', 0],
      ['devin', 'Core', 20],
      ['devin', 'Pro', 20],
      ['devin', 'Max', 200],
      ['devin', 'Team', 80],
      ['devin', 'Teams', 80],
    ];
    for (const [provider, plan, want] of cases) {
      expect(resolvePlanCost({ authIndex: 'a', provider, plan }, {}, {}).monthlyCost).toBe(want);
    }
  });
});

describe('effectiveRangeDays', () => {
  test('clamps period cost to recorded history when recording began inside the range', () => {
    const day = 86400000;
    const to = 30 * day;
    const from = 0;
    expect(effectiveRangeDays(from, to, 25 * day)).toEqual({ days: 5, clamped: true });
    expect(effectiveRangeDays(from, to, 0)).toEqual({ days: 30, clamped: false });
    expect(effectiveRangeDays(from, to, to - 60000).days).toBeCloseTo(1 / 1440, 10);
    expect(effectiveRangeDays(from, to, to + 60000)).toEqual({ days: 0, clamped: true });
  });
});

describe('cost-benefit and ranking', () => {
  const weekCost200 = 200 * (PLAN_WEEK_DAYS / PLAN_MONTH_DAYS);

  test('429 totals and following accounts reflect the selected grouping, including switches within a plan', () => {
    const opts = { effectiveDays: 7 };
    const accounts = ['a','b','c'].map((id, i) => computeAccountPlanRow({
      authIndex: id, provider: 'claude', plan: i === 0 ? 'Max 5x' : 'Max 20x', name: id,
    }, opts));
    const observations = [
      { provider:'claude', auth_index:'a', window:'weekly', following_account:'b', calls:1 },
      { provider:'claude', auth_index:'b', window:'session', following_account:'c', calls:1 },
      { provider:'claude', auth_index:'c', window:'below', calls:7 },
    ];
    const plans = groupPlanRows(accounts, opts);
    const [busy] = groupPlanRateLimits(observations, plans);
    expect(busy.row.plan).toBe('Max 20x');
    expect(busy.total).toBe(8);
    expect(busy.windows).toEqual({session:1, below:7});
    expect([...busy.following].map(([row, n]) => [row.plan, n])).toEqual([['Max 20x',1]]);
    const individual = groupPlanRateLimits(observations, accounts);
    expect(individual[0].row.name).toBe('c');
    expect(individual[0].following.size).toBe(0);
    expect(groupPlanRateLimits([], plans)).toEqual([]);
  });

  test('quota point token rankings work without any API or subscription price', () => {
    const opts = { effectiveDays:7 };
    const account = computeAccountPlanRow({provider:'claude', plan:'Unknown',
      weekly_pct:4, measured_tokens:{output:200}, after_early_reset_usd:5}, opts);
    for (const row of [account, ...groupPlanRows([account],opts)]) {
      expect(metricScore(row, 'output','pct')).toBe(50);
      expect(metricScore(row, 'potential')).toBeNull();
      expect(row.afterEarlyResetUSD).toBe(5);
    }
  });

  test('recorded value per account divides the group total by all accounts including idle subscriptions', () => {
    const opts = { effectiveDays: 7 };
    const rows = [
      { plan: 'Max 20x', cost_usd: 1100 }, { plan: 'Max 20x' },
      { plan: 'Max 5x', cost_usd: 700 }, { plan: 'Unknown price', cost_usd: 900 },
    ].map(r => computeAccountPlanRow({ provider: 'claude', ...r }, opts));
    const ranked = rankPlanRows(groupPlanRows(rows, opts), 'recordedUSD');
    expect(ranked.map(r => [r.plan, metricScore(r, 'recordedUSD')])).toEqual([
      ['Unknown price', 900], ['Max 5x', 700], ['Max 20x', 550],
    ]);
    expect(metricScore(rows[1], 'recordedUSD')).toBe(0);
  });

  test('one weekly quota per account ranks independently of price, account count and early resets', () => {
    const opts = { effectiveDays: 7 };
    const account = (plan, pct, cost, extra = {}) => computeAccountPlanRow({
      provider: 'claude', plan, weekly_pct: pct, measured_cost_usd: cost, ...extra,
    }, opts);
    const groups = groupPlanRows([
      account('Max 5x', 100, 1010),
      account('Max 20x', 150, 2850, { early_resets: 1 }),
      account('Max 20x', 50, 1150),
      account('Custom', 10, 250),
      account('Pro', 0, 0),
    ], opts);
    const ranked = rankPlanRows(groups, 'cycleUSD');
    expect(ranked.map(r => [r.plan, metricScore(r, 'cycleUSD')])).toEqual([
      ['Custom', 2500], ['Max 20x', 2000], ['Max 5x', 1010], ['Pro', null],
    ]);
    expect(rankPlanRows(groups, 'potential')[0].plan).toBe('Max 5x');
  });

  test('unpriced traffic has token measurements but no recorded dollar rank', () => {
    const row = computeAccountPlanRow({provider:'claude', plan:'Pro', unpriced_tokens:100, output:100}, {effectiveDays:7});
    expect(metricScore(row, 'recordedUSD')).toBeNull();
    expect(metricScore(row, 'realized')).toBeNull();
    expect(metricScore(row, 'output')).toBeGreaterThan(0);
  });

  test('the example model comes from the account with the highest priced usage', () => {
    const opts = { effectiveDays: 7 };
    const priced = computeAccountPlanRow({ provider: 'claude', plan: 'Pro', cost_usd: 20, top_model: 'priced' }, opts);
    const missing = computeAccountPlanRow({ provider: 'claude', plan: 'Pro', unclassified: 5000, top_model: 'unknown' }, opts);
    expect(groupPlanRows([missing, priced], opts)[0].topModel).toBe('priced');
  });

  test('computes potential leverage, realized leverage and token-per-dollar breakdown', () => {
    const row = computeAccountPlanRow({
      authIndex: 'c1', name: 'claude-main', provider: 'claude', plan: 'Max 20x',
      cost_usd: 300, uncached_input: 10_000_000, cache_read: 90_000_000, cache_write: 5_000_000,
      output: 2_000_000, reasoning: 1_000_000, requests: 200, top_model: 'claude-opus-4-6', top_model_share: 0.85,
      weekly_pct: 50, measured_cost_usd: 300,
      measured_tokens: { uncached_input: 10_000_000, cache_read: 90_000_000, cache_write: 5_000_000, output: 2_000_000, reasoning: 1_000_000 },
    }, { effectiveDays: PLAN_WEEK_DAYS, configCosts: {}, sessionCosts: {} });

    expect(row.potential.fullCycleUSD).toBeCloseTo(600, 6);
    expect(row.potential.leverage).toBeCloseTo(600 / weekCost200, 6);
    expect(row.realized.leverage).toBeCloseTo(300 / weekCost200, 6);
    expect(row.quotaPoints).toBe(50);
    // Output includes reasoning: 3M at 50% => 6M per full cycle => 6M / weekCost200 per $1.
    expect(row.potential.tokensPerDollar.output).toBeCloseTo(6_000_000 / weekCost200, 2);
    expect(row.potential.tokensPerDollar.cacheRead).toBeCloseTo(180_000_000 / weekCost200, 2);
  });

  test('early resets add to realized value while potential prices a single normal cycle', () => {
    const opts = { effectiveDays: 7 };
    const item = { provider: 'codex', plan: 'Pro', weekly_pct: 120, early_resets: 1,
      quota_measured: true, cost_usd: 250, measured_cost_usd: 240 };
    const reset = computeAccountPlanRow(item, opts);
    expect(reset.quotaPoints).toBe(120);
    expect(reset.earlyResets).toBe(1);
    expect(reset.potential.fullCycleUSD).toBe(200);
    expect(reset.realized.leverage).toBeCloseTo(250 / weekCost200);

    const ordinary = computeAccountPlanRow({ ...item, weekly_pct: 50, early_resets: 0,
      cost_usd: 100, measured_cost_usd: 100 }, opts);
    const [plan] = groupPlanRows([reset, ordinary], opts);
    expect(plan.quotaPoints).toBe(170);
    expect(plan.earlyResets).toBe(1);
    expect(plan.realized.leverage).toBeCloseTo(350 / (2 * weekCost200));
    expect(plan.potential.fullCycleUSD).toBe(200);
  });

  test('a measured zero differs from a missing quota reading at both grouping levels', () => {
    for (const [measured, expected] of [[true, 0], [false, null]]) {
      const row = computeAccountPlanRow({ provider: 'codex', quota_measured: measured, weekly_pct: 0 }, { effectiveDays: 1 });
      expect(row.quotaPoints).toBe(expected);
      expect(groupPlanRows([row], { effectiveDays: 1 })[0].quotaPoints).toBe(expected);
    }
  });

  test('pools multiple accounts of the same plan weighted by measured quota movement', () => {
    const opts = { effectiveDays: PLAN_WEEK_DAYS, configCosts: {}, sessionCosts: {} };
    const a1 = computeAccountPlanRow({
      authIndex: 'a1', provider: 'codex', plan: 'Pro', cost_usd: 400,
      weekly_pct: 50, measured_cost_usd: 400, measured_tokens: { output: 4_000_000 },
    }, opts);
    const a2 = computeAccountPlanRow({
      authIndex: 'a2', provider: 'codex', plan: 'Pro', cost_usd: 40,
      weekly_pct: 10, measured_cost_usd: 40, measured_tokens: { output: 400_000 },
    }, opts);
    const [group] = groupPlanRows([a1, a2], opts);
    expect(group.accountCount).toBe(2);
    expect(group.totalMonthlyCost).toBe(400);
    expect(group.monthlyCost).toBe(200);
    // Pooled: $440 / 60% = $7.333/pct => $733.33 per full cycle for one $200/mo plan.
    expect(group.potential.fullCycleUSD).toBeCloseTo((440 / 60) * 100, 4);
    expect(group.potential.leverage).toBeCloseTo(((440 / 60) * 100) / weekCost200, 4);
    // Realized: $440 across 2 accounts ($400/mo total => 2 * weekCost200).
    expect(group.realized.leverage).toBeCloseTo(440 / (2 * weekCost200), 4);
  });

  test('keeps plans with no weekly history out of the potential ranking but includes their realized value', () => {
    const opts = { effectiveDays: PLAN_WEEK_DAYS, configCosts: {}, sessionCosts: {} };
    const codexPro = computeAccountPlanRow({
      authIndex: 'cx', provider: 'codex', plan: 'Pro', cost_usd: 300,
      weekly_pct: 40, measured_cost_usd: 300,
    }, opts); // potential $750/wk on $46/wk => ~16.3x
    const claudeMax = computeAccountPlanRow({
      authIndex: 'cl', provider: 'claude', plan: 'Max 20x', cost_usd: 250,
      weekly_pct: 50, measured_cost_usd: 250,
    }, opts); // potential $500/wk on $46/wk => ~10.9x
    const antigravityPro = computeAccountPlanRow({
      authIndex: 'ag', provider: 'antigravity', plan: 'Pro', cost_usd: 80,
      weekly_pct: 0, measured_cost_usd: 0,
    }, opts); // no quota headers, realized $80 on $4.6/wk => ~17.4x
    const geminiFree = computeAccountPlanRow({
      authIndex: 'gm', provider: 'gemini', plan: 'Free', cost_usd: 15,
    }, opts);
    const apiKey = computeAccountPlanRow({
      authIndex: 'ak', provider: 'openai', plan: '', isApiKey: true, cost_usd: 50,
    }, opts);

    const ranked = rankPlanRows([claudeMax, apiKey, geminiFree, codexPro, antigravityPro], 'potential');
    expect(ranked.map((r) => r.authIndex)).toEqual(['cx', 'cl', 'ag', 'gm', 'ak']);

    expect(metricScore(antigravityPro, 'potential')).toBeNull();
    expect(metricScore(apiKey, 'realized')).toBeNull();
    const byRealized = rankPlanRows([claudeMax, codexPro, antigravityPro], 'realized');
    expect(byRealized.map((r) => r.authIndex)).toEqual(['ag', 'cx', 'cl']);
  });

  test('token ranking and table use the same basis for missing samples and measured zeros', () => {
    const opts = { effectiveDays: 7 };
    const agy = computeAccountPlanRow({ provider: 'antigravity', plan: 'Pro', output: 1000 }, opts);
    const claude = computeAccountPlanRow({ provider: 'claude', plan: 'Pro', output: 5000,
      weekly_pct: 2, measured_cost_usd: 10, measured_tokens: { output: 0, cache_read: 600 } }, opts);
    for (const rows of [[agy, claude], groupPlanRows([agy, claude], opts)]) {
      const [a, c] = rows;
      for (const unit of ['potential', 'pct']) {
        expect(planTokenValues(a, unit)).toBeNull();
        expect(metricScore(a, 'output', unit)).toBeNull();
        expect(metricScore(c, 'output', unit)).toBe(0);
        expect(rankPlanRows(rows, 'output', unit)[0]).toBe(c);
      }
      expect(metricScore(c, 'cacheRead', 'pct')).toBe(300);
      expect(metricScore(a, 'output', 'realized')).toBeCloseTo(1000 / a.periodCost);
    }
  });

  test('Antigravity quota groups stay separate in groupPlanRows and groupPlanRateLimits', () => {
    const opts = { effectiveDays: 7 };
    const gem = computeAccountPlanRow({
      authIndex: 'ag1', provider: 'antigravity', plan: 'Pro', group: 'gemini', group_label: 'Gemini',
      cost_usd: 40, weekly_pct: 20, measured_cost_usd: 40, quota_measured: true,
    }, opts);
    const cl = computeAccountPlanRow({
      authIndex: 'ag1', provider: 'antigravity', plan: 'Pro', group: 'claude-and-gpt', group_label: 'Claude and GPT',
      cost_usd: 60, weekly_pct: 10, measured_cost_usd: 60, quota_measured: true,
    }, opts);
    const grouped = groupPlanRows([gem, cl], opts);
    expect(grouped.length).toBe(2);
    expect(grouped.map((g) => g.group)).toEqual(['gemini', 'claude-and-gpt']);
    expect(grouped.map((g) => g.planKey)).toEqual(['antigravity:Pro', 'antigravity:Pro']);
    expect(grouped[0].potential.fullCycleUSD).toBeCloseTo(200);
    expect(grouped[1].potential.fullCycleUSD).toBeCloseTo(600);

    const rl = groupPlanRateLimits([
      { provider: 'antigravity', auth_index: 'ag1', group: 'gemini', window: 'session', calls: 3 },
      { provider: 'antigravity', auth_index: 'ag1', group: 'claude-and-gpt', window: 'weekly', calls: 1 },
    ], grouped);
    expect(rl.length).toBe(2);
    expect(rl[0].row.group).toBe('gemini');
    expect(rl[0].windows).toEqual({ session: 3 });
    expect(rl[1].row.group).toBe('claude-and-gpt');
    expect(rl[1].windows).toEqual({ weekly: 1 });
  });

  test('combineAccountGroupRows merges Antigravity groups into one whole-subscription row for realized metrics', () => {
    const opts = { effectiveDays: PLAN_WEEK_DAYS, configCosts: {}, sessionCosts: {} };
    const combined = combineAccountGroupRows([
      {
        authIndex: 'ag1', name: 'ag@example.com', provider: 'antigravity', plan: 'Pro',
        group: 'gemini', group_label: 'Gemini', requests: 20, cost_usd: 40,
        uncached_input: 1000, cache_read: 9000, output: 500, top_model: 'gemini-4-neon', top_model_share: 0.75,
      },
      {
        authIndex: 'ag1', name: 'ag@example.com', provider: 'antigravity', plan: 'Pro',
        group: 'claude-and-gpt', group_label: 'Claude and GPT', requests: 10, cost_usd: 60,
        uncached_input: 2000, cache_read: 8000, output: 1000, top_model: 'claude-sonnet-4-6', top_model_share: 1.0,
      },
    ]);
    expect(combined.length).toBe(1);
    const row = computeAccountPlanRow(combined[0], opts);
    expect(row.group).toBe('');
    expect(row.requests).toBe(30);
    expect(row.realized.costUSD).toBe(100);
    expect(row.topModel).toBe('claude-sonnet-4-6');
    expect(row.topModelShare).toBeCloseTo(0.6, 6);
    expect(row.realized.leverage).toBeCloseTo(100 / (20 * (PLAN_WEEK_DAYS / PLAN_MONTH_DAYS)), 6);
  });

  test('rankPlanRows breaks ties deterministically by planKey and id', () => {
    const opts = { effectiveDays: 7 };
    const a = computeAccountPlanRow({ authIndex: 'b', provider: 'codex', plan: 'Pro', cost_usd: 100 }, opts);
    const b = computeAccountPlanRow({ authIndex: 'a', provider: 'claude', plan: 'Max 20x', cost_usd: 100 }, opts);
    expect(rankPlanRows([a, b], 'realized').map((r) => r.planKey)).toEqual(['claude:Max 20x', 'codex:Pro']);
  });

  test('formats plan_costs YAML snippet cleanly', () => {
    expect(planCostsYAML({ 'codex:Pro': 200, 'claude:Max 20x': 180 })).toBe(
      'plan_costs:\n  "claude:Max 20x": 180\n  "codex:Pro": 200',
    );
    expect(planCostsYAML({})).toBe('');
  });
});
