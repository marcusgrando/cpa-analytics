import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { driftSeries, driftMeasurement } from './drift.js';
import { mapLimit, validHistory, withLiveReading } from './limits.js';
import { cyclePace } from './insights.js';
import { previousPeriod, recordedThrough } from './compare.js';

const page = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const loading = page.split('/* ---------- loading ---------- */')[1].split('/* ---------- auto refresh ---------- */')[0];
const wiring = page.slice(page.indexOf('for (const section of DETAIL_SECTIONS) {'), page.indexOf('\n}\n\nwireDashboard();'));
const deferred = () => Promise.withResolvers();

function dashboard() {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      hidden: false, open: false, textContent: '', value: '', children: [], attrs: {}, listeners: {},
      replaceChildren(...children) { this.children = children; },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(k, fn) { this.listeners[k] = fn; },
      querySelector(selector) { return node(id + ' ' + selector); },
    });
    return nodes.get(id);
  };
  const calls = [], credentialCalls = [], renders = [], painted = [], classes = new Set();
  const responses = {
    health: {}, summary: { totals: {}, providers: [], data_since: 1 },
    timeseries: {}, drift: { points: [] }, requests: { total: 0, calls: [] }, 'limit-burn': {}, 'limit-leftover': {}, affinity: {},
    breakdown: { rows: [] }, errors: { total: 0, rows: [] }, pricing: {},
    options: { providers: ['codex'], models: ['gpt-5'], clients: ['codex'], accounts: ['acc1'] },
  };
  const ctx = vm.createContext({
    state: { period: '7d', provider: '', model: '', client: '', account: '', apiKey: '', view: 'usage', driftGroup: 'response_model', driftSelection: new Set(), driftMinimum: 5, by: 'model', reqSort: 'recent', reqOutcome: 'all', reqOffset: 0 },
    REQUESTS_PAGE: 50, AbortController, AbortSignal,
    data: {}, autoRefresh: { timer: 0 }, AuthError: class AuthError extends Error {},
    document: {
      body: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } },
      getElementById: node, querySelectorAll: () => [],
    },
    clearTimeout() {}, scheduleAutoRefresh() {}, pressed() {}, mapLimit, validHistory, reqRefreshSeconds: () => 3,
    rangeParams: () => ({ from: 100, to: 200, tz: -300 }),
    previousPeriod: () => ({ from: 0, to: 100 }), recordedThrough: () => true,
    el: (tag, attrs) => ({ tag, ...attrs }),
    api: async (route, params) => { calls.push({ route, params }); return responses[route]; },
    management: async () => { credentialCalls.push('credentials'); return { files: [] }; },
    renderHealth() {},
    renderTotals: () => { renders.push('totals'); painted.push(ctx.data.params?.provider); },
    renderDaily: () => renders.push('daily'), renderModelDetail() {},
    renderBurn() {}, renderLeftover() {}, renderAffinity() {}, renderQuality() {}, renderCostWarning() {},
    renderDrift: () => renders.push('drift'), renderBreakdown: () => renders.push('breakdown'),
    renderLatency() {}, renderRequests: () => renders.push('requests'),
    forgetKey: () => { ctx.data = {}; renders.push('forget-key'); }, showKeyForm: () => renders.push('key-form'),
    loadLimits: async () => renders.push('limits'),
  });
  ctx.filterParams = () => ({ ...ctx.rangeParams(), provider: ctx.state.provider, model: ctx.state.model, client: ctx.state.client, account: ctx.state.account, api_key: ctx.state.apiKey });
  vm.runInContext(loading + wiring, ctx);
  return { ctx, calls, credentialCalls, renders, painted, node, classes, responses };
}

test('opening usage does not query collapsed analyses or an incomplete previous period', async () => {
  const { ctx, calls, node } = dashboard();
  ctx.recordedThrough = () => false;
  await ctx.refresh();
  expect(calls.map((c) => c.route)).toEqual(['health', 'summary', 'timeseries', 'options', 'drift', 'breakdown', 'limit-burn']);
  for (const section of ['latency', 'affinity', 'leftover', 'quality']) {
    expect(node(section).open).toBe(false);
    expect(node(section).attrs['aria-busy']).toBe('false');
  }
});

test('each disclosure loads on first expansion and reuses its result until refresh', async () => {
  const { ctx, calls, node } = dashboard();
  await ctx.refresh();
  calls.length = 0;
  for (const section of ['affinity', 'leftover', 'quality']) {
    node(section).open = true;
    await ctx.refreshDetail(section);
    node(section).open = false;
    await ctx.refreshDetail(section);
    node(section).open = true;
    await ctx.refreshDetail(section);
  }
  expect(calls.map((c) => c.route)).toEqual(['affinity', 'limit-leftover', 'pricing']);
  calls.length = 0;
  await ctx.refresh();
  expect(calls.map((c) => c.route)).toEqual(expect.arrayContaining(['affinity', 'limit-leftover', 'pricing']));
});

test('filter navigation reuses options, credentials and account limits within the displayed range', async () => {
  const { ctx, calls, credentialCalls, node } = dashboard();
  node('leftover').open = true;
  await ctx.refresh();
  calls.length = credentialCalls.length = 0;
  ctx.rangeParams = () => ({ from: 300, to: 400, tz: -300 });
  ctx.state.model = 'gpt-5';
  await ctx.refreshFilters();
  ctx.state.client = 'codex';
  await ctx.refreshFilters();
  ctx.state.apiKey = 'abcdef123456';
  await ctx.refreshFilters();
  expect(calls.every((c) => ['summary', 'timeseries', 'drift', 'breakdown'].includes(c.route))).toBe(true);
  expect(credentialCalls).toEqual([]);
  expect(ctx.data.params.from).toBe(100);
  expect(ctx.data.params.to).toBe(200);
  calls.length = 0;
  ctx.state.provider = 'claude';
  await ctx.refreshFilters();
  expect(calls.filter((c) => c.route.startsWith('limit-')).map((c) => c.route)).toEqual(['limit-burn', 'limit-leftover']);
  expect(calls.some((c) => c.route === 'options')).toBe(false);
});

test('refresh and period changes renew metadata and limit results', async () => {
  const { ctx, calls, credentialCalls } = dashboard();
  await ctx.refresh();
  for (const changePeriod of [false, true]) {
    calls.length = credentialCalls.length = 0;
    ctx.rangeParams = () => ({ from: 300, to: 400, tz: -300 });
    if (changePeriod) { ctx.state.period = '30d'; await ctx.refreshFilters(); }
    else await ctx.refresh();
    expect(calls.map((c) => c.route)).toEqual(expect.arrayContaining(['health', 'options', 'limit-burn']));
    expect(credentialCalls.length).toBe(1);
    expect(ctx.data.params.from).toBe(300);
  }
});

test('a collapsed detail is invalidated by refresh and uses the new filters when opened', async () => {
  const { ctx, calls, node } = dashboard();
  await ctx.refresh();
  node('affinity').open = true;
  await ctx.refreshDetail('affinity');
  node('affinity').open = false;
  ctx.state.model = 'new-model';
  await ctx.refreshFilters();
  calls.length = 0;
  node('affinity').open = true;
  await ctx.refreshDetail('affinity');
  expect(calls).toEqual([{ route: 'affinity', params: ctx.data.params }]);
  expect(calls[0].params.model).toBe('new-model');
});

test('expanding during a full load waits for it and does not duplicate the detail query', async () => {
  const { ctx, calls, node } = dashboard();
  const gate = deferred(), api = ctx.api;
  ctx.api = (route, params) => route === 'timeseries' ? gate.promise : api(route, params);
  const full = ctx.refresh();
  node('affinity').open = true;
  const detail = ctx.refreshDetail('affinity');
  expect(calls.some((c) => c.route === 'affinity')).toBe(false);
  gate.resolve({});
  await Promise.all([full, detail]);
  expect(calls.filter((c) => c.route === 'affinity').length).toBe(1);
});

test('a stale expanded detail cannot paint or overlap the next full load', async () => {
  const { ctx, node, calls } = dashboard();
  await ctx.refresh();
  const gate = deferred(), api = ctx.api;
  ctx.api = (route, params) => route === 'affinity' ? gate.promise : api(route, params);
  node('affinity').open = true;
  const detail = ctx.refreshDetail('affinity');
  await new Promise(setImmediate);
  calls.length = 0;
  node('affinity').open = false;
  ctx.state.model = 'new-model';
  const full = ctx.refreshFilters();
  await new Promise(setImmediate);
  expect(calls).toEqual([]);
  gate.resolve({ stale: true });
  await Promise.all([full, detail]);
  expect(ctx.data.affinity).toBeUndefined();
  expect(ctx.data.params.model).toBe('new-model');
});

