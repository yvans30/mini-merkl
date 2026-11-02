import type { CampaignType } from "./campaign-type.js";
import { erc20Holder } from "./erc20-holder.js";
import { erc20MinBalance } from "./erc20-min-balance.js";

/** campaign.json `type` -> implementation. Adding a protocol means adding one line here. */
export const campaignTypes: Record<string, CampaignType> = {
  [erc20Holder.name]: erc20Holder,
  [erc20MinBalance.name]: erc20MinBalance,
};

export function getCampaignType(name: string): CampaignType {
  const type = campaignTypes[name];
  if (!type) throw new Error(`unknown campaign type "${name}" (known: ${Object.keys(campaignTypes).join(", ")})`);
  return type;
}
