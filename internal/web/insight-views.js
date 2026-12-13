function signedUSD(amount) {
  if (Math.abs(amount) < 0.00005) return fmtUSD(0);
  return (amount < 0 ? '−' : '+') + fmtUSD(Math.abs(amount));
}

function renderBridge(current, previous) {
  const card = document.getElementById('change');
  card.hidden = !previous;
  if (!previous) return;
  const values = costBridge(current, previous);
  const host = document.getElementById('t-bridge');
  const total = document.getElementById('t-bridge-total');
  total.textContent = values ? signedUSD(current.cost_usd - previous.cost_usd) + ' vs previous ' + periodName() : '';
  if (!values) {
    host.textContent = 'A comparison needs successful calls and complete pricing in both periods.';
    return;
  }
  const labels = {
    volume: 'Successful calls',
    records: 'Records per call',
    mix: 'Models and reasoning',
    input: 'Input per record',
    output: 'Output per record',
    cache: 'Cache reads and writes',
    tier: 'Service tier',
  };
  const max = Math.max(0.00005, ...Object.values(values).map(Math.abs));
  host.replaceChildren(
    ...Object.entries(values).map(([key, value]) => {
      const width = (Math.abs(value) / max) * 50;
      return el(
        'div',
        { class: 'bridge-line' },
        el('span', { text: labels[key] }),
        el(
          'div',
          { class: 'bridge-track' },
          el('i', {
            style: `width:${width}%;left:${value < 0 ? 50 - width : 50}%;background:var(--${value < 0 ? 'saving' : 'accent'})`,
          }),
        ),
        el('strong', { text: signedUSD(value) }),
      );
    }),
  );
}

function renderSessions() {
  const report = data.sessions;
  const cost = (n, partial) => (partial && !n ? 'Unpriced' : fmtUSD(n) + (partial ? ' (partial)' : ''));
  const list = document.getElementById('session-list');
  const side = document.getElementById('session-detail');
  const share = report.total && report.cost_usd > 0 && !report.unpriced_tokens ? fmtPct(report.top_ten_usd / report.cost_usd) : '–';
  document
    .getElementById('session-totals')
    .replaceChildren(
      tile('Sessions', fmtInt(report.total), 'By provider and key'),
      tile(
        'Calls with a session',
        report.calls ? fmtPct(1 - report.unassigned / report.calls) : '–',
        fmtInt(report.unassigned) + ' missing an ID or key',
      ),
      tile('Top 10 share', share, 'Of total API cost'),
      tile(
        'API estimate',
        cost(report.cost_usd, report.unpriced_tokens),
        report.unpriced_tokens ? fmtCompact(report.unpriced_tokens) + ' unpriced tokens' : 'Includes unassigned calls',
      ),
    );
  document.getElementById('session-note').textContent = report.total
    ? `Top ${report.rows.length} of ${fmtInt(report.total)} by direct cost. Subsessions count separately.` +
      (report.unpriced_tokens ? ' Partial totals exclude unpriced tokens.' : '')
    : 'No calls reported both a session ID and a client key in this range.';
  list.replaceChildren();
  side.replaceChildren();
  side.hidden = !report.total;
  if (!report.total) return;
  const identity = r => JSON.stringify([r.provider, r.api_key_hash, r.id]);
  const active = report.rows.find(r => identity(r) === state.sessionFocus) || report.rows[0];
  const select = r => {
    state.sessionFocus = identity(r);
    for (const b of list.querySelectorAll('button')) {
      const selected = b.dataset.session === state.sessionFocus;
      b.setAttribute('aria-pressed', String(selected));
      b.closest('tr').classList.toggle('selected', selected);
    }
    const chart = el('div', { class: 'spark' });
    const values = r.context;
    const stride = 2 ** Math.max(0, Math.ceil(Math.log2(r.calls / 48)));
    const span = i => (stride === 1 ? 'Call ' + (i + 1) : 'Calls ' + (i * stride + 1) + '–' + Math.min(r.calls, (i + 1) * stride));
    drawTrend(chart, { values, xs: values.map((_, i) => i), fmtX: span, fmt: fmtInt }, 'Peak input');
    const fields = [
      ['First call', fmtStamp(r.start)],
      ['Elapsed', r.duration_ms < MINUTE ? fmtSeconds(r.duration_ms) : fmtDuration(r.duration_ms)],
      ['Direct cost', cost(r.cost_usd, r.unpriced_tokens)],
      ['Subsessions', fmtInt(r.children)],
      ['Subsession cost', cost(r.child_usd, r.child_unpriced)],
      ['Failed calls', fmtInt(r.failed)],
      ['Account switches', fmtInt(r.switches)],
      ['Tokens cached after switches', fmtCompact(r.rewritten_tokens)],
      ['Key hash', r.api_key_hash || 'Not reported'],
    ];
    side.replaceChildren(
      el('h3', { text: 'Session detail' }),
      el('div', { class: 'session-id' }, emailSpan(r.id)),
      ...(r.parent ? [el('p', { class: 'notice' }, 'Parent ', emailSpan(r.parent))] : []),
      el('p', { class: 'sub', text: fmtCompact(r.peak) + ' peak input tokens' }),
      chart,
      el('p', {
        class: 'notice',
        text: values.length > 1 ? stride > 1 ? 'Peak input per group of ' + stride + ' calls.' : 'Input tokens per call.' : 'One call in this range.',
      }),
      el('dl', { class: 'facts' }, ...fields.flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })])),
    );
  };
  const highest = report.rows[0].cost_usd;
  list.append(
    table(
      ['Session', 'API cost', 'Calls', 'Tokens', 'Subsessions'],
      report.rows.map(r => [
        el(
          'button',
          { type: 'button', class: 'link session-link', 'data-session': identity(r), onclick: () => select(r) },
          el('span', { class: 'key-rect', style: 'background:' + colorFor('provider', r.provider) }),
          displayProviderName(r.provider),
          el('span', { class: 'short-id', text: fmtStamp(r.start) }),
        ),
        el(
          'span',
          { class: 'session-cost' },
          cost(r.cost_usd, r.unpriced_tokens),
          highest
            ? el('i', { style: 'width:' + (100 * r.cost_usd) / highest + '%;background:' + colorFor('provider', r.provider) })
            : null,
        ),
        fmtInt(r.calls),
        fmtCompact(r.tokens),
        fmtInt(r.children),
      ]),
    ),
  );
  select(active);
}

