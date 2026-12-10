package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testClient(url string) *Client {
	c := NewClient(url)
	c.BaseDelay = time.Millisecond
	c.MaxDelay = 4 * time.Millisecond
	c.AttemptTimeout = time.Second
	return c
}

func TestBackoffDoublesAndIsCapped(t *testing.T) {
	c := &Client{BaseDelay: 100 * time.Millisecond, MaxDelay: 500 * time.Millisecond}
	want := []time.Duration{100, 200, 400, 500, 500}
	for retry, w := range want {
		if got := c.backoff(retry); got != w*time.Millisecond {
			t.Errorf("backoff(%d) = %v, want %v", retry, got, w*time.Millisecond)
		}
	}
}

func TestClientRetriesTransientErrorsThenSucceeds(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) <= 2 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":"0x64"}`)
	}))
	defer srv.Close()

	n, err := testClient(srv.URL).BlockNumber(context.Background())
	if err != nil || n != 100 {
		t.Fatalf("got (%d, %v), want (100, nil)", n, err)
	}
	if hits.Load() != 3 {
		t.Errorf("hits = %d, want 3 (2 failures + 1 success)", hits.Load())
	}
}

func TestClientRetriesRateLimit(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		fmt.Fprint(w, `{"result":"0x1"}`)
	}))
	defer srv.Close()
	if _, err := testClient(srv.URL).BlockNumber(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestClientDoesNotRetryRPCErrors(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"query returned more than 10000 results"}}`)
	}))
	defer srv.Close()

	_, err := testClient(srv.URL).GetLogs(context.Background(), "0xabc", 0, 10)
	if err == nil || !strings.Contains(err.Error(), "10000 results") {
		t.Fatalf("err = %v, want the node's message", err)
	}
	if hits.Load() != 1 {
		t.Errorf("hits = %d, want 1: same request would give the same answer", hits.Load())
	}
}

func TestClientDoesNotRetryOtherClientErrors(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()
	if _, err := testClient(srv.URL).BlockNumber(context.Background()); err == nil {
		t.Fatal("expected an error")
	}
	if hits.Load() != 1 {
		t.Errorf("hits = %d, want 1", hits.Load())
	}
}

func TestClientGivesUpAfterMaxRetries(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer srv.Close()

	c := testClient(srv.URL)
	c.MaxRetries = 2
	_, err := c.BlockNumber(context.Background())
	if err == nil || !strings.Contains(err.Error(), "giving up after 3 attempts") {
		t.Fatalf("err = %v", err)
	}
	if hits.Load() != 3 {
		t.Errorf("hits = %d, want 3", hits.Load())
	}
}

func TestClientStopsWhenContextIsCancelled(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release // hang: the server only notices a client disconnect once the body is read
	}))
	defer srv.Close()
	defer close(release) // runs first: lets the handler return so srv.Close() does not wait

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	c := testClient(srv.URL)
	c.AttemptTimeout = 10 * time.Second // only the caller's context can stop it

	began := time.Now()
	_, err := c.BlockNumber(ctx)
	if err == nil {
		t.Fatal("expected an error")
	}
	if time.Since(began) > 2*time.Second {
		t.Errorf("took %v: cancellation was not honoured", time.Since(began))
	}
}

func TestClientAttemptTimeoutIsRetried(t *testing.T) {
	var hits atomic.Int32
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			<-release // first attempt hangs until the test ends
			return
		}
		fmt.Fprint(w, `{"result":"0x2"}`)
	}))
	defer srv.Close()
	defer close(release)

	c := testClient(srv.URL)
	c.AttemptTimeout = 50 * time.Millisecond
	n, err := c.BlockNumber(context.Background())
	if err != nil || n != 2 {
		t.Fatalf("got (%d, %v)", n, err)
	}
}

func TestGetLogsDecodesTransfersAndSkipsNFTs(t *testing.T) {
	const from = "0x00000000000000000000000000000000000000000000000000000000000000aa"
	const to = "0x00000000000000000000000000000000000000000000000000000000000000bb"
	body := fmt.Sprintf(`{"result":[
	 {"blockNumber":"0x5","blockHash":"0xAB","transactionHash":"0xCD","logIndex":"0x1",
	  "topics":["%[1]s","%[2]s","%[3]s"],"data":"0x%064x"},
	 {"blockNumber":"0x5","blockHash":"0xAB","transactionHash":"0xCD","logIndex":"0x2",
	  "topics":["%[1]s","%[2]s","%[3]s","0x01"],"data":"0x"}]}`, transferTopic, from, to, 1000)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
	defer srv.Close()

	got, err := testClient(srv.URL).GetLogs(context.Background(), "0xtoken", 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("got %d transfers, want 1 (ERC-721 log skipped)", len(got))
	}
	tr := got[0]
	if tr.BlockNumber != 5 || tr.LogIndex != 1 || tr.Value.String() != "1000" ||
		tr.From != "0x00000000000000000000000000000000000000aa" ||
		tr.To != "0x00000000000000000000000000000000000000bb" ||
		tr.BlockHash != "0xab" || tr.TxHash != "0xcd" {
		t.Errorf("unexpected transfer: %+v", tr)
	}
}

func TestClientRetriesRangeLimitErrorsThenSucceeds(t *testing.T) {
	// A load-balanced gateway: some backends cap the range, the next request may hit one that does not.
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) <= 2 {
			fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"invalid params","data":"Block range too large: maximum 1000 blocks without an access key."}}`)
			return
		}
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":[]}`)
	}))
	defer srv.Close()

	got, err := testClient(srv.URL).GetLogs(context.Background(), "0xabc", 0, 9999)
	if err != nil || len(got) != 0 {
		t.Fatalf("got (%v, %v)", got, err)
	}
	if hits.Load() != 3 {
		t.Errorf("hits = %d, want 3", hits.Load())
	}
}

