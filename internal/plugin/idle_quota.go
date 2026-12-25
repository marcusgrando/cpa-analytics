package plugin

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/marcusgrando/cpa-analytics/internal/store"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

const (
	claudeUsageURL  = "https://api.anthropic.com/api/oauth/usage"
	claudeOAuthBeta = "oauth-2025-04-20"
	codexUsageURL   = "https://chatgpt.com/backend-api/wham/usage"

	// idleQuotaAfter is how old an account's last weekly reading must be
	// before a check. Anthropic rate limits its usage endpoint per account and
	// shares that allowance with the owner's own Claude Code sessions, so do
	// not lower this to the Antigravity interval.
	idleQuotaAfter = 30 * time.Minute
	idleQuotaEvery = 5 * time.Minute
	// idleQuotaStartDelay gives CPA time to load its credentials.
	idleQuotaStartDelay = time.Minute
	idleQuotaMaxBackoff = 6 * time.Hour
	idleQuotaMaxRetry   = 24 * time.Hour
	// idleQuotaReportAfter is how many failures in a row reach the health report.
	idleQuotaReportAfter = 3

	weeklyWindow  = 7 * 24 * time.Hour
	monthlyWindow = 30 * 24 * time.Hour
	// unstartedSlack absorbs the delay between an answer and its reading.
	unstartedSlack = 5 * time.Minute
)

// idleQuotaPoller reads the weekly limit of Claude and Codex accounts that
// have no recent reading. Their responses carry the limit in headers, so an
// account with traffic needs no check.
type idleQuotaPoller struct {
	host  Host
	store *store.Store
	logf  func(level, format string, args ...any)

	mu         sync.Mutex
	nowFn      func() time.Time
	accounts   map[string]idleAccount
	listErr    string
	checks     uint64
	readings   uint64
	lastPollAt time.Time

	stop chan struct{}
	done chan struct{}
	once sync.Once
}

// idleAccount is what the poller remembers between checks of one account.
type idleAccount struct {
	nextAt   time.Time
	failures int
	err      string
	failedAt time.Time
}

func newIdleQuotaPoller(host Host, s *store.Store, logf func(string, string, ...any)) *idleQuotaPoller {
	return &idleQuotaPoller{
		host: host, store: s, logf: logf, nowFn: time.Now,
		accounts: map[string]idleAccount{},
		stop:     make(chan struct{}), done: make(chan struct{}),
	}
}

func (ip *idleQuotaPoller) setClock(at time.Time) {
	ip.mu.Lock()
	ip.nowFn = func() time.Time { return at }
	ip.mu.Unlock()
}

func (ip *idleQuotaPoller) now() time.Time {
	ip.mu.Lock()
	defer ip.mu.Unlock()
	return ip.nowFn()
}

func (ip *idleQuotaPoller) run() {
	defer close(ip.done)
	timer := time.NewTimer(idleQuotaStartDelay)
	defer timer.Stop()
	for {
		select {
		case <-ip.stop:
			return
		case <-timer.C:
			ip.poll()
			timer.Reset(idleQuotaEvery)
		}
	}
}

// Stop cancels a running check and waits for it. Safe on a nil poller.
func (ip *idleQuotaPoller) Stop() {
	if ip == nil {
		return
	}
	ip.once.Do(func() { close(ip.stop) })
	<-ip.done
}

// Status reports the poller's health. A failure shows up only once it repeats,
// since a single 429 is retried later and needs no attention.
func (ip *idleQuotaPoller) Status() QuotaPollerStatus {
	if ip == nil {
		return QuotaPollerStatus{}
	}
	ip.mu.Lock()
	defer ip.mu.Unlock()
	st := QuotaPollerStatus{Polls: ip.checks, Snapshots: ip.readings, LastPollAt: ip.lastPollAt, LastError: ip.listErr}
	for _, id := range slices.Sorted(maps.Keys(ip.accounts)) {
		if a := ip.accounts[id]; st.LastError == "" && a.failures >= idleQuotaReportAfter {
			st.LastError, st.LastErrorAt = a.err, a.failedAt
		}
	}
	return st
}

// poll checks each idle account that is due, one at a time.
func (ip *idleQuotaPoller) poll() {
	now := ip.now()
	due, err := ip.dueAccounts(now)
	ip.mu.Lock()
	ip.lastPollAt = now
	ip.listErr = ""
	if err != nil {
		ip.listErr = err.Error()
	}
	ip.mu.Unlock()
	if err != nil {
		ip.logf("warn", "cpa-analytics: idle quota check: %v", err)
		return
	}
	for _, entry := range due {
		select {
		case <-ip.stop:
			return
		default:
			ip.check(entry)
		}
	}
}

