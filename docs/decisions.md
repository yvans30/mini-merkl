# Architecture Decision Records

## ADR-001 bigint everywhere
JS `number` loses precision above 2^53; token amounts have 18 decimals. All amounts are `bigint`, rounding is always down.

## ADR-002 Engine consumes PositionDelta, not protocol logs
(TODO: explain the CampaignType abstraction and what adding a protocol costs.)

## ADR-003 Sorted-pair Merkle tree
- Only the 32-byte root is published (onchain later). Each user proves their `(address, amount)` with a list of sibling hashes: O(log n) size, O(log n) verification, no need to store the whole distribution onchain.
- Internal nodes hash the **sorted** pair, so proofs need no left/right flags (same scheme as OpenZeppelin `MerkleProof`).
- An odd node at the end of a level is **promoted unchanged** instead of duplicated. Duplicating would let two different leaf lists share a root shape; promotion keeps the proof shorter and unambiguous.
- Leaves are ordered by address and users must be unique, so the same rewards always give the same root.
- Leaf = `keccak256(abi.encode(address, uint256))`, hashed **once**. OpenZeppelin's standard-merkle-tree hashes twice to prevent second-preimage attacks (an internal node, also 64 bytes, replayed as a leaf). With a single hash, such a forgery would need an internal node whose first word looks like a padded address (12 leading zero bytes), which a keccak output does not have in practice. A future onchain claim contract should use the double hash.

## ADR-004 Indexer idempotence and reorgs
(TODO: unique key, cursor transaction, rollback depth, finality assumption.)

## Known limitations
(TODO: fill at the end: be explicit about what this prototype does not cover.)

## ADR-005 Reward engine: negative balances and window edges
- A negative balance means the delta history is incomplete (e.g. indexer started after the user received tokens). `computeRewards` throws instead of clamping: clamping would silently distribute money on a wrong base.
- Deltas of one user with the same timestamp are netted before the check, so a block that orders "send" before "receive" is not a false error and input order never matters.
- A delta at `t` applies from `t`: `t <= start` builds the opening balance, `t > end` is ignored.
