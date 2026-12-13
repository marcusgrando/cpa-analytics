package plugin

import (
	"database/sql"
	"math"
	"net/url"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/marcusgrando/cpa-analytics/internal/store"
)

func insightRows(t *testing.T) (*Plugin, url.Values) {
	t.Helper()
	p, _ := startPluginWith(t, "price_overrides:\n  sample:\n    input: 1\n    output: 2\n    cache_read: 0.25\n    cache_write: 1.5\n")
	root := usageRow("a", time.UnixMilli(3600000))
	root.SessionID, root.APIKeyHash, root.AuthIndex, root.ResponseModel = "s", "alpha", "first", "sample"
	root.UncachedInput, root.OutputNonReasoning, root.CacheWrite = 1000000, 0, 1000000
	root.LimitSessionPct = sql.NullFloat64{Valid: true, Float64: 22}
	root.LimitSessionReset = sql.NullInt64{Valid: true, Int64: 18000000}
	root.LimitWeeklyPct = sql.NullFloat64{Valid: true, Float64: 80}
	root.LimitWeeklyReset = sql.NullInt64{Valid: true, Int64: 604800000}
	split := root
	split.RequestID, split.UncachedInput, split.CacheWrite, split.CacheRead = "split", 0, 0, 1000000
	turn := root
	turn.RequestID, turn.RequestedAt, turn.AuthIndex, turn.LatencyMs = "b", 3660000, "second", 1500
	child := turn
	child.RequestID, child.RequestedAt, child.SessionID, child.ParentSessionID = "c", 3720000, "sub", "s"
	child.Failed, child.StatusCode = true, 429
	other := root
	other.RequestID, other.TraceID, other.APIKeyHash, other.ParentSessionID = "d", "other", "beta", "s"
	missing := root
	missing.RequestID, missing.TraceID, missing.SessionID = "e", "empty", ""
	insertRows(t, p, root, split, turn, child, other, missing)
	return p, url.Values{"from": {"3600000"}, "to": {"7200000"}, "tz": {"-120"}}
}

func TestSessionCostsStayWithinClientKeys(t *testing.T) {
	p, q := insightRows(t)
	var got struct {
		Total, Unassigned int
		Top               float64 `json:"top_ten_usd"`
		Cost              float64 `json:"cost_usd"`
		Rows              []struct {
			ID                        string
			Calls, Switches, Children int
			ChildCost                 float64 `json:"child_usd"`
			Written                   int64   `json:"rewritten_tokens"`
			Duration                  int64   `json:"duration_ms"`
			Tokens                    int64
			Cost                      float64 `json:"cost_usd"`
			Context                   []int64
		}
	}
	callManagementJSON(t, p, "sessions", q, &got)
	if got.Total != 3 || got.Unassigned != 1 || got.Cost != 12.75 || got.Top != 10.25 || len(got.Rows) != 3 {
		t.Fatalf("coverage %+v", got)
	}
	a := got.Rows[0]
	if a.ID != "s" || a.Calls != 2 || a.Tokens != 5000000 || a.Children != 1 || a.ChildCost != 2.5 || a.Switches != 1 || a.Written != 1000000 || a.Duration != 61500 || a.Cost != 5.25 || len(a.Context) != 2 || a.Context[0] != 3000000 || a.Context[1] != 2000000 {
		t.Fatalf("session %+v", a)
	}
	q.Set("api_key", "beta")
	callManagementJSON(t, p, "sessions", q, &got)
	if got.Total != 1 || got.Rows[0].Children != 0 || got.Rows[0].Cost != 2.5 {
		t.Fatalf("foreign user %+v", got)
	}
}

func TestTrafficCountsCallsAndLocalHour(t *testing.T) {
	p, q := insightRows(t)
	q.Set("api_key", "alpha")
	var got struct {
		Rows []struct{ Day, Hour, Calls, Failed, Tokens int }
	}
	callManagementJSON(t, p, "traffic", q, &got)
	if len(got.Rows) != 1 || got.Rows[0].Day != 3 || got.Rows[0].Hour != 23 || got.Rows[0].Calls != 4 || got.Rows[0].Failed != 1 || got.Rows[0].Tokens != 9000000 {
		t.Fatalf("Wednesday 23:00 %+v", got)
	}
}

