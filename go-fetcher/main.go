// Command go-fetcher backfills ERC-20 Transfer logs into the same SQLite database as the TypeScript
// indexer, fetching block ranges in parallel. Run it from the repository root so that .env and
// DB_PATH resolve the same way as for `npm run index`.
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var addressRe = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)

// loadDotEnv reads KEY=VALUE lines from path into the environment, without overriding real env vars.
func loadDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if ok && os.Getenv(strings.TrimSpace(k)) == "" {
			os.Setenv(strings.TrimSpace(k), strings.Trim(strings.TrimSpace(v), `"'`))
		}
	}
}

func envUint(name string, def *uint64) (uint64, error) {
	v := os.Getenv(name)
	if v == "" {
		if def != nil {
			return *def, nil
		}
		return 0, fmt.Errorf("%s is required", name)
	}
	n, err := strconv.ParseUint(v, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s must be a non-negative integer: %w", name, err)
	}
	return n, nil
}

func run() error {
	loadDotEnv(".env") // before the flags: MAX_RANGE from .env is the default of -range

	defaultRange := uint64(2000)
	envRange, err := envUint("MAX_RANGE", &defaultRange)
	if err != nil {
		return err
	}
	workers := flag.Int("workers", 4, "parallel fetch workers")
	rangeSize := flag.Uint64("range", envRange, "blocks per getLogs call (default: MAX_RANGE or 2000)")
	retries := flag.Int("retries", 5, "retries per RPC call (exponential backoff)")
	attemptTimeout := flag.Duration("timeout", 20*time.Second, "timeout of one RPC attempt")
	blockBatch := flag.Int("block-batch", 1, "blocks per JSON-RPC batch request for getBlock (1 = no batching; free dRPC allows 3)")
	metricsAddr := flag.String("metrics-addr", "", "serve live Prometheus metrics on this address, e.g. :9100 (off by default)")
	metricsPath := flag.String("metrics", "", "write a JSON report of the run (timings, RPC counters) to this file")
	flag.Parse()

	rpcURL := os.Getenv("RPC_URL")
	if rpcURL == "" {
		return fmt.Errorf("RPC_URL is required")
	}
	token := os.Getenv("TOKEN")
	if !addressRe.MatchString(token) {
		return fmt.Errorf("TOKEN must be a 0x address")
	}
	chainID, err := envUint("CHAIN_ID", nil)
	if err != nil {
		return err
	}
	start, err := envUint("START_BLOCK", nil)
	if err != nil {
		return err
	}
	twelve, sixtyFour := uint64(12), uint64(64)
	confirmations, err := envUint("CONFIRMATIONS", &twelve)
	if err != nil {
		return err
	}
	dbPath := os.Getenv("DB_PATH")
	if dbPath == "" {
		dbPath = "mini-merkl.db"
	}

	store, err := OpenStore(dbPath)
	if err != nil {
		return err
	}
	defer store.Close()

	configure := func(url string) *Client {
		c := NewClient(url)
		c.MaxRetries = *retries
		c.AttemptTimeout = *attemptTimeout
		c.BlockBatch = *blockBatch
		return c
	}
	logsClient := configure(rpcURL)
	blocksClient := logsClient
	var chain Chain = logsClient
	if blockURL := os.Getenv("BLOCK_RPC_URL"); blockURL != "" && blockURL != rpcURL {
		blocksClient = configure(blockURL)
		chain = splitChain{logs: logsClient, blocks: blocksClient}
	}

	// Ctrl-C cancels the context: in-flight requests stop, committed chunks stay, the next run resumes.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	clients := map[string]*Client{"logs": logsClient}
	if blocksClient != logsClient {
		clients["blocks"] = blocksClient
	}
	live := newLiveMetrics(clients)
	if *metricsAddr != "" {
		srv := &http.Server{Addr: *metricsAddr, Handler: live.Handler(), ReadHeaderTimeout: 5 * time.Second}
		go func() {
			if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				fmt.Fprintln(os.Stderr, "warning: metrics server:", err)
			}
		}()
		defer srv.Close()
		fmt.Printf("live metrics on http://localhost%s/metrics\n", *metricsAddr)
	}

	began := time.Now()
	lastProgress := began
	sum, err := Run(ctx, chain, store, Config{
		ChainID:       int64(chainID),
		Token:         strings.ToLower(token),
		StartBlock:    start,
		Confirmations: confirmations,
		RangeSize:     *rangeSize,
		Workers:       *workers,
		ReorgDepth:    sixtyFour,
		Progress: func(done, total, transfers int, lastBlock uint64) {
			live.Observe(done, total, transfers, lastBlock)
			if done == total || time.Since(lastProgress) >= 30*time.Second {
				lastProgress = time.Now()
				fmt.Printf("%s progress %d/%d chunks (%.1f%%), %d transfers\n",
					time.Now().Format("15:04:05"), done, total, 100*float64(done)/float64(total), transfers)
			}
		},
	})
	elapsed := time.Since(began)
	if *metricsPath != "" {
		report := runReport{
			StartedAt: began.UTC().Format(time.RFC3339), DurationSeconds: elapsed.Seconds(), Completed: err == nil,
			ChainID: chainID, Token: strings.ToLower(token), StartBlock: start,
			RangeSize: *rangeSize, BlockBatch: *blockBatch, Workers: *workers, Retries: *retries, AttemptTimeoutSeconds: attemptTimeout.Seconds(),
			LogsEndpoint: hostOf(rpcURL), BlocksEndpoint: hostOf(os.Getenv("BLOCK_RPC_URL")),
			Chunks: sum.Chunks, ChunksPlanned: sum.Planned, Transfers: sum.Transfers,
			FromBlock: sum.FromBlock, SafeHead: sum.SafeHead, LastBlock: sum.LastBlock, TipFetches: sum.TipFetches,
			LogsRPC: logsClient.Stats(),
		}
		if blocksClient != logsClient {
			st := blocksClient.Stats()
			report.BlocksRPC = &st
		}
		if err != nil {
			report.Error = err.Error()
		}
		if werr := writeReport(*metricsPath, report); werr != nil {
			fmt.Fprintln(os.Stderr, "warning: metrics not written:", werr)
		}
	}
	if sum.Chunks == 0 && err == nil {
		fmt.Println("already up to date")
		return nil
	}
	fmt.Printf("%d chunks, %d transfers, cursor at block %d (%s)\n",
		sum.Chunks, sum.Transfers, sum.LastBlock, elapsed.Round(time.Millisecond))
	return err
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}
