// Plan value and cost-benefit math: default subscription prices, potential
// leverage from weekly quota burn, realized leverage over the selected period,
// and token-per-dollar breakdowns. No DOM and no network, so bun tests load it
// directly. web.go inlines it into the dashboard page.

const PLAN_DAY_MS = 86400000;
const PLAN_MONTH_DAYS = 365.25 / 12;
const PLAN_WEEK_DAYS = 7;
const MIN_MEASURED_WEEKLY_PCT = 1;
const LOW_SAMPLE_WEEKLY_PCT = 3;

// Public monthly list prices in USD for known subscription tiers (rounded to
// whole dollars). Users can override any plan or account in plugin config
// (plan_costs) or in the Plans tab for the current browser session.
const DEFAULT_PLAN_COSTS = {
  'claude:free': 0,
  'claude:pro': 20,
  'claude:max': 100,
  'claude:max 5x': 100,
  'claude:max 20x': 200,
  'claude:ultra': 200,
  'claude:team': 25,
  'claude:team premium': 125,
  'codex:free': 0,
  'codex:go': 8,
  'codex:plus': 20,
  'codex:pro lite': 100,
  'codex:pro': 200,
  'codex:pro 500': 500,
  'codex:business': 30,
  'codex:business premium': 125,
  'codex:team': 30,
  'antigravity:free': 0,
  'antigravity:plus': 5,
  'antigravity:pro': 20,
  'antigravity:ultra 5x': 100,
  'antigravity:ultra lite': 100,
  'antigravity:ultra 20x': 200,
  'antigravity:ultra': 200,
  'gemini:free': 0,
  'gemini:plus': 5,
  'gemini:pro': 20,
  'gemini:ultra 5x': 100,
  'gemini:ultra lite': 100,
  'gemini:ultra 20x': 200,
  'gemini:ultra': 200,
  'devin:free': 0,
  'devin:core': 20,
  'devin:pro': 20,
  'devin:max': 200,
  'devin:team': 80,
  'devin:teams': 80,
};

function normProvider(provider) {
  const p = String(provider || '').trim().toLowerCase();
  return p === 'gemini-cli' ? 'gemini' : p;
}

function planKey(provider, plan) {
  const p = normProvider(provider) || 'other';
  const name = String(plan || '').trim();
  return name ? p + ':' + name : p + ':Unknown';
}

function lookupCostMap(map, key) {
  if (!map || typeof map !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  const lower = String(key || '').toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (String(k).toLowerCase() === lower) return v;
  }
  return undefined;
}

function validMonthlyCost(v) {
  const n = Number(v);
  return v !== '' && v !== null && v !== undefined && Number.isFinite(n) && n >= 0 ? n : null;
}

// resolvePlanCost returns the monthly subscription price in USD and where it
// came from: session edit, plugin config, built-in default, pay-as-you-go API
// key, or unknown.
function resolvePlanCost(item, configCosts, sessionCosts) {
  const key = planKey(item.provider, item.plan);
  if (item.isApiKey) {
    return { monthlyCost: null, source: 'payg', key };
  }
  const checks = [
    [sessionCosts, item.authIndex, 'session'],
    [sessionCosts, key, 'session'],
    [configCosts, item.authIndex, 'config'],
    [configCosts, key, 'config'],
    [DEFAULT_PLAN_COSTS, key.toLowerCase(), 'default'],
  ];
  for (const [map, k, source] of checks) {
    if (!k) continue;
    const raw = lookupCostMap(map, k);
    const parsed = validMonthlyCost(raw);
    if (parsed !== null) return { monthlyCost: parsed, source, key };
  }
  return { monthlyCost: null, source: 'unknown', key };
}

// effectiveRangeDays scales subscription cost to the part of [from, to] that
// actually has recorded history, so selecting 30d after 3 days of recording
// does not understate realized value by 10x.
function effectiveRangeDays(from, to, dataSince) {
  const clamped = dataSince > 0 && dataSince > from;
  const start = clamped ? dataSince : from;
  const days = Math.max((to - start) / PLAN_DAY_MS, 0);
  return { days, clamped };
}

