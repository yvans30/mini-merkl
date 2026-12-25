# Architecture Decision Records

## ADR-001 bigint everywhere
JS `number` loses precision above 2^53; token amounts have 18 decimals. All amounts are `bigint`, rounding is always down.

## ADR-002 Engine consumes PositionDelta, not protocol logs
- The reward engine only consumes `PositionDelta[]` (user, +/- amount, time). It knows nothing about ERC-20, pools or any protocol. A `CampaignType` is the adapter that turns protocol data into deltas.
- **Cost of a new campaign type**: one file implementing `CampaignType` + one line in `src/campaigns/registry.ts`. `engine/`, `merkle/` and the CLIs do not change. Proven by `erc20-min-balance`.
- `decode(log)` is stateless and per log. Rules that need history (a balance threshold) use the optional `postProcess(deltas)` hook, which rewrites the whole delta list. It must not depend on input order (same-timestamp deltas are netted first).
- Type-specific settings live in `campaign.json` under `params` (string values, JSON has no bigint) and are validated by the type itself.
- `erc20-min-balance`: a balance counts only while `>= params.minBalance`, below it counts as 0. This is per moment ("time spent above the threshold"), not "must stay above for the whole window". The boundary is inclusive. A negative raw balance throws, like the engine (ADR-005).

## ADR-003 Sorted-pair Merkle tree
- Only the 32-byte root is published (onchain later). Each user proves their `(address, amount)` with a list of sibling hashes: O(log n) size, O(log n) verification, no need to store the whole distribution onchain.
- Internal nodes hash the **sorted** pair, so proofs need no left/right flags (same scheme as OpenZeppelin `MerkleProof`).
- An odd node at the end of a level is **promoted unchanged** instead of duplicated. Duplicating would let two different leaf lists share a root shape; promotion keeps the proof shorter and unambiguous.
- Leaves are ordered by address and users must be unique, so the same rewards always give the same root.
- Leaf = `keccak256(abi.encode(address, uint256))`, hashed **once**. OpenZeppelin's standard-merkle-tree hashes twice to prevent second-preimage attacks (an internal node, also 64 bytes, replayed as a leaf). With a single hash, such a forgery would need an internal node whose first word looks like a padded address (12 leading zero bytes), which a keccak output does not have in practice. A future onchain claim contract should use the double hash.