function renderTraffic() {
  if (!data.traffic) return;
  const { rows } = data.traffic;
  const { from, to } = data.params;
  const stats = trafficRates(rows, to - from);
  const rate = n => n.toLocaleString(undefined, { maximumSignificantDigits: 3 });
  const trend = el('div', { class: 'spark' });
  const byHour = new Map(rows.map(r => [r.t, r]));
  const times = [];
  const offset = tzMs();
  for (let t = Math.floor((from + offset) / HOUR) * HOUR - offset; t < to; t += HOUR) times.push(t);
  const rates = times.map(t => (byHour.has(t) ? byHour.get(t).failed / byHour.get(t).calls : null));
  drawTrend(trend, { values: rates, xs: times, fmt: fmtPct, fmtX: fmtStamp }, 'Failed calls');
  document
    .getElementById('traffic-rates')
    .replaceChildren(
      tile('Calls / min', rate(stats.rpm), 'Includes retries'),
      tile('Tokens / min', rate(stats.tpm), 'Across the selected period'),
      tile('Failed calls', stats.failed === null ? '–' : fmtPct(stats.failed), 'Share of all attempts'),
      el('div', { class: 'tile' }, el('div', { class: 'label', text: 'Hourly failure rate' }), trend),
    );
  const field = document.querySelector('[data-heat][aria-pressed="true"]').dataset.heat;
  const cells = Array.from({ length: 168 }, () => ({ calls: 0, tokens: 0, failed: 0 }));
  for (const r of rows) {
    const cell = cells[r.day * 24 + r.hour];
    for (const key of ['calls', 'tokens', 'failed']) cell[key] += r[key];
  }
  const value = c => (field === 'failed' ? c.failed / c.calls : c[field]);
  const peak = Math.max(0, ...cells.filter(c => c.calls).map(value));
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const grid = el('div', { class: 'heat-grid', role: 'group', 'aria-label': 'Hourly traffic. Move with arrow keys.' });
  const buttons = [];
  const move = (event, index) => {
    const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -24, ArrowDown: 24 }[event.key];
    if (!delta) return;
    event.preventDefault();
    const next = buttons[index + delta];
    if (!next) return;
    buttons[index].tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  };
  const note = document.getElementById('heat-note');
  const fmt = field === 'failed' ? fmtPct : fmtInt;
  const peakIndex = cells.findIndex(c => c.calls && value(c) === peak);
  const peakDay = days[Math.floor(peakIndex / 24)];
  const peakHour = String(peakIndex % 24).padStart(2, '0');
  const unit = { calls: 'calls', tokens: 'tokens', failed: 'failed' }[field];
  const caption = peak > 0
    ? `Peak ${fmt(peak)} ${unit} on ${peakDay} ${peakHour}:00 local time`
    : !stats.rpm ? 'No calls in this period.' : field === 'failed' ? 'No failed calls.' : 'No tokens recorded.';
  note.textContent = caption;
  grid.append(el('span'));
  for (let h = 0; h < 24; h++) grid.append(el('span', { text: String(h).padStart(2, '0') }));
  for (const d of [1, 2, 3, 4, 5, 6, 0]) {
    grid.append(el('span', { text: days[d] }));
    for (let h = 0; h < 24; h++) {
      const c = cells[d * 24 + h];
      const text =
        days[d] +
        ' ' +
        String(h).padStart(2, '0') +
        ':00, ' +
        fmtInt(c.calls) +
        ' calls, ' +
        fmtInt(c.tokens) +
        ' tokens' +
        (c.calls ? ', ' + fmtPct(c.failed / c.calls) + ' failed' : '');
      const intensity = c.calls && peak ? Math.sqrt(value(c) / peak) : 0;
      const show = () => {
        note.textContent = text;
      };
      const reset = () => {
        note.textContent = caption;
      };
      const index = buttons.length;
      const button = el('button', {
        type: 'button',
        'aria-label': text,
        style: '--level:' + Math.round(intensity * 100) + '%',
        tabindex: index === 0 ? 0 : -1,
        onkeydown: e => move(e, index),
        onpointerenter: show,
        onpointerleave: reset,
        onfocus: show,
        onblur: reset,
        onclick: show,
      });
      buttons.push(button);
      grid.append(button);
    }
  }
  document.getElementById('heatmap').replaceChildren(grid);
}

