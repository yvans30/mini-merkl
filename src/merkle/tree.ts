import type { Reward } from "../types.js";

export interface MerkleResult {
  root: `0x${string}`;
  proofs: Record<string, `0x${string}`[]>; // user -> proof
}

/**
 * Leaf = keccak256(abi.encode(user, amount)). Hash sorted pairs (like OpenZeppelin MerkleProof)
 * so the proof does not need left/right flags.
 * TODO(3): buildTree(rewards) and verify(root, user, amount, proof). Use viem keccak256/encodeAbiParameters.
 */
export function buildTree(_rewards: Reward[]): MerkleResult {
  throw new Error("TODO");
}

export function verifyProof(
  _root: `0x${string}`,
  _user: `0x${string}`,
  _amount: bigint,
  _proof: `0x${string}`[],
): boolean {
  throw new Error("TODO");
}