test('detail errors keep the overview usable and can retry on reopening', async () => {
  const { ctx, node, renders } = dashboard();
  await ctx.refresh();
  const api = ctx.api;
  ctx.api = async () => { throw new Error('offline'); };
  node('quality').open = true;
  await ctx.refreshDetail('quality');
  expect(node('quality .section-status').textContent).toContain('Could not load');
  expect(node('app').hidden).toBe(false);
  expect(renders).toContain('totals');
  ctx.api = api;
  await ctx.refreshDetail('quality');
  expect(node('quality .section-status').hidden).toBe(true);
  expect(node('load-error').textContent).toBe('');
});

test('credential authentication errors stop loading and discard reusable data', async () => {
  const { ctx, renders } = dashboard();
  ctx.management = async () => { throw new ctx.AuthError('key expired'); };
  await ctx.refresh();
  expect(renders).toContain('key-form');
  expect(ctx.data).toEqual({});
});

test('a failed first read after changing keys never reopens the previous dashboard', async () => {
  const { ctx, node, renders } = dashboard();
  node('app').hidden = true;
  ctx.api = async () => { throw new Error('offline'); };
  await ctx.refresh();
  expect(node('app').hidden).toBe(true);
  expect(renders).toContain('key-form');
  expect(renders).not.toContain('totals');
});

function limitsDashboard() {
  const d = dashboard();
  const { ctx } = d;
  const lib = readFileSync(new URL('./limits.js', import.meta.url), 'utf8');
  const section = page.split('/* ---------- limits ---------- */')[1].split('function renderLimits()')[0];
  const http = page.slice(page.indexOf('async function request('), page.indexOf('function rangeParams('));
  const clock = Date.parse('2026-12-12T19:42:35Z');
  ctx.Date = class extends Date {
    constructor(t = clock) { super(t); }
    static now() { return clock; }
  };
  ctx.HOUR = 3600000;
  ctx.DAY = 24 * ctx.HOUR;
  ctx.state.view = 'limits';
  ctx.managementKey = 'test';
  ctx.accounts = [{ provider: 'codex', auth_index: 'one' }];
  ctx.usage = { status_code: 200, body: JSON.stringify({ rate_limit: {
    secondary_window: { limit_window_seconds: 604800, used_percent: 5 },
  } }) };
  ctx.management = async (path) => path.endsWith('/credentials') ? { files: ctx.accounts } : ctx.usage;
  d.responses['limit-history'] = { accounts: [{ provider: 'codex', auth_index: 'one', points: [] }] };
  vm.runInContext(lib + '\n' + section + '\n' + http + '\n globalThis.limits = () => limitsData;', ctx);
  ctx.renderLimits = () => d.renders.push('limits');
  return d;
}

test('a failed history read keeps the last successful history and warns until recovery', async () => {
  const { ctx, node, responses } = limitsDashboard();
  await ctx.refresh();
  const history = responses['limit-history'];
  expect(ctx.limits().history).toBe(history);
  const api = ctx.api;
  ctx.api = async (route) => {
    if (route === 'limit-history') throw new Error('HTTP 503');
    return api(route);
  };
  await ctx.refresh(true);
  expect(ctx.limits().history).toBe(history);
  expect(node('limits-status').textContent).toMatch(/history.*(unavailable|failed)/i);
  expect(node('limits-status').textContent).toContain('503');
  ctx.api = api;
  await ctx.refresh(true);
  expect(node('limits-status').textContent).toBe('');
});

test('a failed credential refresh identifies the displayed limits as stale', async () => {
  const { ctx, node } = limitsDashboard();
  await ctx.refresh();
  const previous = ctx.limits();
  ctx.management = async () => { throw new Error('HTTP 503'); };
  await ctx.refresh(true);
  expect(ctx.limits()).toBe(previous);
  expect(node('updated').textContent).toContain('Last checked');
  expect(node('load-error').textContent).toContain('503');
});

test('malformed history cannot displace the last usable chart', async () => {
  const { ctx, responses, node } = limitsDashboard();
  await ctx.refresh();
  const previous = ctx.limits().history;
  const valid = { t: 100, weekly_pct: 4, weekly_reset: 0 };
  for (const field of Object.keys(valid)) {
    for (const value of [null, false, '0', {}, [], -1, Infinity]) {
      const points = [{ ...valid, [field]: value }];
      responses['limit-history'] = { accounts: [{ provider: 'codex', auth_index: 'one', points }] };
      await ctx.refresh(true);
      expect(ctx.limits().history).toBe(previous);
      expect(ctx.limits().incomplete).toBe(true);
      expect(node('limits-status').textContent).toContain('Invalid history');
    }
  }
});

test('unauthorized history clears the key even when credentials succeed', async () => {
  const { ctx, renders } = limitsDashboard();
  const api = ctx.api;
  ctx.api = async route => {
    if (route === 'limit-history') throw new ctx.AuthError('expired');
    return api(route);
  };
  await ctx.refresh();
  expect(renders).toContain('forget-key');
  expect(renders).not.toContain('limits');
});

test('a pending provider allows partial results and is canceled when leaving Limits', async () => {
  const { ctx, renders, node } = limitsDashboard();
  ctx.accounts.push({ provider: 'codex', auth_index: 'slow' });
  const pending = deferred();
  const management = ctx.management;
  let signal;
  ctx.fetch = (_, init) => {
    signal = init.signal;
    signal?.addEventListener('abort', () => pending.reject(signal.reason));
    return pending.promise;
  };
  ctx.management = (path, payload) => payload?.auth_index === 'slow' ? ctx.request(path, {method:'POST'}) : management(path);
  const first = ctx.refresh();
  await new Promise(setImmediate);
  expect(renders).toContain('limits');
  expect(node('updated').textContent).toContain('1 of 2');
  ctx.state.view = 'usage';
  const next = ctx.refresh();
  expect(signal?.aborted).toBe(true);
  await Promise.all([first, next]);
  expect(renders).toContain('totals');
  expect(node('load-error').textContent).toBe('');
});

test('live readings appear while weekly history is pending and recover without another provider call', async () => {
  const { ctx, node, responses, renders } = limitsDashboard();
  const gate = deferred(), api = ctx.api, management = ctx.management;
  let reads = 0;
  ctx.management = (path, body) => { if (body) reads++; return management(path, body); };
  ctx.api = route => route === 'limit-history' ? gate.promise : api(route);
  const full = ctx.refresh();
  await new Promise(setImmediate);
  expect(renders).toEqual(['limits']);
  expect(ctx.limits().results[0].windows[0].used).toBe(5);
  expect(ctx.limits().incomplete).toBe(true);
  expect(node('limits-status').textContent).toContain('Loading');
  gate.resolve(responses['limit-history']);
  await full;
  expect(renders).toEqual(['limits', 'limits']);
  expect(reads).toBe(1);
  expect(ctx.limits().incomplete).toBe(false);
  expect(node('limits-status').textContent).toBe('');
});

test('provider errors leave other accounts visible and preserve credential order', async () => {
  const { ctx, node } = limitsDashboard();
  ctx.accounts.unshift({ provider: 'codex', auth_index: 'bad' });
  const management = ctx.management;
  ctx.management = async (path, payload) => {
    if (payload?.auth_index !== 'bad') return management(path);
    await new Promise(setImmediate);
    throw new Error('Provider unavailable');
  };
  await ctx.refresh();
  expect(ctx.limits().results.map(r => r.account.auth_index)).toEqual(['bad', 'one']);
  expect(ctx.limits().results[0].error).toContain('unavailable');
  expect(ctx.limits().results[1].windows[0].used).toBe(5);
  expect(node('updated').textContent).toContain('1 of 2 accounts unavailable');
});

test('a rejected optional profile lookup never falls back to an anonymous plan', async () => {
  const { ctx, renders } = limitsDashboard();
  ctx.accounts = [{ provider: 'claude', auth_index: 'c1' }];
  const management = ctx.management;
  ctx.management = async (path, payload) => {
    if (!payload) return management(path);
    if (payload.url.endsWith('/profile')) throw new ctx.AuthError('expired');
    return { status_code: 200, body: '{"seven_day":{"utilization":1}}' };
  };
  await ctx.refresh();
  expect(renders).toEqual(['forget-key', 'key-form']);
});