func TestSummarySeparatesWritesFromReadSavings(t *testing.T) {
	p, q := insightRows(t)
	var got struct {
		Totals struct {
			Gross float64 `json:"cache_savings_usd"`
			Net   float64 `json:"net_cache_savings_usd"`
			Mix   []struct {
				Input, Output float64
				Records       int
				Model, Effort string
			}
		}
	}
	callManagementJSON(t, p, "summary", q, &got)
	s := got.Totals
	if s.Gross != 0.75 || math.Abs(s.Net+1.75) > 1e-10 || len(s.Mix) != 1 || s.Mix[0].Input != 11 || s.Mix[0].Records != 6 || s.Mix[0].Model != "sample" || s.Mix[0].Effort != "unset" {
		t.Fatalf("totals %+v", s)
	}
}

func TestShortHistoryKeepsPolledAndHeaderResetsSeparate(t *testing.T) {
	p, q := insightRows(t)
	snap := store.QuotaSnapshot{RecordedAt: 3800000, Provider: "antigravity", AuthIndex: "g", GroupID: "gemini", WindowKind: "session", UsedPct: 77, ResetAt: sql.NullInt64{Valid: true, Int64: 17000000}}
	if err := p.store.InsertQuotaSnapshots([]store.QuotaSnapshot{snap}); err != nil {
		t.Fatal(err)
	}
	var got struct {
		Accounts []struct {
			Provider, Group string
			Points          []struct {
				T, Reset int64
				Used     float64
			}
		}
	}
	callManagementJSON(t, p, "short-history", q, &got)
	if len(got.Accounts) != 3 {
		t.Fatalf("accounts %+v", got)
	}
	for _, a := range got.Accounts {
		if len(a.Points) != 1 {
			t.Fatalf("bucket %+v", a)
		}
		pt := a.Points[0]
		if a.Provider == "antigravity" {
			if pt.Used != 77 || pt.Reset != 17000000 || a.Group != "gemini" {
				t.Fatalf("polled %+v", a)
			}
		} else if pt.Used != 22 || pt.Reset != 18000000 {
			t.Fatalf("header %+v", a)
		}
	}
	q.Set("model", "sample")
	if r := manage(t, p, "GET", "short-history", q); r.StatusCode != 400 {
		t.Fatalf("accepted partial filter %d", r.StatusCode)
	}
}

func TestSessionActivityPreservesPeaksAndBoundsResults(t *testing.T) {
	p, _ := startPlugin(t)
	rows := []store.Row{}
	for i := 0; i < 101; i++ {
		r := usageRow(strconv.Itoa(i), time.UnixMilli(int64(i+1)))
		r.APIKeyHash, r.SessionID = "client", "long"
		if i == 99 {
			r.UncachedInput = 1000
		}
		rows = append(rows, r)
	}
	split := rows[99]
	split.RequestID = "other-bill"
	insertRows(t, p, append(rows, split)...)
	var report struct {
		Rows []struct {
			Calls, Peak int
			Context     []int
		}
	}
	callManagementJSON(t, p, "sessions", url.Values{"from": {"0"}, "to": {"1000"}}, &report)
	if len(report.Rows) != 1 || report.Rows[0].Peak != 2000 || report.Rows[0].Calls != 101 || len(report.Rows[0].Context) > 48 || !slices.Contains(report.Rows[0].Context, 2000) {
		t.Fatalf("downsampled %+v", report)
	}
}

