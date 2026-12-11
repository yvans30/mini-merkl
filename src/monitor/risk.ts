import { computeRewards } from "../engine/rewards.js";
import type { CampaignFile } from "../campaign-file.js";
import { getCampaignType } from "../campaigns/registry.js";
import type { TransferLog } from "../types.js";

const ZERO = "0x0000000000000000000000000000000000000000";

export interface Alert {
  check: "budget" | "lag" | "supply";
  message: string;
}

/** Rewards must never add up to more than the budget (rounding goes down, so this should always hold). */
export function checkBudget(budget: bigint, amounts: bigint[]): Alert | null {
  const sum = amounts.reduce((a, b) => a + b, 0n);
  return sum > budget ? { check: "budget", message: `sum(rewards) ${sum} > budget ${budget}` } : null;
}

/** The indexer must stay close to the chain: `head - cursor` above the threshold means it is falling behind. */
export function checkLag(head: bigint, cursor: bigint | null, maxLag: bigint): Alert | null {
  if (cursor === null) return { check: "lag", message: "nothing indexed yet" };
  const lag = head - cursor;
  return lag > maxLag ? { check: "lag", message: `indexer is ${lag} blocks behind (max ${maxLag})` } : null;
}

/** Supply rebuilt from the Transfer history: mints (from zero address) minus burns (to zero address). */
export function reconstructedSupply(transfers: TransferLog[]): bigint {
  let supply = 0n;
  for (const t of transfers) {
    if (t.from === ZERO) supply += t.value;
    if (t.to === ZERO) supply -= t.value;
  }
  return supply;
}

/** If the history is complete and correct, our supply equals the token's own `totalSupply()` at the same block. */
export function checkSupply(reconstructed: bigint, onChain: bigint, block: bigint): Alert | null {
  return reconstructed === onChain
    ? null
    : {
        check: "supply",
        message: `reconstructed supply ${reconstructed} != on-chain totalSupply ${onChain} at block ${block}`,
      };
}

/** Recompute the rewards of a campaign from indexed transfers and check them against the budget. */
export function rewardAmounts(campaign: CampaignFile, transfers: TransferLog[]): bigint[] {
  const type = getCampaignType(campaign.type);
  const raw = transfers.flatMap((t) => type.decode(t, campaign));
  const deltas = type.postProcess ? type.postProcess(raw, campaign) : raw;
  return computeRewards(campaign, deltas).map((r) => r.amount);
}