test('Plans shows recorded data while a plan lookup is pending', async () => {
  const { ctx, renders, node } = limitsDashboard();
  const gate = deferred(), management = ctx.management;
  ctx.state.view = 'plans';
  ctx.periodSpec = () => ({ ms: 7 * ctx.DAY });
  ctx.renderPlans = () => renders.push('plans');
  ctx.management = (path, body) => body ? gate.promise : management(path);
  vm.runInContext(page.slice(page.indexOf('async function detectAccountPlan('), page.indexOf('const fmtMult =')), ctx);
  const full = ctx.refresh();
  await new Promise(setImmediate);
  expect(renders).toContain('plans');
  expect(node('updated').textContent).toContain('Checking');
  gate.resolve(ctx.usage);
  await full;
  expect(node('updated').textContent).toContain('Through');
});

test('timeout covers reading the response body and malformed success is an error', async () => {
  const { ctx } = limitsDashboard();
  const timeout = new AbortController();
  ctx.AbortSignal = { any: signals => AbortSignal.any(signals), timeout: () => timeout.signal };
  ctx.fetch = async (_, {signal}) => ({ ok: true, status: 200, json: async () => {
    timeout.abort(new DOMException('Timed out', 'TimeoutError'));
    signal?.throwIfAborted();
    return {};
  } });
  await expect(ctx.request('test')).rejects.toThrow(/timed out/i);
  ctx.AbortSignal = AbortSignal;
  ctx.fetch = async () => ({ok:true, status:200, json:async () => { throw new SyntaxError(); }});
  await expect(ctx.request('test')).rejects.toThrow(/JSON/i);
});

test('forgetting a key clears usage metadata, account profiles and visible health', () => {
  const { ctx, node } = dashboard();
  ctx.data = { credentials: [{ label: 'previous account' }], options: { clients: ['previous client'] } };
  ctx.limitsData = { results: ['previous limit'] };
  ctx.claudeProfiles = new Map([['previous account', {}]]);
  ctx.antigravityPlans = new Map([['previous account', {}]]);
  ctx.geminiPlans = new Map([['previous account', {}]]);
  node('health').children = ['previous error'];
  ctx.autoRefresh = { timer: 123, due: true };
  const canceled = [];
  ctx.clearTimeout = timer => canceled.push(timer);
  const app = node('app');
  app.hidden = true;
  app.cloneNode = function() { return { ...this, children: this.children.slice() }; };
  app.replaceWith = fresh => Object.assign(app, fresh);
  Object.assign(ctx, {
    tooltip: node('tooltip'), hideTooltip() {}, providerPalette() {}, clearSessionPlanCosts() {},
    wireDashboard() {}, applyEmailPrivacy() {}, restoreAutoRefresh() {}, showView() {},
  });
  vm.runInContext(page.slice(page.indexOf('const initialState ='), page.indexOf('const state = initialState()')), ctx);
  vm.runInContext(page.slice(page.indexOf('const blankApp ='), page.indexOf('function wireDashboard()')), ctx);
  ctx.state.account = 'previous account';
  ctx.state.sessionFocus = 'previous session';
  ctx.state.extraQuota = 75;
  ctx.tooltip.children = ['previous price'];
  app.hidden = false;
  app.children = ['sensitive table'];
  vm.runInContext(page.slice(page.indexOf('function forgetKey()'), page.indexOf('function showKeyForm(')), ctx);
  ctx.forgetKey();
  expect(ctx.data).toEqual({});
  expect(ctx.limitsData).toBeNull();
  expect(ctx.claudeProfiles.size).toBe(0);
  expect(ctx.antigravityPlans.size).toBe(0);
  expect(ctx.geminiPlans.size).toBe(0);
  expect(node('health').children).toEqual([]);
  expect(app.children).toEqual([]);
  expect(app.hidden).toBe(true);
  expect(ctx.state.account).toBe('');
  expect(ctx.state.sessionFocus).toBe('');
  expect(ctx.state.extraQuota).toBe(50);
  expect(ctx.tooltip.children).toEqual([]);
  expect(canceled).toContain(123);
  expect(ctx.autoRefresh.due).toBe(false);
});

test('Gemini CLI plan detection queries loadCodeAssist and falls back to Free on error', async () => {
  const limitsLib = readFileSync(new URL('./limits.js', import.meta.url), 'utf8');
  const limitsSection = page.split('/* ---------- limits ---------- */')[1].split('/* ---------- latency ---------- */')[0];
  const plansSection = page.slice(page.indexOf('async function detectAccountPlan('), page.indexOf('const PLANS_PERIODS ='));
  const calls = [];
  const ctx = vm.createContext({
    HOUR: 3600000,
    DAY: 86400000,
    AuthError: class AuthError extends Error {},
    management: async (path, body) => {
      calls.push({ path, body });
      if (body.auth_index === 'g-pro') {
        return { status_code: 200, body: JSON.stringify({ currentTier: { id: 'free-tier' }, paidTier: { id: 'g1-pro-tier' }, cloudaicompanionProject: 'proj-pro' }) };
      }
      if (body.auth_index === 'g-err') {
        return { status_code: 500, body: '{}' };
      }
      if (body.auth_index === 'g-auth') {
        throw new ctx.AuthError('unauthorized');
      }
      return { status_code: 200, body: '{}' };
    },
  });
  vm.runInContext(limitsLib + '\n' + limitsSection + '\n' + plansSection, ctx);

  expect(await ctx.detectAccountPlan({ auth_index: 'g-pro', provider: 'gemini-cli', project_id: 'p1' })).toBe('Pro');
  expect(calls.length).toBe(1);
  expect(calls[0].body.url).toBe('https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist');
  // Second call uses the cache without another upstream request.
  expect(await ctx.detectAccountPlan({ auth_index: 'g-pro', provider: 'gemini-cli', project_id: 'p1' })).toBe('Pro');
  expect(calls.length).toBe(1);
  // Empty loadCodeAssist payload resolves and caches Free.
  expect(await ctx.detectAccountPlan({ auth_index: 'g-empty', provider: 'gemini-cli' })).toBe('Free');
  expect(await ctx.detectAccountPlan({ auth_index: 'g-empty', provider: 'gemini-cli' })).toBe('Free');
  expect(calls.filter((c) => c.body.auth_index === 'g-empty').length).toBe(1);
  // Upstream failure falls back to Free without caching the failure.
  expect(await ctx.detectAccountPlan({ auth_index: 'g-err', provider: 'gemini-cli' })).toBe('Free');
  expect(await ctx.detectAccountPlan({ auth_index: 'g-err', provider: 'gemini-cli' })).toBe('Free');
  expect(calls.filter((c) => c.body.auth_index === 'g-err').length).toBe(2);
  // Management auth errors propagate instead of turning into Free.
  await expect(ctx.detectAccountPlan({ auth_index: 'g-auth', provider: 'gemini-cli' })).rejects.toThrow('unauthorized');
});

test('the previous period is queried only when recording covers its entire range', async () => {
  for (const [since, count] of [[50, 2], [150, 1], [0, 1]]) {
    const { ctx, calls, responses } = dashboard();
    ctx.rangeParams = () => ({ from: 200, to: 300, tz: 0 });
    ctx.previousPeriod = previousPeriod;
    ctx.recordedThrough = recordedThrough;
    responses.summary.data_since = since;
    await ctx.refresh();
    expect(calls.filter((c) => c.route === 'summary').length).toBe(count);
  }
});

test('toggle controls fetch their own detail and rapid expansions stay serialized', async () => {
  const { ctx, calls, node } = dashboard();
  await ctx.refresh();
  calls.length = 0;
  const gate = deferred(), api = ctx.api;
  ctx.api = (route, params) => {
    if (route === 'affinity') { calls.push({ route, params }); return gate.promise; }
    return api(route, params);
  };
  node('affinity').open = true;
  const a = node('affinity').listeners.toggle();
  const duplicate = node('affinity').listeners.toggle();
  node('quality').open = true;
  const b = node('quality').listeners.toggle();
  await new Promise(setImmediate);
  expect(calls.map((c) => c.route)).toEqual(['affinity']);
  gate.resolve({});
  await Promise.all([a, duplicate, b]);
  expect(calls.map((c) => c.route)).toEqual(['affinity', 'pricing']);
});

test('a failed primary load cannot start a detail with obsolete filters', async () => {
  const { ctx, calls, node } = dashboard();
  await ctx.refresh();
  const api = ctx.api;
  ctx.api = async () => { throw new Error('offline'); };
  ctx.state.client = 'new-client';
  await ctx.refreshFilters();
  calls.length = 0;
  ctx.api = api;
  node('affinity').open = true;
  await ctx.refreshDetail('affinity');
  expect(calls).toEqual([]);
});