## ADR-004 Indexer idempotence and reorgs
- **Idempotence**: a log is identified by `(chain_id, tx_hash, log_index)` and written with `INSERT OR IGNORE`. Re-running any range, even after forcing the cursor back, leaves the DB unchanged.
- **Cursor in the same transaction** as the rows of its range: a crash cannot leave rows without cursor or the reverse. A failure mid-run keeps the finished chunks and the next run resumes from the cursor.
- **Bounded ranges** (`maxRange`, default 2000 blocks) because RPC providers cap `getLogs`.
- **Finality assumption**: we only index up to `head - confirmations` (default 12). This is a probabilistic bet, not real finality: a reorg deeper than that would still hit us.
- **Reorg detection**: we keep the hash of each range tip and of each block carrying a log, for the last `reorgDepth` blocks (default 64). Before each run we compare them, newest first, with the chain. The first match is the fork point; transfers and blocks above it are deleted and the cursor moves back, then the normal loop re-indexes. Because only some blocks are stored, the fork point can be slightly older than the real one: safe, just a bit of re-work.
- **Range tips are only read near the head**: a range whose last block is more than `reorgDepth` behind the safe head would have its hash pruned right away, so we skip reading it. A long backfill therefore costs one `getLogs` per range, plus one `getBlock` per block that carries a log **when the node does not return `blockTimestamp` inside the log** (the Go fetcher and the TS indexer use that field when present; measured identical to the block's timestamp and hash on 4 of 4 sampled blocks, small sample). Without it, a dense token costs one request per block with a log, which was the bottleneck of a free-tier scan (quota counted per block, batched or not). Near the head we still read the blocks inside the reorg window (`reorgDepth` blocks before the range end), since their hashes feed the reorg check; older blocks of the same range are skipped because the window prunes them right away. The first version read every block carrying a log in the last range: a load test on a dense fake node showed it costing one sequential `getBlock` per log block (about 1,000 calls, 54 s of a 54 s run) for hashes that were deleted immediately. Both the Go fetcher and the TS indexer follow this rule, covered by tests with a fake node that does or does not return the field.
- **Two endpoints**: `BLOCK_RPC_URL` (optional) reads blocks from another node than `RPC_URL`, because free providers are uneven (wide `getLogs` ranges but pruned old blocks, or the reverse). `MAX_RANGE` sets the `getLogs` range, since providers cap it differently.
- **Deeper than the window** -> the indexer refuses to continue instead of guessing; the DB must be rebuilt.
- **Torn reads**: if a block's hash differs from the one in the logs (reorg between `getLogs` and `getBlock`), the run aborts and nothing is written for that chunk.
- **Injected RPC** (`ChainClient`): tests use an in-memory fake chain that can fork, so reorgs are deterministic and need no network.
- Values are stored as decimal TEXT because SQLite integers are 64-bit and token amounts are not.

## Known limitations
What this prototype does not cover, so nobody mistakes it for production software.

**Data source**
- **One chain and one provider per run.** `CHAIN_ID` comes from the config and is not checked against the node (`eth_chainId`). Logs are read from a single endpoint (optionally blocks from a second one) and trusted as is: there is no cross-check between providers.
- **No real finality.** We index up to `head - confirmations` (default 12) and keep 64 block hashes for reorg detection. A reorg deeper than that is refused, not repaired (ADR-004).
- **Free public endpoints are slow and uneven.** Measured on Base: one gateway allows 60 requests per minute per IP and fails about 18% of 10,000-block `getLogs` calls (a backend with a 1,000-block limit); another answers HTTP 429 without any rate-limit header. A scan of tens of millions of blocks takes hours, and, on a node that does not put `blockTimestamp` in its logs, the cost grows with the number of blocks that carry a log, because each one needs its own `getBlock` for the timestamp.
- **History must be complete.** The indexer must start at the contract creation block. Starting later makes balances negative, and `computeRewards` throws instead of guessing (ADR-005). The supply reconstructed from `Transfer` logs can be compared with `totalSupply()` as a sanity check, but this is manual for now.

**Reward model**
- **Only `Transfer` logs are read.** Tokens whose balances change without a `Transfer` event (rebasing tokens) give wrong balances.
- **Contracts are holders like any other.** An AMM pool, a vault or a bridge that holds tokens receives rewards. Only the zero address (mint/burn) is excluded. Looking through such contracts to the real owners needs a campaign type per protocol.
- **Time resolution is one block timestamp** (seconds). Several transfers of one user in the same second are netted.
- **Rounding dust stays unallocated.** Rewards are rounded down, so `sum(rewards) <= budget` and the remainder (a few wei in practice) is never distributed.
- **The budget is an input, not a balance.** Nothing checks that anyone owns or has deposited it.

**Distribution**
- **No onchain claim contract.** The output is a root plus proofs, verified by the CLI only. Nothing is sent to anybody.
- **Single-hash Merkle leaf** (ADR-003). A claim contract compatible with OpenZeppelin's standard tree would need the double hash, so the tree would have to be rebuilt.
- **`rewards.json` grows with `users x log(users)`** because each reward embeds its proof: 146 MB at 100,000 users, 808 MB at 500,000 (README, scaling). `distribute` writes it in batches, but `verify` parses the whole file at once and should fail above about 0.5 GB (not tested). A larger distribution needs another format (proofs computed on demand, or one file per batch).
- **A zero reward is not a leaf**, and duplicate users are rejected: the caller must aggregate first.

**Operations**
- **One writer per database.** The TypeScript indexer and the Go fetcher share a schema and were checked to interoperate one after the other, not at the same time.
- **Monitoring is local and partial.** The Go fetcher exposes Prometheus metrics while it runs (`-metrics-addr`), with a Grafana stack in `deploy/`; the TypeScript indexer exposes none. There is no alerting: `npm run monitor` has to be run by hand or from cron. A run that ends between two scrapes loses its last values (the JSON report of `-metrics` has them).

## ADR-005 Reward engine: negative balances and window edges
- A negative balance means the delta history is incomplete (e.g. indexer started after the user received tokens). `computeRewards` throws instead of clamping: clamping would silently distribute money on a wrong base.
- Deltas of one user with the same timestamp are netted before the check, so a block that orders "send" before "receive" is not a false error and input order never matters.
- A delta at `t` applies from `t`: `t <= start` builds the opening balance, `t > end` is ignored.

## ADR-006 Scaling path (not implemented)
Status: a plan, not code. Each step answers a limit that was measured on this prototype (README: benchmark, load test, scaling), so the order follows the data and not a wish for a bigger architecture.

**Where it breaks today**
- **Ingestion is the bottleneck, not the maths.** Real scan: hours, limited by a free RPC quota (60 requests/minute). Reward pipeline: 3M transfers / 500k users in 16.3 s, 4.5 GB peak RSS. Fetching is hours, computing is seconds.
- **One writer per database** (SQLite, see known limitations): several fetchers cannot write at the same time.
- **Single machine, single process** for the reward engine: memory grows with transfers and users.
- **`rewards.json` grows with `users x log(users)`**, one file, parsed whole by `verify`.

**Steps, in order**
1. **Work queue and remote workers.** Cut the block range into chunks (already the unit of work and of the cursor) and put them in a queue (Redis, NATS or SQS). Workers pull a chunk, fetch it and write it. Chunk writes are already idempotent, so a chunk delivered twice is harmless. Reorg detection stays in one place (one role decides the fork point and invalidates chunks), because it needs a single view of the chain.
2. **Dedicated RPC node, or several providers with failover.** The free quota sets the ceiling today. A paid or self-hosted node raises it, and a pool of providers with a per-provider rate limit and a circuit breaker removes the single point of failure. Cross-checking two providers also covers the "logs are trusted as is" limitation.
3. **Postgres instead of SQLite**, as soon as several workers write. Same schema, `INSERT ... ON CONFLICT DO NOTHING` for idempotence. Put storage behind an interface first so the swap is small. ClickHouse or Parquet in object storage only if aggregating billions of rows becomes the question.
4. **Partitioned reward engine**, only when the data no longer fits in one machine's memory. The engine groups by user, so it partitions by address: each partition computes its weights, one step adds up `totalWeight`, then each partition computes its shares. Tree building is the next cost (10.1 s of 16.3 s at 500k users): leaf hashing can run in parallel.
5. **Proof service instead of one JSON.** Store proofs by address (object storage or an API) so a user fetches one proof. Publish the root onchain with a dispute period, and run a monitor that recomputes the root independently and compares it with the published one.
6. **Operations.** Alerts on lag, queue length and RPC errors (Alertmanager), tracing, autoscaling workers on queue length, reproducible deployment.

**Invariants to keep at every step**
- Same input, same root: bigint, round down, stable sort, lowercase addresses. Two independent computations must agree before anything is published.
- Idempotent writes and a cursor that moves in the same transaction as its rows.
- Only publish numbers that were measured: each step should be justified by a new measurement (the load test and `npm run scale` are the tools for it).

**What this ADR does not claim**
- No number here is a prediction of the speed-up of a step. The queue helps only if the RPC side allows more parallel requests: with a 60 requests/minute quota, more workers wait on the rate limiter (the load test already shows 2.0-2.2x with 4-16 workers on a 300 ms node, not 16x).
- Nothing was built or benchmarked for steps 1-6.
