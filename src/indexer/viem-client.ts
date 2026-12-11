import { createPublicClient, http, parseAbiItem } from "viem";
import type { ChainClient } from "./indexer.js";

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/**
 * Real-RPC implementation of ChainClient. Kept tiny: all the logic lives in the indexer.
 * `blockRpcUrl` lets blocks be read from another node than the logs (see BLOCK_RPC_URL in config.ts).
 */
export function viemChainClient(rpcUrl: string, blockRpcUrl: string = rpcUrl): ChainClient {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const blockClient = blockRpcUrl === rpcUrl ? client : createPublicClient({ transport: http(blockRpcUrl) });
  return {
    getHead: () => client.getBlockNumber(),

    async getBlock(number) {
      const b = await blockClient.getBlock({ blockNumber: number }).catch(() => null);
      return b ? { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: Number(b.timestamp) } : null;
    },

    async getLogs({ token, fromBlock, toBlock }) {
      const logs = await client.getLogs({ address: token, event: TRANSFER, fromBlock, toBlock });
      return logs.map((l) => {
        const { from, to, value } = l.args;
        // viem types decoded args as optional; for this event they are always set.
        if (from === undefined || to === undefined || value === undefined) {
          throw new Error(`undecodable Transfer log ${l.transactionHash}#${l.logIndex}`);
        }
        return {
          blockNumber: l.blockNumber,
          blockHash: l.blockHash,
          txHash: l.transactionHash,
          logIndex: l.logIndex,
          from,
          to,
          value,
          // Optional field (viem >= 2.3x): only some nodes return it. Absent -> the indexer calls getBlock.
          ...(l.blockTimestamp != null && { timestamp: Number(l.blockTimestamp) }),
        };
      });
    },
  };
}
