package query

import (
	"database/sql"
	"fmt"
	"sort"
	"time"

	"github.com/marcusgrando/cpa-analytics/internal/pricing"
)

type TrafficHour struct {
	T      int64 `json:"t"`
	Day    int   `json:"day"`
	Hour   int   `json:"hour"`
	Calls  int64 `json:"calls"`
	Failed int64 `json:"failed"`
	Tokens int64 `json:"tokens"`
}

type TrafficResult struct {
	Rows []TrafficHour `json:"rows"`
}

// Traffic counts attempts, including failures, once across split bills.
func Traffic(db *sql.DB, f Filter) (TrafficResult, error) {
	where, args := f.where(true)
	rows, err := db.Query(`SELECT `+f.bucketSQL(hourMillis)+`, COUNT(DISTINCT `+callExpr+`),
		COUNT(DISTINCT CASE WHEN failed=1 THEN `+callExpr+` END),
		SUM(`+inputExpr+` + output_non_reasoning + output_reasoning + unclassified)
		FROM requests WHERE `+where+` GROUP BY 1 ORDER BY 1`, args...)
	if err != nil {
		return TrafficResult{}, fmt.Errorf("hourly traffic: %w", err)
	}
	defer rows.Close()
	res := TrafficResult{Rows: []TrafficHour{}}
	for rows.Next() {
		var h TrafficHour
		if err := rows.Scan(&h.T, &h.Calls, &h.Failed, &h.Tokens); err != nil {
			return TrafficResult{}, fmt.Errorf("hourly traffic scan: %w", err)
		}
		local := time.UnixMilli(h.T + f.offsetMillis()).UTC()
		h.Day, h.Hour = int(local.Weekday()), local.Hour()
		res.Rows = append(res.Rows, h)
	}
	if err := rows.Err(); err != nil {
		return TrafficResult{}, fmt.Errorf("hourly traffic rows: %w", err)
	}
	return res, nil
}

type Session struct {
	ID            string  `json:"id"`
	Provider      string  `json:"provider"`
	Key           string  `json:"api_key_hash"`
	Parent        string  `json:"parent"`
	Start         int64   `json:"start"`
	Duration      int64   `json:"duration_ms"`
	Calls         int     `json:"calls"`
	Failed        int     `json:"failed"`
	Tokens        int64   `json:"tokens"`
	Unpriced      int64   `json:"unpriced_tokens"`
	Cost          float64 `json:"cost_usd"`
	Children      int     `json:"children"`
	ChildCost     float64 `json:"child_usd"`
	ChildUnpriced int64   `json:"child_unpriced"`
	Switches      int     `json:"switches"`
	Rewritten     int64   `json:"rewritten_tokens"`
	Peak          int64   `json:"peak"`
	Context       []int64 `json:"context"`
}

type SessionResult struct {
	Total      int        `json:"total"`
	Calls      int        `json:"calls"`
	Unassigned int        `json:"unassigned"`
	Cost       float64    `json:"cost_usd"`
	Unpriced   int64      `json:"unpriced_tokens"`
	TopTen     float64    `json:"top_ten_usd"`
	Rows       []*Session `json:"rows"`
}

type sessionKey struct{ provider, key, id string }

