import { existsSync } from "node:fs";
import { z } from "zod";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 0x address");

const envSchema = z.object({
  RPC_URL: z.url(),
  // Optional second endpoint used only to read blocks (timestamps). Free "logs" endpoints often prune old
  // blocks, so reading history may need a different node than reading logs. Defaults to RPC_URL.
  BLOCK_RPC_URL: z.url().optional(),
  // Blocks per getLogs call. Providers cap this (50, 100, 2000, 10000...), so it must be configurable.
  MAX_RANGE: z.coerce.bigint().positive().default(2000n),
  CHAIN_ID: z.coerce.number().int().positive(),
  TOKEN: address.transform((a) => a.toLowerCase() as `0x${string}`),
  START_BLOCK: z.coerce.bigint().nonnegative(),
  DB_PATH: z.string().default("mini-merkl.db"),
  CONFIRMATIONS: z.coerce.bigint().nonnegative().default(12n),
});

export type Config = z.infer<typeof envSchema>;

/** Read config from the environment (and `.env` if present). Fails fast with a readable message. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env && existsSync(".env")) process.loadEnvFile(".env");
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