test('a queued full refresh still renews metadata after a later filter change', async () => {
  const { ctx, calls } = dashboard();
  await ctx.refresh();
  const gate = deferred(), api = ctx.api;
  ctx.api = (route, params) => route === 'timeseries' ? gate.promise : api(route, params);
  const first = ctx.refreshFilters();
  await new Promise(setImmediate);
  ctx.api = api;
  const full = ctx.refresh();
  ctx.state.model = 'gpt-5';
  const last = ctx.refreshFilters();
  calls.length = 0;
  gate.resolve({});
  await Promise.all([first, full, last]);
  expect(calls.map((c) => c.route)).toContain('options');
});

test('filter changes cannot turn an active full refresh into reuse of an older snapshot', async () => {
  const { ctx, calls } = dashboard();
  await ctx.refresh();
  const gate = deferred(), api = ctx.api;
  ctx.rangeParams = () => ({ from: 300, to: 400, tz: -300 });
  ctx.api = (route, params) => route === 'timeseries' ? gate.promise : api(route, params);
  const full = ctx.refresh();
  await new Promise(setImmediate);
  ctx.api = api;
  ctx.state.model = 'gpt-5';
  const filter = ctx.refreshFilters();
  calls.length = 0;
  gate.resolve({});
  await Promise.all([full, filter]);
  expect(ctx.data.params.to).toBe(400);
  expect(calls.map((c) => c.route)).toContain('options');
});

test('chart sections are visible before measuring them on loads and filter reuse', async () => {
  const { ctx, node } = dashboard();
  const visible = [];
  ctx.renderDrift = () => visible.push(!node('drift .section-content').hidden);
  ctx.renderBurn = () => visible.push(!node('burn .section-content').hidden);
  await ctx.refresh();
  ctx.state.model = 'gpt-5';
  await ctx.refreshFilters();
  expect(visible).toEqual([true, true, true, true]);
});

test('health shows only collection or pricing failures, while unpriced tokens remain visible without pricing details', () => {
  const { ctx, node } = dashboard();
  ctx.fmtCompact = ctx.fmtInt = String;
  vm.runInContext(page.slice(page.indexOf('function renderCostWarning()'), page.indexOf('/* ---------- limits ---------- */')), ctx);
  ctx.renderHealth({ writer: { written: 10, dropped: 0 }, trace_hits: 9, trace_misses: 2, pricing: {} });
  expect(node('health').children).toEqual([]);
  ctx.renderHealth({ storage_error: 'disk full', writer: { dropped: 3, last_error: 'write failed' }, pricing: { last_error: 'offline' }, quota_poller: { last_error: 'HTTP 429' }, idle_quota: { last_error: 'claude cl-1: HTTP 429' } });
  expect(node('health').children.length).toBe(6);
  ctx.data = { summary: { totals: { cost_quality: { unpriced_tokens: 42 } } } };
  ctx.renderCostWarning();
  expect(node('cost-warning').hidden).toBe(false);
  expect(node('cost-warning').textContent).toContain('42 tokens');
  expect(node('cost-warning').textContent).toContain('exclude');
  ctx.data.summary.totals.cost_quality.unpriced_tokens = 0;
  ctx.renderCostWarning();
  expect(node('cost-warning').hidden).toBe(true);
});

test('full load uses one lightweight options query and keeps the selected value', async () => {
  const { ctx, calls, node } = dashboard();
  ctx.state.model = 'no-longer-in-range';
  const gate = deferred();
  const api = ctx.api;
  ctx.api = (route, params) => route === 'drift' ? gate.promise : api(route, params);
  const pending = ctx.refresh();
  await new Promise(setImmediate);
  expect(calls.filter((c) => c.route === 'options')).toEqual([{ route: 'options', params: { from: 100, to: 200, tz: -300 } }]);
  gate.resolve({ points: [] });
  await pending;
  expect(calls.filter((c) => c.route === 'breakdown').length).toBe(1);
  expect(calls.filter((c) => c.route === 'summary').length).toBe(2);
  expect(node('f-model').children.map((n) => n.value)).toEqual(['', 'gpt-5', 'no-longer-in-range']);
  expect(node('f-model').value).toBe('no-longer-in-range');
});

test('changing a grouping only fetches that section, using the displayed range and filters', async () => {
  const { ctx, calls, renders } = dashboard();
  ctx.state.provider = 'codex';
  await ctx.refresh();
  calls.length = renders.length = 0;
  ctx.rangeParams = () => ({ from: 300, to: 400, tz: -300 });
  ctx.state.driftGroup = 'client_version';
  await ctx.refreshGroup('drift');
  ctx.state.by = 'account';
  await ctx.refreshGroup('breakdown');
  expect(calls).toEqual([
    { route: 'drift', params: { from: 100, to: 200, tz: -300, provider: 'codex', model: '', client: '', account: '', api_key: '', group: 'client_version', bucket: 'day' } },
    { route: 'breakdown', params: { from: 100, to: 200, tz: -300, provider: 'codex', model: '', client: '', account: '', api_key: '', by: 'account' } },
  ]);
  expect(renders).toEqual(['drift', 'breakdown']);
});

test('switching breakdown to errors queries the errors route using the displayed range', async () => {
  const { ctx, calls, renders } = dashboard();
  await ctx.refresh();
  calls.length = renders.length = 0;
  ctx.state.by = 'errors';
  await ctx.refreshGroup('breakdown');
  expect(calls).toEqual([
    { route: 'errors', params: { from: 100, to: 200, tz: -300, provider: '', model: '', client: '', account: '', api_key: '' } },
  ]);
  expect(renders).toEqual(['breakdown']);
});

test('the drift grouping control uses the partial load', async () => {
  const { ctx, node, calls } = dashboard();
  await ctx.refresh();
  calls.length = 0;
  node('drift-group').listeners.change({ target: { value: 'client_version' } });
  await Promise.resolve();
  expect(calls.map((c) => c.route)).toEqual(['drift']);
});

test('simultaneous changes to different sections both render', async () => {
  const { ctx, renders } = dashboard();
  await ctx.refresh();
  renders.length = 0;
  const drift = deferred(), breakdown = deferred();
  ctx.api = (route) => route === 'drift' ? drift.promise : breakdown.promise;
  const a = ctx.refreshGroup('drift'), b = ctx.refreshGroup('breakdown');
  breakdown.resolve({ by: 'account', rows: [] });
  await b;
  drift.resolve({ group: 'client_version', points: [] });
  await a;
  expect(renders).toEqual(['breakdown', 'drift']);
});

test('an older group response cannot overwrite the latest group', async () => {
  const { ctx, renders } = dashboard();
  await ctx.refresh();
  renders.length = 0;
  const old = deferred(), latest = deferred();
  ctx.api = (_route, p) => p.group === 'client_version' ? old.promise : latest.promise;
  ctx.state.driftGroup = 'client_version';
  const a = ctx.refreshGroup('drift');
  ctx.state.driftGroup = 'reasoning_effort';
  const b = ctx.refreshGroup('drift');
  latest.resolve({ group: 'reasoning_effort', points: [] });
  await b;
  old.resolve({ group: 'client_version', points: [] });
  await a;
  expect(ctx.data.drift.group).toBe('reasoning_effort');
  expect(renders).toEqual(['drift']);
});

test('a full refresh supersedes partial data and authentication errors', async () => {
  const { ctx, renders, node } = dashboard();
  await ctx.refresh();
  const old = deferred(), api = ctx.api;
  ctx.api = () => old.promise;
  const pending = ctx.refreshGroup('drift');
  ctx.api = api;
  ctx.state.provider = 'claude';
  await ctx.refresh();
  renders.length = 0;
  old.reject(new ctx.AuthError('expired old request'));
  await pending;
  expect(renders).toEqual([]);
  expect(node('load-error').textContent).toBe('');
});

test('rapid filter changes finish the active batch and only run the latest pending selection', async () => {
  const { ctx, calls, painted, classes } = dashboard();
  const first = deferred(), api = ctx.api;
  let blocked = false;
  ctx.api = (route, params) => {
    if (route === 'drift' && !blocked) { blocked = true; return first.promise; }
    return api(route, params);
  };
  const a = ctx.refresh();
  ctx.state.provider = 'codex';
  const b = ctx.refresh();
  ctx.state.provider = 'claude';
  const c = ctx.refresh();
  expect(calls.filter((c) => c.route === 'timeseries').length).toBe(1);
  first.resolve({ points: [] });
  await Promise.all([a, b, c]);
  expect(calls.filter((c) => c.route === 'timeseries').map((c) => c.params.provider)).toEqual(['', 'claude']);
  expect([...new Set(painted)]).toEqual(['claude']);
  expect(classes.size).toBe(0);
});

test('a late credentials response cannot paint an obsolete full load', async () => {
  const { ctx, painted } = dashboard();
  const credentials = deferred();
  ctx.management = () => credentials.promise;
  const first = ctx.refresh();
  await new Promise(setImmediate);
  painted.length = 0;
  ctx.state.provider = 'claude';
  const second = ctx.refresh();
  credentials.resolve({ files: [] });
  await Promise.all([first, second]);
  expect([...new Set(painted)]).toEqual(['claude']);
});

