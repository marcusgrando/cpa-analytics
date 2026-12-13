// The bridge first reprices the previous workload at today's call count,
// then changes records per call, mix, input, output, cache and tier in order.
// New groups enter at their own rates. No price is assumed for missing data.
function costBridge(current, previous) {
  function basis(t) {
    if (!t?.mix?.length || !t.requests || t.cost_quality?.unpriced_tokens) return null;
    const records = t.mix.reduce((n, m) => n + m.records, 0);
    if (!records || records !== t.records) return null;
    const base = t.mix.reduce((sum, m) => sum + m.input + m.output, 0);
    const standard = t.cost_by_tier.reduce((sum, tier) => sum + tier.standard_cost_usd, 0);
    return { base, cache: standard - base, tier: t.cost_usd - standard };
  }
  const a = basis(previous),
    b = basis(current);
  if (!a || !b) return null;
  const key = m => JSON.stringify([m.model, m.effort]);
  const prior = new Map(previous.mix.map(m => [key(m), m]));
  let input = 0,
    output = 0;
  for (const m of current.mix) {
    const old = prior.get(key(m));
    if (!old) continue;
    input += m.input - (old.input * m.records) / old.records;
    output += m.output - (old.output * m.records) / old.records;
  }
  const calls = (a.base * current.requests) / previous.requests;
  const records = (a.base * current.records) / previous.records;
  return {
    volume: calls - a.base,
    records: records - calls,
    mix: b.base - records - input - output,
    input,
    output,
    cache: b.cache - a.cache,
    tier: b.tier - a.tier,
  };
}

function trafficRates(rows, span) {
  const total = key => rows.reduce((n, r) => n + r[key], 0);
  const minutes = span / 60000,
    calls = total('calls');
  return { rpm: calls / minutes, tpm: total('tokens') / minutes, failed: calls ? total('failed') / calls : null };
}

const PACE_HOUR = 3600000;

// Use the same point in each prior weekly cycle. A quiet account and a
// missing reading are indistinguishable, so exclude poorly observed cycles.
function cyclePace(points, now) {
  const week = 168 * PACE_HOUR;
  const stats = { rates: [null, null, null, null], typical: null, exhausted: null, weeks: 0 };
  const last = points.at(-1);
  if (!last || last.weekly_reset <= now || last.weekly_reset > now + week + PACE_HOUR || last.t > now || now - last.t > PACE_HOUR)
    return stats;
  const cycles = [];
  for (const point of points) {
    if (!(point.weekly_reset > point.t)) continue;
    let cycle = cycles.at(-1);
    if (!cycle || Math.abs(cycle.reset - point.weekly_reset) > PACE_HOUR) {
      cycle = { reset: point.weekly_reset, readings: [] };
      cycles.push(cycle);
    }
    cycle.readings.push(point);
  }
  const current = cycles.pop();
  stats.rates = [1, 3, 6, 24].map(h => {
    const t = now - h * PACE_HOUR;
    const before = current.readings.findLast(p => p.t <= t);
    if (!before || t - before.t > PACE_HOUR || before === last || last.weekly_pct < before.weekly_pct) return null;
    return (last.weekly_pct - before.weekly_pct) / ((last.t - before.t) / PACE_HOUR);
  });
  const levels = [];
  let exhausted = 0;
  for (const [i, { reset, readings }] of cycles.entries()) {
    const next = (cycles[i + 1] || current).readings[0];
    const end = readings.at(-1);
    if (next.t < reset - PACE_HOUR || end.t < reset - 24 * PACE_HOUR || readings[0].t > reset - week + 24 * PACE_HOUR) continue;
    const target = reset - (last.weekly_reset - now);
    const at = readings.findLast(p => p.t <= target);
    if (!at || target - at.t > 6 * PACE_HOUR || at === end || end.weekly_pct < at.weekly_pct) continue;
    levels.push(at.weekly_pct);
    if (last.weekly_pct + end.weekly_pct - at.weekly_pct >= 100) exhausted++;
  }
  stats.weeks = levels.length;
  if (levels.length >= 3) {
    levels.sort((a, b) => a - b);
    stats.typical = (levels[Math.floor((levels.length - 1) / 2)] + levels[Math.floor(levels.length / 2)]) / 2;
  }
  if (levels.length >= 5) stats.exhausted = exhausted;
  return stats;
}

function shortCycles(points, now) {
  const cycles = [];
  for (const p of points) {
    if (!(p.reset > p.t) || p.t > now) continue;
    let c = cycles.at(-1);
    if (!c || Math.abs(c.reset - p.reset) > PACE_HOUR) {
      c = { reset: p.reset, peak: 0, first: p, last: p };
      cycles.push(c);
    }
    c.peak = Math.max(c.peak, p.used);
    c.last = p;
  }
  return cycles.map(({ reset, peak, first, last }, i) => {
    const span = last.t - first.t;
    const live = i === cycles.length - 1 && reset > now && now - last.t <= PACE_HOUR;
    const projected =
      live && span >= PACE_HOUR && last.used >= first.used
        ? Math.min(100, last.used + ((last.used - first.used) * (reset - last.t)) / span)
        : null;
    return { reset, peak, projected };
  });
}

function modelCapacity(model, fullUSD, resetFraction) {
  if (!(fullUSD > 0) || !model.requests || !(model.cost_usd > 0) || model.unpriced_tokens) return null;
  const normal = (fullUSD * model.requests) / model.cost_usd;
  return { normal, withReset: normal * (1 + resetFraction) };
}

function cycleStats(cycles, shortHits) {
  const normal = cycles.filter(c => !c.early).slice(-3);
  return {
    spare:
      shortHits === 0 &&
      normal.length === 3 &&
      normal.every(c => c.used_pct <= 75 && c.ended_at - c.last_reading_at <= 24 * PACE_HOUR),
    values: cycles.map(c => (c.usd_per_pct > 0 && !c.unpriced_tokens ? c.usd_per_pct * 100 : null)),
  };
}

if (typeof module !== 'undefined') {
  module.exports = { costBridge, trafficRates, cyclePace, shortCycles, modelCapacity, cycleStats };
}