func TestCycleCapacityNamesMissingPrices(t *testing.T) {
	p, _ := startPluginWith(t, "price_overrides:\n  sample:\n    input: 1\n    output: 2\n")
	var rows []store.Row
	for i, model := range []string{"sample", "sample", "unpriced-test"} {
		r := usageRow(strconv.Itoa(i), time.UnixMilli(int64(1000+i)))
		r.AuthIndex, r.Model, r.UncachedInput, r.OutputNonReasoning = "one", model, 1000000, 0
		r.LimitWeeklyReset = sql.NullInt64{Valid: true, Int64: 2000}
		r.LimitWeeklyPct = sql.NullFloat64{Valid: true, Float64: float64(10 * i)}
		rows = append(rows, r)
	}
	insertRows(t, p, rows...)
	var report struct {
		Cycles []struct {
			Unpriced int     `json:"unpriced_tokens"`
			Capacity float64 `json:"full_calls"`
		}
	}
	callManagementJSON(t, p, "limit-leftover", url.Values{"from": {"0"}, "to": {"3000"}}, &report)
	if len(report.Cycles) != 1 || report.Cycles[0].Unpriced != 1000000 || report.Cycles[0].Capacity != 10 {
		t.Fatalf("capacity %+v", report)
	}
}

func TestEfficiencyUsesPlanQuotaGroups(t *testing.T) {
	p, _ := startPlugin(t)
	for i, model := range []string{"gemini-4-argon", "claude-4", "gpt-5"} {
		r := usageRow(model, time.UnixMilli(int64(i+1)))
		r.Provider, r.Model = "antigravity", model
		insertRows(t, p, r)
	}
	var report struct {
		Rows []struct{ Model, Group string }
	}
	callManagementJSON(t, p, "plan-efficiency", url.Values{"from": {"0"}, "to": {"5000"}}, &report)
	if len(report.Rows) != 3 {
		t.Fatal(report)
	}
	for _, r := range report.Rows {
		want := "claude-and-gpt"
		if r.Model == "gemini-4-argon" {
			want = "gemini"
		}
		if r.Group != want {
			t.Errorf("model %s got %q want %q", r.Model, r.Group, want)
		}
	}
}

func TestSessionRankingSeparatesUnknownKeysAndKeepsGlobalTotals(t *testing.T) {
	p, _ := startPluginWith(t, "price_overrides:\n  sample:\n    input: 1\n    output: 2\n")
	var rows []store.Row
	for i := 1; i <= 54; i++ {
		r := usageRow(strconv.Itoa(i), time.UnixMilli(int64(i)))
		r.SessionID, r.APIKeyHash = r.RequestID, "alpha"
		r.Model, r.UncachedInput, r.OutputNonReasoning = "sample", 1000000*int64(i), 0
		if i == 54 {
			r.APIKeyHash = ""
			r.ParentSessionID = "53"
		}
		if i == 52 {
			r.APIKeyHash = "beta"
			r.ParentSessionID = "53"
		}
		rows = append(rows, r)
	}
	insertRows(t, p, rows...)
	var report struct {
		Total, Calls, Unassigned int
		Top                      float64 `json:"top_ten_usd"`
		Cost                     float64 `json:"cost_usd"`
		Rows                     []struct {
			ID       string
			Children int
		}
	}
	callManagementJSON(t, p, "sessions", url.Values{"from": {"0"}, "to": {"1000"}}, &report)
	if len(report.Rows) != 50 || report.Total != 53 || report.Calls != 54 || report.Unassigned != 1 ||
		report.Top != 485 || report.Cost != 1485 || report.Rows[0].ID != "53" || report.Rows[0].Children != 0 || report.Rows[49].ID != "4" {
		t.Fatalf("rank and coverage %+v", report)
	}
}

func TestSplitFailureCountsOnceAcrossTrafficAndSessions(t *testing.T) {
	p, _ := startPlugin(t)
	first := usageRow("first", time.UnixMilli(1000))
	first.APIKeyHash, first.SessionID = "key", "one"
	part := first
	part.RequestID, part.Failed, part.StatusCode = "second", true, 429
	other := part
	other.RequestID = "third"
	insertRows(t, p, first, part, other)
	q := url.Values{"from": {"0"}, "to": {"2000"}}
	for _, route := range []string{"sessions", "traffic"} {
		var got struct{ Rows []struct{ Calls, Failed int } }
		callManagementJSON(t, p, route, q, &got)
		if len(got.Rows) != 1 || got.Rows[0].Calls != 1 || got.Rows[0].Failed != 1 {
			t.Errorf("%s: %+v", route, got)
		}
	}
}
