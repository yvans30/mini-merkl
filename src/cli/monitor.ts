import { createPublicClient, http, parseAbi } from "viem";
import { parseArgs } from "node:util";
import { readCampaignFile } from "../campaign-file.js";
import { loadConfig } from "../config.js";
import { loadTransfers, openDb } from "../indexer/indexer.js";
import { checkBudget, checkLag, checkSupply, reconstructedSupply, rewardAmounts, type Alert } from "../monitor/risk.js";

const { values } = parseArgs({
  options: { campaign: { type: "string" }, "max-lag": { type: "string", default: "100" } },
});
if (!values.campaign) throw new Error("usage: npm run monitor -- --campaign campaign.json [--max-lag 100]");

const campaign = readCampaignFile(values.campaign);
const config = loadConfig();
const db = openDb(config.DB_PATH);
const transfers = loadTransfers(db, campaign.chainId, campaign.token);
const row = db.prepare("SELECT last_block FROM cursor WHERE chain_id = ?").get(campaign.chainId) as
  | { last_block: number }
  | undefined;
db.close();
const cursor = row ? BigInt(row.last_block) : null;

const client = createPublicClient({ transport: http(config.RPC_URL) });
// totalSupply at an old block needs a node that keeps history: BLOCK_RPC_URL when set (like block reads).
const archive = createPublicClient({ transport: http(config.BLOCK_RPC_URL ?? config.RPC_URL) });
const alerts: (Alert | null)[] = [];

alerts.push(checkBudget(campaign.budget, rewardAmounts(campaign, transfers)));
alerts.push(checkLag(await client.getBlockNumber(), cursor, BigInt(values["max-lag"]!)));
if (cursor !== null) {
  const onChain = await archive.readContract({
    address: campaign.token,
    abi: parseAbi(["function totalSupply() view returns (uint256)"]),
    functionName: "totalSupply",
    blockNumber: cursor, // same block as our cursor, or the comparison means nothing (needs an archive node)
  });
  alerts.push(checkSupply(reconstructedSupply(transfers), onChain, cursor));
}

const raised = alerts.filter((a): a is Alert => a !== null);
for (const a of raised) console.error(`ALERT [${a.check}] ${a.message}`);
if (raised.length === 0) console.log("ok: budget respected, indexer in sync, supply matches on-chain");
process.exit(raised.length === 0 ? 0 : 1);
