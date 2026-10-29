import type { Campaign, PositionDelta, TransferLog } from "../types.js";

/**
 * Extension point of the core engine: one implementation per protocol / asset kind.
 * The engine only consumes PositionDelta[], so adding a protocol never touches the reward maths.
 */
export interface CampaignType {
  readonly name: string;
  decode(log: TransferLog, campaign: Campaign): PositionDelta[];
}
