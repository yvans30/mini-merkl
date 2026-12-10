package main

import (
	"fmt"
	"io"
	"net/http"
	"sort"
	"sync/atomic"
	"time"
)

// liveMetrics exposes what the fetcher is doing right now in the Prometheus text format
// (https://prometheus.io/docs/instrumenting/exposition_formats/), so a Prometheus server can scrape it every few
// seconds and Grafana can draw it. It is the live twin of the JSON report written at the end of a run, and it
// reads the same counters (Client.Stats), so both always agree.
//
// Two kinds of series are used: a "counter" only goes up (Prometheus computes rates from it with rate()),
// a "gauge" goes up and down (a position, a size).
type liveMetrics struct {
	started   time.Time
	done      atomic.Int64
	total     atomic.Int64
	transfers atomic.Int64
	lastBlock atomic.Int64
	clients   map[string]*Client // endpoint role ("logs", "blocks") -> client
}

func newLiveMetrics(clients map[string]*Client) *liveMetrics {
	return &liveMetrics{started: time.Now(), clients: clients}
}

// Observe is the Config.Progress callback: it records the position after each committed chunk.
func (m *liveMetrics) Observe(done, total, transfers int, lastBlock uint64) {
	m.done.Store(int64(done))
	m.total.Store(int64(total))
	m.transfers.Store(int64(transfers))
	m.lastBlock.Store(int64(lastBlock))
}

type series struct {
	name, help, kind string
	lines            []string // already formatted "name{labels} value"
}

func (m *liveMetrics) collect() []series {
	var out []series
	add := func(name, help, kind string, lines ...string) {
		out = append(out, series{name: name, help: help, kind: kind, lines: lines})
	}
	g := func(name string, v int64) string { return fmt.Sprintf("%s %d", name, v) }

	add("minimerkl_run_elapsed_seconds", "Seconds since the fetcher started.", "gauge",
		fmt.Sprintf("minimerkl_run_elapsed_seconds %.1f", time.Since(m.started).Seconds()))
	add("minimerkl_chunks_done", "Chunks committed to the database.", "counter", g("minimerkl_chunks_done", m.done.Load()))
	add("minimerkl_chunks_planned", "Chunks planned for this run.", "gauge", g("minimerkl_chunks_planned", m.total.Load()))
	add("minimerkl_transfers_indexed", "Transfer logs committed in this run.", "counter", g("minimerkl_transfers_indexed", m.transfers.Load()))
	add("minimerkl_last_block", "Last block of the last committed chunk (the cursor).", "gauge", g("minimerkl_last_block", m.lastBlock.Load()))

	roles := make([]string, 0, len(m.clients))
	for role := range m.clients {
		roles = append(roles, role)
	}
	sort.Strings(roles)

	var calls, attempts, retries, errs, wait, backoff, latSum, bytes, batched []string
	for _, role := range roles {
		s := m.clients[role].Stats()
		l := fmt.Sprintf(`endpoint=%q`, role)
		methods := make([]string, 0, len(s.Calls))
		for method := range s.Calls {
			methods = append(methods, method)
		}
		sort.Strings(methods)
		for _, method := range methods {
			calls = append(calls, fmt.Sprintf(`minimerkl_rpc_calls_total{%s,method=%q} %d`, l, method, s.Calls[method]))
		}
		attempts = append(attempts, fmt.Sprintf(`minimerkl_rpc_attempts_total{%s} %d`, l, s.Attempts))
		retries = append(retries, fmt.Sprintf(`minimerkl_rpc_retries_total{%s} %d`, l, s.Retries))
		for kind, n := range map[string]int64{
			"http429": s.HTTP429, "http5xx": s.HTTP5xx, "range": s.RPCRangeErrors,
			"rpc_other": s.RPCOtherErrors, "timeout": s.Timeouts, "network": s.NetworkErrors,
		} {
			errs = append(errs, fmt.Sprintf(`minimerkl_rpc_errors_total{%s,kind=%q} %d`, l, kind, n))
		}
		wait = append(wait, fmt.Sprintf(`minimerkl_rpc_rate_limit_wait_seconds_total{%s} %.3f`, l, float64(s.RateLimitWaitMs)/1000))
		backoff = append(backoff, fmt.Sprintf(`minimerkl_rpc_backoff_wait_seconds_total{%s} %.3f`, l, float64(s.BackoffWaitMs)/1000))
		latSum = append(latSum, fmt.Sprintf(`minimerkl_rpc_latency_seconds_total{%s} %.3f`, l, float64(s.LatencyTotalMs)/1000))
		bytes = append(bytes, fmt.Sprintf(`minimerkl_rpc_response_bytes_total{%s} %d`, l, s.ResponseBytes))
		batched = append(batched, fmt.Sprintf(`minimerkl_rpc_batched_blocks_total{%s} %d`, l, s.BatchedBlocks))
	}
	sort.Strings(errs) // map iteration order is random: keep the output stable
	add("minimerkl_rpc_calls_total", "Logical RPC calls (a call may take several attempts).", "counter", calls...)
	add("minimerkl_rpc_attempts_total", "HTTP requests sent, retries included.", "counter", attempts...)
	add("minimerkl_rpc_retries_total", "Attempts beyond the first of a call.", "counter", retries...)
	add("minimerkl_rpc_errors_total", "Failed attempts by kind.", "counter", errs...)
	add("minimerkl_rpc_rate_limit_wait_seconds_total", "Time spent waiting for a server-announced rate limit reset.", "counter", wait...)
	add("minimerkl_rpc_backoff_wait_seconds_total", "Time spent in exponential backoff between retries.", "counter", backoff...)
	add("minimerkl_rpc_latency_seconds_total", "Sum of the duration of every attempt (divide by attempts for the average).", "counter", latSum...)
	add("minimerkl_rpc_response_bytes_total", "Bytes read from successful responses.", "counter", bytes...)
	add("minimerkl_rpc_batched_blocks_total", "Blocks fetched through JSON-RPC batch requests.", "counter", batched...)
	return out
}

func (m *liveMetrics) write(w io.Writer) {
	for _, s := range m.collect() {
		if len(s.lines) == 0 {
			continue
		}
		fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n", s.name, s.help, s.name, s.kind)
		for _, line := range s.lines {
			fmt.Fprintln(w, line)
		}
	}
}

// Handler serves GET /metrics.
func (m *liveMetrics) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		m.write(w)
	})
	return mux
}
