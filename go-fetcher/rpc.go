package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// transferTopic = keccak256("Transfer(address,address,uint256)"), the first topic of every ERC-20 Transfer.
const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"

// Block is the part of a block we need: timestamp for rewards, hashes for reorg detection.
type Block struct {
	Number     uint64
	Hash       string
	ParentHash string
	Timestamp  uint64
}

// Transfer is one decoded ERC-20 Transfer log. Value is a big.Int: token amounts overflow uint64.
type Transfer struct {
	BlockNumber uint64
	BlockHash   string
	TxHash      string
	LogIndex    uint64
	From, To    string
	Value       *big.Int
	// Timestamp is the block timestamp when the node returns it inside the log (`blockTimestamp`, a newer
	// field not every node has), 0 otherwise. It saves one getBlock per block carrying a log.
	Timestamp uint64
}

// Chain is everything the fetcher needs from the outside world (same idea as ChainClient in the TS indexer):
// the pipeline is tested against a fake Chain, the real one is Client below.
type Chain interface {
	BlockNumber(ctx context.Context) (uint64, error)
	GetBlock(ctx context.Context, number uint64) (*Block, error)
	GetLogs(ctx context.Context, token string, from, to uint64) ([]Transfer, error)
}

// Client talks JSON-RPC over HTTP. Every call has a per-attempt timeout and is retried with
// exponential backoff on transient failures (network error, timeout, HTTP 429/5xx).
type Client struct {
	URL            string
	HTTP           *http.Client
	MaxRetries     int           // retries after the first attempt
	BaseDelay      time.Duration // first backoff step
	MaxDelay       time.Duration // backoff cap
	AttemptTimeout time.Duration // timeout of ONE attempt (the caller's ctx bounds the whole call)
	BlockBatch     int           // blocks per JSON-RPC batch in GetBlocks (<= 1: no batching)

	// Rate limiting announced by the server (X-RateLimit-* / Retry-After headers): when the quota is used up,
	// every call (from any worker) waits until the window resets instead of being refused and backing off blindly.
	mu           sync.Mutex
	blockedUntil time.Time

	stats stats // counters for the end-of-run metrics report
}

// Stats is a snapshot of what one Client did during a run. Counters are for comparing scans (providers,
// ranges, worker counts) with each other; they never influence the behaviour of the fetcher.
type Stats struct {
	Calls           map[string]int64 `json:"calls"`           // logical calls per RPC method
	Attempts        int64            `json:"attempts"`        // HTTP requests actually sent (calls + retries)
	Retries         int64            `json:"retries"`         // attempts beyond the first of a call
	HTTP429         int64            `json:"http429"`         // rate limited
	HTTP5xx         int64            `json:"http5xx"`         // server errors
	RPCRangeErrors  int64            `json:"rpcRangeErrors"`  // backend-dependent errors (range too large, pruned...)
	RPCOtherErrors  int64            `json:"rpcOtherErrors"`  // other errors answered by the node
	Timeouts        int64            `json:"timeouts"`        // attempts that hit the per-attempt timeout
	NetworkErrors   int64            `json:"networkErrors"`   // connection reset, truncated body, bad JSON...
	RateLimitWaitMs int64            `json:"rateLimitWaitMs"` // time spent waiting for a server-announced reset
	BackoffWaitMs   int64            `json:"backoffWaitMs"`   // time spent in exponential backoff between retries
	LatencyTotalMs  int64            `json:"latencyTotalMs"`  // sum of the duration of every attempt
	LatencyMaxMs    int64            `json:"latencyMaxMs"`    // slowest attempt
	BatchedBlocks   int64            `json:"batchedBlocks"`   // blocks fetched through batch requests
	ResponseBytes   int64            `json:"responseBytes"`   // bytes read from successful (HTTP 200) responses
}

type stats struct {
	mu sync.Mutex
	s  Stats
}

func (st *stats) update(f func(s *Stats)) {
	st.mu.Lock()
	defer st.mu.Unlock()
	f(&st.s)
}

