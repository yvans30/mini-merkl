import { getCampaignType } from "./campaigns/registry.js";
import type { CampaignFile } from "./campaign-file.js";
import { computeRewards } from "./engine/rewards.js";
import { buildTree, verifyProof } from "./merkle/tree.js";
import type { TransferLog } from "./types.js";

type Hex = `0x${string}`;

/** Shape of out/rewards.json. Amounts are decimal strings: JSON has no bigint. */
export interface Distribution {
  campaign: { id: string; chainId: number; token: Hex; budget: string; start: number; end: number; type: string; params?: Record<string, string> };
  root: Hex;
  rewards: { user: Hex; amount: string; proof: Hex[] }[];
}

/** transfers -> deltas -> rewards -> Merkle tree. Pure: the CLI does the file and DB I/O. */
export function buildDistribution(campaign: CampaignFile, transfers: TransferLog[]): Distribution {
  const type = getCampaignType(campaign.type);
  const raw = transfers.flatMap((t) => type.decode(t, campaign));
  const deltas = type.postProcess ? type.postProcess(raw, campaign) : raw;
  const rewards = computeRewards(campaign, deltas);
  const { root, proofs } = buildTree(rewards);
  return {
    campaign: { ...campaign, budget: campaign.budget.toString() },
    root,
    rewards: rewards.map((r) => ({ user: r.user, amount: r.amount.toString(), proof: proofs[r.user]! })),
  };
}

export type VerifyOutcome = { status: "valid" | "invalid" | "not-found"; amount?: string };

/** Check a user's entry against the root, recomputing everything from (user, amount, proof). */
export function verifyUser(dist: Distribution, user: string): VerifyOutcome {
  const entry = dist.rewards.find((r) => r.user === user.toLowerCase());
  if (!entry) return { status: "not-found" };
  const ok = verifyProof(dist.root, entry.user, BigInt(entry.amount), entry.proof);
  return { status: ok ? "valid" : "invalid", amount: entry.amount };
}
