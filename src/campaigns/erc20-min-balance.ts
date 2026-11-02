import type { Campaign, PositionDelta } from "../types.js";
import type { CampaignType } from "./campaign-type.js";
import { erc20Holder } from "./erc20-holder.js";

function minBalanceOf(campaign: Campaign): bigint {
  const raw = campaign.params?.minBalance;
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error('erc20-min-balance needs params.minBalance, a decimal string (e.g. "1000000000000000000")');
  }
  return BigInt(raw);
}

/**
 * Like erc20-holder, but a balance only counts while it is >= params.minBalance (below it, it counts as 0).
 * Raw movements are decoded exactly like erc20-holder; `postProcess` then rewrites each user's deltas into
 * "eligible balance" deltas. The engine still just sees PositionDelta[] and is unchanged.
 */
export const erc20MinBalance: CampaignType = {
  name: "erc20-min-balance",
  decode: erc20Holder.decode,

  postProcess(deltas, campaign) {
    const min = minBalanceOf(campaign);

    // user -> (timestamp -> net delta). Netting per timestamp makes the result independent of input order.
    const byUser = new Map<`0x${string}`, Map<number, bigint>>();
    for (const d of deltas) {
      let perTime = byUser.get(d.user);
      if (!perTime) byUser.set(d.user, (perTime = new Map()));
      perTime.set(d.timestamp, (perTime.get(d.timestamp) ?? 0n) + d.delta);
    }

    const out: PositionDelta[] = [];
    for (const [user, perTime] of byUser) {
      let balance = 0n;
      let eligible = 0n;
      for (const t of [...perTime.keys()].sort((a, b) => a - b)) {
        balance += perTime.get(t)!;
        if (balance < 0n) throw new Error(`negative balance for ${user}: history is incomplete`);
        const nowEligible = balance >= min ? balance : 0n;
        if (nowEligible !== eligible) {
          out.push({ user, delta: nowEligible - eligible, timestamp: t });
          eligible = nowEligible;
        }
      }
    }
    return out;
  },
};
