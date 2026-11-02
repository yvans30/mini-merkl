/** Raw ERC-20 Transfer as stored by the indexer. Amounts are bigint: never use number for token values. */
export interface TransferLog {
  chainId: number;
  blockNumber: bigint;
  blockHash: `0x${string}`;
  txHash: `0x${string}`;
  logIndex: number;
  token: `0x${string}`;
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  timestamp: number; // unix seconds of the block
}

/** What the engine understands: a change of position for a user. The engine knows nothing about protocols. */
export interface PositionDelta {
  user: `0x${string}`;
  delta: bigint; // + or -
  timestamp: number;
}

export interface Campaign {
  id: string;
  chainId: number;
  token: `0x${string}`;
  budget: bigint; // total reward, in smallest unit
  start: number; // unix seconds
  end: number;
  /** Type-specific settings from campaign.json (e.g. minBalance). Strings: JSON has no bigint. */
  params?: Record<string, string>;
}

/** One entry of the final distribution. */
export interface Reward {
  user: `0x${string}`;
  amount: bigint;
}
