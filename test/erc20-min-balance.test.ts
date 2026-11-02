import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildDistribution } from "../src/distribution.js";
import { erc20MinBalance } from "../src/campaigns/erc20-min-balance.js";
import { getCampaignType } from "../src/campaigns/registry.js";
import { computeRewards } from "../src/engine/rewards.js";
import type { Campaign, PositionDelta, TransferLog } from "../src/types.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const [A, B] = [addr(0xa), addr(0xb)];

const campaign: Campaign = {
  id: "c",
  chainId: 1,
  token: addr(1),
  budget: 1_000n,
  start: 100,
  end: 200,
  params: { minBalance: "10" },
};
const post = (deltas: PositionDelta[], c: Campaign = campaign) => erc20MinBalance.postProcess!(deltas, c);

describe("erc20-min-balance", () => {
  it("is registered", () => {
    expect(getCampaignType("erc20-min-balance")).toBe(erc20MinBalance);
  });

  it("balance below the threshold counts as zero", () => {
    expect(post([{ user: A, delta: 9n, timestamp: 0 }])).toEqual([]);
  });

  it("the threshold itself counts (>=)", () => {
    expect(post([{ user: A, delta: 10n, timestamp: 0 }])).toEqual([{ user: A, delta: 10n, timestamp: 0 }]);
  });

  it("only the time spent at or above the threshold counts", () => {
    // 20 until t=150, then 5 (below), then 30 from t=180.
    const out = post([
      { user: A, delta: 20n, timestamp: 0 },
      { user: A, delta: -15n, timestamp: 150 },
      { user: A, delta: 25n, timestamp: 180 },
    ]);
    expect(out).toEqual([
      { user: A, delta: 20n, timestamp: 0 },
      { user: A, delta: -20n, timestamp: 150 },
      { user: A, delta: 30n, timestamp: 180 },
    ]);
  });

  it("changes the split compared to a plain holder campaign, without touching the engine", () => {
    const deltas: PositionDelta[] = [
      { user: A, delta: 100n, timestamp: 0 },
      { user: B, delta: 5n, timestamp: 0 }, // dust holder, below the threshold
    ];
    const plain = computeRewards(campaign, deltas);
    const filtered = computeRewards(campaign, post(deltas));
    expect(plain.map((r) => r.user)).toEqual([A, B]);
    expect(filtered).toEqual([{ user: A, amount: 1_000n }]);
  });

  it("with minBalance 0 it behaves like erc20-holder", () => {
    const history = fc.array(
      fc.record({ user: fc.integer({ min: 1, max: 3 }), amount: fc.bigInt({ min: 1n, max: 1000n }), t: fc.integer({ min: 0, max: 300 }) }),
      { maxLength: 15 },
    );
    fc.assert(
      fc.property(history, (events) => {
        const deltas = events.map((e) => ({ user: addr(e.user), delta: e.amount, timestamp: e.t }));
        const zero = { ...campaign, params: { minBalance: "0" } };
        expect(computeRewards(zero, post(deltas, zero))).toEqual(computeRewards(zero, deltas));
      }),
    );
  });

  it("does not depend on the input order", () => {
    const deltas: PositionDelta[] = [
      { user: A, delta: 20n, timestamp: 0 },
      { user: A, delta: -15n, timestamp: 150 },
      { user: A, delta: 25n, timestamp: 180 },
      { user: A, delta: -5n, timestamp: 180 },
    ];
    const sortKey = (d: PositionDelta) => d.timestamp;
    expect(post([...deltas].reverse()).sort((x, y) => sortKey(x) - sortKey(y))).toEqual(post(deltas));
  });

  it("requires a valid params.minBalance", () => {
    expect(() => post([], { ...campaign, params: undefined })).toThrow(/minBalance/);
    expect(() => post([], { ...campaign, params: { minBalance: "1.5" } })).toThrow(/minBalance/);
  });

  it("throws on a negative balance (incomplete history)", () => {
    expect(() => post([{ user: A, delta: -1n, timestamp: 5 }])).toThrow(/negative balance/);
  });

  it("works through buildDistribution from raw transfers", () => {
    const log = (from: `0x${string}`, to: `0x${string}`, value: bigint, timestamp: number): TransferLog => ({
      chainId: 1, blockNumber: 1n, blockHash: "0x01", txHash: "0x02", logIndex: 0,
      token: addr(1), from, to, value, timestamp,
    });
    const zero = addr(0);
    const dist = buildDistribution(
      { ...campaign, type: "erc20-min-balance" },
      [log(zero, A, 100n, 0), log(zero, B, 5n, 0)],
    );
    expect(dist.rewards.map((r) => [r.user, r.amount])).toEqual([[A, "1000"]]);
    expect(dist.campaign.params).toEqual({ minBalance: "10" });
  });
});
