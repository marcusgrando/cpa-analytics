# cpa-analytics

A [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) plugin that records token usage per request and shows it in a dashboard inside the CPA management center. It answers one question first: when input or output tokens per request go up, was it your client upgrade or the model and provider?

It runs in-process as a CPA C ABI plugin and needs no CPA changes. It builds against the CPA v8.1.40 SDK. CI runs the plugin on stock CPA v8.0.71 and v8.1.40. Releases support Linux x86_64 and macOS arm64.

## What it records

One row per upstream call, stored in SQLite:

- Provider, requested model, the model the upstream reported, and the service tier.
- Tokens split into uncached input, cache read, cache write, output, reasoning, and unclassified. The split uses the same rules CPA applies internally.
- The client name and version, parsed from the inbound `User-Agent`. Known coding agents (`codex`, `claude-code`, `t3code`, `opencode`, `antigravity`, `gemini-cli`, `cursor`, `aider`, `cline`, `roo-code`, `kilo-code`) are normalized, and other valid `product[/version]` agents keep their own name and version. Unparseable agents become `other`.
- A hash of the client API key, never the key itself.
- For Claude and Codex subscription accounts, the 5-hour and weekly limit usage reported in response headers, and which credential made the call. For Antigravity accounts, per-group 5-hour and weekly quota snapshots polled in the background every 5 minutes and stored in `quota_snapshots`. A Claude or Codex account without a weekly reading for 30 minutes gets a background check of its weekly limit, stored in the same table.

Request and response bodies are never read or stored.

**Upgrading an existing database.** CPA can put provider keys or email addresses in `Source`. The plugin now ignores this field. On first open, migration 007 clears only `requests.source` in existing rows. It preserves token counts, pricing inputs, account IDs and quota history. This change is irreversible. Treat older backups and database journals as sensitive. Rolling back the plugin can resume collection of this field.

## Install

### 1. Give the database a volume

The default database path is `/CLIProxyAPI/data/cpa-analytics.db`, inside the CPA container. Mount a volume there so the history survives container upgrades:

```yaml
# docker-compose.yml
services:
  cli-proxy-api:
    volumes:
      - cpa-analytics-data:/CLIProxyAPI/data
volumes:
  cpa-analytics-data:
```

### 2. Install the library

From the plugin store: add this repository's `registry.json` to `plugins.store-sources`, then install `cpa-analytics` from the management center. The store checks the latest GitHub release of this repository and offers each new version as an update.

```yaml
plugins:
  enabled: true
  dir: "plugins"
  store-sources:
    - "https://raw.githubusercontent.com/marcusgrando/cpa-analytics/main/registry.json"
```

