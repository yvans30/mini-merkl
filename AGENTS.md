# AGENTS.md — mini-merkl

Read this file fully before touching code. It gives the context, the spec of each remaining task, conventions, and the definition of done. `CLAUDE.md` points here.

## 1. Purpose

mini-merkl is a small educational implementation of an onchain rewards distribution pipeline, inspired by the problem Merkl solves: read onchain activity, compute what every holder is owed, and prepare the payout (Merkle-root based claims). It is deliberately minimal and correctness-first.

Working style:
- Prefer clarity over cleverness. Small files, explicit names, short comments explaining *why*.
- Do not over-build; stay within section 4.
- The maintainer is learning TypeScript backend, Go and onchain concepts: when implementing a task, briefly explain the key concept (reorg, time-weighted balance, sorted-pair Merkle...) rather than silently dumping code. The maintainer discusses in French; code, comments and docs stay in English.
- Emphasis: correctness with money-like values (bigint, round down, tested invariants), idempotent indexing, reorg handling, an extensible abstraction, honest limitations.
- If `.local/NOTES.md` exists (git-ignored), read it for extra private context.

## 2. Architecture

```
RPC (viem) -> Indexer -> SQLite (transfers + cursor + block hashes)
                              |
CampaignType.decode  ->  PositionDelta[]  ->  computeRewards  ->  Reward[]  ->  buildTree  ->  out/rewards.json
```

Layout:
- `src/types.ts` — `TransferLog`, `PositionDelta`, `Campaign`, `Reward` (already defined; amounts are `bigint`)
- `src/campaigns/` — `CampaignType` interface (extension point) + implementations
- `src/engine/rewards.ts` — pure reward maths (no I/O)
- `src/merkle/tree.ts` — pure Merkle build/verify (no I/O)
- `src/indexer/indexer.ts` — RPC + DB loop
- `src/cli/{index,distribute,verify}.ts` — thin entry points
- `test/` — vitest + fast-check
- `docs/decisions.md` — ADRs, to be completed at the end
- `go-fetcher/` — optional Go bonus

Commands: `npm test`, `npm run typecheck`, `npm run index`, `npm run distribute`, `npm run verify`. Node 24, ESM (`"type": "module"`, import local files with `.js` suffix). Go is not installed by default (`brew install go`).

## 3. Hard rules

1. **All token amounts are `bigint`.** Never `number`/float for values. Timestamps are `number` (unix seconds).
2. **Rounding is always down** (integer division). Invariant: `sum(rewards) <= campaign.budget`.
3. Addresses are lowercased `0x...` strings everywhere inside the engine (normalize at the boundary, in `decode`/indexer).
4. Pure logic (`engine/`, `merkle/`, `campaigns/`) does no I/O and is fully unit-tested. I/O only in `indexer/` and `cli/`.
5. Indexer writes must be idempotent. Re-running any range must not change the DB.
6. No new heavy dependencies without need (existing: viem, zod, better-sqlite3; dev: vitest, fast-check, tsx, typescript).
7. Do not commit `.env`, `*.db`, `out/`. Config via env vars validated with zod (`RPC_URL`, `CHAIN_ID`, `TOKEN`, `START_BLOCK`, `DB_PATH`).
8. Keep commits small, one per task. Update the README status and `docs/decisions.md` as tasks complete.

## 4. Tasks (in order; `TODO(n)` markers in `src/` match)

### TODO(1) — `erc20Holder.decode` (`src/campaigns/erc20-holder.ts`)
`Transfer(from,to,value)` -> `[{user: from, delta: -value, timestamp}, {user: to, delta: +value, timestamp}]`. Skip the side whose address is the zero address (mint has `from = 0x0`, burn has `to = 0x0`); that side does not hold tokens. Tests: normal transfer, mint, burn, self-transfer (net zero), lowercase normalization.

### TODO(2) — `computeRewards` (`src/engine/rewards.ts`)
Input: campaign `{start,end,budget}` and all deltas (any order, possibly outside the window). Steps:
1. Sort deltas by timestamp (stable).
2. Replay balances per user. Deltas before `start` set the initial balance at `start`; deltas after `end` are ignored.
3. For each user integrate `balance * duration` over `[start, end]` (piecewise constant between deltas). Use bigint. Negative balances must not occur; throw or clamp explicitly (document the choice in an ADR).
4. `reward = budget * weight / totalWeight` (integer division). If `totalWeight == 0`, return `[]`.
5. Return rewards sorted by address, excluding zero amounts.
Tests (fast-check): `sum(rewards) <= budget`; a sole holder for the whole window gets `budget`; half the window => half the weight; deltas outside the window clamped; order of input deltas irrelevant (shuffle property); scaling all balances by k leaves rewards unchanged.

