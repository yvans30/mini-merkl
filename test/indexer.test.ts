import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadTransfers, openDb, runIndexer, type Db } from "../src/indexer/indexer.js";
import { FakeChain } from "./helpers/fake-chain.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const TOKEN = addr(0x70);
const A = addr(0xa);
const B = addr(0xb);

const opts = { chainId: 1, token: TOKEN, startBlock: 0n, confirmations: 0n };
const dump = (db: Db) => ({
  transfers: db.prepare("SELECT * FROM transfers ORDER BY block_number, log_index").all(),
  blocks: db.prepare("SELECT * FROM blocks ORDER BY block_number").all(),
  cursor: db.prepare("SELECT * FROM cursor").all(),
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("indexer", () => {
  it("indexes transfers with block timestamps and decimal-string values", async () => {
    const chain = new FakeChain(20);
    chain.addTransfer(5, A, B, 10n ** 30n); // bigger than 2^64: must survive the round trip
    const db = openDb(":memory:");
    await runIndexer(chain, db, opts);
    const [t] = loadTransfers(db, 1, TOKEN);
    expect(t).toMatchObject({ from: A, to: B, value: 10n ** 30n, blockNumber: 5n, timestamp: 1050 });
  });

  it("re-running the same range does not duplicate logs", async () => {
    const chain = new FakeChain(30);
    chain.addTransfer(3, A, B, 1n);
    chain.addTransfer(3, B, A, 2n);
    chain.addTransfer(25, A, B, 3n);
    const db = openDb(":memory:");
    await runIndexer(chain, db, opts);
    const first = dump(db);

    await runIndexer(chain, db, opts);
    expect(dump(db)).toEqual(first);

    // Even forcing the cursor back and replaying the whole range changes nothing.
    db.prepare("UPDATE cursor SET last_block = -1").run();
    await runIndexer(chain, db, opts);
    expect(dump(db).transfers).toEqual(first.transfers);
  });

  it("stops at head - confirmations", async () => {
    const chain = new FakeChain(100);
    const db = openDb(":memory:");
    const res = await runIndexer(chain, db, { ...opts, confirmations: 12n });
    expect(res.cursor).toBe(88n);
  });

  it("walks the range in bounded chunks", async () => {
    const chain = new FakeChain(25);
    const db = openDb(":memory:");
    await runIndexer(chain, db, { ...opts, maxRange: 10n });
    expect(chain.getLogsCalls).toEqual([
      { fromBlock: 0n, toBlock: 9n },
      { fromBlock: 10n, toBlock: 19n },
      { fromBlock: 20n, toBlock: 25n },
    ]);
  });

  it("only reads the range tip when it is close to the head", async () => {
    const chain = new FakeChain(1000);
    chain.addTransfer(5, A, B, 1n);
    const db = openDb(":memory:");
    await runIndexer(chain, db, { ...opts, maxRange: 100n, reorgDepth: 20n });
    // 11 ranges (0-99, ..., 900-999, 1000-1000). Only the last two end within 20 blocks of the head, so only
    // their tips (999 and 1000) are read, plus block 5 which carries a log (needed for its timestamp).
    expect(chain.getBlockCalls.filter((n) => n !== 5n)).toEqual([999n, 1000n]);
    expect(chain.getBlockCalls).toContain(5n);
    expect(loadTransfers(db, 1, TOKEN)).toHaveLength(1);
    expect(dump(db).cursor).toEqual([{ chain_id: 1, last_block: 1000 }]);
  });

  it("a failure mid-way keeps finished chunks and resumes from the cursor", async () => {
    const chain = new FakeChain(25);
    chain.addTransfer(2, A, B, 1n);
    chain.addTransfer(15, A, B, 2n);
    chain.failGetLogsOnCall = 2;
    const db = openDb(":memory:");
    await expect(runIndexer(chain, db, { ...opts, maxRange: 10n })).rejects.toThrow("rpc down");
    expect(dump(db).cursor).toEqual([{ chain_id: 1, last_block: 9 }]);
    expect(loadTransfers(db, 1, TOKEN)).toHaveLength(1);

    chain.failGetLogsOnCall = null;
    chain.getLogsCalls = [];
    await runIndexer(chain, db, { ...opts, maxRange: 10n });
    expect(chain.getLogsCalls[0]!.fromBlock).toBe(10n);
    expect(loadTransfers(db, 1, TOKEN)).toHaveLength(2);
  });

  it("cursor survives restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mini-merkl-"));
    dirs.push(dir);
    const path = join(dir, "test.db");
    const chain = new FakeChain(20);
    chain.addTransfer(4, A, B, 1n);

    const db1 = openDb(path);
    await runIndexer(chain, db1, opts);
    db1.close();

    chain.extendTo(30);
    chain.addTransfer(25, B, A, 2n);
    chain.getLogsCalls = [];

    const db2 = openDb(path);
    const res = await runIndexer(chain, db2, opts);
    expect(chain.getLogsCalls).toEqual([{ fromBlock: 21n, toBlock: 30n }]);
    expect(res.cursor).toBe(30n);
    expect(loadTransfers(db2, 1, TOKEN)).toHaveLength(2);
    db2.close();
  });

  it("a reorg rolls back and re-indexes the affected blocks", async () => {
    const chain = new FakeChain(50);
    chain.addTransfer(10, A, B, 1n); // before the fork: must stay
    chain.addTransfer(45, A, B, 999n); // on the branch that is about to disappear
    const db = openDb(":memory:");
    await runIndexer(chain, db, opts);
    expect(loadTransfers(db, 1, TOKEN)).toHaveLength(2);

    chain.reorg(40);
    chain.addTransfer(47, B, A, 7n); // same height, different branch
    const res = await runIndexer(chain, db, opts);

    // We only store hashes of the range tips and of blocks carrying logs, so the newest stored block
    // still on the canonical chain is block 10 (a safe, slightly conservative fork point).
    expect(res.rolledBackTo).toBe(10n);
    const values = loadTransfers(db, 1, TOKEN).map((t) => t.value);
    expect(values).toEqual([1n, 7n]);
    expect(res.cursor).toBe(50n);
  });

  it("refuses a reorg deeper than the stored window", async () => {
    const chain = new FakeChain(200);
    const db = openDb(":memory:");
    await runIndexer(chain, db, { ...opts, reorgDepth: 5n, maxRange: 50n });
    chain.reorg(10);
    await expect(runIndexer(chain, db, { ...opts, reorgDepth: 5n })).rejects.toThrow(/deeper/);
  });

  it("refuses logs whose block changed while indexing", async () => {
    const chain = new FakeChain(20);
    chain.addTransfer(5, A, B, 1n);
    const realGetBlock = chain.getBlock.bind(chain);
    // The chain reorgs right after getLogs answered: the block we fetch afterwards has another hash.
    chain.getBlock = async (n) => {
      const b = await realGetBlock(n);
      return b && n === 5n ? { ...b, hash: `0x${"ab".repeat(32)}` } : b;
    };
    const db = openDb(":memory:");
    await expect(runIndexer(chain, db, opts)).rejects.toThrow(/changed while indexing/);
    expect(dump(db).transfers).toEqual([]);
    expect(dump(db).cursor).toEqual([]);
  });

  it("takes timestamps from the logs and skips getBlock on old ranges", async () => {
    const chain = new FakeChain(1000);
    chain.logTimestamps = true;
    chain.addTransfer(5, A, B, 1n);
    const db = openDb(":memory:");
    await runIndexer(chain, db, { ...opts, maxRange: 100n, reorgDepth: 20n });
    // Block 5 is far from the head and its log has a timestamp: only the two range tips near the head are read.
    expect(chain.getBlockCalls).toEqual([999n, 1000n]);
    expect(loadTransfers(db, 1, TOKEN)[0]).toMatchObject({ blockNumber: 5n, timestamp: 1050 });
  });

  it("still reads blocks near the head even when logs carry timestamps (reorg hashes)", async () => {
    const chain = new FakeChain(50);
    chain.logTimestamps = true;
    chain.addTransfer(45, A, B, 1n);
    const db = openDb(":memory:");
    await runIndexer(chain, db, { ...opts, reorgDepth: 20n });
    expect(chain.getBlockCalls).toContain(45n);
    expect(dump(db).blocks.map((b) => (b as { block_number: number }).block_number)).toContain(45);
  });

  it("near the head, reads only the blocks inside the reorg window", async () => {
    const chain = new FakeChain(1000);
    chain.logTimestamps = true;
    chain.addTransfer(5, A, B, 1n); // in the range that ends at the head, but far older than the window
    chain.addTransfer(995, A, B, 1n);
    const db = openDb(":memory:");
    await runIndexer(chain, db, { ...opts, maxRange: 2000n, reorgDepth: 20n });
    expect(new Set(chain.getBlockCalls)).toEqual(new Set([995n, 1000n])); // the tip, and the log inside the window
    expect(loadTransfers(db, 1, TOKEN)).toHaveLength(2);
  });
});
