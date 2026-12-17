package main

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeChain is an in-memory Chain. Chunks starting at a low block can be delayed so that workers
// finish out of order.
type fakeChain struct {
	head       uint64
	logs       map[uint64][]Transfer // by block number
	delayFor   func(from uint64) time.Duration
	failFrom   uint64 // getLogs starting at this block fails (0 = never)
	hashSuffix string // changes the block hashes seen by getBlock (simulates a reorg after getLogs)

	mu         sync.Mutex
	logCalls   []uint64
	blockCalls []uint64
}

func hashOf(n uint64) string { return fmt.Sprintf("0x%064x", 1_000_000+n) }

func (f *fakeChain) BlockNumber(ctx context.Context) (uint64, error) { return f.head, nil }

func (f *fakeChain) GetBlock(ctx context.Context, n uint64) (*Block, error) {
	f.mu.Lock()
	f.blockCalls = append(f.blockCalls, n)
	f.mu.Unlock()
	h := hashOf(n)
	if f.hashSuffix != "" {
		h = h[:len(h)-len(f.hashSuffix)] + f.hashSuffix
	}
	return &Block{Number: n, Hash: h, ParentHash: hashOf(n - 1), Timestamp: 1000 + n*10}, nil
}

func (f *fakeChain) GetLogs(ctx context.Context, token string, from, to uint64) ([]Transfer, error) {
	f.mu.Lock()
	f.logCalls = append(f.logCalls, from)
	f.mu.Unlock()
	if f.delayFor != nil {
		select {
		case <-time.After(f.delayFor(from)):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if f.failFrom != 0 && from == f.failFrom {
		return nil, errors.New("rpc down")
	}
	var out []Transfer
	for n := from; n <= to; n++ {
		out = append(out, f.logs[n]...)
	}
	return out, nil
}

func (f *fakeChain) calls() []uint64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]uint64(nil), f.logCalls...)
}

// chainWithTransfers puts one transfer on every 7th block.
func chainWithTransfers(head uint64) *fakeChain {
	f := &fakeChain{head: head, logs: map[uint64][]Transfer{}}
	for n := uint64(0); n <= head; n += 7 {
		f.logs[n] = []Transfer{{
			BlockNumber: n, BlockHash: hashOf(n), TxHash: fmt.Sprintf("0x%064x", n), LogIndex: 0,
			From:  "0x00000000000000000000000000000000000000aa",
			To:    "0x00000000000000000000000000000000000000bb",
			Value: new(big.Int).Mul(big.NewInt(int64(n)+1), big.NewInt(1e18)),
		}}
	}
	return f
}

func cfg() Config {
	return Config{ChainID: 1, Token: "0xtoken", StartBlock: 0, Confirmations: 0, RangeSize: 10, Workers: 4, ReorgDepth: 64}
}

