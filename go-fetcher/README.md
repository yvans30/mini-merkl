# go-fetcher (bonus)

Backfills ERC-20 `Transfer` logs into the **same SQLite database** as the TypeScript indexer
(same schema, same `INSERT OR IGNORE` + cursor-in-the-same-transaction guarantees), but fetches block
ranges in parallel. Raw JSON-RPC over `net/http`; the only dependency is a pure-Go SQLite driver
(`modernc.org/sqlite`, no cgo).

## Run
From the **repository root** (so `.env` and `DB_PATH` resolve like for `npm run index`):

```
go -C go-fetcher build -o ../bin/go-fetcher .
./bin/go-fetcher [-workers 4] [-range 2000] [-retries 5] [-timeout 20s]
```

Config comes from the same env vars as the TS side: `RPC_URL`, `CHAIN_ID`, `TOKEN`, `START_BLOCK`,
`DB_PATH`, `CONFIRMATIONS`, plus the optional `BLOCK_RPC_URL` and `MAX_RANGE` (a `.env` file is read too).
`-range` overrides `MAX_RANGE`.

Free RPC endpoints are uneven for history: one may serve wide `getLogs` ranges but prune old blocks, another keeps
old blocks but caps `getLogs` at 100 blocks. `BLOCK_RPC_URL` lets blocks (timestamps) be read from a different node
than the logs and the head. It stops at `head - CONFIRMATIONS` and resumes from
the cursor, so it is safe to re-run or to interrupt (Ctrl-C).

Typical use: backfill a long history with the fetcher, then keep following the chain with `npm run index`,
which also does the reorg check against the block hashes the fetcher stored.

Tests: `go -C go-fetcher test -race ./...`

## How it works
- **Worker pool**: a producer sends chunk numbers on a channel, N workers fetch `getLogs` + the needed blocks in parallel.
- **Ordered commit**: workers finish in any order, but the single committer writes chunks strictly in order. The cursor
  means "everything up to here is indexed", so it must never jump over a missing chunk. A window of `2 * workers`
  in-flight chunks keeps memory bounded when an early chunk is slow.
- **`context`**: Ctrl-C or the first error cancels everything (in-flight HTTP requests included). Chunks already
  committed stay; the next run resumes after them. Each RPC attempt also has its own timeout.
- **Retry with exponential backoff + jitter**: network errors, attempt timeouts, HTTP 429 and 5xx are retried
  (`base * 2^n`, capped, half of it randomised so parallel workers do not retry in lockstep). Errors answered by the
  node itself (bad params...) and other 4xx are not retried: the same request would fail the same way.
  One exception: "block range too large" and "pruned history" errors are retried (up to 8 times). Some gateways
  spread requests over backends with different limits or different amounts of history, so the same request can fail
  and then pass (measured on one free gateway: ~18% of 10000-block requests, and once in ~1800 a backend without old
  blocks). A node that really has that limit still fails after 8 tries, with its message shown.
- **Server rate limits**: `X-RateLimit-Remaining`/`-Reset` and `Retry-After` are honoured. When the quota is used up
  (or on a 429), all workers wait until the window resets instead of being refused and backing off blindly. A free
  gateway measured at 60 requests per minute makes a 4000-range backfill take over an hour: use `-workers 1` there.
- **Torn-read check**: if a block's hash differs from the one carried by its logs (reorg between `getLogs` and
  `getBlock`), the chunk is refused and nothing is written.

## Limits
- No reorg *rollback* here: it relies on `CONFIRMATIONS` and leaves rollback to the TS indexer (same tables).
- Single RPC endpoint; no rate limiting beyond the retry/backoff.
- Blocks are fetched one by one inside a chunk: only blocks carrying logs, plus the range tip when that tip is within
  `reorgDepth` blocks of the safe head. Older tips are skipped: they would be pruned immediately and never reorged.

## Batching `getBlock`
`-block-batch N` reads blocks N per HTTP request (one JSON-RPC batch) instead of one request per block, which matters on
dense tokens where many blocks carry a log. Default 1 (off). The free dRPC plan refuses batches of more than 3 requests
(measured: HTTP 400), so use `-block-batch 3` there. A refused batch is an error, not retried. The effect on a real scan
did not help on the free dRPC plan: it counts each block of a batch against its quota (about 60 blocks per minute
with or without batching, measured on one dense stretch).

## Timestamps without `getBlock`
Some nodes return `blockTimestamp` inside every log. The fetcher uses it and then reads no block for old ranges (logs
without the field fall back to `getBlock`). Ranges close to the head still read their blocks, because their hashes feed
the TS indexer's reorg check. Measured on Base through one free gateway: the `blockTimestamp` of the logs and the block's
timestamp and hash were identical on 4 of 4 sampled blocks.

## Live metrics (Prometheus format)
`-metrics-addr :9100` serves `http://localhost:9100/metrics` while the fetcher runs (off by default): chunks done and
planned, the cursor, transfers indexed, and per endpoint the RPC calls, attempts, retries, errors by kind, time spent
waiting (rate limit and backoff), latency and bytes. They are the same counters as the JSON report written by
`-metrics` at the end of the run. The format is the plain Prometheus text format, written by hand in `prom.go`.

To watch a scan without spending any real RPC quota, point the fetcher at the stub node with a simulated latency and
some HTTP 429 answers (run from a directory without a `.env`):
```bash
HEAD=6000 DELAY_MS=100 RATE_LIMIT=0.05 node scripts/fake-node.mjs &
RPC_URL=http://127.0.0.1:8599 CHAIN_ID=1 START_BLOCK=0 CONFIRMATIONS=0 \
  TOKEN=0x7070707070707070707070707070707070707070 DB_PATH=/tmp/live.db \
  ./bin/go-fetcher -workers 1 -range 10 -metrics-addr :9100
curl -s localhost:9100/metrics | grep chunks
```
