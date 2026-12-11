import { describe, expect, it } from "vitest";
import { checkBudget, checkLag, checkSupply, reconstructedSupply } from "../src/monitor/risk.js";
import type { TransferLog } from "../src/types.js";

const ZERO = "0x0000000000000000000000000000000000000000" as const;
const A = `0x${"0".repeat(39)}a` as const;
const t = (from: `0x${string}`, to: `0x${string}`, value: bigint): TransferLog => ({
  chainId: 1, blockNumber: 1n, blockHash: "0x00", txHash: "0x00", logIndex: 0, token: A, from, to, value, timestamp: 1,
});

describe("risk monitor", () => {
  it("budget: alerts only when the sum goes above the budget", () => {
    expect(checkBudget(100n, [60n, 40n])).toBeNull(); // equal is fine
    expect(checkBudget(100n, [60n, 41n])?.check).toBe("budget");
  });

  it("lag: alerts above the threshold, or when nothing is indexed", () => {
    expect(checkLag(1000n, 950n, 50n)).toBeNull();
    expect(checkLag(1000n, 949n, 50n)?.check).toBe("lag");
    expect(checkLag(1000n, null, 50n)?.check).toBe("lag");
  });

  it("supply: mints minus burns, compared with the on-chain value", () => {
    const supply = reconstructedSupply([t(ZERO, A, 100n), t(A, A, 5n), t(A, ZERO, 30n)]);
    expect(supply).toBe(70n);
    expect(checkSupply(supply, 70n, 9n)).toBeNull();
    expect(checkSupply(supply, 71n, 9n)?.check).toBe("supply");
  });
});
