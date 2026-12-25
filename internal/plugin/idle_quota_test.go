package plugin

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/marcusgrando/cpa-analytics/internal/query"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

const idleTestToken = "secret-idle-token"

// idleHost serves credentials and usage answers, and records every upstream call.
type idleHost struct {
	mu     sync.Mutex
	files  []pluginapi.HostAuthFileEntry
	creds  map[string]string
	answer func(url string) pluginapi.HTTPResponse
	calls  []pluginapi.HTTPRequest
	logs   []string
}

func (h *idleHost) Call(method string, req []byte) ([]byte, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	switch method {
	case pluginabi.MethodHostLog:
		h.logs = append(h.logs, string(req))
	case pluginabi.MethodHostAuthList:
		return json.Marshal(map[string]any{"files": h.files})
	case pluginabi.MethodHostAuthGet:
		var r pluginapi.HostAuthGetRequest
		if err := json.Unmarshal(req, &r); err != nil {
			return nil, err
		}
		return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: r.AuthIndex, JSON: json.RawMessage(h.creds[r.AuthIndex])})
	case pluginabi.MethodHostHTTPDo:
		var r pluginapi.HTTPRequest
		if err := json.Unmarshal(req, &r); err != nil {
			return nil, err
		}
		if r.URL != claudeUsageURL && r.URL != codexUsageURL {
			return json.Marshal(pluginapi.HTTPResponse{StatusCode: http.StatusNotFound})
		}
		h.calls = append(h.calls, r)
		return json.Marshal(h.answer(r.URL))
	}
	return []byte("{}"), nil
}

func (h *idleHost) callCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.calls)
}

func claudeUsage(pct float64, reset time.Time) pluginapi.HTTPResponse {
	return pluginapi.HTTPResponse{StatusCode: http.StatusOK, Body: fmt.Appendf(nil,
		`{"limits":[{"kind":"session","percent":3,"resets_at":null},{"kind":"weekly_all","percent":%g,"resets_at":%q}]}`,
		pct, reset.Format(time.RFC3339Nano))}
}

// startIdle registers the plugin on a real database and returns its idle
// poller with a clock the test moves.
func startIdle(t *testing.T, h *idleHost) (*Plugin, *idleQuotaPoller, func(time.Time)) {
	t.Helper()
	p := New(h)
	t.Cleanup(p.Close)
	cfg := "db_path: " + filepath.Join(t.TempDir(), "idle.db") + "\n"
	raw, _ := json.Marshal(lifecycleRequest{ConfigYAML: []byte(cfg), SchemaVersion: pluginabi.SchemaVersion})
	if out := p.Handle(pluginabi.MethodPluginRegister, raw); !strings.Contains(string(out), `"ok":true`) {
		t.Fatalf("register failed: %s", out)
	}
	p.mu.Lock()
	ip := p.idlePoller
	p.mu.Unlock()
	return p, ip, ip.setClock
}

func recordClaude(t *testing.T, p *Plugin, id string, at time.Time, utilization string, reset time.Time) {
	t.Helper()
	before := p.Health().Writer.Written
	raw, _ := json.Marshal(pluginapi.UsageRecord{
		RequestID: id, TraceID: id, RequestedAt: at, Provider: "claude", Model: "claude-opus-5-6",
		AuthIndex: "cl-1", Generate: true,
		ResponseHeaders: http.Header{
			"Anthropic-Ratelimit-Unified-7d-Utilization": {utilization},
			"Anthropic-Ratelimit-Unified-7d-Reset":       {fmt.Sprint(reset.Unix())},
		},
	})
	if out := p.Handle(pluginabi.MethodUsageHandle, raw); !strings.Contains(string(out), `"ok":true`) {
		t.Fatalf("usage.handle failed: %s", out)
	}
	for deadline := time.Now().Add(5 * time.Second); p.Health().Writer.Written == before; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the usage row was not written")
		}
	}
}