By hand: download `cpa-analytics_<version>_linux_amd64.zip` or `cpa-analytics_<version>_darwin_arm64.zip` from a [release](https://github.com/marcusgrando/cpa-analytics/releases), check it against `checksums.txt`, and unzip the library (`cpa-analytics.so` or `cpa-analytics.dylib`) into `plugins.dir`.

On macOS, outside Docker, set `db_path` (step 3) to a writable path such as `~/.cli-proxy-api/cpa-analytics.db`. The default path only exists in the CPA container.

### 3. Configure it

Everything under `plugins.configs.cpa-analytics` is optional:

```yaml
plugins:
  configs:
    cpa-analytics:
      enabled: true
      db_path: "/CLIProxyAPI/data/cpa-analytics.db"
      retention_days: 0          # default 0 keeps everything. Positive values prune at start, on reconfigure and daily.
      pricing_url: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
      plan_costs:                # optional USD/month overrides by "provider:Plan" or auth_index
        "claude:Max 20x": 200
      price_overrides:           # USD per one million tokens
        my-internal-model:
          input: 1.25
          output: 10
          cache_read: 0.125        # left out: priced like input. 0: free.
```

Invalid values (negative retention or prices, a non-http(s) `pricing_url`) make registration fail with an error naming the field.

## Dashboard

Open the management center and pick **Analytics** in the menu. The page is also served directly at:

```
http://<cpa-host>:<port>/v0/resource/plugins/cpa-analytics/dashboard
```

The page itself holds no data. It reads every number from the management routes below with your management key. Inside the management center it reuses the key the center stored, when you enabled "remember password". Otherwise it asks for the key and keeps it in `sessionStorage` for that tab only.

The dashboard has five views. **Usage**, **Sessions** and **Requests** share the period and filters. **Limits** reads live quota. **Plans** compares subscriptions over its own period.

Usage and Sessions reload every 60 seconds while the tab is visible. **Auto refresh** turns it off for that tab. Limits and Plans refresh every 5 minutes. Requests polls every 3 seconds by default (configurable or off). Switching tabs cancels pending browser requests. **Change key** clears displayed data, filters, and session price overrides.

**Usage** shows estimated API cost, each provider's share and the time series together. Net cache savings subtract the extra cost of cache writes from the read discount at the applicable tier and context price. A negative result means the writes cost more than the reads saved. Expand **Tokens, cache and service tiers** for details.

**What changed the API estimate?** compares adjacent periods of equal length when the previous period is fully recorded. Each bar changes one factor in order, starting with successful call count and billing records per call, then the model and reasoning effort mix, input and output per record, cache and service tier. The order affects each amount. Together they add up to the estimated cost change before rounding. Both periods need successful calls and complete pricing.

**Traffic by day and hour** groups attempts, tokens and failure rates by weekday and hour at your current UTC offset. Calls and tokens per minute use the entire selected period, including idle minutes. A failed call counts once even if it has several billing records.

The drift chart shows how a typical call (median) or a call at the 90th percentile changes over time. It opens on input tokens including cache for the five busiest reported models with qualifying data. Each point needs five measured calls by default. Choose **All intervals** to see smaller samples. **Change since start** compares each group with its own first qualifying bucket. Cache hit rate uses percentage points. The largest changes show both endpoint dates, values and call counts. Select a change to isolate its series, then use the legend to add groups. Group by client to see when each client version first appeared.

The same chart plots median or p90 latency, time to first token, API cost, and output tokens/s per request. Time to first token covers streamed calls only, since CPA reports none for the others.

**What 1% of weekly quota buys** plots, per day and account (and per Antigravity quota group: `Gemini` and `Claude and GPT`), the API-priced cost of each 1% of the account's weekly limit. A drop means the same share of quota covered less API value. The workload and provider limits can both affect it. Days on which an account moved less than 1% of its week are left out.

**Latency** (expandable in Usage) plots time to first token against total latency on log scales for up to 3,000 evenly sampled streamed calls, with p95 lines across all streamed calls.

**Quota left at reset** lists each weekly cycle that ended in the range, per account (and per Antigravity quota group): how much of the limit was left unused and what that part is worth at the cycle's own cost per 1%. A cycle ends early when a new one starts before the reset, as when a banked Codex reset is redeemed.

**Account switches** shows, per provider, how many sessions moved to another account and how much cache was written again after the move. CPA keeps a session and model on one account because the prompt cache belongs to that account, so a high share here means paying for cache writes twice.

The breakdown table groups by **Provider**, **Model**, **Client**, **User-Agent**, **Day**, **API key**, **Reasoning effort**, **Account**, or **Failed records** (`errors`). Clicking a provider, model, client, account, or API key filters the view.

A request is one successful upstream call: one per HTTP request, and one per turn on a Responses WebSocket connection. Failed attempts count in totals and cost but not in the per-request medians.

**Sessions** ranks the 50 sessions with the highest direct API cost. The ranking separates a session ID by provider and client key hash. Usage counts distinct IDs across providers. Calls missing an ID or key count toward total spend and reduce coverage. The top ten share uses total spend, including those calls, and requires complete pricing.

Select a session to see elapsed time, failures, peak input including cache, and the cost of direct children with the same provider and key. Each child keeps its own row. Long sessions show the peak per block of calls, up to 48 points. Switches count changes of account between successful calls to the same model within the filters. Cache writes on the switching call are observed writes. The plugin cannot tell which content was written again.

**Plans** compares subscriptions over 24 hours, 7 days, 30 days or 90 days. All three views keep the plan and account rankings, token breakdown, monthly price editor and HTTP 429 chart. The summary compares the fees for paid accounts with the estimated API cost of the same usage over the same period. The monthly total appears below the period fee. The dashboard prorates each monthly fee over the recorded part of the period, using an average month of 365.25 / 12 days.

- **Value** opens with recorded API value per account, including idle accounts in the average. Select a bar to see the trend and cache hit rate. **Per $1 in fees** shows what the same usage would cost at API rates for each dollar in subscription fees. **Per 100 calls** divides prorated fees by successful upstream calls and multiplies by 100. A task can take several calls. Each Antigravity account pays one fee across both quota groups.
- **Weekly quota** estimates calls or API value at 100 weekly quota points from usage between readings in the same cycle. The estimate per completed cycle scales that figure by the average final quota reading. Outside usage and short limits can affect both figures. Select a row to see readings, early resets and intervals with short-window 429s. Antigravity shows `Gemini` and `Claude and GPT` separately under the shared subscription.
- **Model efficiency** plots API cost per 100 successful calls against median or p90 latency across accounts. Select a point or model to compare reasoning efforts. Groups with unpriced tokens stay in the table and out of the plot. The workload can differ between groups.

In **Weekly quota**, expand **Capacity by completed cycle** for each cycle's estimated calls and API value at full quota. Accounts with at least 25% left at the last three scheduled resets are highlighted only if each last reading was within 24 hours of reset and CPA recorded no short-window HTTP 429s during the selected period.

The model scenario divides estimated weekly API value by the observed average price of a successful call for that provider, quota group, model and effort. Choose 25%, 50%, 75% or 100% extra quota to simulate one early reset. The default is an illustrative 50%. This never redeems a reset. Model limits, short windows and usage outside CPA can all reduce actual capacity.

Weekly history, completed cycles and model comparisons load when you open the corresponding view. If a query fails, the other results remain available.

The recorded chart identifies early weekly resets and the API value served between the first reading after an early reset and the previous deadline. The HTTP 429 chart counts upstream calls by the quota readings on each failure (using response headers for Claude and Codex, and the nearest polled snapshot for Antigravity). It shows where the first matching successful call started on another account within five seconds of the failure ending. Both calls must be in the selected period and share the provider, trace, session, client key and requested model. These observations describe traffic through CPA. They do not establish how long an account was unavailable.

**Limits** switches to the live subscription limits of accounts in CPA: Claude, Codex, Antigravity, Gemini CLI OAuth, Devin, and Kimi, plus CPA status and cooldowns for all other providers. Each window is one bar pooled across accounts, with a bar per account below it when multiple accounts share the window. Accounts are weighted by plan when every plan in the pool is known, and equally otherwise. Next to each bar the page shows whether usage runs ahead of or under an even pace over the window, and how much of the pool the next reset gives back. An account whose weekly limit is spent shows its 5-hour window as blocked until the week resets. Under Claude pools, the page lists extra usage this month against its limit. Under Antigravity pools, it lists available Google One AI credits.

**Weekly limits** shows Claude, Codex and each Antigravity quota group on one chart. Select a subscription to isolate it. Choose **1 h** or **24 h** to see small changes. The vertical scale adapts to the visible values. Hollow dots mark saved readings. Steps hold the last value until another reading or a reset. When an account is reset early, the line drops where its new cycle began. If the provider does not report when that was, the line drops at the live check and the legend says so. The filled dot shows the live check. The legend shows the last change and the time of the last saved reading.

Claude and Codex readings come from response headers. When an account has had no reading for 30 minutes, the plugin asks the provider for its weekly limit, so early resets and use outside CPA appear without traffic. It waits longer after an error or when the provider asks it to, and reports an account after three failures in a row. Credentials with their own proxy are not checked in the background. The plugin polls Antigravity every five minutes. The chart uses the last reading from each account in each 15-minute interval, so a successful refresh can leave the line unchanged. Use outside CPA can affect the next reading.

**Weekly outlook and 5-hour history** shows quota points used per hour over 1, 3, 6 and 24 hours within the current cycle. If the 56-day query fails, the dashboard still calculates recent rates from the weekly chart. **Usual by now** shows median usage at this point in the cycle. **Would hit limit** counts how many past weeks would use up today's remaining quota if you repeated the usage recorded after this point. Both figures show how many comparable weeks they use, starting with the first one.

The short-window bars show sampled peaks over seven days. The estimate at reset uses the first and latest readings in the current window, even minutes apart. The latest reading must be at most an hour old.

**Week** shows the past seven days and projects the next seven with dashed lines. The dashboard estimates each account's rate from the available readings in its current cycle, up to 24 hours. It holds accounts with only a live reading at their current usage until reset. The legend shows how much history each estimate uses and flags partial data. Short samples can exaggerate the effect of a single request. If a refresh fails, the chart uses the last available history and shows its timestamp.

The page asks CPA to call each provider's usage endpoint with the account's token (`/v8/management/requests/api-call`), so tokens never reach the browser. It checks when the view opens and every 5 minutes. CPA renews Claude and Codex tokens in the background and when it proxies a request, not on these calls, so an account whose renewal failed can show "Token expired".

**Requests** lists recent upstream calls in reverse chronological order or sorted by cost, latency, or tokens, filtered by all shared filters plus outcome (`all`, `ok`, `failed`). Expanding a row shows its metadata, token breakdown, and cost without showing prompt or response text.

## Management routes

All routes are `GET`, need the management key (`Authorization: Bearer <key>`), and return JSON.

| Route | Extra parameters |
|---|---|
| `/v0/management/cpa-analytics/options` | distinct providers, models, clients and accounts in the period |
| `/v0/management/cpa-analytics/summary` | includes the read discount in `cache_savings_usd`, net savings in `net_cache_savings_usd` and standard uncached costs by model and effort in `mix` |
| `/v0/management/cpa-analytics/sessions` | shared filters, top 50 by direct API cost and totals across the selection |
| `/v0/management/cpa-analytics/traffic` | shared filters, hourly calls, failures and tokens |
| `/v0/management/cpa-analytics/timeseries` | `bucket=day\|hour\|minute`, `group=provider\|model\|client` |
| `/v0/management/cpa-analytics/drift` | `group=response_model\|client\|client_version\|reasoning_effort`, `bucket=day\|hour\|minute` |
| `/v0/management/cpa-analytics/breakdown` | `by=provider\|model\|client\|user_agent\|day\|api_key\|reasoning_effort\|account` |
| `/v0/management/cpa-analytics/errors` | failed records grouped by provider, model, account and HTTP status |
| `/v0/management/cpa-analytics/pricing` | |
| `/v0/management/cpa-analytics/limit-burn` | only `from`, `to`, `tz`, `provider` and `account`. `model`, `client` and `api_key` are rejected. |
| `/v0/management/cpa-analytics/limit-leftover` | same as `limit-burn` |
| `/v0/management/cpa-analytics/limit-history` | same as `limit-burn` |
| `/v0/management/cpa-analytics/short-history` | same as `limit-burn`, returns short-window readings with time, use and reset |
| `/v0/management/cpa-analytics/plan-value` | same as `limit-burn` |
| `/v0/management/cpa-analytics/plan-efficiency` | shared filters, groups successful calls by provider, reported model and reasoning effort |
| `/v0/management/cpa-analytics/affinity` | |
| `/v0/management/cpa-analytics/requests` | `sort=recent\|cost\|latency\|tokens`, `outcome=all\|failed\|ok`, `offset`, `limit` (1 to 200, default 50) |
| `/v0/management/cpa-analytics/latency` | |
| `/v0/management/cpa-analytics/health` | none, ignores filters |

Shared filters:

- `from` and `to`: unix milliseconds. The default is the 7 days before now, and the range may not exceed 400 days.
- `provider`, `model` (the reported model), `client` (client name, or `unknown`), `account` (`auth_index`), and `api_key` (the 12-character key hash listed by `breakdown?by=api_key`).
- `tz`: the viewer's offset in minutes east of UTC, from -840 to 840. Day and hour buckets follow it.

Errors come back as `{"error":{"code":"...","message":"..."}}`. `invalid_parameter` (400) names the parameter and retrying will not help. `storage_unavailable` (503) means the database could not be opened or queried, and a retry may succeed.

## What the cost means

Cost is an estimate at public API rates. It is not your bill: subscription plans and negotiated prices are not reflected.

- Prices come from the LiteLLM price table, downloaded through CPA's HTTP client at start and every 24 hours, with `models.dev` and OpenRouter merged as fallbacks for models LiteLLM lacks. All copies are cached in SQLite for offline starts. `price_overrides` win over the catalog.
- Calls on OpenAI's priority and flex tiers use LiteLLM's prices for those tiers. The totals card splits cost by service tier and shows the premium paid over standard rates, which is what turning on a fast mode costs.
- Cost is computed when you query, so a price fix applies to the whole history.
- Tokens with no price are reported as unpriced, never counted as free. The cost quality bar shows how many tokens were priced from the catalog, from overrides, or not at all, and the pricing route lists the unpriced models.

## Development

```sh
make test      # go vet, go test -race and dashboard tests with Bun
make lib       # library for this machine, in ~/.cache/cpa-analytics/dist
make build     # linux/amd64 .so built in golang:1.26-bookworm with Docker
make package   # linux/amd64 release zip and checksums.txt
make e2e       # two requests through stock CPA v8.1.40 to a local stub
CPA_TAG=v8.0.71 make e2e  # same test on the oldest tested host
```

The library needs cgo, so each platform builds on its own OS. `GO_IMAGE` overrides the toolchain image for `make build`. It must stay on Debian bookworm so the library needs no newer glibc than the CPA image ships.

The e2e test clones CPA into `~/.cache/cpa-analytics/CLIProxyAPI` on first run and needs ports 18318 and 18319 free. Setting `CPA_TAG` uses a separate checkout with the tag appended to the directory name. `PLUGIN_SO=<path> make e2e` tests a prebuilt library instead of a host build.

## Releasing

1. Bump `pluginVersion` in `internal/plugin/plugin.go` and `version` in `registry.json` in the same commit. `TestRegistryMatchesPluginMetadata` fails if they differ.
2. Push a tag `v<version>` on that commit.

The release workflow checks that the tag matches `pluginVersion`, runs the tests, builds `cpa-analytics_<version>_linux_amd64.zip` and `cpa-analytics_<version>_darwin_arm64.zip`, and publishes them with `checksums.txt`. CPA instances that installed from the store see the update within an hour.

## License

MIT
