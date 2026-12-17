package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
)

type Config struct {
	ChainID       int64
	Token         string
	StartBlock    uint64
	Confirmations uint64
	RangeSize     uint64 // blocks per getLogs call (providers cap this)
	Workers       int
	ReorgDepth    uint64 // how many recent block hashes the DB keeps for the TS indexer's reorg check

	// Progress, when set, is called by the committer after each committed chunk (done of total chunks).
	Progress func(done, total int, transfers int, lastBlock uint64)
}

// Chunk is one bounded block range. Index gives its position so results can be committed in order.
type Chunk struct {
	Index    int
	From, To uint64
}

// Fetched is a chunk plus everything needed to write it: its logs and the blocks it touches.
type Fetched struct {
	Chunk     Chunk
	Transfers []Transfer
	Blocks    map[uint64]*Block
}

type Summary struct {
	Chunks    int
	Transfers int
	LastBlock uint64 // cursor after the run (valid when Chunks > 0)

	// What the run was asked to do, for the metrics report.
	Planned    int    // chunks planned
	FromBlock  uint64 // first block of the plan
	SafeHead   uint64 // head - confirmations at the start of the run
	TipFetches int    // chunks that also read their tip block (close to the head)
}

// planChunks cuts [from, to] into consecutive ranges of at most size blocks.
func planChunks(from, to, size uint64) []Chunk {
	var chunks []Chunk
	for start := from; start <= to; {
		end := to
		if to-start >= size {
			end = start + size - 1
		}
		chunks = append(chunks, Chunk{Index: len(chunks), From: start, To: end})
		if end == to {
			break
		}
		start = end + 1
	}
	return chunks
}

// fetchChunk gets the logs of a range plus the blocks we need.
//
// Near the head (withTip) we read the range tip and the blocks carrying a log within reorgDepth of it: their
// hashes feed the TS indexer's reorg check, and older ones would be pruned right away by WriteChunk. Far from the
// head, a block is only read when a log lacks its timestamp (nodes that return `blockTimestamp` inside the log
// need no getBlock at all). Each block is fetched once.
func fetchChunk(ctx context.Context, chain Chain, token string, c Chunk, withTip bool, reorgDepth uint64) (*Fetched, error) {
	logs, err := chain.GetLogs(ctx, token, c.From, c.To)
	if err != nil {
		return nil, fmt.Errorf("getLogs %d-%d: %w", c.From, c.To, err)
	}
	needed := map[uint64]struct{}{}
	if withTip {
		needed[c.To] = struct{}{}
	}
	for _, l := range logs {
		if l.Timestamp == 0 || (withTip && l.BlockNumber+reorgDepth > c.To) {
			needed[l.BlockNumber] = struct{}{}
		}
	}
	numbers := make([]uint64, 0, len(needed))
	for n := range needed {
		numbers = append(numbers, n)
	}
	slices.Sort(numbers)
	blocks := make(map[uint64]*Block, len(numbers))
	if len(numbers) > 0 {
		got, err := getBlocks(ctx, chain, numbers)
		if err != nil {
			return nil, fmt.Errorf("getBlock (%d blocks from %d): %w", len(numbers), c.From, err)
		}
		for i, n := range numbers {
			blocks[n] = got[i]
		}
	}
	// A reorg between getLogs and getBlock would mix two versions of the chain: refuse the chunk.
	for _, l := range logs {
		if b, ok := blocks[l.BlockNumber]; ok && !strings.EqualFold(b.Hash, l.BlockHash) {
			return nil, fmt.Errorf("block %d changed while fetching, retry", l.BlockNumber)
		}
	}
	return &Fetched{Chunk: c, Transfers: logs, Blocks: blocks}, nil
}

type outcome struct {
	fetched *Fetched
	err     error
}

// Run backfills from the cursor up to head - confirmations.
//
// Pipeline: a producer feeds chunk numbers to N workers (goroutines) that fetch in parallel; the calling
// goroutine is the single committer. Workers finish in any order, but chunks are WRITTEN strictly in order:
// the cursor means "everything up to here is indexed", so it must never jump over a missing chunk.
// A window of 2*Workers in-flight chunks bounds memory when one early chunk is slow.
// On the first error everything is cancelled; chunks already committed stay, and the next run resumes.
func Run(ctx context.Context, chain Chain, store *Store, cfg Config) (Summary, error) {
	var sum Summary

	head, err := chain.BlockNumber(ctx)
	if err != nil {
		return sum, fmt.Errorf("head: %w", err)
	}
	if head < cfg.Confirmations {
		return sum, nil
	}
	safeHead := head - cfg.Confirmations

	next := cfg.StartBlock
	if cursor, ok, err := store.Cursor(cfg.ChainID); err != nil {
		return sum, err
	} else if ok {
		next = cursor + 1
	}
	if next > safeHead {
		return sum, nil
	}
	chunks := planChunks(next, safeHead, max(cfg.RangeSize, 1))
	sum.Planned, sum.FromBlock, sum.SafeHead = len(chunks), next, safeHead

	parent := ctx
	ctx, cancel := context.WithCancel(parent)
	defer cancel()

	workers := max(cfg.Workers, 1)
	slots := make(chan struct{}, workers*2) // in-flight window
	jobs := make(chan Chunk)
	results := make(chan outcome)

	var wg sync.WaitGroup
	wg.Add(1 + workers)

	go func() { // producer
		defer wg.Done()
		defer close(jobs)
		for _, c := range chunks {
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			select {
			case jobs <- c:
			case <-ctx.Done():
				return
			}
		}
	}()

	for i := 0; i < workers; i++ {
		go func() { // worker
			defer wg.Done()
			for c := range jobs {
				withTip := c.To+cfg.ReorgDepth >= safeHead
				f, err := fetchChunk(ctx, chain, cfg.Token, c, withTip, cfg.ReorgDepth)
				select {
				case results <- outcome{fetched: f, err: err}:
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	go func() { wg.Wait(); close(results) }()

	var firstErr error
	pending := make(map[int]*Fetched)
	nextIndex := 0
commit:
	for out := range results {
		if out.err != nil {
			firstErr = out.err
			break commit
		}
		pending[out.fetched.Chunk.Index] = out.fetched
		for f, ok := pending[nextIndex]; ok; f, ok = pending[nextIndex] {
			if err := store.WriteChunk(ctx, cfg.ChainID, cfg.Token, f, cfg.ReorgDepth); err != nil {
				firstErr = err
				break commit
			}
			delete(pending, nextIndex)
			nextIndex++
			<-slots
			sum.Chunks++
			sum.Transfers += len(f.Transfers)
			sum.LastBlock = f.Chunk.To
			if f.Chunk.To+cfg.ReorgDepth >= safeHead {
				sum.TipFetches++
			}
			if cfg.Progress != nil {
				cfg.Progress(sum.Chunks, len(chunks), sum.Transfers, sum.LastBlock)
			}
		}
	}
	cancel()
	for range results { // let every goroutine finish before returning
	}
	if firstErr == nil && sum.Chunks < len(chunks) {
		// Workers can exit silently when the caller cancels: never report that as a complete run.
		firstErr = fmt.Errorf("interrupted after %d/%d chunks: %w", sum.Chunks, len(chunks), parent.Err())
	}
	return sum, firstErr
}
