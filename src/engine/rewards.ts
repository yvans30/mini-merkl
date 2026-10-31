import type { Campaign, PositionDelta, Reward } from "../types.js";

/**
 * Time-weighted pro-rata distribution.
 *   weight(user)  = sum over [start,end] of balance_user(t) dt
 *   reward(user)  = floor(budget * weight(user) / sum(weights))
 * Rounding is always DOWN (bigint division), so sum(rewards) <= budget.
 *
 * Conventions (see docs/decisions.md):
 * - A delta at time t takes effect from t: deltas with t <= start build the opening balance,
 *   deltas with t > end are ignored.
 * - Deltas of one user sharing the same timestamp are netted before the balance is checked, so the
 *   result does not depend on the input order (a block can contain "send" before "receive").
 * - A negative balance means the input history is incomplete or corrupt: we throw instead of clamping,
 *   because silently clamping would hide missing data and distribute money on a wrong base.
 */
export function computeRewards(campaign: Campaign, deltas: PositionDelta[]): Reward[] {
  const { start, end, budget } = campaign;
  if (end <= start) return [];

  // user -> (timestamp -> net delta)
  const byUser = new Map<string, Map<number, bigint>>();
  for (const d of deltas) {
    if (d.timestamp > end) continue;
    let perTime = byUser.get(d.user);
    if (!perTime) byUser.set(d.user, (perTime = new Map()));
    perTime.set(d.timestamp, (perTime.get(d.timestamp) ?? 0n) + d.delta);
  }

  const weights = new Map<string, bigint>();
  let totalWeight = 0n;

  for (const [user, perTime] of byUser) {
    const times = [...perTime.keys()].sort((a, b) => a - b);

    let balance = 0n;
    let i = 0;
    for (; i < times.length && times[i]! <= start; i++) balance += perTime.get(times[i]!)!;
    assertNotNegative(user, balance);

    // Piecewise-constant balance: add balance * duration for each segment.
    let weight = 0n;
    let cursor = start;
    for (; i < times.length; i++) {
      const t = times[i]!;
      weight += balance * BigInt(t - cursor);
      balance += perTime.get(t)!;
      assertNotNegative(user, balance);
      cursor = t;
    }
    weight += balance * BigInt(end - cursor);

    if (weight > 0n) {
      weights.set(user, weight);
      totalWeight += weight;
    }
  }

  if (totalWeight === 0n) return [];

  const rewards: Reward[] = [];
  for (const [user, weight] of weights) {
    const amount = (budget * weight) / totalWeight;
    if (amount > 0n) rewards.push({ user: user as `0x${string}`, amount });
  }
  return rewards.sort((a, b) => (a.user < b.user ? -1 : a.user > b.user ? 1 : 0));
}

function assertNotNegative(user: string, balance: bigint): void {
  if (balance < 0n) throw new Error(`negative balance for ${user}: history is incomplete`);
}
