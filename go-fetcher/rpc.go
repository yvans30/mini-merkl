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

// rpcError is an error answered by the node (bad params, range too large...). Retrying the same
// request gives the same answer, so it is NOT retried.
type rpcError struct {
	Code    int
	Message string
}

func (e *rpcError) Error() string { return fmt.Sprintf("rpc error %d: %s", e.Code, e.Message) }

type httpStatusError struct{ Code int }

func (e *httpStatusError) Error() string { return fmt.Sprintf("http status %d", e.Code) }

func retryable(err error) bool {
	var re *rpcError
	if errors.As(err, &re) {
		return false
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
	var lastErr error
	for attempt := 0; attempt <= c.MaxRetries; attempt++ {
		if attempt > 0 {
			// Jitter ("equal jitter": half fixed, half random) so parallel workers that failed together
			// do not all retry at the same instant.
			d := c.backoff(attempt - 1)
			d = d/2 + time.Duration(rand.Int64N(int64(d/2)+1))
			if err := sleepCtx(ctx, d); err != nil {
				return err
			}
		}
		err := c.once(ctx, method, params, out)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil || !retryable(err) {
			return err
		}
		lastErr = err
	}
	return fmt.Errorf("%s: giving up after %d attempts: %w", method, c.MaxRetries+1, lastErr)
}

func (c *Client) once(ctx context.Context, method string, params []any, out any) error {
	ctx, cancel := context.WithTimeout(ctx, c.AttemptTimeout)
	defer cancel()

	body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	if err != nil {
		return err
	}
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
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return &httpStatusError{Code: resp.StatusCode}
	}

	var parsed struct {
		Result json.RawMessage `json:"result"`
		Error  *rpcError       `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	if parsed.Error != nil {
		return parsed.Error
	}
	return json.Unmarshal(parsed.Result, out)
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

func (c *Client) GetBlock(ctx context.Context, number uint64) (*Block, error) {
	var raw *struct {
		Hash       string `json:"hash"`
		ParentHash string `json:"parentHash"`
		Timestamp  string `json:"timestamp"`
	}
	if err := c.call(ctx, "eth_getBlockByNumber", []any{quantity(number), false}, &raw); err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, fmt.Errorf("block %d not found", number)
	}
	ts, err := parseQuantity(raw.Timestamp)
	if err != nil {
		return nil, err
	}
	return &Block{Number: number, Hash: strings.ToLower(raw.Hash), ParentHash: strings.ToLower(raw.ParentHash), Timestamp: ts}, nil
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
		out = append(out, Transfer{
			BlockNumber: bn,
			BlockHash:   strings.ToLower(l.BlockHash),
			TxHash:      strings.ToLower(l.TxHash),
			LogIndex:    li,
			From:        topicToAddress(l.Topics[1]),
			To:          topicToAddress(l.Topics[2]),
			Value:       value,
		})
	}
	return out, nil
}

// An indexed address is a 32-byte topic left-padded with zeros: the address is the last 20 bytes.
func topicToAddress(topic string) string {
	t := strings.ToLower(strings.TrimPrefix(topic, "0x"))
	return "0x" + t[len(t)-40:]
}
