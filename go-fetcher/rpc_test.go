package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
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