func newStore(t *testing.T) *Store {
	t.Helper()
	s, err := OpenStore(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func countRows(t *testing.T, s *Store, table string) int {
	t.Helper()
	var n int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM " + table).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPlanChunks(t *testing.T) {
	cases := []struct {
		from, to, size uint64
		want           []Chunk
	}{
		{0, 24, 10, []Chunk{{0, 0, 9}, {1, 10, 19}, {2, 20, 24}}},
		{5, 14, 10, []Chunk{{0, 5, 14}}},
		{0, 0, 10, []Chunk{{0, 0, 0}}},
		{0, 19, 10, []Chunk{{0, 0, 9}, {1, 10, 19}}},
		{10, 5, 10, nil},
	}
	for _, c := range cases {
		if got := planChunks(c.from, c.to, c.size); !reflect.DeepEqual(got, c.want) {
			t.Errorf("planChunks(%d,%d,%d) = %v, want %v", c.from, c.to, c.size, got, c.want)
		}
	}
}

func TestRunCommitsInOrderEvenWhenWorkersFinishOutOfOrder(t *testing.T) {
	chain := chainWithTransfers(99)
	// Early chunks are the slowest, so later chunks are fetched first.
	chain.delayFor = func(from uint64) time.Duration { return time.Duration(100-from) * time.Millisecond }
	store := newStore(t)
	var order []int
	store.afterWrite = func(c Chunk) { order = append(order, c.Index) }

	sum, err := Run(context.Background(), chain, store, cfg())
	if err != nil {
		t.Fatal(err)
	}
	want := []int{0, 1, 2, 3, 4, 5, 6, 7, 8, 9}
	if !reflect.DeepEqual(order, want) {
		t.Errorf("commit order = %v, want %v", order, want)
	}
	if sum.Chunks != 10 || sum.LastBlock != 99 {
		t.Errorf("summary = %+v", sum)
	}
	if got := countRows(t, store, "transfers"); got != 15 { // blocks 0,7,...,98
		t.Errorf("transfers = %d, want 15", got)
	}
	if c, _, _ := store.Cursor(1); c != 99 {
		t.Errorf("cursor = %d, want 99", c)
	}
}

func TestRunStoresDecimalValuesAndTimestamps(t *testing.T) {
	chain := chainWithTransfers(10)
	store := newStore(t)
	if _, err := Run(context.Background(), chain, store, cfg()); err != nil {
		t.Fatal(err)
	}
	var value string
	var ts int
	err := store.db.QueryRow("SELECT value, timestamp FROM transfers WHERE block_number = 7").Scan(&value, &ts)
	if err != nil {
		t.Fatal(err)
	}
	if value != "8000000000000000000" || ts != 1070 {
		t.Errorf("value=%s ts=%d", value, ts)
	}
}

func TestRunStopsAtHeadMinusConfirmations(t *testing.T) {
	chain := chainWithTransfers(100)
	store := newStore(t)
	c := cfg()
	c.Confirmations = 12
	sum, err := Run(context.Background(), chain, store, c)
	if err != nil {
		t.Fatal(err)
	}
	if sum.LastBlock != 88 {
		t.Errorf("last block = %d, want 88", sum.LastBlock)
	}
}

func TestRunIsIdempotentAndSecondRunIsNoop(t *testing.T) {
	chain := chainWithTransfers(60)
	store := newStore(t)
	if _, err := Run(context.Background(), chain, store, cfg()); err != nil {
		t.Fatal(err)
	}
	before := countRows(t, store, "transfers")
	callsBefore := len(chain.calls())

	sum, err := Run(context.Background(), chain, store, cfg())
	if err != nil || sum.Chunks != 0 {
		t.Fatalf("second run: %+v, %v", sum, err)
	}
	if len(chain.calls()) != callsBefore {
		t.Error("second run fetched logs again")
	}

	// Replaying the whole range by hand must not duplicate rows either.
	store.db.Exec("UPDATE cursor SET last_block = 0")
	c := cfg()
	c.StartBlock = 0
	if _, err := Run(context.Background(), chain, store, c); err != nil {
		t.Fatal(err)
	}
	if got := countRows(t, store, "transfers"); got != before {
		t.Errorf("transfers = %d after replay, want %d", got, before)
	}
}

func TestRunKeepsCommittedChunksOnErrorAndResumes(t *testing.T) {
	chain := chainWithTransfers(59)
	chain.failFrom = 30 // chunk index 3
	store := newStore(t)
	c := cfg()
	c.Workers = 1 // deterministic: chunks 0,1,2 are done before chunk 3 fails

	sum, err := Run(context.Background(), chain, store, c)
	if err == nil {
		t.Fatal("expected an error")
	}
	if sum.Chunks != 3 || sum.LastBlock != 29 {
		t.Errorf("summary = %+v, want 3 chunks up to block 29", sum)
	}
	if cur, _, _ := store.Cursor(1); cur != 29 {
		t.Errorf("cursor = %d, want 29: no gap allowed", cur)
	}

	chain.failFrom = 0
	chain.logCalls = nil
	if _, err := Run(context.Background(), chain, store, c); err != nil {
		t.Fatal(err)
	}
	if calls := chain.calls(); calls[0] != 30 {
		t.Errorf("resumed from block %d, want 30", calls[0])
	}
	if got := countRows(t, store, "transfers"); got != 9 { // blocks 0,7,...,56
		t.Errorf("transfers = %d, want 9", got)
	}
}

func TestRunNeverLeavesAGapInTheCursor(t *testing.T) {
	// Chunk 1 fails while later chunks may already be fetched: they must not be committed.
	chain := chainWithTransfers(99)
	chain.failFrom = 10
	chain.delayFor = func(from uint64) time.Duration {
		if from == 10 {
			return 50 * time.Millisecond
		}
		return 0
	}
	store := newStore(t)
	if _, err := Run(context.Background(), chain, store, cfg()); err == nil {
		t.Fatal("expected an error")
	}
	cur, ok, _ := store.Cursor(1)
	if !ok || cur != 9 {
		t.Errorf("cursor = %d (ok=%v), want 9", cur, ok)
	}
	var beyond int
	store.db.QueryRow("SELECT COUNT(*) FROM transfers WHERE block_number > 9").Scan(&beyond)
	if beyond != 0 {
		t.Errorf("%d transfers committed beyond the cursor", beyond)
	}
}

func TestRunRefusesTornReads(t *testing.T) {
	chain := chainWithTransfers(30)
	chain.hashSuffix = "beef" // getBlock now disagrees with the hashes carried by the logs
	store := newStore(t)
	_, err := Run(context.Background(), chain, store, cfg())
	if err == nil {
		t.Fatal("expected an error")
	}
	if got := countRows(t, store, "transfers"); got != 0 {
		t.Errorf("%d transfers written", got)
	}
	if _, ok, _ := store.Cursor(1); ok {
		t.Error("cursor was written")
	}
}

func TestRunStopsPromptlyWhenCancelled(t *testing.T) {
	chain := chainWithTransfers(999)
	var started atomic.Int32
	chain.delayFor = func(from uint64) time.Duration { started.Add(1); return 10 * time.Second }
	store := newStore(t)

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for started.Load() == 0 {
			time.Sleep(time.Millisecond)
		}
		cancel()
	}()

	began := time.Now()
	_, err := Run(ctx, chain, store, cfg())
	if err == nil {
		t.Fatal("expected an error")
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	if time.Since(began) > 2*time.Second {
		t.Errorf("took %v", time.Since(began))
	}
	if got := countRows(t, store, "transfers"); got != 0 {
		t.Errorf("%d transfers written after cancel", got)
	}
}

func TestRunPrunesOldBlocks(t *testing.T) {
	chain := chainWithTransfers(300)
	store := newStore(t)
	c := cfg()
	c.RangeSize = 50
	c.ReorgDepth = 20
	if _, err := Run(context.Background(), chain, store, c); err != nil {
		t.Fatal(err)
	}
	var oldest int
	store.db.QueryRow("SELECT MIN(block_number) FROM blocks").Scan(&oldest)
	if oldest <= 300-20-50 {
		t.Errorf("oldest stored block = %d: pruning did not run", oldest)
	}
}

func TestRunOnlyReadsRangeTipsCloseToTheHead(t *testing.T) {
	chain := chainWithTransfers(1000)
	store := newStore(t)
	c := cfg()
	c.RangeSize = 100
	c.ReorgDepth = 20
	if _, err := Run(context.Background(), chain, store, c); err != nil {
		t.Fatal(err)
	}
	// Ranges 0-99 ... 900-999 and 1000-1000. Only the last two end within 20 blocks of the head, so only
	// their tips are read; every other getBlock is for a block that carries a log (timestamp).
	tips := map[uint64]bool{999: true, 1000: true}
	for _, n := range chain.blockCalls {
		if n%7 != 0 && !tips[n] {
			t.Errorf("getBlock(%d): neither a log block nor a recent tip", n)
		}
	}
	for tip := range tips {
		found := false
		for _, n := range chain.blockCalls {
			found = found || n == tip
		}
		if !found && tip%7 != 0 {
			t.Errorf("tip %d was not read", tip)
		}
	}
}

func TestSplitChainReadsBlocksFromTheOtherNode(t *testing.T) {
	logsNode := chainWithTransfers(60) // serves head + logs, but must never be asked for a block
	logsNode.hashSuffix = "dead"       // would make any block read from it disagree with the logs
	blocksNode := chainWithTransfers(60)
	store := newStore(t)

	if _, err := Run(context.Background(), splitChain{logs: logsNode, blocks: blocksNode}, store, cfg()); err != nil {
		t.Fatal(err)
	}
	if len(logsNode.blockCalls) != 0 {
		t.Errorf("logs node was asked for blocks: %v", logsNode.blockCalls)
	}
	if len(blocksNode.blockCalls) == 0 {
		t.Error("blocks node was never used")
	}
	if got := countRows(t, store, "transfers"); got != 9 { // blocks 0,7,...,56
		t.Errorf("transfers = %d, want 9", got)
	}
}

// batchChain is a fakeChain that also reads blocks in batches, recording the size of each batch.
type batchChain struct {
	*fakeChain
	batches []int
}

func (b *batchChain) GetBlocks(ctx context.Context, numbers []uint64) ([]*Block, error) {
	b.batches = append(b.batches, len(numbers))
	out := make([]*Block, 0, len(numbers))
	for _, n := range numbers {
		blk, err := b.fakeChain.GetBlock(ctx, n)
		if err != nil {
			return nil, err
		}
		out = append(out, blk)
	}
	return out, nil
}

func TestFetchChunkReadsBlocksThroughTheBatchAPIWhenAvailable(t *testing.T) {
	chain := &batchChain{fakeChain: chainWithTransfers(100)}
	if _, err := fetchChunk(context.Background(), chain, "0xtoken", Chunk{From: 0, To: 99}, true, 1000); err != nil {
		t.Fatal(err)
	}
	if len(chain.batches) != 1 {
		t.Fatalf("batches = %v, want one call covering every block of the chunk", chain.batches)
	}
}

// withLogTimestamps gives every transfer the timestamp a node returns in `blockTimestamp`. It is deliberately
// different from the one the fake getBlock would answer (1000 + 10n), to tell which source was used.
func withLogTimestamps(f *fakeChain) *fakeChain {
	for n, logs := range f.logs {
		for i := range logs {
			logs[i].Timestamp = 5_000_000 + n
		}
	}
	return f
}

func TestOldRangesNeedNoGetBlockWhenLogsCarryTheirTimestamp(t *testing.T) {
	chain := withLogTimestamps(chainWithTransfers(100))
	store := newStore(t)
	c := cfg()
	c.ReorgDepth = 5 // only the last ranges are "near the head"
	if _, err := Run(context.Background(), chain, store, c); err != nil {
		t.Fatal(err)
	}
	// The 10-block ranges ending before head-5 read no block. Only the ranges close to the head read their tip and
	// the blocks carrying a log (hashes for the reorg check): blocks 91..100 hold the transfers 91, 98 and the tip.
	for _, n := range chain.blockCalls {
		if n < 90 {
			t.Errorf("getBlock(%d) for an old range whose logs carry their timestamp", n)
		}
	}
	var ts uint64
	if err := store.db.QueryRow("SELECT timestamp FROM transfers WHERE block_number = 7").Scan(&ts); err != nil {
		t.Fatal(err)
	}
	if ts != 5_000_007 {
		t.Errorf("timestamp = %d, want the one from the log (5000007)", ts)
	}
}

func TestLogsWithoutTimestampStillFallBackToGetBlock(t *testing.T) {
	chain := chainWithTransfers(100) // no Timestamp in the logs
	store := newStore(t)
	c := cfg()
	c.ReorgDepth = 5
	if _, err := Run(context.Background(), chain, store, c); err != nil {
		t.Fatal(err)
	}
	var ts uint64
	if err := store.db.QueryRow("SELECT timestamp FROM transfers WHERE block_number = 7").Scan(&ts); err != nil {
		t.Fatal(err)
	}
	if ts != 1000+7*10 {
		t.Errorf("timestamp = %d, want the one from getBlock (1070)", ts)
	}
}

func TestNearTheHeadOnlyTheRecentBlocksAreRead(t *testing.T) {
	chain := withLogTimestamps(chainWithTransfers(1000))
	store := newStore(t)
	c := cfg()
	c.RangeSize = 1000 // a single range, ending at the head
	c.ReorgDepth = 20
	if _, err := Run(context.Background(), chain, store, c); err != nil {
		t.Fatal(err)
	}
	// The ranges end at the head, but only blocks within 20 of their end are kept by the reorg window: reading the
	// other ~140 blocks that carry a log would cost one sequential getBlock each, for hashes pruned right away.
	for _, n := range chain.blockCalls {
		if n < 1000-20 {
			t.Errorf("getBlock(%d): older than the reorg window", n)
		}
	}
	if len(chain.blockCalls) == 0 {
		t.Error("no recent block was read: the reorg check would have nothing to compare")
	}
}
