# mini-merkl

[![CI](https://github.com/yvans30/mini-merkl/actions/workflows/ci.yml/badge.svg)](https://github.com/yvans30/mini-merkl/actions/workflows/ci.yml)

Small, educational onchain rewards engine inspired by Merkl's incentive distribution:
index onchain activity, compute what every holder is owed, and prepare a verifiable payout.

## At a glance
- **What**: ERC-20 `Transfer` logs in, a Merkle root and one proof per user out. TypeScript for the pipeline, Go for a parallel backfill tool, one shared SQLite schema.
- **Try it, no RPC key needed**: `npm install && npm run demo` indexes a stub node, computes rewards and verifies a proof.
- **Real data**: run on Base for a real token, with the supply rebuilt from the logs checked against `totalSupply()` (see [Example output](#example-output)).
- **Honest scope**: no claim contract, one trusted RPC provider, only `Transfer` events. See [Known limitations](./docs/decisions.md).

## Engineering highlights
- **Money-safe maths**: every amount is `bigint`, rewards round down so `sum <= budget`, and a negative balance throws instead of being clamped. Property tests (fast-check) check the invariants: [`src/engine/rewards.ts`](./src/engine/rewards.ts), [`test/rewards.test.ts`](./test/rewards.test.ts).
- **Idempotent indexer**: logs are keyed by `(chain_id, tx_hash, log_index)`, the cursor moves in the same transaction as its rows, and reorgs roll back to the fork point: [`src/indexer/indexer.ts`](./src/indexer/indexer.ts), [ADR-004](./docs/decisions.md).
- **Pluggable campaigns**: the engine only sees `PositionDelta`; a new campaign type is one file and one registry line: [`src/campaigns/`](./src/campaigns), [ADR-002](./docs/decisions.md).
- **Verifiable payout**: sorted-pair Merkle tree, odd node promoted, proofs checked from the CLI: [`src/merkle/tree.ts`](./src/merkle/tree.ts), [ADR-003](./docs/decisions.md).
- **Go fetcher**: worker pool with an ordered committer, per-attempt timeouts, exponential backoff with jitter, server-announced rate limits, optional JSON-RPC batching: [`go-fetcher/fetch.go`](./go-fetcher/fetch.go), [`go-fetcher/rpc.go`](./go-fetcher/rpc.go).
- **Measured, not guessed**: the fetcher records calls, retries, errors and waiting time per run, and a script turns them into a report and a comparison table: [`scripts/report.mjs`](./scripts/report.mjs).

## What it does
Given an ERC-20 token and a campaign (`budget` tokens spread over `[start, end]`):
1. **Index** the token's `Transfer` events from an EVM chain into SQLite (idempotent, reorg-aware).
2. **Decode** them through a pluggable `CampaignType` into `PositionDelta` (user, +/- amount, time).
3. **Compute rewards** pro-rata to time-weighted balance, in `bigint`, rounding down (`sum <= budget`).
4. **Build a Merkle tree** of `(user, amount)`; publish only the root, give each user a proof.
5. **Verify** any proof against the root from the CLI.

Scope: a toy-scale version of the index, compute, distribute loop, focused on rigor with money-like
values, idempotence, abstraction and tests. It is not production software and has no onchain claim contract.

## For contributors and agents
Start with [AGENTS.md](./AGENTS.md): context, task specs (TODO 1-4 and beyond), rules, definition of done.

```mermaid
flowchart LR
    RPC["RPC (viem)"] --> IDX["Indexer<br/>cursor, idempotence, reorg"]
    IDX --> DB[("SQLite<br/>transfers")]
    DB --> ENG["Reward engine<br/>time-weighted, bigint"]
    CT["CampaignType<br/>(erc20-holder, ...)"] --> ENG
    ENG --> MK["Merkle builder<br/>root + proofs"]
    MK --> OUT["out/rewards.json"]
    OUT --> VER["verify CLI"]
```

## Scripts
- `npm test`: vitest (property tests with fast-check)
- `npm run typecheck`
- Optional Go backfill tool, same database: see [go-fetcher/README.md](./go-fetcher/README.md)
- `npm run index`: index the token's transfers up to `head - confirmations` (config in env vars, see `.env.example`)
- `npm run distribute -- --campaign campaign.json`: write `out/rewards.json` (see `campaign.example.json`)
- `npm run verify -- --user 0x.. [--file out/rewards.json]`: check a user's proof against the root (exit code 1 if not valid)
- `npm run monitor -- --campaign campaign.json`: budget, indexer lag and supply checks (see [Risk monitor](#risk-monitor))
- `npm run bench`: time the indexer write path and the reward pipeline (see [Benchmark](#benchmark))

## Status
Done: 1 decode, 2 rewards, 3 merkle, 4 indexer, CLIs, 5 second campaign type (`erc20-min-balance`), Go fetcher bonus,
6 docs, real-chain demo on Base, risk monitor, benchmark, live monitoring. Not done: onchain claim contract (see
[Known limitations](./docs/decisions.md)).

## Run it end to end
```bash
cp .env.example .env     # set RPC_URL, CHAIN_ID, TOKEN, START_BLOCK (the contract creation block)
npm install
npm run index            # or the Go fetcher, same database: see go-fetcher/README.md
cp campaign.example.json out/campaign.json   # then edit: token, budget (raw units), start, end
npm run distribute -- --campaign out/campaign.json
npm run verify -- --user 0x5f7a4c11bde4f218f0025ef444c369d838ffa2ad
```
`budget` is in the token's smallest unit (18 decimals: 1000 tokens = `1000000000000000000000`).
`start` and `end` are Unix seconds. With no provider at hand, `npm run demo` runs the same steps offline.

## Example output
Real run on Base (chain 8453), token bTSLA `0x14a5f2872396802c3cc8942a39ab3e4118ee5038`, whole history from its creation
block, demo budget of 1000 tokens (not a real payout). 143 transfers indexed, 5 holders rewarded:

| User | Reward (tokens) |
|---|---|
| `0x5f7a4c11bde4f218f0025ef444c369d838ffa2ad` | 999.986387745008976519 |
| `0x1cbd4704f528cc2293b9822c6ed2eb52fdaaa845` | 0.005170880252642930 |
| `0x498581ff718922c3f8e6a244956af099b2652b2b` | 0.004493475321190849 |
| `0xec8eeb46…6cfe` | 0.002065547536638259 |
| `0x44538e43…acbd` | 0.001882351880551440 |

- Merkle root: `0x9d937b5ebcc3995dec6ebf606bdb6c24e26400a0f487dc052f238e003d5f3aa4`
- Sum of rewards = budget - 3 wei (rounding down, `sum <= budget` holds); the 5 proofs verify.
- Sanity check: the supply rebuilt from the logs (one mint of 3000, no burn) equals the onchain `totalSupply()`.
- The split is lopsided because the data is: one holder owns almost the whole supply for almost the whole period.

## Scan reports
`go-fetcher -metrics reports/<name>.metrics.json` records the run (requests, retries, rate limits, waiting time).
`node scripts/report.mjs <name> --db <file.db> --decimals 18 --symbol X --metrics reports/<name>.metrics.json` writes
`reports/<name>.md` (volumetrics and performance) and rebuilds `reports/comparison.md`, one column per scan.

## Example output, richer data: pumpBTC on Base
Token pumpBTC `0xf469fbd2abcd6b9de8e169d128226c0fc90a012e` (8 decimals), whole history from its creation: 96,338 transfers,
4,966 addresses, 1,208 holders at the end, 3937 mints and 1136 burns, first transfer 2024-09-21,
last 2026-12-05. Campaign: demo budget of 1000 tokens over that whole period (not a real payout).

- 4,148 rewards, Merkle root `0x6d9a58b3febe30df60ea0a322a2f544de38f5812353530393cd6453e00008c43`, deepest proof 13 hashes.
- Sum of rewards = budget - 2,190 raw units, so `sum <= budget` holds. Verified with the CLI for the largest reward.
- Concentration of what is paid out: top 1 holder 70.2%, top 10 99.5%, top 100 99.8%.
- Sanity check, done by hand once: the supply rebuilt from the logs (1,986,279,080 raw units) is exactly the onchain
  `totalSupply()` read at the indexed block 68,372,145, with no negative balance.

## Scan results (pumpBTC, 48,668,617 blocks)
The scan went through three versions of the fetcher, each one fixing what the previous run measured. The three runs cover
**different block ranges** (runs 1 and 2 are early in the history, run 3 is the rest), so they are not like for like.
Durations are active time (the fetcher's clock does not count the time the machine slept). Source: [`reports/comparison.md`](./reports/comparison.md).

| Run | Blocks | Completed | Active time | Chunks/min | getLogs / getBlock calls | Retry rate | Time waiting |
|---|---|---|---|---|---|---|---|
| 1. one `getBlock` per block carrying a log | 19,703,529 to 22,593,528 | no, interrupted | 36m39s | 7.9 | 290 / 2,296 | 16.0% | 87% |
| 2. same, `getBlock` in batches of 3 | 22,593,529 to 22,703,528 | no, interrupted | 5m58s | 1.8 | 12 / 127 | 36.8% | 95% |
| 3. timestamps read from the logs | 22,863,529 to 68,372,145 | yes | 1h37m | 46.5 | 4,551 / 1 | 1.2% | 30% |

- Run 1 spent most of its time waiting on the free dRPC plan, which appears to count every block read against a quota of about 60 per minute (measured, not documented by the provider).
- Run 2 did not help: dRPC counts each block of a batch (about 62 blocks per minute with batching, 63 without, on a short sample).
- Run 3: the node returns `blockTimestamp` inside each log, so no block needs to be read (one `getBlock` for the range tip near the head).
  The timestamp matched the block's on the 4 blocks checked. What limits the run now is the logs endpoint: 894 ms per request on average and a quota of about 60 requests per minute.

![Grafana dashboard of the indexed data](./docs/img/grafana-data-dashboard.png)

## Live monitoring (Prometheus + Grafana)
The Go fetcher can expose its counters while it runs (`-metrics-addr :9100`), and [`deploy/`](./deploy) holds a local
Prometheus + Grafana stack with a provisioned dashboard.

![Grafana dashboard of the Go fetcher](./docs/img/grafana-dashboard.png)

*Real pumpBTC scan on Base, 10 December 2026. The first five minutes are the end of run 2 (`getBlock` in batches,
rate-limited), the rest is run 3 (timestamps from logs, see the scan results above). The gaps between about 02:57 and
03:22 are the laptop sleeping. The top panels show the last scrape before the process exited (4,498 of 4,551 chunks): the
run itself completed.*

To try the dashboard without any RPC quota, scan the stub node:

```bash
HEAD=30000 DELAY_MS=100 RATE_LIMIT=0.05 node scripts/fake-node.mjs &
(cd go-fetcher && go build -o ../bin/go-fetcher .)
RPC_URL=http://127.0.0.1:8599 CHAIN_ID=1 START_BLOCK=0 CONFIRMATIONS=0 \
  TOKEN=0x7070707070707070707070707070707070707070 DB_PATH=/tmp/live.db \
  ./bin/go-fetcher -workers 1 -range 10 -metrics-addr :9100 &
docker compose -f deploy/docker-compose.yml up -d      # then open http://localhost:3000
```
Run it from a directory without a `.env`, or unset `BLOCK_RPC_URL`, so the fetcher does not read blocks from a real node.
Stop with `docker compose -f deploy/docker-compose.yml down`. The Prometheus history lives in the named volume `prometheus-data`, so it survives `down`; only `down -v` erases it. It is kept for one year (the Prometheus default is 15 days).

### Indexed data in Grafana (SQLite plugin)
A second dashboard, "mini-merkl indexed data (SQLite)", reads the index database through the community plugin
`frser-sqlite-datasource` (installed by Grafana at start, needs internet once): transfers per month and per million
blocks, addresses seen, mints and burns, most active senders. It reads a **read-only copy** of the database, not the live
file, because a database in WAL mode cannot be read safely from a read-only mount. Refresh the copy whenever you want
new numbers:
```bash
sqlite3 pumpbtc.db ".backup deploy/data/index.db"
```
Only counts are shown: balances need 256-bit arithmetic, which SQLite cannot do, so they stay in the TypeScript engine.

## Benchmark

`npm run bench` (add `-- --db pumpbtc.db --campaign out/pumpbtc-campaign.json` to time a real database). Median of 5 runs, Node 25.6.1 on an Apple Silicon Mac:

| What | Input | Result |
|---|---|---|
| Indexer write path (fake node, in-memory DB) | 20,000 logs | 55 ms, about 366,000 logs/s |
| Reward pipeline (decode, rewards, Merkle tree), synthetic | 50,000 transfers, 5,000 users | 109 ms, about 457,000 transfers/s |
| Reward pipeline, real pumpBTC data | 96,338 transfers, 4,148 rewards | 120 ms, about 801,000 transfers/s |

What these numbers say: the computation is not the bottleneck. The fake node answers instantly, so the first row ignores the network, which is what limits a real scan (46.5 chunks/min on a free endpoint, see the scan results above). One machine, one run of the script: use them as an order of magnitude, not as a guarantee.

## Scaling of the reward pipeline

`npm run scale` (add `-- --out some.json` to also write the file) times each stage on synthetic data. One run per line on an Apple Silicon Mac,
so an order of magnitude. Memory is the resident size of the whole process after each stage, an upper bound.

| Data | decode | computeRewards | buildTree | everything | write | `rewards.json` | memory |
|---|---|---|---|---|---|---|---|
| 100,000 transfers, 5,000 users | 35 ms | 78 ms | 89 ms | 154 ms | 17 ms | 6 MB | 0.4 GB |
| 1,000,000 transfers, 100,000 users | 396 ms | 757 ms | 2.0 s | 3.4 s | 0.3 s | 146 MB | 2.2 GB |
| 3,000,000 transfers, 500,000 users | 2.5 s | 3.2 s | 10.1 s | 16.3 s | 2.1 s | 808 MB | 3.1 GB (peak 4.5 GB) |

What it showed:
- The compute is not what fails first, **memory and the output file are**. Every reward carries its Merkle proof (about 17 hashes at 100,000 users),
  so the file grows like `users x log(users)`. `distribute` used to build the whole file as one string, which throws `Invalid string length`
  around 0.5 GB: it failed at 500,000 rewards. It now writes by batches, with the same bytes as before.
- `verify` still reads the whole file with `JSON.parse`, so it should hit the same limit with a file above about 0.5 GB (not tested).
- Likely next steps, **not measured**: stream the transfers out of SQLite instead of loading them all (`loadTransfers`), hash the Merkle tree on raw
  bytes instead of hex strings (10 s for 500,000 leaves), and look up a user by binary search (rewards are already sorted by address).

The real pumpBTC data (96,338 transfers, 4,148 rewards) is far below these sizes.

## Load test (dense fake node)

A free RPC endpoint allows about 60 requests per minute, so it cannot show how the fetcher behaves under load. `scripts/fake-node.mjs`
has a dense mode (`LOGS_PER_BLOCK`, `USERS`, `LOG_TIMESTAMPS`, see the header of the file) and `npm run loadtest` runs the Go fetcher
against it with several worker counts, each on an empty database:

```bash
npm run loadtest                                  # 20,000 blocks x 5 logs, 50 ms latency, workers 1,4,16
npm run loadtest -- --workers 1,2,4,8,16 --blocks 100000 --delay 300
npm run loadtest -- --rate-limit 0.05             # 5% of answers refused with HTTP 429
npm run loadtest -- --no-log-timestamps           # the node does not give blockTimestamp: one getBlock per log block
```

For each run it prints the speed, how many requests the node saw **at the same time** (`node max in flight`, proof that the
workers really run in parallel), the number of `getBlock` calls, retries, and a `check` column: the database must hold exactly
the expected number of rows, with no duplicate.

Measured on one MacBook (Apple Silicon), one run per line, so an order of magnitude and not a benchmark:

| Fake chain | Workers | Time | Logs/s |
|---|---|---|---|
| 20,000 blocks x 5 logs, 50 ms, **before** the reorg-window fix | 1 / 4 / 16 | 54.1 / 53.4 / 52.6 s | about 1,900 |
| same, after the fix | 1 / 4 / 16 | 5.5 / 4.6 / 3.8 s | 18,300 / 21,800 / 26,300 |
| 100,000 blocks x 5 logs, 300 ms | 1 / 4 / 16 | 56.3 / 28.3 / 25.9 s | 8,900 / 17,700 / 19,400 |
| same chain, no latency | 16 | 6.2 s | about 81,000 |

What it found:
- **A real inefficiency (data was correct, only slow)**: near the head the fetcher read every block carrying a log of the last range, one `getBlock` at a time, for hashes the
  reorg window deletes right away. It took the whole run and ignored the number of workers. Fixed in the Go fetcher and in the TS indexer (ADR-004).
- **A floor that workers cannot lower**: about 65 sequential `getBlock` calls remain near the head (the 64 blocks of the window plus the
  tip). With 300 ms of latency that is about 19.5 s of the 26 s of the last row. Reading them in parallel would remove it: not done yet.
- Without latency the fake node uses 1.4 s of CPU against 11 s for the fetcher, so the fetcher and the database are the limit, not the node.

To watch a run live in Grafana, start the node and the fetcher yourself with `-metrics-addr :9100` (see Live monitoring).

## Risk monitor

`npm run monitor -- --campaign campaign.json [--max-lag 100]` runs three checks and exits with code 1 if one fails (usable in cron or CI):

- **budget**: `sum(rewards)` recomputed from the indexed transfers must not exceed the budget.
- **lag**: `head - cursor` must stay under `--max-lag` blocks.
- **supply**: supply rebuilt from the history (mints minus burns) must equal the token's `totalSupply()` at the cursor block. `totalSupply` at an old block needs a node that keeps history (`BLOCK_RPC_URL` if set).

Run on the pumpBTC database it printed `ok` with `--max-lag 10000000`, and with `--max-lag 100000` it raised `indexer is 421035 blocks behind`, which was true (the scan had been finished for days).

## Pitch (3 minutes)
Protocols pay incentives to people who hold or provide something onchain, and a payout is only credible if anyone can
check it. This project is a small version of that pipeline.

First, an indexer reads a token's `Transfer` events from a chain and stores them in SQLite. It is idempotent (re-running a
range changes nothing), it resumes from a cursor written in the same transaction as the rows, and it detects reorgs by
comparing stored block hashes with the chain. Second, a campaign type turns raw logs into one neutral shape, a position
delta: this user gained or lost this amount at this time. The reward engine only knows that shape, so adding a campaign
type (a minimum balance, for example) costs one file and leaves the engine untouched. Third, the engine splits a budget
pro-rata to each user's time-weighted balance. Everything is `bigint` and rounds down, so the sum never exceeds the
budget. Fourth, the result becomes a Merkle tree: only the 32-byte root needs to be published, and each user gets a proof
of their own amount that the CLI verifies.

I ran it on a real token on Base and checked the history against the chain: the supply rebuilt from the logs equals
`totalSupply()`. The honest limits are written down: no claim contract, one provider that is trusted, only `Transfer`
events, contracts counted as holders. A Go fetcher and per-scan reports exist because free endpoints are slow and I
wanted to measure where the time goes.
## Offline demo
No RPC provider needed: `npm run demo` starts a stub JSON-RPC node (`scripts/fake-node.mjs`, a fixed 100-block history with
three Transfers), then runs `index`, `distribute` and `verify` against it on a throwaway database.
`npm run fake-node` starts the stub alone (port 8599, `PORT` to change it), so you can also try the
[Go fetcher](./go-fetcher/README.md) against it. It is a stub, not a real chain: it never reorgs and says nothing about
real-provider behaviour (range limits, latency).

## Campaign types
- `erc20-holder`: every holder, pro-rata to time-weighted balance.
- `erc20-min-balance`: same, but a balance only counts while `>= params.minBalance` (set `"params": {"minBalance": "..."}` in campaign.json).

## Design
See `docs/decisions.md`.

## License
MIT, see [LICENSE](./LICENSE).
