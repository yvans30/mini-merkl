import Database from "better-sqlite3";
import type { TransferLog } from "../types.js";

type Hex = `0x${string}`;

/** Minimal view of a block: enough for timestamps and reorg detection. */
export interface ChainBlock {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: number;
}

/** An ERC-20 Transfer log as returned by the RPC, before we attach chain/token/timestamp. */
export interface RawTransfer {
  blockNumber: bigint;
  blockHash: Hex;
  txHash: Hex;
  logIndex: number;
  from: Hex;
  to: Hex;
  value: bigint;
  /** Block timestamp when the node puts `blockTimestamp` inside the log; absent on nodes that do not. */
  timestamp?: number;
}

/**
 * The only thing the indexer knows about the outside world. A viem adapter implements it for real
 * RPCs; tests implement it with a fake in-memory chain (no network, deterministic reorgs).
 */
export interface ChainClient {
  getHead(): Promise<bigint>;
  getBlock(number: bigint): Promise<ChainBlock | null>;
  getLogs(args: { token: Hex; fromBlock: bigint; toBlock: bigint }): Promise<RawTransfer[]>;
}

export interface IndexerOptions {
  chainId: number;
  token: Hex;
  startBlock: bigint;
  /** Only index blocks at most `head - confirmations`: young blocks are the ones that get reorged. */
  confirmations?: bigint;
  /** getLogs providers cap the block range, so we walk in bounded chunks. */
  maxRange?: bigint;
  /** How many recent block hashes we keep to detect a reorg. Deeper reorgs are refused. */
  reorgDepth?: bigint;
}

