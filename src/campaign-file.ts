import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Campaign } from "./types.js";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((a) => a.toLowerCase() as `0x${string}`);

const campaignSchema = z
  .object({
    id: z.string().min(1),
    chainId: z.number().int().positive(),
    token: address,
    budget: z.string().regex(/^\d+$/, "budget must be a decimal string of the smallest unit").transform(BigInt),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    type: z.string().min(1),
    params: z.record(z.string(), z.string()).optional(),
  })
  .refine((c) => c.end > c.start, { message: "end must be after start", path: ["end"] });

export type CampaignFile = Campaign & { type: string };

export function parseCampaign(json: unknown): CampaignFile {
  const parsed = campaignSchema.safeParse(json);
  if (!parsed.success) throw new Error(`Invalid campaign:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function readCampaignFile(path: string): CampaignFile {
  return parseCampaign(JSON.parse(readFileSync(path, "utf8")));
}