// dueAccounts lists the accounts without a recent reading whose wait is over.
func (ip *idleQuotaPoller) dueAccounts(now time.Time) ([]pluginapi.HostAuthFileEntry, error) {
	creds, err := listCredentials(ip.host, "claude", "codex")
	if err != nil {
		return nil, fmt.Errorf("list credentials: %w", err)
	}
	recent, err := ip.store.AccountsWithWeeklyReading(now.Add(-idleQuotaAfter).UnixMilli())
	if err != nil {
		return nil, err
	}
	ip.mu.Lock()
	defer ip.mu.Unlock()
	kept := make(map[string]idleAccount, len(creds))
	var due []pluginapi.HostAuthFileEntry
	for _, c := range creds {
		a := ip.accounts[c.AuthIndex]
		if recent[c.AuthIndex] {
			// Keep nextAt: a provider's Retry-After outlives new traffic.
			a = idleAccount{nextAt: a.nextAt}
		} else if !now.Before(a.nextAt) {
			due = append(due, c)
		}
		kept[c.AuthIndex] = a
	}
	ip.accounts = kept
	return due, nil
}

func (ip *idleQuotaPoller) check(entry pluginapi.HostAuthFileEntry) {
	provider := strings.ToLower(strings.TrimSpace(entry.Provider))
	reading, err := ip.read(provider, entry.AuthIndex)
	now := ip.now()
	if err == nil && reading != nil {
		err = ip.store.InsertQuotaSnapshots([]store.QuotaSnapshot{{
			RecordedAt: now.UnixMilli(), Provider: provider, AuthIndex: entry.AuthIndex,
			WindowKind: "weekly", UsedPct: reading.usedPct, ResetAt: reading.resetAt,
		}})
	}
	if err != nil && ip.stopped() {
		return
	}
	ip.mu.Lock()
	ip.checks++
	if err == nil {
		if reading != nil {
			ip.readings++
		}
		ip.accounts[entry.AuthIndex] = idleAccount{nextAt: now.Add(idleQuotaAfter)}
		ip.mu.Unlock()
		return
	}
	a := ip.accounts[entry.AuthIndex]
	a.failures++
	a.failedAt = now
	a.err = fmt.Sprintf("%s %s: %v", provider, entry.AuthIndex, err)
	a.nextAt = now.Add(idleBackoff(a.failures, err, now))
	ip.accounts[entry.AuthIndex] = a
	ip.mu.Unlock()
	ip.logf("warn", "cpa-analytics: idle quota check: %s, next try at %s", a.err, a.nextAt.UTC().Format(time.RFC3339))
}

func (ip *idleQuotaPoller) stopped() bool {
	select {
	case <-ip.stop:
		return true
	default:
		return false
	}
}

// idleBackoff doubles the wait on each failure in a row, and waits longer when
// the provider asks for it.
func idleBackoff(failures int, err error, now time.Time) time.Duration {
	wait := idleQuotaAfter
	for i := 1; i < failures && wait < idleQuotaMaxBackoff; i++ {
		wait *= 2
	}
	wait = min(wait, idleQuotaMaxBackoff)
	var se httpStatusError
	if errors.As(err, &se) {
		wait = max(wait, min(parseRetryAfter(se.retryAfter, now), idleQuotaMaxRetry))
	}
	return wait
}

// parseRetryAfter reads seconds or an HTTP date, and returns 0 for neither.
func parseRetryAfter(raw string, now time.Time) time.Duration {
	raw = strings.TrimSpace(raw)
	if secs, err := strconv.ParseInt(raw, 10, 64); err == nil {
		return time.Duration(min(max(secs, 0), int64(idleQuotaMaxRetry/time.Second))) * time.Second
	}
	if at, err := http.ParseTime(raw); err == nil {
		return max(at.Sub(now), 0)
	}
	return 0
}