func historyOf(t *testing.T, p *Plugin, from, to time.Time) []query.HistoryAccount {
	t.Helper()
	var hist query.HistoryResult
	callManagementJSON(t, p, "limit-history", url.Values{
		"from": {itoa64(from.UnixMilli())}, "to": {itoa64(to.UnixMilli())}}, &hist)
	return hist.Accounts
}

var idleT0 = time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

func claudeHost() *idleHost {
	return &idleHost{
		files: []pluginapi.HostAuthFileEntry{{AuthIndex: "cl-1", Provider: "claude"}},
		creds: map[string]string{"cl-1": `{"access_token":"` + idleTestToken + `"}`},
	}
}

func TestIdleAccountIsCheckedOnlyWithoutARecentReading(t *testing.T) {
	oldReset, newReset := idleT0.Add(48*time.Hour), idleT0.Add(7*24*time.Hour+20*time.Minute)
	h := claudeHost()
	h.answer = func(string) pluginapi.HTTPResponse { return claudeUsage(2, newReset) }
	p, ip, at := startIdle(t, h)

	recordClaude(t, p, "r1", idleT0, "0.15", oldReset)
	at(idleT0.Add(29 * time.Minute))
	ip.poll()
	if n := h.callCount(); n != 0 {
		t.Fatalf("calls with a reading 29 min old = %d, want 0", n)
	}
	at(idleT0.Add(31 * time.Minute))
	ip.poll()
	at(idleT0.Add(36 * time.Minute))
	ip.poll()
	if n := h.callCount(); n != 1 {
		t.Fatalf("calls after 31 and 36 min = %d, want 1", n)
	}
	call := h.calls[0]
	if call.Method != http.MethodGet || call.URL != claudeUsageURL ||
		call.Headers.Get("Authorization") != "Bearer "+idleTestToken || call.Headers.Get("Anthropic-Beta") != claudeOAuthBeta {
		t.Errorf("unexpected usage call: %s %s", call.Method, call.URL)
	}

	// The checked reading joins the header readings of the same account.
	got := historyOf(t, p, idleT0.Add(-time.Hour), idleT0.Add(time.Hour))
	if len(got) != 1 || len(got[0].Points) != 2 {
		t.Fatalf("history = %+v, want one account with two points", got)
	}
	want := query.HistoryPoint{T: idleT0.Add(31 * time.Minute).UnixMilli(), WeeklyPct: 2, WeeklyReset: newReset.UnixMilli()}
	if got[0].Points[1] != want {
		t.Errorf("checked point = %+v, want %+v", got[0].Points[1], want)
	}

	// Traffic resumes: the header reading postpones the next check.
	recordClaude(t, p, "r2", idleT0.Add(50*time.Minute), "0.03", newReset)
	at(idleT0.Add(70 * time.Minute))
	ip.poll()
	if n := h.callCount(); n != 1 {
		t.Errorf("calls after new traffic = %d, want 1", n)
	}
	for _, line := range h.logs {
		if strings.Contains(line, idleTestToken) {
			t.Errorf("token leaked into host.log: %s", line)
		}
	}
}