test('a failed filter change cannot reuse the previous selection for a partial load', async () => {
  const { ctx, calls } = dashboard();
  await ctx.refresh();
  const api = ctx.api;
  ctx.api = async () => { throw new Error('offline'); };
  ctx.state.provider = 'claude';
  await ctx.refresh();
  ctx.api = api;
  calls.length = 0;
  await ctx.refreshGroup('breakdown');
  expect(calls.find((c) => c.route === 'timeseries')?.params.provider).toBe('claude');
});

test('a failing batch still settles before the next selection starts', async () => {
  const { ctx, calls } = dashboard();
  const gate = deferred(), api = ctx.api;
  ctx.api = (route, params) => {
    if (route === 'summary') return Promise.reject(new Error('storage unavailable'));
    if (route === 'timeseries') { calls.push({ route, params }); return gate.promise; }
    return api(route, params);
  };
  const first = ctx.refresh();
  await Promise.resolve();
  ctx.state.provider = 'claude';
  ctx.api = api;
  const second = ctx.refresh();
  await Promise.resolve();
  expect(calls.filter((c) => c.route === 'timeseries').length).toBe(1);
  gate.resolve({ points: [] });
  await Promise.all([first, second]);
  expect(calls.filter((c) => c.route === 'timeseries').length).toBe(2);
});

test('current partial failures stay visible and clear the busy state', async () => {
  const { ctx, node } = dashboard();
  await ctx.refresh();
  ctx.api = async () => { throw new Error('storage unavailable'); };
  await ctx.refreshGroup('breakdown');
  expect(node('load-error').textContent).toContain('storage unavailable');
  expect(node('breakdown').attrs['aria-busy']).toBe('false');
});

test('summary and daily usage render before slow details or credentials finish', async () => {
  const { ctx, renders, node, classes } = dashboard();
  const details = deferred(), credentials = deferred(), api = ctx.api;
  ctx.api = (route, params) => ['summary', 'timeseries', 'health'].includes(route) ? api(route, params) : details.promise;
  ctx.management = () => credentials.promise;
  node('app').hidden = true;
  const pending = ctx.refresh();
  await new Promise(setImmediate);
  expect(node('app').hidden).toBe(false);
  expect(renders).toContain('totals');
  expect(renders).toContain('daily');
  expect(renders).not.toContain('drift');
  expect(classes.has('loading')).toBe(false);
  expect(node('drift').attrs['aria-busy']).toBe('true');
  expect(node('drift .section-content').hidden).toBe(true);
  details.resolve({ providers: [], models: [], clients: [] });
  credentials.resolve({ files: [] });
  await pending;
});

test('only two data queries run at once and details do not compete with the first paint', async () => {
  const { ctx, calls } = dashboard();
  const primary = deferred(), api = ctx.api;
  let active = 0, peak = 0;
  ctx.api = async (route, params) => {
    if (route === 'health') return api(route, params);
    active++;
    peak = Math.max(peak, active);
    try {
      if (route === 'summary' || route === 'timeseries') await primary.promise;
      else await new Promise(setImmediate);
      return await api(route, params);
    } finally { active--; }
  };
  const pending = ctx.refresh();
  await new Promise(setImmediate);
  expect(active).toBe(2);
  expect(calls.map((c) => c.route)).toEqual(['health']);
  primary.resolve();
  await pending;
  expect(peak).toBe(2);
});

test('one failed detail keeps the primary data and other details visible', async () => {
  const { ctx, renders, node } = dashboard();
  const api = ctx.api;
  ctx.api = (route, params) => route === 'drift' ? Promise.reject(new Error('storage unavailable')) : api(route, params);
  await ctx.refresh();
  expect(renders).toContain('totals');
  expect(renders).toContain('breakdown');
  expect(node('load-error').textContent).toContain('storage unavailable');
  expect(node('drift').attrs['aria-busy']).toBe('false');
  expect(node('drift .section-status').textContent).toContain('Could not load');
  expect(node('drift .section-content').hidden).toBe(true);
  expect(node('breakdown .section-content').hidden).toBe(false);
});

test('superseded first paint never starts its queued detail queries', async () => {
  const { ctx, calls, painted } = dashboard();
  const primary = deferred(), api = ctx.api;
  ctx.api = (route, params) => route === 'timeseries' && params.provider === '' ? primary.promise : api(route, params);
  const first = ctx.refresh();
  ctx.state.provider = 'claude';
  const last = ctx.refresh();
  primary.resolve({});
  await Promise.all([first, last]);
  expect(calls.filter((c) => c.route === 'drift').map((c) => c.params.provider)).toEqual(['claude']);
  expect([...new Set(painted)]).toEqual(['claude']);
});

test('authentication failure in a detail stops queued work and requests a key', async () => {
  const { ctx, calls, renders } = dashboard();
  const api = ctx.api;
  ctx.api = (route, params) => route === 'drift' ? Promise.reject(new ctx.AuthError('key expired')) : api(route, params);
  await ctx.refresh();
  expect(renders).toContain('forget-key');
  expect(renders).toContain('key-form');
  expect(calls.some((c) => c.route === 'limit-burn')).toBe(false);
});

test('short periods pick minute and hour buckets for timeseries and drift', async () => {
  const { ctx, calls } = dashboard();
  for (const [period, bucket] of [['15m', 'minute'], ['1h', 'minute'], ['6h', 'hour'], ['24h', 'hour'], ['7d', 'day']]) {
    calls.length = 0;
    ctx.state.period = period;
    await ctx.refresh();
    expect(calls.find((c) => c.route === 'timeseries')?.params.bucket).toBe(bucket);
    expect(calls.find((c) => c.route === 'drift')?.params.bucket).toBe(bucket);
  }
});

test('chart controls and resize are safe before their detail data arrives', () => {
  const ctx = vm.createContext({ data: {} });
  const drift = page.slice(page.indexOf('function renderDrift()'), page.indexOf('function burnAccountName('));
  const burn = page.slice(page.indexOf('function renderBurn()'), page.indexOf('function renderLeftover()'));
  const views = page.slice(page.indexOf('/* ---------- latency ---------- */'), page.indexOf('/* ---------- loading ---------- */'));
  vm.runInContext(drift + burn + views, ctx);
  expect(() => ctx.renderDrift()).not.toThrow();
  expect(() => ctx.renderBurn()).not.toThrow();
  expect(() => ctx.renderLatency()).not.toThrow();
  expect(() => ctx.renderRequests()).not.toThrow();
});