function weeklyComparison({ typical, exhausted, weeks }, hasLongHistory) {
  if (!weeks) return ['–', hasLongHistory ? 'No comparable weeks' : '–'];
  const sample = weeks === 1 ? '1 week' : weeks + ' weeks';
  return [`${fmtShare(typical)} (${sample})`, `${exhausted} of ${sample}`];
}

// Narrow screens stack each account's values under the same column labels.
function paceTable(headers, rows) {
  const grid = table(headers, rows);
  for (const row of grid.tBodies[0].rows) {
    for (const cell of row.cells) cell.dataset.label = headers[cell.cellIndex];
  }
  return el('div', { class: 'table-wrap' }, grid);
}

async function loadPace() {
  const report = limitsData;
  const panel = document.getElementById('pace');
  if (!panel.open || !report || state.view !== 'limits' || report.loadingPace || report.paceLoaded) return;
  const host = document.getElementById('pace-body');
  if (report.pending) {
    host.textContent = 'Waiting for complete readings…';
    return;
  }
  report.loadingPace = true;
  host.textContent = 'Loading recent windows and comparable weeks…';
  const now = report.checkedAt;
  const range = { to: now, tz: -new Date(now).getTimezoneOffset() };
  const results = await Promise.allSettled([
    api('limit-history', { ...range, from: now - 56 * DAY }),
    api('short-history', { ...range, from: now - 7 * DAY }),
  ]);
  report.loadingPace = false;
  if (report !== limitsData || state.view !== 'limits') return;
  const auth = results.find(r => r.reason instanceof AuthError);
  if (auth) {
    showLoadError(auth.reason);
    return;
  }
  host.replaceChildren();
  report.paceLoaded = true;
  const hasLongHistory = validHistory(results[0].value);
  const weekly = hasLongHistory ? results[0].value : report.history;
  const short = results[1].value;
  const live = a =>
    report.results.find(r => r.account.auth_index === a.auth_index && providerSectionId(providerOf(r.account)) === a.provider);
  const label = a =>
    el(
      'span',
      {},
      displayProviderName(a.provider) + ' ',
      emailNode(accountName(live(a).account)),
      a.group ? ' / ' + (a.group_label || a.group) : '',
    );
  const windowFor = (a, kind) => live(a)?.windows?.find(w => w.id === kind + (a.group ? ':' + a.group : ''));
  if (weekly) {
    const rows = [];
    const recentAccounts = hasLongHistory && !report.incomplete ? report.history?.accounts : null;
    for (const a of weekly.accounts) {
      const current = windowFor(a, 'weekly');
      if (!current) continue;
      const recent = recentAccounts?.find(r => r.provider === a.provider && r.auth_index === a.auth_index && r.group === a.group);
      const readings = recent?.points.length ? [...a.points.filter(p => p.t < recent.points[0].t), ...recent.points] : a.points;
      const stats = cyclePace(withLiveReading(readings, current, now), now);
      rows.push([
        label(a),
        fmtShare(current.used),
        ...weeklyComparison(stats, hasLongHistory),
        ...stats.rates.map(rate => (rate === null ? '–' : fmtPoints(rate) + '%/h')),
      ]);
    }
    host.append(
      el('h3', { text: 'Will the weekly quota last?' }),
      rows.length
        ? paceTable(['Account', 'Used now', 'Usual by now', 'Would hit limit', 'Last 1 h', '3 h', '6 h', '24 h'], rows)
        : el('p', { class: 'notice', text: 'No matching live and historical weekly readings.' }),
      el('p', {
        class: 'notice',
        text: hasLongHistory
          ? 'We compare today’s remaining quota with usage after this point in past weeks.'
          : '56-day history unavailable. Rates use the weekly chart readings. Select Refresh to retry.',
      }),
    );
  } else host.append(el('p', { class: 'notice', text: 'Weekly pace unavailable. Select Refresh to retry.' }));
  if (!validHistory(short, 'used', 'reset')) {
    host.append(el('p', { class: 'notice', text: 'Short windows unavailable. Select Refresh to retry.' }));
    return;
  }
  const rows = [];
  for (const a of short.accounts) {
    const current = windowFor(a, 'session');
    if (!live(a)) continue;
    const points = a.points.slice();
    if (current) points.push({ t: now, reset: current.resetsAt, used: current.used });
    const windows = shortCycles(points, now);
    if (!windows.length) continue;
    const last = windows.at(-1);
    const bars = el('div', { class: 'cycle-bars' });
    for (const w of windows) {
      const text = fmtStamp(w.reset) + ', peak ' + fmtShare(w.peak);
      bars.append(
        el('span', { title: text, role: 'img', 'aria-label': text, style: 'height:' + Math.max(2, Math.min(100, w.peak)) + '%' }),
      );
    }
    rows.push([
      label(a),
      bars,
      fmtInt(windows.length),
      fmtShare(last.peak),
      fmtStamp(last.reset),
      last.projected === null ? '–' : fmtShare(last.projected),
    ]);
  }
  host.append(
    el('h3', { text: 'Short-term limits over 7 days' }),
    rows.length
      ? paceTable(['Account', 'Peak per window', 'Windows', 'Latest peak', 'Reset time', 'Estimated by reset'], rows)
      : el('p', { class: 'notice', text: 'No short windows with a reset time in the last seven days.' }),
    el('p', {
      class: 'notice',
      text: 'Each bar shows peak usage before a reset. Estimates use the first and latest readings in the current window.',
    }),
  );
}