func TestIdleChecksBackOffAndReportRepeatedFailures(t *testing.T) {
	h := claudeHost()
	retryAfter := ""
	h.answer = func(string) pluginapi.HTTPResponse {
		return pluginapi.HTTPResponse{StatusCode: http.StatusTooManyRequests, Headers: http.Header{"Retry-After": {retryAfter}}}
	}
	p, ip, at := startIdle(t, h)
	now := idleT0
	step := func(wait time.Duration, wantCalls int) {
		t.Helper()
		now = now.Add(wait)
		at(now)
		ip.poll()
		if n := h.callCount(); n != wantCalls {
			t.Fatalf("calls at %s = %d, want %d", now.Sub(idleT0), n, wantCalls)
		}
	}
	retryAfter = "0"
	step(0, 1)
	step(29*time.Minute, 1)
	retryAfter = "7200"
	step(time.Minute, 2)
	if e := p.Health().IdleQuota.LastError; e != "" {
		t.Errorf("two failures are still being retried, got health error %q", e)
	}
	step(119*time.Minute, 2)
	retryAfter = ""
	step(time.Minute, 3)
	if e := p.Health().IdleQuota.LastError; !strings.Contains(e, "claude cl-1") || !strings.Contains(e, "HTTP 429") {
		t.Errorf("health error = %q, want the account and the status", e)
	}
	step(119*time.Minute, 3)
	h.mu.Lock()
	h.answer = func(string) pluginapi.HTTPResponse { return claudeUsage(5, idleT0.Add(100*time.Hour)) }
	h.mu.Unlock()
	step(time.Minute, 4)
	if e := p.Health().IdleQuota.LastError; e != "" {
		t.Errorf("health error after a success = %q", e)
	}
}

func TestIdleChecksSkipCredentialsTheyCannotUse(t *testing.T) {
	entry := func(id, provider string) pluginapi.HostAuthFileEntry {
		return pluginapi.HostAuthFileEntry{AuthIndex: id, Provider: provider}
	}
	off, runtime := entry("off", "claude"), entry("runtime", "claude")
	off.Disabled, runtime.RuntimeOnly = true, true
	ok := `{"access_token":"` + idleTestToken + `","account_id":"ws-1"}`
	h := &idleHost{
		files: []pluginapi.HostAuthFileEntry{off, runtime, entry("proxied", "claude"), entry("expired", "claude"),
			entry("key", "claude"), entry("other", "xai"), entry("cx-1", "codex")},
		creds: map[string]string{
			"off": ok, "runtime": ok, "other": ok, "cx-1": ok,
			"proxied": `{"access_token":"x","proxy_url":"socks5://10.0.0.1:1080"}`,
			"expired": `{"access_token":"x","expired":"2026-12-25T11:59:59Z"}`,
			"key":     `{"api_key":"x"}`,
		},
		answer: func(string) pluginapi.HTTPResponse {
			return pluginapi.HTTPResponse{StatusCode: http.StatusOK, Body: fmt.Appendf(nil,
				`{"rate_limit":{"primary_window":{"used_percent":9,"limit_window_seconds":18000,"reset_at":1},"secondary_window":{"used_percent":40,"limit_window_seconds":604800,"reset_at":%d}}}`,
				idleT0.Add(50*time.Hour).Unix())}
		},
	}
	p, ip, at := startIdle(t, h)
	at(idleT0)
	ip.poll()
	if n := h.callCount(); n != 1 {
		t.Fatalf("calls = %d, want only the Codex account", n)
	}
	if c := h.calls[0]; c.URL != codexUsageURL || c.Headers.Get("Chatgpt-Account-Id") != "ws-1" {
		t.Errorf("unexpected Codex call: %s %v", c.URL, c.Headers.Get("Chatgpt-Account-Id"))
	}
	got := historyOf(t, p, idleT0.Add(-time.Hour), idleT0.Add(time.Hour))
	if len(got) != 1 || got[0].AuthIndex != "cx-1" || got[0].Provider != "codex" || got[0].Points[0].WeeklyPct != 40 {
		t.Errorf("history = %+v", got)
	}
	if e := p.Health().IdleQuota.LastError; e != "" {
		t.Errorf("skipped credentials are not failures, got %q", e)
	}
}

func TestParseRetryAfter(t *testing.T) {
	for raw, want := range map[string]time.Duration{
		"": 0, "soon": 0, "-5": 0, "90": 90 * time.Second, "9223372036854775807": idleQuotaMaxRetry,
		idleT0.Add(time.Hour).Format(http.TimeFormat):  time.Hour,
		idleT0.Add(-time.Hour).Format(http.TimeFormat): 0,
	} {
		if got := parseRetryAfter(raw, idleT0); got != want {
			t.Errorf("parseRetryAfter(%q) = %s, want %s", raw, got, want)
		}
	}
}