### TODO(3) — Merkle (`src/merkle/tree.ts`)
- Leaf: `keccak256(encodeAbiParameters([address, uint256], [user, amount]))` (viem). Document if you double-hash like OpenZeppelin's standard-merkle-tree.
- Internal node: hash of the **sorted** pair `(min, max)`; odd node is promoted unchanged (document the choice).
- `buildTree(rewards)` returns `{root, proofs}`; `verifyProof(root,user,amount,proof)` recomputes the root. Deterministic: input sorted by address.
- Tests: every proof verifies; tampered amount/user/proof fails; single leaf (root == leaf); two and odd sizes; same input => same root.

### TODO(4) — Indexer (`src/indexer/indexer.ts`)
SQLite schema (suggested):
- `transfers(chain_id, block_number, block_hash, tx_hash, log_index, token, from_addr, to_addr, value TEXT, timestamp, PRIMARY KEY(chain_id, tx_hash, log_index))` — store bigint as decimal TEXT.
- `blocks(chain_id, block_number, block_hash, parent_hash, PRIMARY KEY(chain_id, block_number))` — last N (e.g. 64) for reorg detection.
- `cursor(chain_id PRIMARY KEY, last_block)`.
Loop: read cursor -> `getLogs` over a bounded range (e.g. 2000 blocks) -> fetch block timestamps (cache per block) -> insert logs with `INSERT OR IGNORE` and advance the cursor in **one DB transaction**. Stop at `head - confirmations` (configurable, default 12).
Reorg: before each step compare stored hash of the last indexed block with the chain; on mismatch walk back to the fork point, delete `transfers`/`blocks` above it, reset cursor, continue.
Make the RPC access an injected interface (`getLogs`, `getBlock`, `getHead`) so tests use a fake chain. Tests: re-run no duplicates; fake reorg rolls back and re-indexes; cursor survives restart.
Suggested real target for the demo: any ERC-20 on a cheap L2 (e.g. Base) or a testnet, a few thousand blocks only.

### CLIs
- `index`: run the indexer once up to the confirmed head.
- `distribute --campaign campaign.json`: load transfers from SQLite, decode via the campaign type, `computeRewards`, `buildTree`, write `out/rewards.json` = `{campaign, root, rewards:[{user, amount (string), proof}]}`.
- `verify --user 0x.. [--file out/rewards.json]`: print whether the user's proof is valid against the root.
`campaign.json`: `{id, chainId, token, budget (string), start, end, type: "erc20-holder"}`; parse with zod, convert strings to bigint.

### Task 5 — Second `CampaignType`
Add one more implementation to prove extensibility, e.g. `erc20-min-balance` (only holders whose balance stays above a threshold count) or a weighted variant. Registry: `src/campaigns/registry.ts` mapping `type` string -> `CampaignType`. The engine must not change.

### Task 6 — Docs
Fill `docs/decisions.md` (every TODO there) including **Known limitations** (e.g. no multi-chain yet, single RPC, no finality beyond N confirmations, balances of contracts like AMM pools are treated as holders, no on-chain claim contract). Update README: status, how to run end-to-end, one example output, a 3-minute pitch.

### Optional bonus (only if time)
- `go-fetcher/`: Go program fetching log ranges concurrently (worker pool, channels, `context` timeouts/cancellation, retry with backoff) and writing to the same SQLite schema.
- Mini risk monitor: command that alerts if `sum(rewards) > budget`, if indexer lag exceeds a threshold, or if total supply reconstructed from deltas differs from on-chain `totalSupply`.
- Basic benchmark (logs indexed/s, rewards computed/s) — only publish numbers that were actually measured.

## 5. Definition of done

- `npm run typecheck` and `npm test` pass; no `it.todo` left in the areas implemented.
- End-to-end demo works: index -> distribute -> verify on a real chain slice.
- README has the diagram, run instructions, sample output and pitch; ADRs and limitations filled.