function tokenBuckets(src) {
  const t = src || {};
  const input = Number(t.uncached_input) || 0;
  const cacheRead = Number(t.cache_read) || 0;
  const cacheWrite = Number(t.cache_write) || 0;
  const output = (Number(t.output) || 0) + (Number(t.reasoning) || 0);
  const unclassified = Number(t.unclassified) || 0;
  return { input, cacheRead, cacheWrite, output, total: input + cacheRead + cacheWrite + output + unclassified };
}

function scaleTokens(t, factor) {
  if (!(factor > 0) || !Number.isFinite(factor)) return null;
  return {
    input: t.input * factor,
    cacheRead: t.cacheRead * factor,
    cacheWrite: t.cacheWrite * factor,
    output: t.output * factor,
    total: t.total * factor,
  };
}

// computeAccountPlanRow turns one account's realized totals, weekly quota burn
// and resolved monthly price into potential and realized cost-benefit figures.
function computeAccountPlanRow(item, opts) {
  const days = opts.effectiveDays;
  const { monthlyCost, source, key } = resolvePlanCost(item, opts.configCosts, opts.sessionCosts);
  const realizedTokens = tokenBuckets(item);
  const measuredTokens = tokenBuckets(item.measured_tokens);
  const costUSD = Number(item.cost_usd) || 0;
  const weeklyPct = Number(item.weekly_pct) || 0;
  const measuredCostUSD = Number(item.measured_cost_usd) || 0;

  const periodCost = monthlyCost !== null ? monthlyCost * (days / PLAN_MONTH_DAYS) : null;
  const weeklyCost = monthlyCost !== null ? monthlyCost * (PLAN_WEEK_DAYS / PLAN_MONTH_DAYS) : null;

  const realizedLeverage = source === 'payg' ? (costUSD > 0 ? 1 : null)
    : (periodCost !== null && periodCost > 0 ? costUSD / periodCost : null);
  const realizedTokensPerDollar = source === 'payg' && costUSD > 0 ? scaleTokens(realizedTokens, 1 / costUSD)
    : (periodCost !== null && periodCost > 0 ? scaleTokens(realizedTokens, 1 / periodCost) : null);

  let potential = null;
  if (weeklyPct >= MIN_MEASURED_WEEKLY_PCT && measuredCostUSD > 0) {
    const usdPerPct = measuredCostUSD / weeklyPct;
    const fullCycleUSD = usdPerPct * 100;
    const tokensPerPct = scaleTokens(measuredTokens, 1 / weeklyPct);
    const leverage = weeklyCost !== null && weeklyCost > 0 ? fullCycleUSD / weeklyCost : null;
    const tokensPerDollar = weeklyCost !== null && weeklyCost > 0 ? scaleTokens(measuredTokens, (100 / weeklyPct) / weeklyCost) : null;
    potential = {
      weeklyPct,
      usdPerPct,
      fullCycleUSD,
      leverage,
      effectiveRate: leverage > 0 ? 1 / leverage : null,
      tokensPerPct,
      tokensPerDollar,
      lowSample: weeklyPct < LOW_SAMPLE_WEEKLY_PCT,
    };
  }

  const group = String(item.group || '');
  const groupLabel = String(item.group_label || item.groupLabel || '');
  return {
    id: group ? item.authIndex + ':' + group : item.authIndex,
    authIndex: item.authIndex,
    name: item.name || item.authIndex,
    provider: normProvider(item.provider) || 'other',
    plan: item.isApiKey ? 'API key' : (item.plan || 'Unknown'),
    planKey: key,
    group,
    groupLabel,
    sharedPlan: Boolean(item.sharedPlan),
    isApiKey: Boolean(item.isApiKey),
    accountCount: 1,
    monthlyCost,
    costSource: source,
    periodCost,
    weeklyCost,
    requests: Number(item.requests) || 0,
    series: item.series || [],
    measuredRequests: item.measured_requests ?? null,
    measuredUnpriced: item.measured_unpriced_tokens || 0,
    unpricedTokens: Number(item.unpriced_tokens) || 0,
    cacheHitRate: Number(item.cache_hit_rate) || 0,
    topModel: item.top_model || '',
    topModelShare: Number(item.top_model_share) || 0,
    realized: {
      costUSD,
      leverage: realizedLeverage,
      effectiveRate: realizedLeverage > 0 ? 1 / realizedLeverage : null,
      tokens: realizedTokens,
      tokensPerDollar: realizedTokensPerDollar,
    },
    potential,
    quotaPoints: item.quota_measured || weeklyPct > 0 ? weeklyPct : null,
    earlyResets: item.early_resets || 0,
    afterEarlyResetUSD: item.after_early_reset_usd ?? null,
    measuredRaw: { costUSD: measuredCostUSD, tokens: measuredTokens },
  };
}