func TestParseIdleUsage(t *testing.T) {
	now := idleT0
	full := now.Add(7 * 24 * time.Hour)
	for name, tc := range map[string]struct {
		provider, body string
		pct            float64
		reset          int64
		none, bad      bool
	}{
		"claude fallback":             {provider: "claude", body: `{"seven_day":{"utilization":12.5,"resets_at":"2026-12-27T00:00:00.5+00:00"}}`, pct: 12.5, reset: time.Date(2026, 12, 27, 0, 0, 0, 5e8, time.UTC).UnixMilli()},
		"claude without a reset":      {provider: "claude", body: `{"limits":[{"kind":"weekly_all","percent":0,"resets_at":null}]}`},
		"claude scoped is not weekly": {provider: "claude", body: `{"limits":[{"kind":"session","percent":1},{"kind":"weekly_scoped","percent":80}]}`, none: true},
		"claude missing percent":      {provider: "claude", body: `{"limits":[{"kind":"weekly_all"}]}`, bad: true},
		"claude negative":             {provider: "claude", body: `{"limits":[{"kind":"weekly_all","percent":-1}]}`, bad: true},
		"claude empty":                {provider: "claude", body: `{}`, bad: true},
		"not json":                    {provider: "claude", body: `<html>`, bad: true},
		"codex not started":           {provider: "codex", body: fmt.Sprintf(`{"rate_limit":{"primary_window":{"used_percent":0,"limit_window_seconds":604800,"reset_at":%d}}}`, full.Unix())},
		"codex unused but started":    {provider: "codex", body: fmt.Sprintf(`{"rate_limit":{"primary_window":{"used_percent":0,"limit_window_seconds":604800,"reset_at":%d}}}`, full.Add(-time.Hour).Unix()), reset: full.Add(-time.Hour).UnixMilli()},
		"codex monthly only":          {provider: "codex", body: `{"rate_limit":{"primary_window":{"used_percent":7,"limit_window_seconds":2592000,"reset_at":1}}}`, none: true},
		"codex empty":                 {provider: "codex", body: `{"rate_limit":null}`, bad: true},
	} {
		t.Run(name, func(t *testing.T) {
			got, err := parseIdleUsage(tc.provider, []byte(tc.body), now)
			if (err != nil) != tc.bad {
				t.Fatalf("err = %v, want error %v", err, tc.bad)
			}
			if tc.bad || tc.none {
				if got != nil {
					t.Fatalf("reading = %+v, want none", got)
				}
				return
			}
			if got == nil || got.usedPct != tc.pct || got.resetAt.Int64 != tc.reset || got.resetAt.Valid != (tc.reset > 0) {
				t.Fatalf("reading = %+v, want %g until %d", got, tc.pct, tc.reset)
			}
		})
	}
}

func FuzzParseIdleUsage(f *testing.F) {
	f.Add("claude", []byte(`{"limits":[{"kind":"weekly_all","percent":15,"resets_at":"2026-12-27T00:00:00Z"}]}`))
	f.Add("claude", []byte(`{"seven_day":{"utilization":1e308,"resets_at":"0001-01-01T00:00:00Z"}}`))
	f.Add("codex", []byte(`{"rate_limit":{"secondary_window":{"used_percent":40,"limit_window_seconds":604800,"reset_at":9223372036854775807}}}`))
	f.Fuzz(func(t *testing.T, provider string, body []byte) {
		got, err := parseIdleUsage(provider, body, idleT0)
		if got == nil {
			return
		}
		if err != nil || got.usedPct < 0 || math.IsInf(got.usedPct, 0) || math.IsNaN(got.usedPct) || (got.resetAt.Valid && got.resetAt.Int64 <= 0) {
			t.Fatalf("invalid reading %+v, err %v from %q", got, err, body)
		}
	})
}