test('drift chart keeps model and harness markers separated and omits unplotted marker clutter', () => {
  const nodes = new Map();
  const makeNode = (id, tag = 'div', attrs = {}) => {
    const n = {
      id, tag, attrs: { ...attrs }, hidden: false, textContent: '', clientWidth: 800,
      children: [], classList: { add() {}, remove() {} },
      append(...kids) { this.children.push(...kids.filter(Boolean)); },
      replaceChildren(...kids) { this.children = kids.filter(Boolean); },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      getComputedTextLength() { return (this.textContent || String(this.attrs.text || '')).length * 6; },
      addEventListener() {},
      remove() { this.removed = true; },
    };
    if (attrs.text !== undefined) n.textContent = String(attrs.text);
    return n;
  };
  const getNode = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  const day1 = Date.UTC(2026, 10, 18), day2 = Date.UTC(2026, 10, 19);
  let capturedTooltipRows = [];
  const ctx = vm.createContext({
    MINUTE: 60000, HOUR: 3600000, DAY: 86400000,
    BUCKET_MS: { minute: 60000, hour: 3600000, day: 86400000 },
    driftSeries, driftMeasurement, END_LABELS: 4,
    state: { driftGroup: 'response_model', driftSelection: new Set(), driftMinimum: 5, driftMetric: 'input', driftStat: 'median' },
    data: { params: { from: day1, to: day2, tz: 0 }, drift: null },
    document: {
      getElementById: getNode,
      querySelector: () => ({ textContent: 'Input incl. cache' }),
    },
    el: (tag, attrs = {}, ...kids) => { const n = makeNode('', tag, attrs); n.append(...kids); return n; },
    svgEl: (tag, attrs = {}) => makeNode('', tag, attrs),
    buckets: () => [day1, day2],
    frame: (container) => {
      const svg = makeNode('svg', 'svg');
      container.replaceChildren(svg);
      return { svg, x: (i) => 60 + i * 200, y: () => 100, band: 100, m: { top: 20, right: 20 }, width: 800, plotH: 200 };
    },
    labelSpacer: () => () => true,
    endLabels: (ends) => ends.map((e) => e.key),
    hitColumns: (_g, xs, onShow) => { capturedTooltipRows = xs.map((_, i) => onShow(i).rows); },
    legend: () => {},
    table: () => makeNode('', 'table'),
    colorFor: () => 'var(--s1)',
    markerImpact: () => null,
    fmtDay: (t) => new Date(t).toISOString().slice(0, 10),
    fmtHour: () => '00:00',
    fmtCompact: String, fmtInt: String, fmtPct: String, fmtUSD: String, fmtSeconds: String,
  });
  const driftCode = page.slice(page.indexOf('const MARKER_KINDS'), page.indexOf('function burnAccountName('));
  vm.runInContext(driftCode, ctx);

  const pt = (t, key, reqs) => ({
    t, key, requests: reqs, cache_hit_rate: 0.9,
    median: { input: 1000, uncached_input: 100, cache_read: 900, cache_write: 0, output: 100, reasoning: 0, output_total: 100, cost_usd: 0.1, latency_ms: 500, ttft_ms: 100, tokens_per_sec: 50 },
    p90: { input: 2000, uncached_input: 200, cache_read: 1800, cache_write: 0, output: 200, reasoning: 0, output_total: 200, cost_usd: 0.2, latency_ms: 900, ttft_ms: 200, tokens_per_sec: 40 },
  });
  // First appearances stay in details. Drawing them on the model line is redundant.
  ctx.data.drift = {
    group: 'response_model', bucket: 'day',
    points: [pt(day1, 'model-a', 100), pt(day2, 'model-a', 100), pt(day2, 'model-b', 50), pt(day2, 'model-tiny', 1)],
    markers: [
      { t: day2, kind: 'client_version', value: 'claude-code/2.1.329' },
      { t: day2, kind: 'response_model', value: 'model-b' },
      { t: day2, kind: 'response_model', value: 'model-tiny' },
    ],
  };
  ctx.renderDrift();
  const modelMarkerLabels = getNode('drift-chart').children[0].children
    .filter((c) => c.attrs.class === 'marker-label' && !c.removed)
    .map((c) => c.textContent);
  expect(modelMarkerLabels).toEqual([]);
  expect(capturedTooltipRows[1].filter((r) => r.value === 'new').map((r) => r.label)).toEqual([]);
  expect(getNode('drift-changes-summary').textContent).toBe('Changes (2)');
  expect(capturedTooltipRows[1].map(r => r.label)).toEqual(['model-a (100 calls)', 'model-b (50 calls)']);
  ctx.state.driftMinimum = 1;
  ctx.state.driftScale = 'change';
  ctx.state.driftSelection.add('model-tiny');
  ctx.renderDrift();
  expect(capturedTooltipRows[1].map(r => r.label)).toEqual(['model-tiny (1 call)']);
  expect(capturedTooltipRows[1][0].value).toContain('(0%)');
  ctx.state.driftSelection.clear();
  ctx.state.driftMinimum = 5;

  // Client (harness) view: shows continuous harness lines and marks upgrades of plotted harnesses only.
  ctx.state.driftGroup = 'client';
  ctx.data.drift = {
    group: 'client', bucket: 'day',
    points: [pt(day1, 'claude-code', 100), pt(day2, 'claude-code', 100), pt(day1, 'codex', 50), pt(day2, 'codex', 50), pt(day2, 'tiny-sdk', 1)],
    markers: [
      { t: day2, kind: 'client_version', value: 'claude-code/2.1.329' },
      { t: day2, kind: 'client_version', value: 'tiny-sdk/1.0.0' },
      { t: day2, kind: 'response_model', value: 'model-b' },
    ],
  };
  ctx.renderDrift();
  const clientMarkerLabels = getNode('drift-chart').children[0].children
    .filter((c) => c.attrs.class === 'marker-label' && !c.removed)
    .map((c) => c.textContent);
  expect(clientMarkerLabels).toEqual(['claude-code/2.1.329']);
  expect(capturedTooltipRows[1].filter((r) => r.value === 'new').map((r) => r.label)).toEqual(['claude-code/2.1.329']);
});

test('requests tab loads calls and quiet live ticks fetch only requests without flashing loading', async () => {
  const { ctx, calls, credentialCalls, renders, node } = dashboard();
  ctx.state.view = 'requests';
  await ctx.refresh();
  expect(calls.map((c) => c.route)).toEqual(['health', 'requests', 'options']);
  expect(credentialCalls.length).toBe(1);
  expect(renders).toContain('requests');
  expect(node('requests .section-content').hidden).toBe(false);

  calls.length = credentialCalls.length = renders.length = 0;
  ctx.rangeParams = () => ({ from: 200, to: 300, tz: -300 });
  await ctx.refresh(true);
  expect(calls).toEqual([{
    route: 'requests',
    params: { from: 200, to: 300, tz: -300, provider: '', model: '', client: '', account: '', api_key: '', sort: 'recent', outcome: 'all', offset: 0, limit: 50 },
  }]);
  expect(credentialCalls.length).toBe(0);
  expect(renders).toEqual(['requests']);
  expect(node('requests .section-content').hidden).toBe(false);
});

test('interactive refresh queued behind a quiet tick clears quiet mode', async () => {
  const { ctx, node, calls } = dashboard();
  await ctx.refresh();
  const gate = deferred(), api = ctx.api;
  let blocked = false;
  ctx.api = (route, params) => {
    if (route === 'drift' && !blocked) { blocked = true; return gate.promise; }
    return api(route, params);
  };
  const quietTick = ctx.refresh(true);
  await new Promise(setImmediate);
  ctx.state.provider = 'claude';
  const interactive = ctx.refresh(false, false);
  gate.resolve({ points: [] });
  await Promise.all([quietTick, interactive]);
  expect(calls.filter((c) => c.route === 'summary').at(-1)?.params.provider).toBe('claude');
  expect(node('drift .section-content').hidden).toBe(false);
});

test('quiet refresh on usage refreshes open leftover and credentials', async () => {
  const { ctx, calls, credentialCalls, node } = dashboard();
  node('leftover').open = true;
  await ctx.refresh();
  calls.length = credentialCalls.length = 0;
  ctx.rangeParams = () => ({ from: 200, to: 300, tz: -300 });
  await ctx.refresh(true);
  expect(calls.map((c) => c.route)).toContain('limit-leftover');
  expect(credentialCalls.length).toBe(1);
});

test('quiet refresh on usage keeps existing charts visible without flashing Loading', async () => {
  const { ctx, node } = dashboard();
  await ctx.refresh();
  const gate = deferred(), api = ctx.api;
  ctx.api = (route, params) => route === 'drift' ? gate.promise : api(route, params);
  const pending = ctx.refresh(true);
  await new Promise(setImmediate);
  expect(node('drift .section-content').hidden).toBe(false);
  expect(node('burn .section-content').hidden).toBe(false);
  gate.resolve({ points: [] });
  await pending;
});

test('daily peak follows the chosen unit, including an empty range after a populated one', () => {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { textContent: '', children: [], replaceChildren(...children) { this.children = children; } });
    return nodes.get(id);
  };
  const points = [
    {t: 1, key: 'a', cost_usd: 6, tokens: 100}, {t: 1, key: 'b', cost_usd: 5, tokens: 50},
    {t: 2, key: 'a', cost_usd: 4, tokens: 200},
  ];
  const ctx = vm.createContext({ document: {getElementById: node}, data: {daily: {points, bucket: 'day'}},
    state: {dailyMode: 'cost'}, BUCKET_MS: {day: 1}, DAY: 1, buckets: () => [1, 2],
    totalTokens: p => p.tokens, fmtCompact: String, fmtUSD: v => '$' + v, fmtInt: String, fmtDay: t => 'Day ' + t,
    el() {}, svgEl() {}, colorFor() {}, legend(container, entries) { container.replaceChildren(...entries.map(e => e.label)); }, table() {}, hitColumns() {},
    frame: () => ({svg: {setAttribute() {}, append() {}}, x: Number, y: v => -v, band: 20}),
  });
  vm.runInContext(page.slice(page.indexOf('function displayProviderName('), page.indexOf('function buildWeeklySeries(')) +
    page.slice(page.indexOf('function renderDaily()'), page.indexOf('const MARKER_KINDS')), ctx);
  ctx.renderDaily();
  expect(node('daily-sub').textContent).toContain('Day 1');
  expect(node('daily-sub').textContent).toContain('$11');
  expect(node('daily-sub').textContent).toContain('A ($6)');
  expect(node('daily-legend').children).toEqual(['A $10', 'B $5']);
  ctx.state.dailyMode = 'tokens';
  ctx.renderDaily();
  expect(node('daily-sub').textContent).toContain('Day 2');
  expect(node('daily-sub').textContent).toContain('200 tokens');
  expect(node('daily-legend').children).toEqual(['A 300 tokens', 'B 50 tokens']);
  ctx.data.daily.points = [];
  ctx.renderDaily();
  expect(node('daily-sub').textContent).not.toContain('Day 2');
  expect(node('daily-table').children).toEqual([]);
});

