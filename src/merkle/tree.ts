import { concat, encodeAbiParameters, keccak256 } from "viem";
import type { Reward } from "../types.js";

type Hex = `0x${string}`;

export interface MerkleResult {
  root: Hex;
  proofs: Record<string, Hex[]>; // user -> proof
}

// Root of an empty distribution. No leaf can hash to it, so no proof ever verifies against it.
const EMPTY_ROOT: Hex = `0x${"00".repeat(32)}`;

/**
 * Leaf = keccak256(abi.encode(user, amount)), a SINGLE hash. OpenZeppelin's standard-merkle-tree hashes
 * twice to rule out second-preimage attacks (a 64-byte internal node passed off as a leaf). Here a leaf
 * and an internal node are both 64-byte preimages, so we rely on addresses having 12 leading zero bytes
 * in their ABI word, which a keccak output will not have in practice. Known limitation, see ADR-003.
 */
export function leafHash(user: Hex, amount: bigint): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [user.toLowerCase() as Hex, amount]),
  );
}

/**
 * Internal node = hash of the SORTED pair (min, max). Sorting makes the hash order-independent, so a proof
 * is just a list of siblings with no left/right flags (same as OpenZeppelin MerkleProof). Hashes are
 * lowercase fixed-width hex, so string comparison is the same as numeric comparison.
 */
function hashPair(a: Hex, b: Hex): Hex {
  return a < b ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

/**
 * Deterministic: leaves are ordered by address. An odd node at the end of a level is promoted unchanged
 * to the next level (not duplicated), so it has no sibling and adds nothing to its proof at that level.
 */
export function buildTree(rewards: Reward[]): MerkleResult {
  if (rewards.length === 0) return { root: EMPTY_ROOT, proofs: {} };

  const sorted = rewards
    .map((r) => ({ user: r.user.toLowerCase() as Hex, amount: r.amount }))
    .sort((a, b) => (a.user < b.user ? -1 : a.user > b.user ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.user === sorted[i - 1]!.user) throw new Error(`duplicate user ${sorted[i]!.user}`);
  }

  const levels: Hex[][] = [sorted.map((r) => leafHash(r.user, r.amount))];
  while (levels[levels.length - 1]!.length > 1) {
    const prev = levels[levels.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(i + 1 < prev.length ? hashPair(prev[i]!, prev[i + 1]!) : prev[i]!);
    }
    levels.push(next);
  }

  const proofs: Record<string, Hex[]> = {};
  sorted.forEach((r, leafIndex) => {
    const proof: Hex[] = [];
    let index = leafIndex;
    for (let l = 0; l < levels.length - 1; l++) {
      const sibling = levels[l]![index ^ 1]; // undefined when the node was promoted
      if (sibling) proof.push(sibling);
      index >>= 1;
    }
    proofs[r.user] = proof;
  });

  return { root: levels[levels.length - 1]![0]!, proofs };
}

export function verifyProof(root: Hex, user: Hex, amount: bigint, proof: Hex[]): boolean {
  let node = leafHash(user, amount);
  for (const sibling of proof) node = hashPair(node, sibling);
  return node === root;
}