// combineAccountGroupRows merges multi-group rows belonging to the same account
// (such as Antigravity Gemini + Claude and GPT) into one whole-subscription
// account item so realized API value and per-dollar multiples compare fairly
// against single-quota subscriptions like Claude and Codex.
function combineAccountGroupRows(items) {
  const byAccount = new Map();
  for (const it of items) {
    const k = JSON.stringify([normProvider(it.provider), it.authIndex]);
    if (!byAccount.has(k)) byAccount.set(k, []);
    byAccount.get(k).push(it);
  }
  const out = [];
  for (const members of byAccount.values()) {
    if (members.length === 1 && !members[0].group) {
      out.push(members[0]);
      continue;
    }
    const first = members[0];
    const sum = (f) => members.reduce((s, m) => s + (Number(m[f]) || 0), 0);
    const uncached_input = sum('uncached_input');
    const cache_read = sum('cache_read');
    const cache_write = sum('cache_write');
    const output = sum('output');
    const reasoning = sum('reasoning');
    const unclassified = sum('unclassified');
    const totalInput = uncached_input + cache_read + cache_write;
    const cost_usd = sum('cost_usd');
    const totalTok = totalInput + output + reasoning + unclassified;
    const best = members.reduce((a, b) => {
      const sa = cost_usd > 0 ? (Number(a.cost_usd) || 0) : tokenBuckets(a).total;
      const sb = cost_usd > 0 ? (Number(b.cost_usd) || 0) : tokenBuckets(b).total;
      return sb > sa ? b : a;
    });
    const bestShare = best.top_model
      ? (cost_usd > 0 ? ((Number(best.cost_usd) || 0) * (Number(best.top_model_share) || 0)) / cost_usd
        : (totalTok > 0 ? (tokenBuckets(best).total * (Number(best.top_model_share) || 0)) / totalTok : 0))
      : 0;
    out.push({
      authIndex: first.authIndex,
      name: first.name,
      provider: first.provider,
      plan: first.plan,
      isApiKey: first.isApiKey,
      requests: sum('requests'),
      series: members.flatMap(m => m.series || []),
      failed: sum('failed'),
      uncached_input,
      cache_read,
      cache_write,
      output,
      reasoning,
      unclassified,
      cost_usd,
      unpriced_tokens: sum('unpriced_tokens'),
      cache_hit_rate: totalInput > 0 ? cache_read / totalInput : 0,
      top_model: best.top_model || '',
      top_model_share: bestShare,
      early_resets: sum('early_resets'),
      after_early_reset_usd: sum('after_early_reset_usd'),
      quota_measured: false,
      weekly_pct: 0,
      measured_cost_usd: 0,
      group: '',
      group_label: '',
      groupCount: members.length,
    });
  }
  return out;
}