// Stats returns a copy of the counters so far.
func (c *Client) Stats() Stats {
	c.stats.mu.Lock()
	defer c.stats.mu.Unlock()
	out := c.stats.s
	out.Calls = make(map[string]int64, len(c.stats.s.Calls))
	for k, v := range c.stats.s.Calls {
		out.Calls[k] = v
	}
	return out
}

func (c *Client) recordFailure(err error) {
	var re *rpcError
	var he *httpStatusError
	c.stats.update(func(s *Stats) {
		switch {
		case errors.As(err, &re):
			if re.isBackendDependent() {
				s.RPCRangeErrors++
			} else {
				s.RPCOtherErrors++
			}
		case errors.As(err, &he):
			if he.Code == http.StatusTooManyRequests {
				s.HTTP429++
			} else if he.Code >= 500 {
				s.HTTP5xx++
			}
		case errors.Is(err, context.DeadlineExceeded):
			s.Timeouts++
		default:
			s.NetworkErrors++
		}
	})
}

// maxRateLimitWait caps a server-announced wait, so a bogus header cannot freeze the fetcher.
const maxRateLimitWait = 2 * time.Minute

func (c *Client) waitForRateLimit(ctx context.Context) error {
	c.mu.Lock()
	until := c.blockedUntil
	c.mu.Unlock()
	if d := time.Until(until); d > 0 {
		began := time.Now()
		err := sleepCtx(ctx, d)
		c.stats.update(func(s *Stats) { s.RateLimitWaitMs += time.Since(began).Milliseconds() })
		return err
	}
	return nil
}

// observeRateLimit records when the quota resets, if the response says it is used up (HTTP 429, or
// X-RateLimit-Remaining: 0). X-RateLimit-Reset is an absolute Unix time in seconds (or a delay in seconds).
func (c *Client) observeRateLimit(resp *http.Response) {
	exhausted := resp.StatusCode == http.StatusTooManyRequests || resp.Header.Get("X-RateLimit-Remaining") == "0"
	if !exhausted {
		return
	}
	var wait time.Duration
	if n, err := strconv.ParseInt(resp.Header.Get("X-RateLimit-Reset"), 10, 64); err == nil {
		if n > 1_000_000_000 {
			wait = time.Until(time.Unix(n, 0))
		} else {
			wait = time.Duration(n) * time.Second
		}
	}
	if n, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil {
		wait = max(wait, time.Duration(n)*time.Second)
	}
	if wait <= 0 {
		return
	}
	until := time.Now().Add(min(wait, maxRateLimitWait) + 100*time.Millisecond)
	c.mu.Lock()
	if until.After(c.blockedUntil) {
		c.blockedUntil = until
	}
	c.mu.Unlock()
}

func NewClient(url string) *Client {
	return &Client{
		URL:            url,
		HTTP:           &http.Client{},
		MaxRetries:     5,
		BaseDelay:      500 * time.Millisecond,
		MaxDelay:       10 * time.Second,
		AttemptTimeout: 20 * time.Second,
	}
}

// rpcError is an error answered by the node (bad params, range too large...). For a single node, retrying
// the same request gives the same answer, so by default it is NOT retried. The exception is a range-limit
// error (see isBackendDependent): gateways spread requests over several backends with different limits.
type rpcError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

func (e *rpcError) Error() string {
	msg := fmt.Sprintf("rpc error %d: %s", e.Code, e.Message)
	var detail string
	if len(e.Data) > 0 && json.Unmarshal(e.Data, &detail) == nil && detail != "" {
		msg += " (" + detail + ")"
	}
	return msg
}

// maxRPCErrorRetries caps the retries of backend-dependent errors. Against a single strict node they fail every
// time, so we must not retry forever. Against a load-balanced gateway they fail at random: measured ~18% of
// 10000-block requests on one free gateway, so 3 retries would still abort a long scan a few times
// (0.18^4 per range, over ~4000 ranges) while 8 make it practically never (0.18^9).
const maxRPCErrorRetries = 8