test('Plan analysis loads on demand, reuses a period and keeps history when cycle loading fails', async () => {
  const { ctx, calls, renders } = dashboard();
  ctx.state.view = 'plans';
  ctx.plansData = { range: { from: 0, to: 100 }, extra: {} };
  ctx.renderPlanPanel = () => renders.push('extra');
  const api = ctx.api;
  ctx.api = async (route, range) => {
    await api(route, range);
    if (route === 'limit-leftover') throw new Error('storage unavailable');
    return route === 'limit-history' ? { accounts: [] } : { rows: [] };
  };
  vm.runInContext(page.slice(page.indexOf('async function loadPlanPanel('), page.indexOf('const fmtMult =')), ctx);
  ctx.state.plansView = 'value';
  await ctx.loadPlanPanel();
  expect(calls).toHaveLength(0);
  ctx.state.plansView = 'quota';
  await ctx.loadPlanPanel();
  expect(ctx.plansData.extra['limit-history'].data).toEqual({accounts:[]});
  expect(ctx.plansData.extra['limit-leftover'].error).toContain('storage unavailable');
  ctx.state.plansView = 'efficiency';
  await Promise.all([ctx.loadPlanPanel(), ctx.loadPlanPanel()]);
  expect(calls.map(c => c.route)).toEqual(['limit-leftover','limit-history','plan-efficiency']);
  expect(calls.every(c => c.params === ctx.plansData.range)).toBe(true);
  const stale = ctx.plansData;
  ctx.plansData = {range:{from:100,to:200},extra:{}};
  const gate = deferred();
  ctx.api = () => gate.promise;
  const work = ctx.loadPlanPanel();
  ctx.plansData = stale;
  renders.length = 0;
  gate.resolve({rows:['stale']});
  await work;
  expect(renders).toEqual([]);
});

test('an invalid analysis result leaves the other plan panels available', async () => {
  const { ctx, renders } = dashboard();
  ctx.state.view = 'plans';
  ctx.state.plansView = 'efficiency';
  ctx.plansData = { range: { from: 0, to: 100 }, extra: {} };
  ctx.api = async () => ({ rows: [null] });
  ctx.renderPlanPanel = () => renders.push('efficiency');
  vm.runInContext(page.slice(page.indexOf('async function loadPlanPanel('), page.indexOf('const fmtMult =')), ctx);
  await ctx.loadPlanPanel();
  expect(ctx.plansData.extra['plan-efficiency'].error).toContain('Invalid');
  expect(ctx.plansData.extra['plan-efficiency'].data).toBeUndefined();
  expect(renders).toEqual(['efficiency']);
});

test('weekly quota labels identify distinct days and the unobserved tail has its own line', () => {
  const day = 86400000;
  const elements = [];
  const ctx = vm.createContext({
    DAY: day, HOUR: day / 24, plansData: {range: {from: day / 2, to: day * 7.5}},
    fmtDay: t => 'D' + Math.floor(t / day), fmtHour: t => 'H' + Math.floor(t / 3600000),
    colorFor: () => 'blue', tzMs: () => 0,
    svgEl(tag, attrs) {
      const node = { tag, attrs, append() {}, addEventListener() {}, setAttribute() {},
        getComputedTextLength: () => 36, remove() { elements.splice(elements.indexOf(node), 1); } };
      elements.push(node);
      return node;
    },
  });
  vm.runInContext(page.slice(page.indexOf('function labelSpacer('), page.indexOf('function hitColumns(')) +
    page.slice(page.indexOf('function drawPlanHistory('), page.indexOf('function renderPlanEfficiency(')), ctx);
  ctx.drawPlanHistory({ clientWidth: 1080, replaceChildren() {} },
    [{ t: day, weekly_pct: 25 }, { t: 2 * day, weekly_pct: 30 }], [], [], 'claude');
  const days = elements.filter(e => e.tag === 'text' && e.attrs.text.startsWith('D')).map(e => e.attrs.text);
  expect(days.length).toBeGreaterThanOrEqual(6);
  expect(new Set(days).size).toBe(days.length);
  expect(elements.some(e => e.attrs['stroke-dasharray'] && (e.tag === 'path' || e.tag === 'line'))).toBe(true);
});

test('a reported zero spend limit shows both amounts without claiming a quota block', () => {
  const ctx = vm.createContext({
    el: (tag, attrs, ...content) => content.join(''), emailNode: name => name, accountName: () => 'Account',
  });
  vm.runInContext(page.slice(page.indexOf('function fmtMoney('), page.indexOf('function joinNodes(')), ctx);
  const format = limit => ctx.fmtSpendNode({ spend: { used: 500.06, limit, currency: 'USD' } });
  expect(format(0)).toContain('500.06');
  expect(format(0)).toContain('0.00');
  expect(format(0)).not.toContain('limit reached');
  expect(format(500)).toContain('limit reached');
  expect(format(null)).not.toContain('limit reached');
});

test('requests in the same minute show distinct seconds and rare failures stay visible', () => {
  const ctx = vm.createContext({});
  const format = page.slice(page.indexOf('const intFmt ='), page.indexOf('function ago('));
  const { fmtCallTime, fmtPct } = vm.runInContext(format + '\n({ fmtCallTime, fmtPct })', ctx);
  expect(fmtCallTime(5000)).not.toBe(fmtCallTime(6000));
  expect(fmtPct(5 / 12348)).toBe('<0.1%');
  expect(fmtPct(0)).toBe('0%');
  expect(fmtPct(1)).toBe('100%');
});

test('breakdown distinguishes failed records from successful calls when every attempt failed', () => {
  const container = { replaceChildren(t) { this.table = t; } };
  const ctx = vm.createContext({
    document: { getElementById: () => container }, table: (headers, rows) => ({ headers, rows }),
    state: { by: 'model' }, colorFor: () => 'blue', el: () => ({}),
    data: { breakdown: { by: 'model', rows: [{
      key: 'model', provider: 'test', requests: 0, records: 292, failed: 292, cost_usd: 0, cost_share: 0, cache_hit_rate: 0,
    }] } },
  });
  vm.runInContext(page.slice(page.indexOf('const intFmt ='), page.indexOf('function ago(')) +
    page.slice(page.indexOf('function renderBreakdown()'), page.indexOf('function renderAccountWarning()')), ctx);
  ctx.renderBreakdown();
  const { headers, rows } = container.table;
  expect(headers.slice(1, 3)).toEqual(['Successful calls', 'Failed records']);
  expect(rows[0].slice(1, 3)).toEqual(['0', '292 (100%)']);
  expect(headers).toContain('Cost share');
  for (const name of ['Median in', 'Median out']) expect(rows[0][headers.indexOf(name)]).toBe('–');
});

test('sessions use the shared filters and activity waits for expansion', async () => {
  const {ctx,calls,node,responses,renders} = dashboard();
  ctx.renderSessions=()=>renders.push('sessions');
  ctx.renderTraffic=()=>renders.push('traffic');
  responses.sessions={rows:[]};
  responses.traffic={rows:[]};
  ctx.state.view='sessions';
  ctx.state.model='test-model';
  await ctx.refresh();
  expect(calls.find(c=>c.route==='sessions')?.params.model).toBe('test-model');
  expect(renders).toContain('sessions');
  ctx.state.view='usage';
  await ctx.refresh();
  expect(calls.some(c=>c.route==='traffic')).toBe(false);
  node('activity').open=true;
  await ctx.refreshDetail('activity');
  expect(calls.at(-1).route).toBe('traffic');
  expect(renders).toContain('traffic');
});

test('weekly quota selection renders the matching account history and blocked calls', () => {
  const elements = [];
  const row = { provider: 'codex', group: '', authIndex: 'c' };
  const ctx = vm.createContext({
    plansData: { val: { rate_limits: [] } },
    planRowName: () => 'Codex', renderScenarios() {}, drawPlanHistory() {},
    fmtShare: String, fmtInt: String, fmtStamp: String, normProvider: s => s,
    el: (tag, attrs) => {
      const node = { tag, ...attrs };
      elements.push(node);
      return node;
    },
  });
  vm.runInContext(page.slice(page.indexOf('function renderPlanHistory('), page.indexOf('function drawPlanHistory(')), ctx);
  ctx.renderPlanHistory({ append() {}, replaceChildren() {} }, { row, cap: { ended: [], used: null }, short: 2 },
    { accounts: [{ provider: 'codex', auth_index: 'c', points: [{ t: 1000, weekly_pct: 35 }] }] });
  expect(elements.some(node => node.textContent?.includes('2 short-window 429s'))).toBe(true);
});