// groupPlanRows rolls accounts of the same (provider, plan) into one row so
// multiple accounts on the same tier produce one sample-weighted plan score.
function groupPlanRows(accountRows, opts) {
  const days = opts.effectiveDays;
  const groups = new Map();
  for (const row of accountRows) {
    const gk = (row.isApiKey ? 'payg:' : 'sub:') + row.provider + ':' + row.plan.toLowerCase() + (row.group ? ':' + row.group : '');
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(row);
  }
  const out = [];
  for (const members of groups.values()) {
    const first = members[0];
    const isApiKey = first.isApiKey;
    const allKnown = !isApiKey && members.every((m) => m.monthlyCost !== null);
    const totalMonthlyCost = allKnown ? members.reduce((s, m) => s + m.monthlyCost, 0) : null;
    const avgMonthlyCost = allKnown ? totalMonthlyCost / members.length : null;
    const periodCost = totalMonthlyCost !== null ? totalMonthlyCost * (days / PLAN_MONTH_DAYS) : null;
    const avgWeeklyCost = avgMonthlyCost !== null ? avgMonthlyCost * (PLAN_WEEK_DAYS / PLAN_MONTH_DAYS) : null;

    const costUSD = members.reduce((s, m) => s + m.realized.costUSD, 0);
    const requests = members.reduce((s, m) => s + m.requests, 0);
    const unpricedTokens = members.reduce((s, m) => s + m.unpricedTokens, 0);
    const tokens = {
      input: members.reduce((s, m) => s + m.realized.tokens.input, 0),
      cacheRead: members.reduce((s, m) => s + m.realized.tokens.cacheRead, 0),
      cacheWrite: members.reduce((s, m) => s + m.realized.tokens.cacheWrite, 0),
      output: members.reduce((s, m) => s + m.realized.tokens.output, 0),
      total: members.reduce((s, m) => s + m.realized.tokens.total, 0),
    };
    const totalInput = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const cacheHitRate = totalInput > 0 ? tokens.cacheRead / totalInput : 0;

    const realizedLeverage = isApiKey ? (costUSD > 0 ? 1 : null)
      : (periodCost !== null && periodCost > 0 ? costUSD / periodCost : null);
    const realizedTokensPerDollar = isApiKey && costUSD > 0 ? scaleTokens(tokens, 1 / costUSD)
      : (periodCost !== null && periodCost > 0 ? scaleTokens(tokens, 1 / periodCost) : null);

    // Pool measured weekly spans across accounts of the same plan so a
    // low-traffic account does not skew the plan average.
    const measuredPct = members.reduce((s, m) => s + (m.quotaPoints ?? 0), 0);
    const measuredCost = members.reduce((s, m) => s + m.measuredRaw.costUSD, 0);
    const measuredTokens = {
      input: members.reduce((s, m) => s + m.measuredRaw.tokens.input, 0),
      cacheRead: members.reduce((s, m) => s + m.measuredRaw.tokens.cacheRead, 0),
      cacheWrite: members.reduce((s, m) => s + m.measuredRaw.tokens.cacheWrite, 0),
      output: members.reduce((s, m) => s + m.measuredRaw.tokens.output, 0),
      total: members.reduce((s, m) => s + m.measuredRaw.tokens.total, 0),
    };
    let potential = null;
    if (measuredPct >= MIN_MEASURED_WEEKLY_PCT && measuredCost > 0) {
      const usdPerPct = measuredCost / measuredPct;
      const fullCycleUSD = usdPerPct * 100;
      const tokensPerPct = scaleTokens(measuredTokens, 1 / measuredPct);
      const leverage = avgWeeklyCost !== null && avgWeeklyCost > 0 ? fullCycleUSD / avgWeeklyCost : null;
      const tokensPerDollar = avgWeeklyCost !== null && avgWeeklyCost > 0 ? scaleTokens(measuredTokens, (100 / measuredPct) / avgWeeklyCost) : null;
      potential = {
        weeklyPct: measuredPct,
        usdPerPct,
        fullCycleUSD,
        leverage,
        effectiveRate: leverage > 0 ? 1 / leverage : null,
        tokensPerPct,
        tokensPerDollar,
        lowSample: measuredPct < LOW_SAMPLE_WEEKLY_PCT,
      };
    }

    // Pick the top model from the busiest account in the group.
    const accountUsage = m => costUSD > 0 ? m.realized.costUSD : m.realized.tokens.total;
    const busiest = members.reduce((best, m) => accountUsage(m) > accountUsage(best) ? m : best);
    const sources = new Set(members.map((m) => m.costSource));
    const costSource = sources.size === 1 ? first.costSource : (sources.has('session') ? 'session' : sources.has('config') ? 'config' : 'mixed');

    out.push({
      id: first.group ? first.planKey + ':' + first.group : first.planKey,
      provider: first.provider,
      plan: first.plan,
      planKey: first.planKey,
      group: first.group || '',
      groupLabel: first.groupLabel || '',
      sharedPlan: members.some((m) => m.sharedPlan),
      isApiKey,
      accountCount: members.length,
      accounts: members,
      monthlyCost: avgMonthlyCost,
      totalMonthlyCost,
      costSource,
      periodCost,
      weeklyCost: avgWeeklyCost,
      requests,
      series: members.flatMap(m => m.series),
      measuredRequests: members.some(m => m.quotaPoints !== null && m.measuredRequests === null)
        ? null : members.reduce((n, m) => n + (m.measuredRequests || 0), 0),
      measuredUnpriced: members.reduce((n, m) => n + m.measuredUnpriced, 0),
      unpricedTokens,
      cacheHitRate,
      topModel: busiest.topModel,
      topModelShare: busiest.topModelShare,
      realized: {
        costUSD,
        leverage: realizedLeverage,
        effectiveRate: realizedLeverage > 0 ? 1 / realizedLeverage : null,
        tokens,
        tokensPerDollar: realizedTokensPerDollar,
      },
      potential,
      quotaPoints: members.some(m => m.quotaPoints !== null) ? measuredPct : null,
      measuredRaw: { costUSD: measuredCost, tokens: measuredTokens },
      afterEarlyResetUSD: members.some(m => m.afterEarlyResetUSD !== null)
        ? members.reduce((sum, m) => sum + (m.afterEarlyResetUSD ?? 0), 0) : null,
      earlyResets: members.reduce((sum, m) => sum + m.earlyResets, 0),
    });
  }
  return out;
}

