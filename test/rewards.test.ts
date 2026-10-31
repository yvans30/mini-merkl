import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeRewards } from "../src/engine/rewards.js";
import type { Campaign, PositionDelta } from "../src/types.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const A = addr(0xa);
const B = addr(0xb);

const campaign: Campaign = {
  id: "c",
  chainId: 1,
  token: addr(1),
  budget: 1_000_000n,
  start: 100,
  end: 200,
};

const total = (rs: { amount: bigint }[]) => rs.reduce((s, r) => s + r.amount, 0n);

// A valid history: every sale is <= the seller's current balance, so no balance goes negative.
const historyArb = fc
  .array(
    fc.record({
      user: fc.integer({ min: 1, max: 4 }),
      sell: fc.boolean(),
      amount: fc.bigInt({ min: 1n, max: 10n ** 12n }),
      gap: fc.integer({ min: 0, max: 40 }),
    }),
    { maxLength: 30 },
  )
  .map((events) => {
    const balances = new Map<number, bigint>();
    const deltas: PositionDelta[] = [];
    let t = 60;
    for (const e of events) {
      t += e.gap;
      const bal = balances.get(e.user) ?? 0n;
      const delta = e.sell && bal > 0n ? -(e.amount % bal || bal) : e.amount;
      balances.set(e.user, bal + delta);
      deltas.push({ user: addr(e.user), delta, timestamp: t });
    }
    return deltas;
  });

describe("computeRewards", () => {
  it("sum of rewards never exceeds the budget (fast-check property)", () => {
    fc.assert(
      fc.property(historyArb, fc.bigInt({ min: 0n, max: 10n ** 24n }), (deltas, budget) => {
        expect(total(computeRewards({ ...campaign, budget }, deltas))).toBeLessThanOrEqual(budget);
      }),
    );
  });

  it("a user holding the whole period alone gets the whole budget", () => {
    const rs = computeRewards(campaign, [{ user: A, delta: 5n, timestamp: 10 }]);
    expect(rs).toEqual([{ user: A, amount: campaign.budget }]);
  });

  it("balance held for half the window earns half the weight", () => {
    // Same balance, but B only holds from the middle of the window: weights 100 vs 50.
    const rs = computeRewards({ ...campaign, budget: 300n }, [
      { user: A, delta: 10n, timestamp: 100 },
      { user: B, delta: 10n, timestamp: 150 },
    ]);
    expect(rs).toEqual([
      { user: A, amount: 200n },
      { user: B, amount: 100n },
    ]);
  });

  it("deltas outside [start,end] are clamped", () => {
    const rs = computeRewards(campaign, [
      { user: A, delta: 10n, timestamp: 0 }, // before: opening balance
      { user: B, delta: 10n, timestamp: 500 }, // after: ignored
    ]);
    expect(rs).toEqual([{ user: A, amount: campaign.budget }]);
  });

  it("order of input deltas is irrelevant (shuffle property)", () => {
    fc.assert(
      fc.property(historyArb, fc.infiniteStream(fc.nat()), (deltas, rnd) => {
        const it = rnd[Symbol.iterator]();
        const shuffled = deltas
          .map((d) => ({ d, k: it.next().value as number }))
          .sort((x, y) => x.k - y.k)
          .map((x) => x.d);
        expect(computeRewards(campaign, shuffled)).toEqual(computeRewards(campaign, deltas));
      }),
    );
  });

  it("scaling all balances by k leaves rewards unchanged", () => {
    fc.assert(
      fc.property(historyArb, fc.bigInt({ min: 1n, max: 10n ** 6n }), (deltas, k) => {
        const scaled = deltas.map((d) => ({ ...d, delta: d.delta * k }));
        expect(computeRewards(campaign, scaled)).toEqual(computeRewards(campaign, deltas));
      }),
    );
  });

  it("returns [] when nobody holds anything", () => {
    expect(computeRewards(campaign, [])).toEqual([]);
  });

  it("throws on a negative balance (incomplete history)", () => {
    expect(() => computeRewards(campaign, [{ user: A, delta: -1n, timestamp: 120 }])).toThrow(
      /negative balance/,
    );
  });

  it("nets same-timestamp deltas so send-before-receive does not throw", () => {
    const rs = computeRewards(campaign, [
      { user: A, delta: -5n, timestamp: 150 },
      { user: A, delta: 5n, timestamp: 150 },
      { user: A, delta: 1n, timestamp: 0 },
    ]);
    expect(rs).toEqual([{ user: A, amount: campaign.budget }]);
  });

  it("rounds down and excludes zero amounts, sorted by address", () => {
    const rs = computeRewards({ ...campaign, budget: 10n }, [
      { user: B, delta: 1n, timestamp: 0 },
      { user: A, delta: 1n, timestamp: 0 },
      { user: addr(0xc), delta: 1n, timestamp: 0 },
    ]);
    expect(rs.map((r) => r.user)).toEqual([A, B, addr(0xc)]);
    expect(rs.map((r) => r.amount)).toEqual([3n, 3n, 3n]);
  });
});

describe("merkle", () => {
  it.todo("every generated proof verifies against the root");
  it.todo("a tampered amount fails verification");
});

describe("indexer", () => {
  it.todo("re-running the same range does not duplicate logs");
  it.todo("a reorg rolls back and re-indexes the affected blocks");
});