// Sessions uses direct cost for ranking. A child's spend is shown alongside
// its parent's own total, never added to it or to the top-ten share twice.
func Sessions(db *sql.DB, f Filter, table *pricing.Table) (SessionResult, error) {
	where, args := f.where(true)
	// A split call fails if any record failed. Sort failures first so the
	// whole call can be excluded from account affinity in one pass.
	rows, err := db.Query(`SELECT provider, api_key_hash, session_id, parent_session_id, requested_at, `+callExpr+` AS call_id,
		latency_ms, failed, generate, auth_index, (`+modelExpr+`), (`+tierExpr+`),
		uncached_input, cache_read, cache_write, output_non_reasoning, output_reasoning, unclassified
		FROM requests WHERE `+where+` ORDER BY provider, api_key_hash, session_id, requested_at, call_id, failed DESC, id`, args...)
	if err != nil {
		return SessionResult{}, fmt.Errorf("sessions: %w", err)
	}
	defer rows.Close()
	res := SessionResult{Rows: []*Session{}}
	p := newPricer(table)
	index := map[sessionKey]*Session{}
	var current *Session
	var previousCall string
	var callInput int64
	var callFailed bool
	var switched map[string]bool
	var stride int
	var lastAccounts map[string]string
	for rows.Next() {
		var key sessionKey
		var parent, call, account, model, tier string
		var at, latency int64
		var failed, generate bool
		var tok Tokens
		dest := append([]any{&key.provider, &key.key, &key.id, &parent, &at, &call, &latency, &failed, &generate, &account, &model, &tier}, tok.scanTargets()...)
		if err := rows.Scan(dest...); err != nil {
			return SessionResult{}, fmt.Errorf("session scan: %w", err)
		}
		cost, quality := p.price(model, tier, tok.input(), tok)
		res.Cost += cost
		res.Unpriced += quality.UnpricedTokens
		// Unattributed calls still contribute to the denominator. Without a
		// client key the same session ID could belong to unrelated callers.
		if key.id == "" || key.key == "" {
			if previousCall != call || current != nil {
				res.Unassigned++
				res.Calls++
			}
			current, previousCall = nil, call
			continue
		}
		s := index[key]
		if s == nil {
			s = &Session{ID: key.id, Provider: key.provider, Key: key.key, Start: at}
			if parent != key.id {
				s.Parent = parent
			}
			index[key] = s
			res.Rows = append(res.Rows, s)
		}
		if s != current {
			current, previousCall, stride = s, "", 1
			lastAccounts = map[string]string{}
			switched = map[string]bool{}
		}
		if s.Parent != parent {
			s.Parent = ""
		}
		if previousCall != call {
			previousCall = call
			callInput, callFailed = 0, failed
			clear(switched)
			res.Calls++
			s.Calls++
			if failed {
				s.Failed++
			}
			// Merge adjacent buckets without losing an input spike on a long session.
			if len(s.Context) == 48 && (s.Calls-1)%stride == 0 {
				for i := 0; i < 24; i++ {
					s.Context[i] = max(s.Context[2*i], s.Context[2*i+1])
				}
				s.Context = s.Context[:24]
				stride *= 2
			}
			if (s.Calls-1)%stride == 0 {
				s.Context = append(s.Context, 0)
			}
		}
		s.Duration = max(s.Duration, at-s.Start+latency)
		s.Cost += cost
		s.Unpriced += quality.UnpricedTokens
		s.Tokens += tok.total()
		callInput += tok.input()
		s.Context[len(s.Context)-1] = max(s.Context[len(s.Context)-1], callInput)
		if generate && !callFailed && account != "" {
			if last := lastAccounts[model]; last != "" && last != account {
				s.Switches++
				switched[model] = true
			}
			if switched[model] {
				s.Rewritten += tok.CacheWrite
			}
			lastAccounts[model] = account
		}
		s.Peak = max(s.Peak, callInput)
	}
	if err := rows.Err(); err != nil {
		return SessionResult{}, fmt.Errorf("session rows: %w", err)
	}
	for _, s := range res.Rows {
		if s.Parent != "" {
			if parent := index[sessionKey{s.Provider, s.Key, s.Parent}]; parent != nil {
				parent.Children++
				parent.ChildCost += s.Cost
				parent.ChildUnpriced += s.Unpriced
			}
		}
	}
	sort.SliceStable(res.Rows, func(i, j int) bool {
		a, b := res.Rows[i], res.Rows[j]
		if a.Cost != b.Cost {
			return a.Cost > b.Cost
		}
		return a.Start > b.Start
	})
	res.Total = len(res.Rows)
	res.Rows = res.Rows[:min(50, res.Total)]
	for _, s := range res.Rows[:min(10, res.Total)] {
		res.TopTen += s.Cost
	}
	return res, nil
}
