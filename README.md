# mini-merkl

Small, educational onchain rewards engine inspired by Merkl's incentive distribution:
index onchain activity, compute what every holder is owed, and prepare a verifiable payout.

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

## Status
Done: 1 decode, 2 rewards, 3 merkle, 4 indexer, CLIs, 5 second campaign type (`erc20-min-balance`), Go fetcher bonus. Next: real-chain demo, final docs.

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
