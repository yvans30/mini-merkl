import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildTree, leafHash, verifyProof } from "../src/merkle/tree.js";
import type { Reward } from "../src/types.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

const rewardsOf = (n: number): Reward[] =>
  Array.from({ length: n }, (_, i) => ({ user: addr(i + 1), amount: BigInt(i + 1) * 1000n }));

describe("merkle", () => {
  it("every generated proof verifies against the root", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (n) => {
        const rewards = rewardsOf(n);
        const { root, proofs } = buildTree(rewards);
        for (const r of rewards) expect(verifyProof(root, r.user, r.amount, proofs[r.user]!)).toBe(true);
      }),
    );
  });

  it("a tampered amount fails verification", () => {
    const { root, proofs } = buildTree(rewardsOf(5));
    expect(verifyProof(root, addr(2), 2001n, proofs[addr(2)]!)).toBe(false);
  });

  it("a tampered user fails verification", () => {
    const { root, proofs } = buildTree(rewardsOf(5));
    expect(verifyProof(root, addr(99), 2000n, proofs[addr(2)]!)).toBe(false);
  });

  it("a tampered proof fails verification", () => {
    const { root, proofs } = buildTree(rewardsOf(5));
    const bad = [...proofs[addr(2)]!];
    bad[0] = leafHash(addr(7), 7n);
    expect(verifyProof(root, addr(2), 2000n, bad)).toBe(false);
  });

  it("a proof from another user fails verification", () => {
    const { root, proofs } = buildTree(rewardsOf(5));
    expect(verifyProof(root, addr(2), 2000n, proofs[addr(3)]!)).toBe(false);
  });

  it("single leaf: root equals the leaf and the proof is empty", () => {
    const { root, proofs } = buildTree(rewardsOf(1));
    expect(root).toBe(leafHash(addr(1), 1000n));
    expect(proofs[addr(1)]).toEqual([]);
    expect(verifyProof(root, addr(1), 1000n, [])).toBe(true);
  });

  it("works for two and odd sizes", () => {
    for (const n of [2, 3, 5, 7, 9]) {
      const rewards = rewardsOf(n);
      const { root, proofs } = buildTree(rewards);
      for (const r of rewards) expect(verifyProof(root, r.user, r.amount, proofs[r.user]!)).toBe(true);
    }
  });

  it("same input gives the same root, whatever the input order", () => {
    const rewards = rewardsOf(6);
    const a = buildTree(rewards);
    const b = buildTree([...rewards].reverse());
    expect(b.root).toBe(a.root);
    expect(b.proofs).toEqual(a.proofs);
  });

  it("normalizes address case", () => {
    const upper = "0x00000000000000000000000000000000000000AA" as `0x${string}`;
    const { root, proofs } = buildTree([{ user: upper, amount: 5n }, ...rewardsOf(2)]);
    expect(verifyProof(root, upper, 5n, proofs[upper.toLowerCase()]!)).toBe(true);
  });

  it("empty distribution has a root that nothing verifies against", () => {
    const { root, proofs } = buildTree([]);
    expect(proofs).toEqual({});
    expect(verifyProof(root, addr(1), 1n, [])).toBe(false);
  });

  it("rejects duplicate users", () => {
    expect(() =>
      buildTree([
        { user: addr(1), amount: 1n },
        { user: addr(1), amount: 2n },
      ]),
    ).toThrow(/duplicate/);
  });
});
