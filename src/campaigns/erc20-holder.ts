import type { PositionDelta } from "../types.js";
import type { CampaignType } from "./campaign-type.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// A Transfer moves `value` from one holder to another. Mints (from = 0x0) and burns (to = 0x0)
// only have one real holder: the zero address is not a holder, so its side is skipped.
export const erc20Holder: CampaignType = {
  name: "erc20-holder",
  decode: (log) => {
    const from = log.from.toLowerCase() as `0x${string}`;
    const to = log.to.toLowerCase() as `0x${string}`;
    const deltas: PositionDelta[] = [];
    if (from !== ZERO_ADDRESS) {
      deltas.push({ user: from, delta: -log.value, timestamp: log.timestamp });
    }
    if (to !== ZERO_ADDRESS) {
      deltas.push({ user: to, delta: log.value, timestamp: log.timestamp });
    }
    return deltas;
  },
};
