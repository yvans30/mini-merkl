# Domain model

Business objects (TypeScript interfaces and types) and how they link together.
Amounts are `bigint` in the code and become decimal strings only at the boundaries (JSON, SQLite).

## Transformation pipeline

```
                  RPC / chain                                     files
                       │                                              │
   ChainBlock ◄── ChainClient ──► RawTransfer          .env ──► Config
        │                              │                              │
        │        (indexer adds chainId, token, timestamp)             │
        └──────────────┬───────────────┘                              │
                       ▼                                              │
                  ┌─────────────┐   SQLite (transfers / blocks /      │
                  │ TransferLog │◄── cursor)                          │
                  └──────┬──────┘                                     │
                         │ CampaignType.decode(log, campaign)   campaign.json
                         ▼                                         │
                  ┌───────────────┐                     parseCampaign (zod)
                  │ PositionDelta │                                 │
                  └──────┬────────┘                                 ▼
                         │ postProcess? (optional)            CampaignFile
                         ▼                                    = Campaign + type
                  computeRewards(campaign, deltas) ◄──────────────┘
                         │
                         ▼
                    ┌────────┐
                    │ Reward │  { user, amount }
                    └───┬────┘
                        │ buildTree
                        ▼
              { root, proofs }  ──►  Distribution (out/rewards.json)
                                              │
                                              ▼
                              verifyUser ──► VerifyOutcome
```

## Class diagram

```mermaid
classDiagram
    class TransferLog {
      chainId: number
      blockNumber: bigint
      blockHash: Hex
      txHash: Hex
      logIndex: number
      token: Hex
      from: Hex
      to: Hex
      value: bigint
      timestamp: number
    }
    class RawTransfer {
      blockNumber: bigint
      blockHash: Hex
      txHash: Hex
      logIndex: number
      from: Hex
      to: Hex
      value: bigint
    }
    class ChainBlock {
      number: bigint
      hash: Hex
      parentHash: Hex
      timestamp: number
    }
    class ChainClient {
      <<interface>>
      getHead()
      getBlock(n)
      getLogs(args)
    }
    class IndexerOptions
    class IndexerResult
    class Config
    class Campaign {
      id: string
      chainId: number
      token: Hex
      budget: bigint
      start: number
      end: number
      params?: Record
    }
    class CampaignFile {
      Campaign + type: string
    }
    class CampaignType {
      <<interface>>
      name: string
      decode(log, campaign)
      postProcess?(deltas, campaign)
    }
    class PositionDelta {
      user: Hex
      delta: bigint
      timestamp: number
    }
    class Reward {
      user: Hex
      amount: bigint
    }
    class MerkleResult {
      root: Hex
      proofs: Record~string, Hex[]~
    }
    class Distribution {
      campaign
      root: Hex
      rewards: user, amount string, proof
    }
    class VerifyOutcome {
      status: valid | invalid | not-found
      amount?: string
    }

    ChainClient --> RawTransfer : returns
    ChainClient --> ChainBlock : returns
    RawTransfer ..> TransferLog : + chainId, token, timestamp
    ChainBlock ..> TransferLog : provides timestamp
    IndexerOptions ..> ChainClient : drives
    IndexerResult ..> IndexerOptions : result of runIndexer
    Config ..> IndexerOptions : feeds
    CampaignFile --|> Campaign
    CampaignType ..> TransferLog : reads
    CampaignType ..> Campaign : reads
    CampaignType --> PositionDelta : produces
    PositionDelta ..> Reward : computeRewards
    Campaign ..> Reward : budget, start, end
    Reward ..> MerkleResult : buildTree
    MerkleResult ..> Distribution : + campaign
    Distribution ..> VerifyOutcome : verifyUser
```

## Objects

| Object | File | Role | Produced by → consumed by |
|---|---|---|---|
| `ChainBlock` | `src/indexer/indexer.ts` | Minimal block (hash, parent, timestamp) | `ChainClient.getBlock` → indexer (timestamps, reorg detection) |
| `RawTransfer` | `src/indexer/indexer.ts` | Raw `Transfer` log from the RPC | `ChainClient.getLogs` → `writeRange` |
| `ChainClient` | `src/indexer/indexer.ts` | Injected chain access (viem adapter or test fake) | adapter → `runIndexer` |
| `TransferLog` | `src/types.ts` | Indexed transfer, complete | `loadTransfers` (SQLite) → `CampaignType.decode` |
| `Config` | `src/config.ts` | Env vars validated with zod | `loadConfig` → CLIs, `IndexerOptions` |
| `IndexerOptions` / `IndexerResult` | `src/indexer/indexer.ts` | Parameters and outcome of one pass | `index` CLI ↔ `runIndexer` |
| `Campaign` | `src/types.ts` | Campaign rules (budget, window, token) | `parseCampaign` → decode, `computeRewards` |
| `CampaignFile` | `src/campaign-file.ts` | `Campaign` + `type` (registry key) | `readCampaignFile` → `buildDistribution` |
| `CampaignType` | `src/campaigns/campaign-type.ts` | Extension point: turns a log into deltas | registry → `buildDistribution` |
| `PositionDelta` | `src/types.ts` | Balance change `±delta` at a point in time | `decode` / `postProcess` → `computeRewards` |
| `Reward` | `src/types.ts` | Final gain of a user (`bigint`) | `computeRewards` → `buildTree` |
| `MerkleResult` | `src/merkle/tree.ts` | `root` + one proof per user | `buildTree` → `buildDistribution` |
| `Distribution` | `src/distribution.ts` | Shape of `out/rewards.json` (amounts as strings) | `buildDistribution` → file → `verifyUser` |
| `VerifyOutcome` | `src/distribution.ts` | `valid` / `invalid` / `not-found` | `verifyUser` → `verify` CLI |

## Conversion points

1. `RawTransfer` → `TransferLog`: the indexer adds `chainId`, `token` and `timestamp` (from `ChainBlock`).
2. `TransferLog` ↔ SQLite row: `bigint` ↔ decimal `TEXT`, addresses lowercased.
3. `campaign.json` → `Campaign`: `budget` goes from string to `bigint` (zod `.transform(BigInt)`).
4. `Reward` → `Distribution`: `bigint` → string (JSON has no bigint); `verifyUser` converts back with `BigInt(...)`.

## The two types that carry the architecture

- `PositionDelta` isolates the engine from the protocol: `computeRewards` only sees balance changes, never a `Transfer`.
- `CampaignType` is the only link between raw data (`TransferLog`) and the engine. Adding a protocol means implementing `decode` (and optionally `postProcess`) and adding one line to the registry. `Reward` and the tree stay unchanged.