function renderPlanSummary(summary) {
  const monthly = fmtUSD(summary.monthly) + '/month for ' + fmtInt(summary.accounts) +
    (summary.accounts === 1 ? ' account' : ' accounts');
  const comparison = summary.leverage === null ? '–' :
    (summary.unpriced ? 'At least ' : '') + fmtMult(summary.leverage);
  document.getElementById('plans-tiles').replaceChildren(
    tile('Plan fees for this period', fmtUSD(summary.fees), monthly),
    tile('Same usage at API rates', summary.apiValue === null ? 'Unpriced' : fmtUSD(summary.apiValue),
      summary.unpriced ? fmtInt(summary.unpriced) + ' unpriced tokens' : 'Estimated for this period'),
    tile('API cost ÷ plan fees', comparison, '1× means equal cost'),
    tile('Plan fee per 100 calls', summary.fee100 === null ? '–' : fmtUSD(summary.fee100),
      fmtInt(summary.calls) + ' successful calls'),
  );
}

function renderScenarios(detail, entry) {
  const { row, cap, short, spare } = entry;
  const stats = cycleStats(cap.ended, short);
  const accounts = row.accounts || [row];
  for (const account of spare) {
    detail.append(
      el(
        'p',
        { class: 'insight-note' },
        emailNode(account.name || account.authIndex),
        ' had at least 25% left near the last 3 scheduled resets. No short-term blocks recorded.',
      ),
    );
  }
  if (cap.ended.length) {
    const cycles = cap.ended.map((c, i) => {
      const account = accounts.find(m => m.authIndex === c.auth_index);
      return [
        fmtStamp(c.ended_at),
        emailNode(account?.name || c.auth_index),
        c.early ? 'Early' : 'Scheduled',
        fmtShare(c.used_pct),
        c.full_calls ? fmtInt(c.full_calls) : '–',
        stats.values[i] === null ? '–' : fmtUSD(stats.values[i]),
      ];
    });
    detail.append(
      el(
        'details',
        { class: 'inset' },
        el('summary', { text: 'Capacity by completed cycle' }),
        el('div', { class: 'table-wrap' }, table(['Cycle end', 'Account', 'Reset', 'Used', 'Calls at 100%', 'API at 100%'], cycles)),
      ),
    );
  }
  if (!row.potential || row.measuredUnpriced) {
    detail.append(
      el('p', { class: 'notice', text: 'Model scenarios need priced calls and at least one measured point of weekly quota.' }),
    );
    return;
  }
  const host = el('div', { class: 'scenario' });
  detail.append(host);
  const efficiency = planPartStatus(host, 'plan-efficiency', 'Model scenarios');
  if (!efficiency) return;
  const rows = efficiency.rows.filter(r => normProvider(r.provider) === row.provider && (r.group || '') === row.group);
  const options = el(
    'select',
    { 'aria-label': 'Extra weekly quota from one early reset' },
    ...[25, 50, 75, 100].map(n => el('option', { value: n, text: '+' + n + '% quota' })),
  );
  options.value = String(state.extraQuota);
  const result = el('div', { class: 'table-wrap' });
  const update = () => {
    state.extraQuota = Number(options.value);
    const values = rows
      .map(m => ({ m, cap: modelCapacity(m, row.potential.fullCycleUSD, state.extraQuota / 100) }))
      .filter(x => x.cap)
      .sort((a, b) => b.cap.normal - a.cap.normal);
    if (!values.length) {
      result.textContent = 'No fully priced models in this group.';
      return;
    }
    result.replaceChildren(
      table(
        ['Model', 'Reasoning', 'Calls observed', 'API cost per call', 'Normal week', 'With ' + options.value + '% extra'],
        values.map(({ m, cap }) => [
          m.model,
          m.effort,
          fmtInt(m.requests),
          fmtUSD(m.cost_usd / m.requests),
          fmtInt(cap.normal),
          fmtInt(cap.withReset),
        ]),
      ),
    );
  };
  options.addEventListener('change', update);
  host.append(
    el(
      'div',
      { class: 'analysis-head' },
      el('h3', { text: 'Estimated weekly calls by model' }),
      el('label', { class: 'inline-control' }, 'Simulated reset', options),
    ),
    el('p', {
      class: 'plan-note',
      text: 'Based on average API cost per call. Other limits may reduce capacity. This simulation never uses a reset.',
    }),
    result,
  );
  update();
}
