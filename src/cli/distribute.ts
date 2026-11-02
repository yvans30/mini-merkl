import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { readCampaignFile } from "../campaign-file.js";
import { loadConfig } from "../config.js";
import { buildDistribution } from "../distribution.js";
import { loadTransfers, openDb } from "../indexer/indexer.js";

const { values } = parseArgs({
  options: { campaign: { type: "string" }, out: { type: "string", default: "out/rewards.json" } },
});
if (!values.campaign) throw new Error("usage: npm run distribute -- --campaign campaign.json [--out out/rewards.json]");

const campaign = readCampaignFile(values.campaign);
const config = loadConfig();
const db = openDb(config.DB_PATH);
const transfers = loadTransfers(db, campaign.chainId, campaign.token);
db.close();

const dist = buildDistribution(campaign, transfers);
const out = values.out!;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(dist, null, 2));
console.log(`${transfers.length} transfers -> ${dist.rewards.length} rewards, root ${dist.root}`);
console.log(`written to ${out}`);