func TestClientGivesUpOnPersistentRangeLimitAndShowsTheDetail(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"invalid params","data":"Block range too large: maximum 50 blocks"}}`)
	}))
	defer srv.Close()

	c := testClient(srv.URL)
	c.MaxRetries = 10 // the rpc-error cap must stop the loop long before this
	_, err := c.GetLogs(context.Background(), "0xabc", 0, 9999)
	if err == nil || !strings.Contains(err.Error(), "maximum 50 blocks") {
		t.Fatalf("err = %v, want the node's detail in the message", err)
	}
	if hits.Load() != 1+maxRPCErrorRetries {
		t.Errorf("hits = %d, want %d", hits.Load(), 1+maxRPCErrorRetries)
	}
}

func TestClientWaitsForTheAnnouncedRateLimitReset(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(time.Now().Add(1200*time.Millisecond).Unix()+1, 10))
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		fmt.Fprint(w, `{"result":"0x1"}`)
	}))
	defer srv.Close()

	c := testClient(srv.URL) // backoff is ~1ms here, so any real wait comes from the header
	began := time.Now()
	if _, err := c.BlockNumber(context.Background()); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(began); waited < time.Second {
		t.Errorf("waited only %v: the reset time from the header was ignored", waited)
	}
	if hits.Load() != 2 {
		t.Errorf("hits = %d, want 2", hits.Load())
	}
}

func TestClientPausesWhenTheQuotaIsExhaustedBeforeBeingRefused(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 { // last request of the window: the server says so
			w.Header().Set("X-RateLimit-Remaining", "0")
			w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(time.Now().Add(1200*time.Millisecond).Unix()+1, 10))
		}
		fmt.Fprint(w, `{"result":"0x1"}`)
	}))
	defer srv.Close()

	c := testClient(srv.URL)
	if _, err := c.BlockNumber(context.Background()); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	if _, err := c.BlockNumber(context.Background()); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(began); waited < time.Second {
		t.Errorf("second call waited only %v: it should pause until the window resets", waited)
	}
	if hits.Load() != 2 {
		t.Errorf("hits = %d, want 2: no request should have been refused", hits.Load())
	}
}

func TestClientRateLimitWaitIsCapped(t *testing.T) {
	c := &Client{}
	resp := &http.Response{StatusCode: http.StatusTooManyRequests, Header: http.Header{}}
	resp.Header.Set("X-RateLimit-Reset", strconv.FormatInt(time.Now().Add(24*time.Hour).Unix(), 10))
	c.observeRateLimit(resp)
	if wait := time.Until(c.blockedUntil); wait > maxRateLimitWait+time.Second {
		t.Errorf("wait = %v, want at most %v", wait, maxRateLimitWait)
	}
}

func TestClientRetriesPrunedHistoryErrors(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"error":{"code":4444,"message":"pruned history unavailable: requested 48952120, earliest available 66000000"}}`)
			return
		}
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":[]}`)
	}))
	defer srv.Close()
	if _, err := testClient(srv.URL).GetLogs(context.Background(), "0xabc", 0, 9999); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 2 {
		t.Errorf("hits = %d, want 2", hits.Load())
	}
}