function planTokenValues(row, unit) {
  if (unit === 'pct' || unit === 'potential') {
    if (!(row.quotaPoints >= MIN_MEASURED_WEEKLY_PCT)) return null;
    if (unit === 'pct') return scaleTokens(row.measuredRaw.tokens, 1 / row.quotaPoints);
    return scaleTokens(row.measuredRaw.tokens, 100 / (row.quotaPoints * row.weeklyCost));
  }
  return row.realized.tokensPerDollar;
}

// Whole accounts only. Weekly groups share the same subscription fee.
function planSummary(accounts) {
  const paid = accounts.filter(r => !r.isApiKey && r.monthlyCost > 0);
  const monthly = paid.reduce((sum, r) => sum + r.monthlyCost, 0);
  const fees = paid.reduce((sum, r) => sum + r.periodCost, 0);
  const calls = paid.reduce((sum, r) => sum + r.requests, 0);
  const priced = paid.reduce((sum, r) => sum + r.realized.costUSD, 0);
  const unpriced = paid.reduce((sum, r) => sum + r.unpricedTokens, 0);
  const apiValue = unpriced && !priced ? null : priced;
  return {
    monthly, fees, accounts: paid.length, calls, unpriced, apiValue,
    fee100: calls && fees ? 100 * fees / calls : null,
    leverage: fees && apiValue !== null ? apiValue / fees : null,
  };
}

