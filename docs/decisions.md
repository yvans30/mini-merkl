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
- **Deeper than the window** -> the indexer refuses to continue instead of guessing; the DB must be rebuilt.
- **Torn reads**: if a block's hash differs from the one in the logs (reorg between `getLogs` and `getBlock`), the run aborts and nothing is written for that chunk.
- **Injected RPC** (`ChainClient`): tests use an in-memory fake chain that can fork, so reorgs are deterministic and need no network.
- Values are stored as decimal TEXT because SQLite integers are 64-bit and token amounts are not.

## Known limitations
(TODO: fill at the end: be explicit about what this prototype does not cover.)

## ADR-005 Reward engine: negative balances and window edges
- A negative balance means the delta history is incomplete (e.g. indexer started after the user received tokens). `computeRewards` throws instead of clamping: clamping would silently distribute money on a wrong base.
- Deltas of one user with the same timestamp are netted before the check, so a block that orders "send" before "receive" is not a false error and input order never matters.
- A delta at `t` applies from `t`: `t <= start` builds the opening balance, `t > end` is ignored.
