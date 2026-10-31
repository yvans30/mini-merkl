import { describe, expect, it } from "vitest";
import { erc20Holder } from "../src/campaigns/erc20-holder.js";
import type { Campaign, TransferLog } from "../src/types.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";

const campaign: Campaign = {
  id: "c1",
  chainId: 8453,
  token: "0x0000000000000000000000000000000000000001",
  budget: 1000n,
  start: 0,
  end: 100,
};

const log = (from: string, to: string, value: bigint): TransferLog => ({
  chainId: 8453,
  blockNumber: 1n,
  blockHash: "0x01",
  txHash: "0x02",
  logIndex: 0,
  token: campaign.token,
  from: from as `0x${string}`,
  to: to as `0x${string}`,
  value,
  timestamp: 50,
});

describe("erc20Holder.decode", () => {
  it("debits the sender and credits the receiver", () => {
    expect(erc20Holder.decode(log(A, B, 10n), campaign)).toEqual([
      { user: A, delta: -10n, timestamp: 50 },
      { user: B, delta: 10n, timestamp: 50 },
    ]);
  });

  it("mint only credits the receiver", () => {
    expect(erc20Holder.decode(log(ZERO, B, 10n), campaign)).toEqual([
      { user: B, delta: 10n, timestamp: 50 },
    ]);
  });

  it("burn only debits the sender", () => {
    expect(erc20Holder.decode(log(A, ZERO, 10n), campaign)).toEqual([
      { user: A, delta: -10n, timestamp: 50 },
    ]);
  });

  it("self-transfer nets to zero", () => {
    const total = erc20Holder
      .decode(log(A, A, 10n), campaign)
      .reduce((sum, d) => sum + d.delta, 0n);
    expect(total).toBe(0n);
  });

  it("lowercases addresses", () => {
    const upper = "0x00000000000000000000000000000000000000AA";
    const [d] = erc20Holder.decode(log(upper, B, 1n), campaign);
    expect(d?.user).toBe(A);
  });
});
