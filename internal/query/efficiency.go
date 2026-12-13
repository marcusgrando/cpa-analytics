package query

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/marcusgrando/cpa-analytics/internal/pricing"
)

type EfficiencyRow struct {
	Provider       string  `json:"provider"`
	Model          string  `json:"model"`
	Group          string  `json:"group,omitempty"`
	Effort         string  `json:"effort"`
	Requests       int     `json:"requests"`
	CostUSD        float64 `json:"cost_usd"`
	UnpricedTokens int64   `json:"unpriced_tokens"`
	MedianMs       float64 `json:"median_ms"`
	P90Ms          float64 `json:"p90_ms"`
}

type EfficiencyResult struct {
	Rows []EfficiencyRow `json:"rows"`
}

// PlanEfficiency uses the same per-model split-billing rule as Drift. JSON
// keeps arbitrary provider and model names distinct without a reserved separator.
func PlanEfficiency(db *sql.DB, f Filter, table *pricing.Table) (EfficiencyResult, error) {
	const group = "json_array(provider, (" + modelExpr + "), (" + effortExpr + "))"
	calls, err := perRequestPriced(db, f, table, group)
	if err != nil {
		return EfficiencyResult{}, fmt.Errorf("plan efficiency: %w", err)
	}
	type sample struct {
		row     EfficiencyRow
		latency []float64
	}
	byKey := map[string]*sample{}
	for _, call := range calls {
		s := byKey[call.key]
		if s == nil {
			var keys [3]string
			if err := json.Unmarshal([]byte(call.key), &keys); err != nil {
				return EfficiencyResult{}, fmt.Errorf("plan efficiency group: %w", err)
			}
			s = &sample{row: EfficiencyRow{Provider: keys[0], Model: keys[1], Effort: keys[2]}}
			if strings.EqualFold(s.row.Provider, "antigravity") {
				s.row.Group, _ = antigravityModelGroup(s.row.Model)
			}
			byKey[call.key] = s
		}
		s.row.Requests++
		s.row.CostUSD += call.costUSD
		if table == nil {
			s.row.UnpricedTokens += call.tokens.total()
		} else {
			s.row.UnpricedTokens += call.unpricedTokens
		}
		s.latency = append(s.latency, float64(call.latencyMs))
	}
	out := EfficiencyResult{Rows: make([]EfficiencyRow, 0, len(byKey))}
	for _, s := range byKey {
		s.row.MedianMs = percentile(s.latency, .5)
		s.row.P90Ms = percentile(s.latency, .9)
		out.Rows = append(out.Rows, s.row)
	}
	sort.Slice(out.Rows, func(i, j int) bool {
		a, b := out.Rows[i], out.Rows[j]
		if a.Requests != b.Requests {
			return a.Requests > b.Requests
		}
		if a.Provider != b.Provider {
			return a.Provider < b.Provider
		}
		if a.Model != b.Model {
			return a.Model < b.Model
		}
		return a.Effort < b.Effort
	})
	return out, nil
}
