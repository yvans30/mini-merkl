import type { ChainBlock, ChainClient, RawTransfer } from "../../src/indexer/indexer.js";

type Hex = `0x${string}`;

interface FakeBlock extends ChainBlock {
  logs: RawTransfer[];
}

const hex = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

/**
 * In-memory chain. Block hashes depend on a "branch" counter, so `reorg()` produces blocks with the
 * same numbers but different hashes, exactly like a real fork.
 */
export class FakeChain implements ChainClient {
  blocks: FakeBlock[] = [];
  getLogsCalls: { fromBlock: bigint; toBlock: bigint }[] = [];
  getBlockCalls: bigint[] = [];
  failGetLogsOnCall: number | null = null;
  /** Simulates a node that returns `blockTimestamp` inside each log. */
  logTimestamps = false;
  private branch = 1;
  private txCounter = 0;

  constructor(height: number) {
    this.extendTo(height);
  }

  /** Append empty blocks until the chain reaches `height`. */
  extendTo(height: number): void {
    while (this.blocks.length <= height) this.push();
  }

  /** Add a Transfer to an existing block. */
  addTransfer(blockNumber: number, from: Hex, to: Hex, value: bigint): void {
    const block = this.blocks[blockNumber]!;
    block.logs.push({
      blockNumber: BigInt(blockNumber),
      blockHash: block.hash,
      txHash: hex(0x7000000 + this.txCounter++),
      logIndex: block.logs.length,
      from,
      to,
      value,
    });
  }

  /** Replace every block above `forkBlock` by new ones (new hashes, no logs). Head height is kept. */
  reorg(forkBlock: number): void {
    const height = this.blocks.length - 1;
    this.blocks.length = forkBlock + 1;
    this.branch++;
    this.extendTo(height);
  }

  private push(): void {
    const number = this.blocks.length;
    this.blocks.push({
      number: BigInt(number),
      hash: hex(this.branch * 1_000_000 + number),
      parentHash: number === 0 ? hex(0) : this.blocks[number - 1]!.hash,
      timestamp: 1_000 + number * 10,
      logs: [],
    });
  }

  async getHead(): Promise<bigint> {
    return BigInt(this.blocks.length - 1);
  }

  async getBlock(number: bigint): Promise<ChainBlock | null> {
    this.getBlockCalls.push(number);
    const b = this.blocks[Number(number)];
    return b ? { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp } : null;
  }

  async getLogs(args: { fromBlock: bigint; toBlock: bigint }): Promise<RawTransfer[]> {
    this.getLogsCalls.push({ fromBlock: args.fromBlock, toBlock: args.toBlock });
    if (this.failGetLogsOnCall === this.getLogsCalls.length) throw new Error("rpc down");
    return this.blocks
      .slice(Number(args.fromBlock), Number(args.toBlock) + 1)
      .flatMap((b) =>
        b.logs.map((l) => ({ ...l, blockHash: b.hash, ...(this.logTimestamps && { timestamp: b.timestamp }) })),
      );
  }
}