// isBackendDependent recognises errors a load-balanced gateway can answer on one backend and not on the
// next: "block range too large" (observed: "maximum 1000 blocks without an access key") and "pruned history"
// (a backend without old blocks, observed once in ~1800 requests). The same request then succeeds on retry.
func (e *rpcError) isBackendDependent() bool {
	text := strings.ToLower(e.Error())
	return strings.Contains(text, "range") || strings.Contains(text, "blocks without") ||
		strings.Contains(text, "pruned") || strings.Contains(text, "history unavailable")
}

type httpStatusError struct{ Code int }

func (e *httpStatusError) Error() string { return fmt.Sprintf("http status %d", e.Code) }

func retryable(err error) bool {
	var re *rpcError
	if errors.As(err, &re) {
		return re.isBackendDependent()
	}
	var he *httpStatusError
	if errors.As(err, &he) {
		return he.Code == http.StatusTooManyRequests || he.Code >= 500
	}
	return true // network error, attempt timeout, truncated body...
}

// backoff returns the wait before retry number `retry` (0 = first retry): base * 2^retry, capped.
func (c *Client) backoff(retry int) time.Duration {
	d := c.BaseDelay
	for i := 0; i < retry && d < c.MaxDelay; i++ {
		d *= 2
	}
	return min(d, c.MaxDelay)
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *Client) call(ctx context.Context, method string, params []any, out any) error {
	body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	if err != nil {
		return err
	}
	return c.retry(ctx, method, func(ctx context.Context) error {
		return c.send(ctx, body, func(r io.Reader) error {
			var parsed struct {
				Result json.RawMessage `json:"result"`
				Error  *rpcError       `json:"error"`
			}
			if err := json.NewDecoder(r).Decode(&parsed); err != nil {
				return fmt.Errorf("decode response: %w", err)
			}
			if parsed.Error != nil {
				return parsed.Error
			}
			return json.Unmarshal(parsed.Result, out)
		})
	})
}

// retry runs one logical call (a single request or a batch) with the retry, backoff and rate-limit policy.
// label names the call in the error message and in the metrics.
func (c *Client) retry(ctx context.Context, label string, do func(ctx context.Context) error) error {
	var lastErr error
	rpcErrors := 0
	c.stats.update(func(s *Stats) {
		if s.Calls == nil {
			s.Calls = map[string]int64{}
		}
		s.Calls[label]++
	})
	for attempt := 0; attempt <= c.MaxRetries; attempt++ {
		if attempt > 0 {
			// Jitter ("equal jitter": half fixed, half random) so parallel workers that failed together
			// do not all retry at the same instant.
			d := c.backoff(attempt - 1)
			d = d/2 + time.Duration(rand.Int64N(int64(d/2)+1))
			c.stats.update(func(s *Stats) { s.Retries++; s.BackoffWaitMs += d.Milliseconds() })
			if err := sleepCtx(ctx, d); err != nil {
				return err
			}
		}
		if err := c.waitForRateLimit(ctx); err != nil {
			return err
		}
		began := time.Now()
		err := do(ctx)
		took := time.Since(began).Milliseconds()
		c.stats.update(func(s *Stats) {
			s.Attempts++
			s.LatencyTotalMs += took
			s.LatencyMaxMs = max(s.LatencyMaxMs, took)
		})
		if err == nil {
			return nil
		}
		if ctx.Err() == nil {
			c.recordFailure(err)
		}
		if ctx.Err() != nil || !retryable(err) {
			return err
		}
		var re *rpcError
		if errors.As(err, &re) {
			if rpcErrors++; rpcErrors > maxRPCErrorRetries {
				return err
			}
		}
		lastErr = err
	}
	return fmt.Errorf("%s: giving up after %d attempts: %w", label, c.MaxRetries+1, lastErr)
}