func TestClientStatsCountCallsRetriesAndFailureKinds(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch hits.Add(1) {
		case 1:
			w.WriteHeader(http.StatusServiceUnavailable)
		case 2:
			fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Block range too large"}}`)
		default:
			fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":"0x64"}`)
		}
	}))
	defer srv.Close()

	c := testClient(srv.URL)
	if _, err := c.BlockNumber(context.Background()); err != nil {
		t.Fatal(err)
	}
	s := c.Stats()
	if s.Calls["eth_blockNumber"] != 1 || s.Attempts != 3 || s.Retries != 2 {
		t.Errorf("calls=%v attempts=%d retries=%d, want 1 call, 3 attempts, 2 retries", s.Calls, s.Attempts, s.Retries)
	}
	if s.HTTP5xx != 1 || s.RPCRangeErrors != 1 || s.HTTP429 != 0 {
		t.Errorf("5xx=%d rangeErrors=%d 429=%d, want 1, 1, 0", s.HTTP5xx, s.RPCRangeErrors, s.HTTP429)
	}
	if s.ResponseBytes == 0 || s.LatencyTotalMs < 0 {
		t.Errorf("bytes=%d latency=%d", s.ResponseBytes, s.LatencyTotalMs)
	}
}

// blockBatchServer answers JSON-RPC batches of getBlockByNumber in REVERSE order, to check that answers are
// matched by id and not by position. It counts the HTTP requests it receives.
func blockBatchServer(hits *atomic.Int32, maxBatch int) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		var reqs []struct {
			ID     int   `json:"id"`
			Params []any `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&reqs); err != nil {
			http.Error(w, "not a batch", http.StatusBadRequest)
			return
		}
		if len(reqs) > maxBatch {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var items []string
		for i := len(reqs) - 1; i >= 0; i-- {
			n, _ := parseQuantity(reqs[i].Params[0].(string))
			items = append(items, fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"result":{"hash":"0xH%d","parentHash":"0xP%d","timestamp":"0x%x"}}`,
				reqs[i].ID, n, n, 1000+n))
		}
		fmt.Fprintf(w, "[%s]", strings.Join(items, ","))
	}))
}

func TestGetBlocksBatchesRequestsAndMatchesAnswersById(t *testing.T) {
	var hits atomic.Int32
	srv := blockBatchServer(&hits, 3)
	defer srv.Close()
	c := testClient(srv.URL)
	c.BlockBatch = 3

	blocks, err := c.GetBlocks(context.Background(), []uint64{10, 11, 12, 13, 14})
	if err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 2 {
		t.Errorf("%d HTTP requests for 5 blocks with batch 3, want 2", hits.Load())
	}
	for i, b := range blocks {
		n := uint64(10 + i)
		if b.Number != n || b.Timestamp != 1000+n || b.Hash != fmt.Sprintf("0xh%d", n) {
			t.Errorf("block %d: got %+v", i, b)
		}
	}
	if got := c.Stats().BatchedBlocks; got != 5 {
		t.Errorf("batchedBlocks = %d, want 5", got)
	}
}

func TestGetBlocksWithoutBatchSendsOneRequestPerBlock(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":{"hash":"0xAA","parentHash":"0xBB","timestamp":"0x5"}}`)
	}))
	defer srv.Close()
	c := testClient(srv.URL) // BlockBatch = 0: batching off
	if _, err := c.GetBlocks(context.Background(), []uint64{1, 2, 3}); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 3 {
		t.Errorf("%d requests, want 3", hits.Load())
	}
}

func TestGetBlocksRefusedBatchIsNotRetried(t *testing.T) {
	var hits atomic.Int32
	srv := blockBatchServer(&hits, 1) // the provider refuses batches of more than 1
	defer srv.Close()
	c := testClient(srv.URL)
	c.BlockBatch = 3
	if _, err := c.GetBlocks(context.Background(), []uint64{1, 2, 3}); err == nil {
		t.Fatal("expected an error")
	}
	if hits.Load() != 1 {
		t.Errorf("%d requests, want 1: HTTP 400 must not be retried", hits.Load())
	}
}

func TestGetLogsReadsTheOptionalBlockTimestamp(t *testing.T) {
	const from = "0x00000000000000000000000000000000000000000000000000000000000000aa"
	const to = "0x00000000000000000000000000000000000000000000000000000000000000bb"
	body := fmt.Sprintf(`{"result":[
	 {"blockNumber":"0x5","blockHash":"0xab","transactionHash":"0xcd","logIndex":"0x0",
	  "blockTimestamp":"0x676ac203","topics":["%[1]s","%[2]s","%[3]s"],"data":"0x01"},
	 {"blockNumber":"0x6","blockHash":"0xac","transactionHash":"0xce","logIndex":"0x0",
	  "topics":["%[1]s","%[2]s","%[3]s"],"data":"0x01"}]}`, transferTopic, from, to)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
	defer srv.Close()

	got, err := testClient(srv.URL).GetLogs(context.Background(), "0xtoken", 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Timestamp != 0x676ac203 {
		t.Errorf("timestamp = %d, want %d", got[0].Timestamp, 0x676ac203)
	}
	if got[1].Timestamp != 0 {
		t.Errorf("a log without blockTimestamp must give 0, got %d", got[1].Timestamp)
	}
}