export interface IndexerResult {
  /** Last block fully indexed (cursor), or null if nothing was indexed yet. */
  cursor: bigint | null;
  /** Set when a reorg was detected: the last block that still matched the chain. */
  rolledBackTo: bigint | null;
}

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS transfers (
  chain_id     INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash   TEXT    NOT NULL,
  tx_hash      TEXT    NOT NULL,
  log_index    INTEGER NOT NULL,
  token        TEXT    NOT NULL,
  from_addr    TEXT    NOT NULL,
  to_addr      TEXT    NOT NULL,
  value        TEXT    NOT NULL, -- bigint as decimal text: SQLite integers are only 64-bit signed
  timestamp    INTEGER NOT NULL,
  PRIMARY KEY (chain_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS transfers_block ON transfers (chain_id, block_number);
CREATE TABLE IF NOT EXISTS blocks (
  chain_id     INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash   TEXT    NOT NULL,
  parent_hash  TEXT    NOT NULL,
  PRIMARY KEY (chain_id, block_number)
);
CREATE TABLE IF NOT EXISTS cursor (
  chain_id   INTEGER PRIMARY KEY,
  last_block INTEGER NOT NULL
);
`;

export function openDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  return db;
}

/**
 * One pass: roll back if the chain reorged under us, then index up to `head - confirmations`.
 *
 * Idempotence: `INSERT OR IGNORE` on the log's natural key, and the cursor moves in the SAME transaction
 * as the rows of its range. A crash can therefore never leave "rows written, cursor not advanced" (or the
 * opposite), and re-running any range changes nothing.
 */
export async function runIndexer(
  client: ChainClient,
  db: Db,
  opts: IndexerOptions,
): Promise<IndexerResult> {
  const { chainId, token } = opts;
  const confirmations = opts.confirmations ?? 12n;
  const maxRange = opts.maxRange ?? 2000n;
  const reorgDepth = opts.reorgDepth ?? 64n;

  const rolledBackTo = await rollbackOnReorg(client, db, chainId);

  const safeHead = (await client.getHead()) - confirmations;
  let cursor = readCursor(db, chainId) ?? opts.startBlock - 1n;

  while (cursor < safeHead) {
    const fromBlock = cursor + 1n;
    const toBlock = fromBlock + maxRange - 1n < safeHead ? fromBlock + maxRange - 1n : safeHead;
    const logs = await client.getLogs({ token, fromBlock, toBlock });

    // Fetch each needed block once. Near the head we read the range tip and the blocks carrying a log within
    // reorgDepth of it: their hashes feed the reorg check, older ones would be pruned right away by writeRange.
    // Otherwise a block is only read when a log lacks its timestamp (nodes returning `blockTimestamp` in the
    // log need no getBlock).
    const nearHead = toBlock + reorgDepth >= safeHead;
    const needed = new Set<bigint>();
    if (nearHead) needed.add(toBlock);
    for (const l of logs) {
      if (l.timestamp === undefined || (nearHead && l.blockNumber + reorgDepth > toBlock)) needed.add(l.blockNumber);
    }
    const blocks = new Map<bigint, ChainBlock>();
    for (const n of needed) {
      const block = await client.getBlock(n);
      if (!block) throw new Error(`block ${n} not found`);
      blocks.set(n, block);
    }

    // A reorg between getLogs and getBlock would mix two versions of the chain: refuse, retry next run.
    for (const log of logs) {
      const block = blocks.get(log.blockNumber);
      if (block && block.hash !== log.blockHash) {
        throw new Error(`block ${log.blockNumber} changed while indexing, retry`);
      }
    }

    writeRange(db, chainId, token, toBlock, reorgDepth, logs, blocks);
    cursor = toBlock;
  }

  return { cursor: readCursor(db, chainId), rolledBackTo };
}

function readCursor(db: Db, chainId: number): bigint | null {
  const row = db.prepare("SELECT last_block FROM cursor WHERE chain_id = ?").get(chainId) as
    | { last_block: number }
    | undefined;
  return row ? BigInt(row.last_block) : null;
}

function writeRange(
  db: Db,
  chainId: number,
  token: Hex,
  toBlock: bigint,
  reorgDepth: bigint,
  logs: RawTransfer[],
  blocks: Map<bigint, ChainBlock>,
): void {
  const insertTransfer = db.prepare(
    `INSERT OR IGNORE INTO transfers
     (chain_id, block_number, block_hash, tx_hash, log_index, token, from_addr, to_addr, value, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const upsertBlock = db.prepare(
    "INSERT OR REPLACE INTO blocks (chain_id, block_number, block_hash, parent_hash) VALUES (?, ?, ?, ?)",
  );
  const setCursor = db.prepare(
    "INSERT INTO cursor (chain_id, last_block) VALUES (?, ?) ON CONFLICT(chain_id) DO UPDATE SET last_block = excluded.last_block",
  );
  const prune = db.prepare("DELETE FROM blocks WHERE chain_id = ? AND block_number <= ?");

  db.transaction(() => {
    for (const log of logs) {
      insertTransfer.run(
        chainId,
        Number(log.blockNumber),
        log.blockHash,
        log.txHash,
        log.logIndex,
        token.toLowerCase(),
        log.from.toLowerCase(),
        log.to.toLowerCase(),
        log.value.toString(),
        log.timestamp ?? blocks.get(log.blockNumber)!.timestamp,
      );
    }
    for (const b of blocks.values()) upsertBlock.run(chainId, Number(b.number), b.hash, b.parentHash);
    setCursor.run(chainId, Number(toBlock));
    prune.run(chainId, Number(toBlock - reorgDepth));
  })();
}

/**
 * Reorg = the chain replaced blocks we already indexed. We compare our stored hashes (newest first)
 * with the chain's: the first one that still matches is the fork point. Everything above it is
 * deleted in one transaction and the cursor goes back, so the normal loop re-indexes the new branch.
 */
async function rollbackOnReorg(client: ChainClient, db: Db, chainId: number): Promise<bigint | null> {
  const stored = db
    .prepare("SELECT block_number, block_hash FROM blocks WHERE chain_id = ? ORDER BY block_number DESC")
    .all(chainId) as { block_number: number; block_hash: string }[];

  for (const [i, row] of stored.entries()) {
    const onChain = await client.getBlock(BigInt(row.block_number));
    if (onChain?.hash !== row.block_hash) continue;
    if (i === 0) return null; // newest stored block still canonical: no reorg

    const fork = row.block_number;
    db.transaction(() => {
      db.prepare("DELETE FROM transfers WHERE chain_id = ? AND block_number > ?").run(chainId, fork);
      db.prepare("DELETE FROM blocks WHERE chain_id = ? AND block_number > ?").run(chainId, fork);
      db.prepare("UPDATE cursor SET last_block = ? WHERE chain_id = ?").run(fork, chainId);
    })();
    return BigInt(fork);
  }

  if (stored.length > 0) {
    throw new Error("reorg deeper than the stored block window: refusing to continue, re-index from scratch");
  }
  return null;
}

interface TransferRow {
  chain_id: number;
  block_number: number;
  block_hash: string;
  tx_hash: string;
  log_index: number;
  token: string;
  from_addr: string;
  to_addr: string;
  value: string;
  timestamp: number;
}

/** Read back the indexed transfers (used by `distribute`). Ordered by position in the chain. */
export function loadTransfers(db: Db, chainId: number, token: Hex): TransferLog[] {
  const rows = db
    .prepare(
      `SELECT * FROM transfers WHERE chain_id = ? AND token = ?
       ORDER BY block_number, log_index`,
    )
    .all(chainId, token.toLowerCase()) as TransferRow[];
  return rows.map((r) => ({
    chainId: r.chain_id,
    blockNumber: BigInt(r.block_number),
    blockHash: r.block_hash as Hex,
    txHash: r.tx_hash as Hex,
    logIndex: r.log_index,
    token: r.token as Hex,
    from: r.from_addr as Hex,
    to: r.to_addr as Hex,
    value: BigInt(r.value),
    timestamp: r.timestamp,
  }));
}