function planTokenLines(row, unit, groups) {
  if (unit === 'realized' || !groups?.length) return [{ name: '', tokens: planTokenValues(row, unit) }];
  return groups.map(g => ({ name: g.groupLabel || g.group, tokens: planTokenValues(g, unit) }));
}

// A missing observation stays unranked. A measured zero is a valid score.
function metricScore(row, sortBy, unit = 'realized') {
  if (row.isApiKey) return null;
  if ((sortBy === 'recordedUSD' || sortBy === 'realized') && row.unpricedTokens > 0 && row.realized.costUSD === 0) return null;
  if (sortBy === 'cost100') return row.periodCost > 0 && row.requests > 0 ? 100 * row.periodCost / row.requests : null;
  if (sortBy === 'recordedUSD') return row.realized.costUSD / row.accountCount;
  if (sortBy === 'cycleUSD') return row.potential?.fullCycleUSD ?? null;
  if (sortBy === 'realized') return row.realized.leverage;
  if (sortBy === 'potential') return row.potential?.leverage ?? null;
  return planTokenValues(row, unit)?.[sortBy] ?? null;
}

function rankPlanRows(rows, sortBy = 'realized', unit = 'realized') {
  const bucket = r => {
    if (metricScore(r, sortBy, unit) !== null) return 0;
    if (r.isApiKey) return 3;
    if (r.monthlyCost === null) return 4;
    if (r.monthlyCost === 0) return 2;
    return 1;
  };
  return [...rows].sort((a, b) => {
    const ba = bucket(a), bb = bucket(b);
    if (ba !== bb) return ba - bb;
    if (ba === 0) {
      const diff = metricScore(b, sortBy, unit) - metricScore(a, sortBy, unit);
      if (diff) return sortBy === 'cost100' ? -diff : diff;
    }
    if (b.realized.costUSD !== a.realized.costUSD) return b.realized.costUSD - a.realized.costUSD;
    return (a.planKey || '').localeCompare(b.planKey || '') || (a.id || '').localeCompare(b.id || '');
  });
}

// A cycle's final reading can include usage outside CPA. Only matched
// intervals in the selected period determine estimated call capacity.
function planCapacity(row, cycles) {
  const accounts = new Set((row.accounts || [row]).map(m => m.authIndex));
  const ended = cycles.filter(c => normProvider(c.provider) === row.provider &&
    accounts.has(c.auth_index) && (c.group || '') === row.group);
  const used = ended.length ? ended.reduce((s, c) => s + c.used_pct, 0) / ended.length : null;
  const calls = row.quotaPoints >= MIN_MEASURED_WEEKLY_PCT && row.measuredRequests > 0
    ? row.measuredRequests * 100 / row.quotaPoints : null;
  return { calls, used, cycles: ended.length, early: ended.filter(c => c.early).length, ended };
}

// Sum the observed values before dividing by fees. The first and last
// buckets pay only for the part inside the recorded period.
function planTrend(row, range, since, size, metric) {
  if (![PLAN_DAY_MS, PLAN_DAY_MS / 24].includes(size)) return [];
  const start = Math.max(range.from, since || 0);
  const offset = (range.tz || 0) * 60000;
  const floor = t => Math.floor((t + offset) / size) * size - offset;
  const step = range.to - range.from > 14 * PLAN_DAY_MS ? 7 * size : size;
  const first = floor(start);
  const buckets = new Map();
  for (let t = first; t < range.to; t += step) {
    buckets.set(t, { t, end: Math.min(t + step, range.to), cost: 0, calls: 0, unpriced: 0 });
  }
  for (const p of row.series) {
    const b = buckets.get(first + Math.floor((p.t - first) / step) * step);
    if (!b) continue;
    b.cost += p.cost_usd;
    b.calls += p.requests;
    b.unpriced += p.unpriced_tokens || 0;
  }
  return [...buckets.values()].map(b => {
    const days = (b.end - Math.max(b.t, start)) / PLAN_DAY_MS;
    const fee = row.monthlyCost * row.accountCount * days / PLAN_MONTH_DAYS;
    let value = null;
    if (metric === 'cost100') {
      if (fee > 0 && b.calls) value = 100 * fee / b.calls;
    } else if (!b.unpriced || b.cost > 0) {
      if (metric === 'realized') value = fee > 0 ? b.cost / fee : null;
      else value = b.cost / row.accountCount;
    }
    return { ...b, value };
  });
}

