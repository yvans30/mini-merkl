# Architecture Decision Records

## ADR-001 bigint everywhere
JS `number` loses precision above 2^53; token amounts have 18 decimals. All amounts are `bigint`, rounding is always down.

## ADR-002 Engine consumes PositionDelta, not protocol logs
(TODO: explain the CampaignType abstraction and what adding a protocol costs.)

## ADR-003 Sorted-pair Merkle tree
(TODO: why sorted pairs, why publish only the root, proof size O(log n).)

## ADR-004 Indexer idempotence and reorgs
(TODO: unique key, cursor transaction, rollback depth, finality assumption.)

## Known limitations
(TODO: fill at the end: be explicit about what this prototype does not cover.)
