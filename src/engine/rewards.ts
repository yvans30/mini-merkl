import type { Campaign, PositionDelta, Reward } from "../types.js";

/**
 * Time-weighted pro-rata distribution.
 *   weight(user)  = sum over [start,end] of balance_user(t) dt
 *   reward(user)  = floor(budget * weight(user) / sum(weights))
 * Invariant to test with fast-check: sum(rewards) <= budget, rounding always DOWN, bigint only.
 * TODO(2): sort deltas by timestamp, replay balances, integrate over [start,end], clamp to the window.
 */
export function computeRewards(_campaign: Campaign, _deltas: PositionDelta[]): Reward[] {
  throw new Error("TODO");
}