async function weeklyPaceReport(failedDays, prior = []) {
  const { ctx, node, responses } = dashboard();
  const hour = 3600000, now = 60 * 24 * hour, reset = now + 3 * 24 * hour;
  const account = { auth_index: 'c', provider: 'codex' };
  ctx.state.view = 'limits';
  const history = { accounts: [{ ...account, points: [{ t: now - hour, weekly_pct: 9, weekly_reset: reset }] }] };
  ctx.limitsData = {
    checkedAt: now,
    results: [{ account, windows: [{ id: 'weekly', used: 12, resetsAt: reset }] }],
    incomplete: failedDays === 7,
    history: failedDays === 7 ? undefined : history,
  };
  Object.assign(ctx, {
    DAY: 24 * hour, cyclePace, withLiveReading, fmtPoints: String, fmtShare: n => n + '%',
    providerSectionId: p => p, providerOf: a => a.provider, displayProviderName: String,
    emailNode: String, accountName: a => a.auth_index,
  });
  vm.runInContext(readFileSync(new URL('./insight-views.js', import.meta.url), 'utf8'), ctx);
  const rows = [];
  ctx.table = (headers, values) => {
    rows.push(...values);
    return { tBodies: [{ rows: [] }] };
  };
  const host = node('pace-body');
  host.append = (...children) => host.children.push(...children);
  node('pace').open = true;
  responses['limit-history'] = failedDays === 56 ? Promise.reject(new Error('timeout')) : {
    accounts: [{ ...account, points: [...prior, ...history.accounts[0].points] }],
  };
  responses['short-history'] = { accounts: [] };
  await ctx.loadPace();
  return { host, rows };
}

test('weekly pace still uses the chart and live reading when the 56-day query fails', async () => {
  const { host, rows } = await weeklyPaceReport(56);
  expect(rows[0].slice(1, 5)).toEqual(['12%', '–', '–', '3%/h']);
  expect(host.children.some(c => c.text?.includes('56-day history unavailable'))).toBe(true);
});

test('weekly pace uses the longer history when the 7-day chart request fails', async () => {
  const { rows } = await weeklyPaceReport(7);
  expect(rows[0][4]).toBe('3%/h');
});

test('both weekly comparisons show their sample size and distinguish zero hits from no history', async () => {
  const day = 86400000;
  const prior = (resetDay, used, last) => [
    { t: (resetDay - 7) * day, weekly_pct: 1, weekly_reset: resetDay * day },
    { t: (resetDay - 3) * day, weekly_pct: used, weekly_reset: resetDay * day },
    { t: (resetDay - 0.5) * day, weekly_pct: last, weekly_reset: resetDay * day },
  ];
  const recent = prior(56, 30, 60);
  const empty = await weeklyPaceReport();
  expect(empty.rows[0].slice(2, 4)).toEqual(['–', 'No comparable weeks']);
  const one = await weeklyPaceReport(null, recent);
  expect(one.rows[0].slice(2, 4)).toEqual(['30% (1 week)', '0 of 1 week']);
  const two = await weeklyPaceReport(null, [...prior(49, 10, 99), ...recent]);
  expect(two.rows[0].slice(2, 4)).toEqual(['20% (2 weeks)', '1 of 2 weeks']);
});

test('a missing weekly history leaves short windows available and late reads cannot replace a new report', async () => {
  const { ctx, node, responses, calls } = dashboard();
  ctx.DAY = 86400000;
  ctx.state.view = 'limits';
  ctx.limitsData = { checkedAt: 60 * ctx.DAY, incomplete: true, results: [] };
  const host = node('pace-body');
  host.append = (...children) => host.children.push(...children);
  vm.runInContext(readFileSync(new URL('./insight-views.js', import.meta.url), 'utf8'), ctx);
  responses['short-history'] = { accounts: [] };
  await ctx.loadPace();
  expect(calls).toEqual([]);
  node('pace').open = true;
  await ctx.loadPace();
  expect(host.children.some(c => c.text.includes('No short windows'))).toBe(true);
  expect(calls.find(c => c.route === 'short-history').params.from).toBe(53 * ctx.DAY);
  expect(calls.find(c => c.route === 'limit-history').params.from).toBe(4 * ctx.DAY);

  const pending = deferred();
  ctx.limitsData = { checkedAt: 61 * ctx.DAY, results: [] };
  responses['short-history'] = pending.promise;
  const late = ctx.loadPace();
  ctx.limitsData = null;
  host.replaceChildren('new session');
  pending.resolve({ accounts: [] });
  await late;
  expect(host.children).toEqual(['new session']);
});

test('a single tab stop and arrow keys reach hourly traffic across days', () => {
  const { ctx, node } = dashboard();
  Object.assign(ctx, {
    HOUR: 3600000, fmtInt: String, fmtStamp: String, fmtPct: n => (n * 100) + '%',
    drawTrend() {}, tile() {}, tzMs: () => 0,
    el(tag, attrs, ...children) {
      return { tag, ...attrs, children, append(...items) { children.push(...items); },
        focus() { this.onfocus(); } };
    },
  });
  ctx.document.querySelector = () => ({ dataset: { heat: 'failed' } });
  ctx.data = { params: { from: 0, to: 3600000 }, traffic: {
    rows: [{ t: 0, day: 4, hour: 0, calls: 4, failed: 1, tokens: 100 }],
  } };
  for (const file of ['insights', 'insight-views']) {
    vm.runInContext(readFileSync(new URL('./' + file + '.js', import.meta.url), 'utf8'), ctx);
  }
  ctx.renderTraffic();
  const cells = node('heatmap').children[0].children.filter(c => c.tag === 'button');
  expect(cells).toHaveLength(168);
  expect(node('heat-note').textContent).toContain('Thu 00:00');
  expect(node('heat-note').textContent).toContain('25%');
  expect(cells.filter(c => c.tabindex === 0)).toHaveLength(1);
  for (let i = 0; i < 3; i++) cells[i * 24].onkeydown({key:'ArrowDown', preventDefault() {}});
  expect(node('heat-note').textContent).toContain('Thu 00:00, 4 calls, 100 tokens, 25% failed');
});

test('missing session IDs keep cost coverage without presenting unknown prices as free', () => {
  const { ctx, node } = dashboard();
  Object.assign(ctx, { fmtUSD: n => '$' + n, fmtInt: String, fmtCompact: String, fmtPct: String,
    tile: (label, value) => ({ label, value }) });
  vm.runInContext(readFileSync(new URL('./insight-views.js', import.meta.url), 'utf8'), ctx);
  ctx.data.sessions = { total: 0, rows: [], calls: 2, unassigned: 2, cost_usd: 0, unpriced_tokens: 300 };
  ctx.renderSessions();
  expect(node('session-totals').children[3].value).toBe('Unpriced');
  expect(node('session-detail').hidden).toBe(true);
  ctx.data.sessions.cost_usd = 4;
  ctx.renderSessions();
  expect(node('session-totals').children[3].value).toBe('$4 (partial)');
  expect(node('session-totals').children[2].value).toBe('–');
});

test('plan fees and API prices compare the same period and flag partial prices', () => {
  const {ctx, node} = dashboard();
  Object.assign(ctx, {
    fmtUSD: v => '$' + v, fmtInt: String, fmtMult: v => v + '×',
    tile: (label, value, note) => ({label, value, note}),
  });
  vm.runInContext(readFileSync(new URL('./insight-views.js', import.meta.url), 'utf8'), ctx);
  const summary = { fees: 46, monthly: 200, accounts: 1, calls: 100, fee100: 46, apiValue: 92, leverage: 2, unpriced: 0 };
  ctx.renderPlanSummary(summary);
  const cards = node('plans-tiles').children;
  expect(cards[0]).toMatchObject({label: 'Plan fees for this period', value: '$46'});
  expect(cards[0].note).toContain('$200/month');
  expect(cards[1]).toMatchObject({label: 'Same usage at API rates', value: '$92'});
  expect(cards[2].value).toBe('2×');
  ctx.renderPlanSummary({...summary, unpriced: 8});
  expect(node('plans-tiles').children[2].value).toBe('At least 2×');
  ctx.renderPlanSummary({...summary, unpriced: 8, apiValue: null, leverage: null});
  expect(node('plans-tiles').children[1].value).toBe('Unpriced');
  expect(node('plans-tiles').children[2].value).toBe('–');
});
