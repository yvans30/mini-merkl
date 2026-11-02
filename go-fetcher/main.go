// Command go-fetcher backfills ERC-20 Transfer logs into the same SQLite database as the TypeScript
// indexer, fetching block ranges in parallel. Run it from the repository root so that .env and
// DB_PATH resolve the same way as for `npm run index`.
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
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
	workers := flag.Int("workers", 4, "parallel fetch workers")
	rangeSize := flag.Uint64("range", 2000, "blocks per getLogs call")
	retries := flag.Int("retries", 5, "retries per RPC call (exponential backoff)")
	attemptTimeout := flag.Duration("timeout", 20*time.Second, "timeout of one RPC attempt")
	flag.Parse()

	loadDotEnv(".env")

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

	client := NewClient(rpcURL)
	client.MaxRetries = *retries
	client.AttemptTimeout = *attemptTimeout

	// Ctrl-C cancels the context: in-flight requests stop, committed chunks stay, the next run resumes.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	began := time.Now()
	sum, err := Run(ctx, client, store, Config{
		ChainID:       int64(chainID),
		Token:         strings.ToLower(token),
		StartBlock:    start,
		Confirmations: confirmations,
		RangeSize:     *rangeSize,
		Workers:       *workers,
		ReorgDepth:    sixtyFour,
	})
	if sum.Chunks == 0 && err == nil {
		fmt.Println("already up to date")
		return nil
	}
	fmt.Printf("%d chunks, %d transfers, cursor at block %d (%s)\n",
		sum.Chunks, sum.Transfers, sum.LastBlock, time.Since(began).Round(time.Millisecond))
	return err
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}
