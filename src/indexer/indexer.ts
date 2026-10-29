/**
 * Loop: cursor -> getLogs(range) -> decode -> write -> advance cursor.
 * Rules:
 *  - idempotent: UNIQUE(chain_id, tx_hash, log_index), INSERT OR IGNORE
 *  - cursor persisted in the same transaction as the inserted logs
 *  - reorg: keep the last N block hashes; if parent hash mismatches, delete blocks >= fork point and re-index
 *  - bounded ranges (RPC providers cap getLogs ranges)
 * TODO(4): implement with viem publicClient.getLogs + better-sqlite3.
 */
export async function runIndexer(): Promise<void> {
  throw new Error("TODO");
}
