package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLiveMetricsExposeProgressAndRPCCountersInPrometheusFormat(t *testing.T) {
	node := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":"0x64"}`)
	}))
	defer node.Close()
	client := testClient(node.URL)
	if _, err := client.BlockNumber(context.Background()); err != nil {
		t.Fatal(err)
	}

	m := newLiveMetrics(map[string]*Client{"logs": client})
	m.Observe(7, 20, 42, 12345)

	rec := httptest.NewRecorder()
	m.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := rec.Body.String()

	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain; version=0.0.4") {
		t.Errorf("content type %q", ct)
	}
	for _, want := range []string{
		"# TYPE minimerkl_chunks_done counter",
		"minimerkl_chunks_done 7",
		"minimerkl_chunks_planned 20",
		"minimerkl_transfers_indexed 42",
		"minimerkl_last_block 12345",
		`minimerkl_rpc_calls_total{endpoint="logs",method="eth_blockNumber"} 1`,
		`minimerkl_rpc_attempts_total{endpoint="logs"} 1`,
		`minimerkl_rpc_errors_total{endpoint="logs",kind="http429"} 0`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q in:\n%s", want, body)
		}
	}
	// Every sample line must be "name{labels} number": a malformed line would make Prometheus drop the scrape.
	for _, line := range strings.Split(strings.TrimSpace(body), "\n") {
		if strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 {
			t.Errorf("malformed sample line %q", line)
		}
	}
}