function planEfforts(rows, percentile) {
  return rows.map(r => ({
    ...r,
    price: r.requests > 0 && !r.unpriced_tokens ? 100 * r.cost_usd / r.requests : null,
    latency: percentile === 'p90' ? r.p90_ms : r.median_ms,
  }));
}

// Unknown and adaptive efforts have no position on a fixed effort scale.
function planEffortPairs(rows) {
  const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const models = new Map();
  for (const r of rows) {
    if (r.price === null || !levels.includes(r.effort)) continue;
    const key = JSON.stringify([r.provider, r.model]);
    if (!models.has(key)) models.set(key, []);
    models.get(key).push(r);
  }
  const pairs = [];
  for (const efforts of models.values()) {
    efforts.sort((a, b) => levels.indexOf(a.effort) - levels.indexOf(b.effort));
    for (let i = 1; i < efforts.length; i++) {
      const from = efforts[i - 1], to = efforts[i];
      pairs.push({ from, to, priceChange: from.price > 0 ? to.price / from.price - 1 : null,
        latencyChange: to.latency - from.latency });
    }
  }
  return pairs;
}

// A following call is counted under its 429 source even when both accounts
// roll up to the same plan. It is a subset of the window counts.
function groupPlanRateLimits(observations, rows) {
  const owners = new Map();
  const fallbackOwners = new Map();
  for (const row of rows) {
    for (const account of row.accounts || [row]) {
      owners.set(JSON.stringify([account.provider, account.authIndex, account.group || '']), row);
      if (!fallbackOwners.has(JSON.stringify([account.provider, account.authIndex]))) {
        fallbackOwners.set(JSON.stringify([account.provider, account.authIndex]), row);
      }
    }
  }
  const ownerOf = (provider, authIndex, group) => owners.get(JSON.stringify([provider, authIndex, group || '']))
    || fallbackOwners.get(JSON.stringify([provider, authIndex]));
  const results = new Map();
  for (const obs of observations) {
    const provider = normProvider(obs.provider);
    const row = ownerOf(provider, obs.auth_index, obs.group);
    if (!row) continue;
    if (!results.has(row)) results.set(row, { row, total: 0, windows: {}, following: new Map() });
    const result = results.get(row);
    result.total += obs.calls;
    result.windows[obs.window] = (result.windows[obs.window] || 0) + obs.calls;
    const target = ownerOf(provider, obs.following_account, obs.group);
    if (target) result.following.set(target, (result.following.get(target) || 0) + obs.calls);
  }
  return [...results.values()].sort((a, b) => b.total - a.total);
}

function planCostsYAML(overrides) {
  const entries = Object.entries(overrides || {})
    .filter(([, v]) => validMonthlyCost(v) !== null)
    .sort((a, b) => a[0].localeCompare(b[0]));
  if (!entries.length) return '';
  return 'plan_costs:\n' + entries.map(([k, v]) => `  ${JSON.stringify(k)}: ${Number(v)}`).join('\n');
}

if (typeof module !== 'undefined') {
  module.exports = {
    PLAN_MONTH_DAYS, PLAN_WEEK_DAYS, DEFAULT_PLAN_COSTS,
    normProvider, planKey, resolvePlanCost, effectiveRangeDays,
    computeAccountPlanRow, combineAccountGroupRows, groupPlanRows, rankPlanRows, metricScore, planTokenValues, planCostsYAML, groupPlanRateLimits, planCapacity, planTrend, planEfforts, planEffortPairs, planTokenLines, planSummary,
  };
}
