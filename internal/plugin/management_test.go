package plugin

import (
	"database/sql"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/marcusgrando/cpa-analytics/internal/store"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

const apiBase = "/v0/management/cpa-analytics/"

func manage(t *testing.T, p *Plugin, method, route string, q url.Values) pluginapi.ManagementResponse {
	t.Helper()
	env := call(t, p, pluginabi.MethodManagementHandle, map[string]any{
		"Method": method, "Path": apiBase + route, "Query": q, "host_callback_id": "cb-1",
	})
	if !env.OK {
		t.Fatalf("management.handle %s: %+v", route, env.Error)
	}
	var resp pluginapi.ManagementResponse
	if err := json.Unmarshal(env.Result, &resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

func errorCode(t *testing.T, resp pluginapi.ManagementResponse) (string, string) {
	t.Helper()
	var body struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	if err := json.Unmarshal(resp.Body, &body); err != nil {
		t.Fatalf("error body %q: %v", resp.Body, err)
	}
	return body.Error.Code, body.Error.Message
}

func insertRows(t *testing.T, p *Plugin, rows ...store.Row) {
	t.Helper()
	p.mu.Lock()
	s := p.store
	p.mu.Unlock()
	if err := s.InsertBatch(rows); err != nil {
		t.Fatal(err)
	}
}

func usageRow(id string, at time.Time) store.Row {
	return store.Row{RequestID: id, TraceID: id, RequestedAt: at.UnixMilli(), Provider: "codex", Model: "gpt-5",
		Generate: true, ClientName: "codex", ClientVersion: "0.130.0", UncachedInput: 100, OutputNonReasoning: 10}
}

func TestManagementRegisterListsRoutes(t *testing.T) {
	p, _ := startPlugin(t)
	env := call(t, p, pluginabi.MethodManagementRegister, map[string]any{"BasePath": "/v0/management"})
	if !env.OK {
		t.Fatalf("register: %+v", env.Error)
	}
	var reg struct {
		Routes []struct{ Method, Path string } `json:"routes"`
	}
	if err := json.Unmarshal(env.Result, &reg); err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, r := range reg.Routes {
		if r.Method != "GET" {
			t.Errorf("route %s method %s", r.Path, r.Method)
		}
		got[r.Path] = true
	}
	for _, name := range []string{"summary", "timeseries", "drift", "breakdown", "errors", "health", "pricing", "limit-burn", "limit-history", "short-history", "sessions", "traffic", "limit-leftover", "plan-value", "plan-efficiency", "affinity", "options", "requests", "latency"} {
		if !got[apiBase+name] {
			t.Errorf("missing route %s in %+v", name, reg.Routes)
		}
	}
}

func TestPlanValueReportsQuotaHeadersOn429Calls(t *testing.T) {
	p, _ := startPlugin(t)
	base := time.Date(2026, 11, 16, 0, 0, 0, 0, time.UTC)
	var rows []store.Row
	for i, pct := range [][2]int{{-1, 100}, {100, 17}, {100, 33}, {100, 82}, {49, 100}, {100, 83}, {-1, 100},
		{14, 87}, {14, 87}, {14, 87}, {14, 87}, {14, 87}, {14, 87}, {14, 87},
		{100, 100}, {-1, 87}, {-1, -1}} {
		r := usageRow(strconv.Itoa(i), base.Add(time.Duration(i)*time.Minute))
		r.Provider, r.AuthIndex, r.SessionID, r.APIKeyHash = "claude", "source", "session", "client"
		r.Failed, r.StatusCode, r.LatencyMs = true, 429, 250
		r.LimitSessionPct = sql.NullFloat64{Float64: float64(pct[0]), Valid: pct[0] >= 0}
		r.LimitWeeklyPct = sql.NullFloat64{Float64: float64(pct[1]), Valid: pct[1] >= 0}
		rows = append(rows, r)
	}
	split := rows[4]
	split.RequestID += "-split"
	rows = append(rows, split)
	for i, source := range []int{4, 5, 1, 2, 3, 0, 6} {
		next := rows[source]
		next.RequestID += "-success"
		next.RequestedAt += 310
		next.AuthIndex, next.Failed, next.StatusCode = "other", false, 200
		switch i {
		case 2:
			next.SessionID = "different"
		case 3:
			next.RequestedAt += 6000
		case 4:
			next.APIKeyHash = "different"
		case 5:
			next.Model = "different"
		case 6:
			next.TraceID = "different"
		}
		rows = append(rows, next)
	}
	// Another failed code and a 429 outside the period are excluded.
	o := rows[0]
	o.RequestID, o.StatusCode = "outcome", 503
	outside := rows[0]
	outside.RequestID, outside.RequestedAt = "outside", base.Add(time.Hour).UnixMilli()
	lateSuccess := rows[7]
	lateSuccess.RequestID, lateSuccess.AuthIndex, lateSuccess.Failed, lateSuccess.StatusCode = "late", "other", false, 200
	lateSuccess.RequestedAt = outside.RequestedAt
	rows[7].LatencyMs = outside.RequestedAt - rows[7].RequestedAt
	insertRows(t, p, append(rows, o, outside, lateSuccess)...)
	resp := manage(t, p, "GET", "plan-value", url.Values{"from": {strconv.FormatInt(base.UnixMilli(), 10)}, "to": {strconv.FormatInt(outside.RequestedAt, 10)}})
	var report struct {
		RateLimits []struct {
			Window           string  `json:"window"`
			AuthIndex        string  `json:"auth_index"`
			FollowingAccount string  `json:"following_account"`
			Calls            int     `json:"calls"`
			ShortHits        []int64 `json:"short_hits"`
		} `json:"rate_limits"`
	}
	if err := json.Unmarshal(resp.Body, &report); err != nil || resp.StatusCode != 200 {
		t.Fatalf("plan-value: %s, %v", resp.Body, err)
	}
	counts, followed := map[string]int{}, map[string]int{}
	for _, r := range report.RateLimits {
		if r.AuthIndex != "source" {
			t.Fatalf("unexpected source: %+v", r)
		}
		counts[r.Window] += r.Calls
		if r.Window == "session" || r.Window == "both" {
			if len(r.ShortHits) != 1 || r.ShortHits[0] < base.UnixMilli() || r.ShortHits[0] >= outside.RequestedAt {
				t.Errorf("short-window marker: %+v", r)
			}
		} else if len(r.ShortHits) > 0 {
			t.Errorf("unexpected marker: %+v", r)
		}
		if r.FollowingAccount != "" {
			if r.FollowingAccount != "other" {
				t.Fatalf("unexpected destination: %+v", r)
			}
			followed[r.Window] += r.Calls
		}
	}
	want := map[string]int{"session": 4, "weekly": 3, "below": 7, "both": 1, "incomplete": 2}
	if !reflect.DeepEqual(counts, want) || !reflect.DeepEqual(followed, map[string]int{"session": 1, "weekly": 1}) {
		t.Fatalf("quota counts %v, followed on another account %v", counts, followed)
	}
}

func TestManagementOptions(t *testing.T) {
	p, _ := startPlugin(t)
	from := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	to := from.Add(24 * time.Hour)
	a := usageRow("a", from)
	a.ResponseModel, a.APIKeyHash, a.AuthIndex = "gpt-5-reported", "key-a", "acc-a"
	b := a
	b.RequestID, b.ClientVersion = "b", "0.131.0"
	c := usageRow("c", from.Add(time.Hour))
	c.Provider, c.Model, c.ClientName, c.APIKeyHash, c.AuthIndex = "claude", "claude-sonnet", "claude-code", "key-b", "acc-b"
	c.Failed, c.Generate = true, false
	unknown := usageRow("unknown", from.Add(time.Hour))
	unknown.Provider, unknown.Model, unknown.ClientName, unknown.AuthIndex = "", "", "", ""
	old := usageRow("old", from.Add(-time.Millisecond))
	old.Provider, old.Model, old.ClientName, old.AuthIndex = "old", "old", "old", "old"
	future := old
	future.RequestID, future.RequestedAt = "future", to.UnixMilli()
	insertRows(t, p, a, b, c, unknown, old, future)
	type options struct {
		Providers []string `json:"providers"`
		Models    []string `json:"models"`
		Clients   []string `json:"clients"`
		Accounts  []string `json:"accounts"`
	}
	for _, tc := range []struct {
		name, param, value string
		want               options
	}{
		{"all rows including failed and non-generating", "", "", options{[]string{"claude", "codex"}, []string{"claude-sonnet", "gpt-5-reported"}, []string{"claude-code", "codex"}, []string{"acc-a", "acc-b"}}},
		{"API key isolation", "api_key", "key-a", options{[]string{"codex"}, []string{"gpt-5-reported"}, []string{"codex"}, []string{"acc-a"}}},
		{"reported model", "model", "gpt-5-reported", options{[]string{"codex"}, []string{"gpt-5-reported"}, []string{"codex"}, []string{"acc-a"}}},
		{"no matches", "provider", "absent", options{[]string{}, []string{}, []string{}, []string{}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := url.Values{"from": {strconv.FormatInt(from.UnixMilli(), 10)}, "to": {strconv.FormatInt(to.UnixMilli(), 10)}}
			if tc.param != "" {
				q.Set(tc.param, tc.value)
			}
			resp := manage(t, p, "GET", "options", q)
			var got options
			if resp.StatusCode != 200 || json.Unmarshal(resp.Body, &got) != nil || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("options: status %d body %s, want %+v", resp.StatusCode, resp.Body, tc.want)
			}
		})
	}
	resp := manage(t, p, "GET", "options", url.Values{"from": {"invalid"}})
	if code, _ := errorCode(t, resp); resp.StatusCode != 400 || code != "invalid_parameter" {
		t.Fatalf("invalid options filter: %d %s", resp.StatusCode, resp.Body)
	}
	if resp := manage(t, p, "POST", "options", nil); resp.StatusCode != 405 {
		t.Fatalf("options accepts writes: %d", resp.StatusCode)
	}
	p.store.Close()
	resp = manage(t, p, "GET", "options", nil)
	if code, _ := errorCode(t, resp); resp.StatusCode != 503 || code != "storage_unavailable" {
		t.Fatalf("closed options storage: %d %s", resp.StatusCode, resp.Body)
	}
}

func TestManagementSummaryReturnsJSON(t *testing.T) {
	p, _ := startPlugin(t)
	now := time.Now()
	insertRows(t, p, usageRow("a", now.Add(-time.Hour)), usageRow("b", now.Add(-2*time.Hour)))
	resp := manage(t, p, "GET", "summary", nil)
	if resp.StatusCode != 200 || !strings.HasPrefix(resp.Headers.Get("Content-Type"), "application/json") {
		t.Fatalf("status %d headers %v body %s", resp.StatusCode, resp.Headers, resp.Body)
	}
	var sum struct {
		Totals struct {
			Records       int64 `json:"records"`
			UncachedInput int64 `json:"uncached_input"`
		} `json:"totals"`
	}
	if err := json.Unmarshal(resp.Body, &sum); err != nil {
		t.Fatal(err)
	}
	if sum.Totals.Records != 2 || sum.Totals.UncachedInput != 200 {
		t.Errorf("summary = %s", resp.Body)
	}
}

func TestManagementRoutesAnswer(t *testing.T) {
	p, _ := startPlugin(t)
	insertRows(t, p, usageRow("a", time.Now().Add(-time.Hour)))
	for _, route := range []string{"timeseries", "drift", "breakdown", "errors", "health", "pricing", "limit-burn", "limit-history", "short-history", "sessions", "traffic", "limit-leftover", "plan-value", "plan-efficiency", "affinity", "requests", "latency"} {
		resp := manage(t, p, "GET", route, nil)
		if resp.StatusCode != 200 || !json.Valid(resp.Body) {
			t.Errorf("%s: status %d body %s", route, resp.StatusCode, resp.Body)
		}
	}
}

func TestManagementRejectsBadParameters(t *testing.T) {
	p, _ := startPlugin(t)
	cases := []struct {
		route string
		q     url.Values
		param string
	}{
		{"summary", url.Values{"from": {"abc"}}, "from"},
		{"summary", url.Values{"from": {"2000"}, "to": {"1000"}}, "from"},
		{"timeseries", url.Values{"group": {"nope"}}, "group"},
		{"timeseries", url.Values{"bucket": {"week"}}, "bucket"},
		{"drift", url.Values{"group": {"nope"}}, "group"},
		{"drift", url.Values{"bucket": {"week"}}, "bucket"},
		{"breakdown", url.Values{"by": {"nope"}}, "by"},
		{"limit-burn", url.Values{"model": {"gpt-5"}}, "model"},
		{"limit-history", url.Values{"client": {"codex"}}, "client"},
		{"limit-leftover", url.Values{"api_key": {"abc123"}}, "api_key"},
		{"plan-value", url.Values{"model": {"gpt-5"}}, "model"},
		{"requests", url.Values{"sort": {"price"}}, "sort"},
		{"requests", url.Values{"limit": {"500"}}, "limit"},
	}
	for _, c := range cases {
		resp := manage(t, p, "GET", c.route, c.q)
		code, msg := errorCode(t, resp)
		if resp.StatusCode != 400 || code != "invalid_parameter" || !strings.Contains(msg, strconv.Quote(c.param)) {
			t.Errorf("%s %v: %d %s %q", c.route, c.q, resp.StatusCode, code, msg)
		}
	}
}

func TestManagementReportsStorageFaults(t *testing.T) {
	p, _ := startPlugin(t)
	p.mu.Lock()
	p.store.Close()
	p.mu.Unlock()
	resp := manage(t, p, "GET", "summary", nil)
	if code, _ := errorCode(t, resp); resp.StatusCode != 503 || code != "storage_unavailable" {
		t.Errorf("closed db: %d %s", resp.StatusCode, resp.Body)
	}
}

func TestManagementWithoutStorage(t *testing.T) {
	p := New(nil)
	defer p.Close()
	// A regular file where the database directory should be: MkdirAll fails, even as root.
	parent := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(parent, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := "db_path: " + parent + "/a.db\n"
	if env := decodeEnvelope(t, p.Handle(pluginabi.MethodPluginRegister, lifecycle(t, pluginabi.SchemaVersion, cfg))); !env.OK {
		t.Fatalf("register: %+v", env.Error)
	}
	resp := manage(t, p, "GET", "drift", nil)
	if code, msg := errorCode(t, resp); resp.StatusCode != 503 || code != "storage_unavailable" || msg == "" {
		t.Errorf("no storage: %d %s", resp.StatusCode, resp.Body)
	}
	// Health still answers so the dashboard can show why.
	resp = manage(t, p, "GET", "health", nil)
	var h struct {
		StorageError string `json:"storage_error"`
	}
	if err := json.Unmarshal(resp.Body, &h); err != nil || resp.StatusCode != 200 || h.StorageError == "" {
		t.Errorf("health: %d %s", resp.StatusCode, resp.Body)
	}
}

func TestManagementUnknownRouteAndMethod(t *testing.T) {
	p, _ := startPlugin(t)
	if resp := manage(t, p, "GET", "nope", nil); resp.StatusCode != 404 {
		t.Errorf("unknown route: %d", resp.StatusCode)
	}
	if resp := manage(t, p, "POST", "summary", nil); resp.StatusCode != 405 {
		t.Errorf("POST: %d", resp.StatusCode)
	}
}

func TestHealthIncludesPricingAndRetention(t *testing.T) {
	p, _ := startPluginWith(t, "retention_days: 30\n")
	resp := manage(t, p, "GET", "health", nil)
	var h struct {
		RetentionDays int `json:"retention_days"`
		Pricing       struct {
			URL       string `json:"url"`
			LastError string `json:"last_error"`
		} `json:"pricing"`
	}
	if err := json.Unmarshal(resp.Body, &h); err != nil {
		t.Fatal(err)
	}
	if h.RetentionDays != 30 || h.Pricing.URL == "" {
		t.Errorf("health = %s", resp.Body)
	}
}

func TestRetentionPrunesOldRows(t *testing.T) {
	p, _ := startPluginWith(t, "retention_days: 1\n")
	now := time.Now()
	insertRows(t, p, usageRow("old", now.Add(-49*time.Hour)), usageRow("new", now.Add(-time.Hour)))
	p.pruneOnce()
	var n int
	p.mu.Lock()
	err := p.store.DB().QueryRow(`SELECT COUNT(*) FROM requests WHERE request_id = 'old'`).Scan(&n)
	p.mu.Unlock()
	if err != nil || n != 0 {
		t.Errorf("old rows left = %d, err %v", n, err)
	}
	p.mu.Lock()
	err = p.store.DB().QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&n)
	p.mu.Unlock()
	if err != nil || n != 1 {
		t.Errorf("rows = %d, want the recent one kept", n)
	}
}

func TestRetentionZeroKeepsEverything(t *testing.T) {
	p, _ := startPlugin(t)
	insertRows(t, p, usageRow("ancient", time.Now().AddDate(-3, 0, 0)))
	p.pruneOnce()
	var n int
	p.mu.Lock()
	err := p.store.DB().QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&n)
	p.mu.Unlock()
	if err != nil || n != 1 {
		t.Errorf("rows = %d, err %v", n, err)
	}
}

func TestDashboardResourceIsServed(t *testing.T) {
	p, _ := startPlugin(t)
	env := call(t, p, pluginabi.MethodManagementRegister, map[string]any{})
	var reg struct {
		Resources []struct{ Path, Menu string } `json:"resources"`
	}
	if err := json.Unmarshal(env.Result, &reg); err != nil {
		t.Fatal(err)
	}
	if len(reg.Resources) != 1 || reg.Resources[0].Path != dashboardPath || reg.Resources[0].Menu != "Analytics" {
		t.Fatalf("resources = %+v", reg.Resources)
	}
	env = call(t, p, pluginabi.MethodManagementHandle, map[string]any{"Method": "GET", "Path": dashboardPath})
	var resp pluginapi.ManagementResponse
	if err := json.Unmarshal(env.Result, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 200 || resp.Headers.Get("Content-Type") != "text/html; charset=utf-8" || !strings.Contains(string(resp.Body), `id="drift"`) {
		t.Errorf("dashboard: %d %v", resp.StatusCode, resp.Headers)
	}
	if !strings.Contains(resp.Headers.Get("Content-Security-Policy"), "connect-src 'self'") {
		t.Errorf("CSP = %q", resp.Headers.Get("Content-Security-Policy"))
	}
}

// Lowering retention_days on a running plugin prunes now, not at the next
// daily tick.
func TestReconfigureAppliesRetentionNow(t *testing.T) {
	p, path := startPlugin(t)
	insertRows(t, p, usageRow("old", time.Now().Add(-49*time.Hour)))
	env := decodeEnvelope(t, p.Handle(pluginabi.MethodPluginReconfigure, lifecycle(t, pluginabi.SchemaVersion, "db_path: "+path+"\nretention_days: 1\n")))
	if !env.OK {
		t.Fatalf("reconfigure: %+v", env.Error)
	}
	var n int
	for i := 0; i < 100; i++ {
		p.mu.Lock()
		err := p.store.DB().QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&n)
		p.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("rows = %d two seconds after lowering retention", n)
}

// Close waits for the retention job. A prune still running after Close would
// reopen the database files once the host believes the plugin is gone; here
// that shows up as files appearing while TempDir removes the directory.
func TestCloseWaitsForRetentionJob(t *testing.T) {
	for i := 0; i < 100; i++ {
		dir := t.TempDir()
		p := New(nil)
		env := decodeEnvelope(t, p.Handle(pluginabi.MethodPluginRegister, lifecycle(t, pluginabi.SchemaVersion, "db_path: "+filepath.Join(dir, "a.db")+"\nretention_days: 1\n")))
		if !env.OK {
			t.Fatalf("register: %+v", env.Error)
		}
		p.Close()
		if err := os.RemoveAll(dir); err != nil {
			t.Fatalf("iteration %d: database files changed after Close: %v", i, err)
		}
	}
}

func TestPlanReadingsCountSuccessfulCallsInsideMeasuredSpans(t *testing.T) {
	p, _ := startPluginWith(t, "price_overrides:\n  plan-test:\n    input: 1\n    output: 2\n")
	start := time.Date(2026, 11, 10, 0, 0, 0, 0, time.UTC)
	reset := start.Add(7 * 24 * time.Hour)
	makeRow := func(id string, hour int, pct float64) store.Row {
		r := usageRow(id, start.Add(time.Duration(hour)*time.Hour))
		r.TraceID, r.Model, r.AuthIndex = "websocket", "plan-test", "a"
		r.UncachedInput, r.OutputNonReasoning = 1_000_000, 0
		if pct >= 0 {
			r.LimitWeeklyPct = sql.NullFloat64{Float64: pct, Valid: true}
			r.LimitWeeklyReset = sql.NullInt64{Int64: reset.UnixMilli(), Valid: true}
		}
		return r
	}
	failed := makeRow("failure", 4, 14)
	failed.Failed, failed.StatusCode, failed.LimitSessionPct = true, 429, sql.NullFloat64{Float64: 100, Valid: true}
	newCycle := makeRow("new", 27, 3)
	newCycle.LimitWeeklyReset.Int64 = reset.Add(24 * time.Hour).UnixMilli()
	insertRows(t, p, makeRow("before", 0, -1), makeRow("baseline", 1, 10), makeRow("first", 2, -1), makeRow("split", 2, -1), makeRow("second", 3, 13), failed, makeRow("drop", 5, 9), makeRow("after", 26, 12), newCycle, makeRow("tail", 28, -1))
	var got struct {
		Accounts []struct {
			Requests int
			Measured int     `json:"measured_requests"`
			Points   float64 `json:"weekly_pct"`
			Series   []struct {
				T        int64
				Requests int
				Cost     float64 `json:"cost_usd"`
			}
		}
	}
	callManagementJSON(t, p, "plan-value", url.Values{"from": {strconv.FormatInt(start.UnixMilli(), 10)}, "to": {strconv.FormatInt(start.Add(2*24*time.Hour).UnixMilli(), 10)}}, &got)
	if len(got.Accounts) != 1 {
		t.Fatalf("unexpected report: %+v", got)
	}
	a := got.Accounts[0]
	if a.Requests != 8 || a.Measured != 3 || a.Points != 7 {
		t.Errorf("counts: %+v", a)
	}
	if len(a.Series) != 2 || a.Series[0].T != start.UnixMilli() || a.Series[0].Requests != 5 || a.Series[0].Cost != 7 || a.Series[1].Requests != 3 || a.Series[1].Cost != 3 {
		t.Errorf("trend: %+v", a.Series)
	}
}

func TestPlanEfficiencyIsolatesProviderModelEffortAndCountsSplitCallsOnce(t *testing.T) {
	p, _ := startPluginWith(t, "price_overrides:\n  plan-test:\n    input: 1\n    output: 2\n")
	start := time.Date(2026, 11, 10, 0, 0, 0, 0, time.UTC)
	row := func(id string, second, latency int64) store.Row {
		r := usageRow(id, start.Add(time.Duration(second)*time.Second))
		r.AuthIndex, r.TraceID, r.ResponseModel, r.ReasoningEffort = "a", "shared", "plan-test", "high"
		r.UncachedInput, r.OutputNonReasoning, r.LatencyMs = 1_000_000, 0, latency
		return r
	}
	failed, other, unset, foreign, missing := row("fail", 3, 50), row("other", 4, 60), row("unset", 5, 70), row("foreign", 6, 80), row("missing", 7, 90)
	failed.Failed, other.AuthIndex, unset.ReasoningEffort, foreign.Provider, missing.ResponseModel = true, "b", "", "claude", "unpriced-model"
	insertRows(t, p, row("one", 1, 100), row("split", 1, 300), row("two", 2, 500), failed, other, unset, foreign, missing)
	var got struct {
		Rows []struct {
			Provider, Model, Effort string
			Requests                int
			Cost                    float64 `json:"cost_usd"`
			Median                  float64 `json:"median_ms"`
			P90                     float64 `json:"p90_ms"`
			Unpriced                int64   `json:"unpriced_tokens"`
		}
	}
	callManagementJSON(t, p, "plan-efficiency", url.Values{"from": {strconv.FormatInt(start.UnixMilli(), 10)}, "to": {strconv.FormatInt(start.Add(time.Minute).UnixMilli(), 10)}, "account": {"a"}}, &got)
	if len(got.Rows) != 4 {
		t.Fatalf("rows: %+v", got.Rows)
	}
	for _, r := range got.Rows {
		switch {
		case r.Model == "unpriced-model":
			if r.Unpriced != 1_000_000 {
				t.Errorf("missing price: %+v", r)
			}
		case r.Provider == "claude", r.Effort == "unset":
			if r.Requests != 1 {
				t.Errorf("wrong grouping: %+v", r)
			}
		default:
			if r.Provider != "codex" || r.Model != "plan-test" || r.Effort != "high" || r.Requests != 2 || r.Median != 400 || r.P90 != 480 || r.Cost != 3 {
				t.Errorf("split call: %+v", r)
			}
		}
	}
}