// read asks the provider for the account's weekly limit. It returns nil without
// an error when the credential cannot be checked from here or its plan has no
// weekly limit.
func (ip *idleQuotaPoller) read(provider, authIndex string) (*weeklyReading, error) {
	cred, err := readCredential(ip.host, authIndex)
	if err != nil {
		return nil, err
	}
	token := strings.TrimSpace(cred.AccessToken)
	switch {
	case token == "": // an API key has no subscription limit
		return nil, nil
	case strings.TrimSpace(cred.ProxyURL) != "": // host.http.do would call from another address
		return nil, nil
	case cred.isExpired(ip.now()): // CPA renews it in the background
		return nil, nil
	}
	req := pluginapi.HTTPRequest{Method: http.MethodGet, Headers: http.Header{"Authorization": {"Bearer " + token}}}
	if provider == "claude" {
		req.URL = claudeUsageURL
		req.Headers.Set("Anthropic-Beta", claudeOAuthBeta)
	} else {
		req.URL = codexUsageURL
		if id := strings.TrimSpace(cred.AccountID); id != "" {
			req.Headers.Set("Chatgpt-Account-Id", id)
		}
	}
	resp, err := doHostHTTP(ip.host, req, httpTimeout, ip.stop)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, httpStatusError{code: resp.StatusCode, retryAfter: resp.Headers.Get("Retry-After")}
	}
	return parseIdleUsage(provider, resp.Body, ip.now())
}

type weeklyReading struct {
	usedPct float64
	resetAt sql.NullInt64 // Unix milliseconds
}

// parseIdleUsage reads the weekly window with the same rules as
// parseClaudeUsage and parseCodexUsage in internal/web/limits.js. It returns
// nil without an error when the plan reports other windows only.
func parseIdleUsage(provider string, raw []byte, now time.Time) (*weeklyReading, error) {
	if provider == "claude" {
		return parseClaudeWeekly(raw, now)
	}
	return parseCodexWeekly(raw, now)
}

func parseClaudeWeekly(raw []byte, now time.Time) (*weeklyReading, error) {
	type window struct {
		Utilization *float64 `json:"utilization"`
		ResetsAt    string   `json:"resets_at"`
	}
	var doc struct {
		Limits []struct {
			Kind     string   `json:"kind"`
			Percent  *float64 `json:"percent"`
			ResetsAt string   `json:"resets_at"`
		} `json:"limits"`
		FiveHour *window `json:"five_hour"`
		SevenDay *window `json:"seven_day"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("decode usage: %w", err)
	}
	reset := func(s string) int64 {
		at, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			return 0
		}
		return at.UnixMilli()
	}
	known := false
	for _, l := range doc.Limits {
		switch l.Kind {
		case "weekly_all":
			return newWeeklyReading(l.Percent, reset(l.ResetsAt), weeklyWindow, now)
		case "session", "weekly_scoped":
			known = true
		}
	}
	if !known && doc.SevenDay != nil {
		return newWeeklyReading(doc.SevenDay.Utilization, reset(doc.SevenDay.ResetsAt), weeklyWindow, now)
	}
	if !known && doc.FiveHour == nil {
		return nil, errors.New("usage response has no usage windows")
	}
	return nil, nil
}

func parseCodexWeekly(raw []byte, now time.Time) (*weeklyReading, error) {
	type window struct {
		UsedPercent *float64 `json:"used_percent"`
		Seconds     int64    `json:"limit_window_seconds"`
		ResetAt     int64    `json:"reset_at"`
	}
	var doc struct {
		RateLimit struct {
			Primary   *window `json:"primary_window"`
			Secondary *window `json:"secondary_window"`
		} `json:"rate_limit"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("decode usage: %w", err)
	}
	known := false
	for _, w := range []*window{doc.RateLimit.Primary, doc.RateLimit.Secondary} {
		if w == nil || w.Seconds <= 0 {
			continue
		}
		known = true
		if w.Seconds < int64(weeklyWindow/time.Second) || w.Seconds >= int64(monthlyWindow/time.Second) {
			continue
		}
		var reset int64
		if w.ResetAt > 0 && w.ResetAt <= math.MaxInt64/1000 {
			reset = w.ResetAt * 1000
		}
		return newWeeklyReading(w.UsedPercent, reset, time.Duration(w.Seconds)*time.Second, now)
	}
	if !known {
		return nil, errors.New("usage response has no usage windows")
	}
	return nil, nil
}

// newWeeklyReading validates a reading. An unused window whose reset is still a
// whole window away has not started, so its reset moves on every check and is
// left out.
func newWeeklyReading(used *float64, reset int64, window time.Duration, now time.Time) (*weeklyReading, error) {
	if used == nil || *used < 0 {
		return nil, errors.New("usage response has an invalid weekly percent")
	}
	r := &weeklyReading{usedPct: *used}
	unstarted := *used == 0 && reset >= now.Add(window-unstartedSlack).UnixMilli()
	if reset > 0 && !unstarted {
		r.resetAt = sql.NullInt64{Int64: reset, Valid: true}
	}
	return r, nil
}