// send posts one HTTP request with the per-attempt timeout and hands the body of a 200 answer to decode.
func (c *Client) send(ctx context.Context, body []byte, decode func(io.Reader) error) error {
	ctx, cancel := context.WithTimeout(ctx, c.AttemptTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.URL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	c.observeRateLimit(resp)
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return &httpStatusError{Code: resp.StatusCode}
	}
	counter := &countingReader{r: resp.Body}
	defer func() { c.stats.update(func(s *Stats) { s.ResponseBytes += counter.n }) }()
	return decode(counter)
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func quantity(n uint64) string { return "0x" + strconv.FormatUint(n, 16) }

func parseQuantity(s string) (uint64, error) {
	n, err := strconv.ParseUint(strings.TrimPrefix(s, "0x"), 16, 64)
	if err != nil {
		return 0, fmt.Errorf("bad quantity %q: %w", s, err)
	}
	return n, nil
}

func (c *Client) BlockNumber(ctx context.Context) (uint64, error) {
	var hex string
	if err := c.call(ctx, "eth_blockNumber", []any{}, &hex); err != nil {
		return 0, err
	}
	return parseQuantity(hex)
}

type rawBlock struct {
	Hash       string `json:"hash"`
	ParentHash string `json:"parentHash"`
	Timestamp  string `json:"timestamp"`
}

func (r *rawBlock) toBlock(number uint64) (*Block, error) {
	if r == nil {
		return nil, fmt.Errorf("block %d not found", number)
	}
	ts, err := parseQuantity(r.Timestamp)
	if err != nil {
		return nil, err
	}
	return &Block{Number: number, Hash: strings.ToLower(r.Hash), ParentHash: strings.ToLower(r.ParentHash), Timestamp: ts}, nil
}

func (c *Client) GetBlock(ctx context.Context, number uint64) (*Block, error) {
	var raw *rawBlock
	if err := c.call(ctx, "eth_getBlockByNumber", []any{quantity(number), false}, &raw); err != nil {
		return nil, err
	}
	return raw.toBlock(number)
}

// GetBlocks fetches several blocks, BlockBatch per HTTP request (one JSON-RPC batch: an array of requests
// answered by an array). With BlockBatch <= 1 it is one request per block. Blocks come back in input order.
func (c *Client) GetBlocks(ctx context.Context, numbers []uint64) ([]*Block, error) {
	out := make([]*Block, 0, len(numbers))
	step := max(c.BlockBatch, 1)
	for start := 0; start < len(numbers); start += step {
		part := numbers[start:min(start+step, len(numbers))]
		if step == 1 {
			b, err := c.GetBlock(ctx, part[0])
			if err != nil {
				return nil, err
			}
			out = append(out, b)
			continue
		}
		blocks, err := c.getBlockBatch(ctx, part)
		if err != nil {
			return nil, err
		}
		out = append(out, blocks...)
	}
	return out, nil
}

func (c *Client) getBlockBatch(ctx context.Context, numbers []uint64) ([]*Block, error) {
	reqs := make([]map[string]any, len(numbers))
	for i, n := range numbers {
		reqs[i] = map[string]any{"jsonrpc": "2.0", "id": i, "method": "eth_getBlockByNumber", "params": []any{quantity(n), false}}
	}
	body, err := json.Marshal(reqs)
	if err != nil {
		return nil, err
	}
	blocks := make([]*Block, len(numbers))
	err = c.retry(ctx, "eth_getBlockByNumber[batch]", func(ctx context.Context) error {
		return c.send(ctx, body, func(r io.Reader) error {
			var items []struct {
				ID     int       `json:"id"`
				Result *rawBlock `json:"result"`
				Error  *rpcError `json:"error"`
			}
			if err := json.NewDecoder(r).Decode(&items); err != nil {
				return fmt.Errorf("decode batch response: %w", err)
			}
			if len(items) != len(numbers) {
				return fmt.Errorf("batch answered %d items for %d requests", len(items), len(numbers))
			}
			got := make([]*Block, len(numbers))
			for _, it := range items { // answers may come in any order: match them by id
				if it.Error != nil {
					return it.Error
				}
				if it.ID < 0 || it.ID >= len(numbers) {
					return fmt.Errorf("batch answer with unknown id %d", it.ID)
				}
				b, err := it.Result.toBlock(numbers[it.ID])
				if err != nil {
					return err
				}
				got[it.ID] = b
			}
			for i, b := range got {
				if b == nil {
					return fmt.Errorf("batch has no answer for block %d", numbers[i])
				}
			}
			copy(blocks, got)
			c.stats.update(func(s *Stats) { s.BatchedBlocks += int64(len(numbers)) })
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return blocks, nil
}

func (c *Client) GetLogs(ctx context.Context, token string, from, to uint64) ([]Transfer, error) {
	filter := map[string]any{
		"address":   token,
		"fromBlock": quantity(from),
		"toBlock":   quantity(to),
		"topics":    []any{transferTopic},
	}
	var raw []struct {
		BlockNumber string   `json:"blockNumber"`
		BlockHash   string   `json:"blockHash"`
		TxHash      string   `json:"transactionHash"`
		LogIndex    string   `json:"logIndex"`
		Topics      []string `json:"topics"`
		Data        string   `json:"data"`
		// Optional: absent on nodes that do not support it.
		BlockTimestamp string `json:"blockTimestamp"`
	}
	if err := c.call(ctx, "eth_getLogs", []any{filter}, &raw); err != nil {
		return nil, err
	}

	out := make([]Transfer, 0, len(raw))
	for _, l := range raw {
		// ERC-721 emits the same event signature with the tokenId indexed (4 topics): not an ERC-20 amount.
		if len(l.Topics) != 3 {
			continue
		}
		bn, err := parseQuantity(l.BlockNumber)
		if err != nil {
			return nil, err
		}
		li, err := parseQuantity(l.LogIndex)
		if err != nil {
			return nil, err
		}
		value, ok := new(big.Int).SetString(strings.TrimPrefix(l.Data, "0x"), 16)
		if !ok {
			return nil, fmt.Errorf("bad transfer data %q", l.Data)
		}
		var ts uint64
		if l.BlockTimestamp != "" {
			if ts, err = parseQuantity(l.BlockTimestamp); err != nil {
				return nil, err
			}
		}
		out = append(out, Transfer{
			BlockNumber: bn,
			BlockHash:   strings.ToLower(l.BlockHash),
			TxHash:      strings.ToLower(l.TxHash),
			LogIndex:    li,
			From:        topicToAddress(l.Topics[1]),
			To:          topicToAddress(l.Topics[2]),
			Value:       value,
			Timestamp:   ts,
		})
	}
	return out, nil
}

// An indexed address is a 32-byte topic left-padded with zeros: the address is the last 20 bytes.
func topicToAddress(topic string) string {
	t := strings.ToLower(strings.TrimPrefix(topic, "0x"))
	return "0x" + t[len(t)-40:]
}

// splitChain reads logs and the head from one node and blocks from another. Free "logs" endpoints often
// prune old blocks while others keep them, so history may need two different nodes (BLOCK_RPC_URL).
type splitChain struct {
	logs   Chain
	blocks Chain
}

func (s splitChain) BlockNumber(ctx context.Context) (uint64, error) { return s.logs.BlockNumber(ctx) }
func (s splitChain) GetLogs(ctx context.Context, token string, from, to uint64) ([]Transfer, error) {
	return s.logs.GetLogs(ctx, token, from, to)
}
func (s splitChain) GetBlock(ctx context.Context, n uint64) (*Block, error) {
	return s.blocks.GetBlock(ctx, n)
}

// GetBlocks lets the fetcher batch block reads when the blocks node supports it.
func (s splitChain) GetBlocks(ctx context.Context, numbers []uint64) ([]*Block, error) {
	return getBlocks(ctx, s.blocks, numbers)
}

// blockBatcher is implemented by chains that can read several blocks per request.
type blockBatcher interface {
	GetBlocks(ctx context.Context, numbers []uint64) ([]*Block, error)
}

// getBlocks reads blocks through the batch API when the chain has one, one by one otherwise.
func getBlocks(ctx context.Context, chain Chain, numbers []uint64) ([]*Block, error) {
	if bb, ok := chain.(blockBatcher); ok {
		return bb.GetBlocks(ctx, numbers)
	}
	out := make([]*Block, 0, len(numbers))
	for _, n := range numbers {
		b, err := chain.GetBlock(ctx, n)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, nil
}
