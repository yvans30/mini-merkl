import type { Campaign, PositionDelta, TransferLog } from "../types.js";

/**
 * Extension point of the core engine: one implementation per protocol / asset kind.
 * The engine only consumes PositionDelta[], so adding a protocol never touches the reward maths.
 */
export interface CampaignType {
  readonly name: string;
  decode(log: TransferLog, campaign: Campaign): PositionDelta[];
  /**
   * Optional second pass over ALL the deltas, for rules that need history (balance thresholds...) which a
   * per-log `decode` cannot see. Input order is not guaranteed; the result must not depend on it.
   */
  postProcess?(deltas: PositionDelta[], campaign: Campaign): PositionDelta[];
}
