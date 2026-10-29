import type { CampaignType } from "./campaign-type.js";

// TODO(1): Transfer(from,to,value) => [{from, -value}, {to, +value}]. Ignore the zero address (mint/burn side).
export const erc20Holder: CampaignType = {
  name: "erc20-holder",
  decode: () => {
    throw new Error("TODO");
  },
};
