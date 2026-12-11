// Basic benchmark. Prints what it measured on this machine, nothing else.
//   npm run bench                 synthetic data, no network
//   npm run bench -- --db x.db --campaign c.json   also times the reward pipeline on a real indexed database
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { readCampaignFile } from "../src/campaign-file.js";
import { buildDistribution } from "../src/distribution.js";
import { loadTransfers, openDb, runIndexer } from "../src/indexer/indexer.js";
import { FakeChain } from "../test/helpers/fake-chain.js";
import type { TransferLog } from "../src/types.js";

const { values } = parseArgs({ options: { db: { type: "string" }, campaign: { type: "string" }, runs: { type: "string", default: "5" } } });
const runs = Number(values.runs);

/** Median of `runs` timings in ms: one run is too noisy. */
async function time(fn: () => void | Promise<void>): Promise<number> {
  const t: number[] = [];
  for (let i = 0; i < runs; i++) {
    const s = performance.now();
    await fn();
    t.push(performance.now() - s);
  }
  return t.sort((a, b) => a - b)[Math.floor(t.length / 2)]!;
}
const rate = (n: number, ms: number) => Math.round(n / (ms / 1000)).toLocaleString("en");
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

console.log(`node ${process.version}, ${process.platform}/${process.arch}, median of ${runs} runs\n`);

// 1. Indexer write path: FakeChain answers instantly, so this measures decoding + SQLite writes only, not the network.
{
  const N = 20_000;
  const chain = new FakeChain(2_000);
  chain.logTimestamps = true;
  for (let i = 0; i < N; i++) chain.addTransfer(i % 1_900, addr(1 + (i % 500)), addr(1 + ((i * 7) % 500)), 1n + BigInt(i));
  const ms = await time(async () => {
    const db = openDb(":memory:");
    await runIndexer(chain, db, { chainId: 1, token: addr(0x70), startBlock: 0n, confirmations: 0n, maxRange: 500n });
    db.close();
  });
  console.log(`indexer write path (fake node, in-memory db): ${N.toLocaleString("en")} logs in ${ms.toFixed(0)} ms = ${rate(N, ms)} logs/s`);
}

// 2. Reward pipeline on synthetic transfers: decode -> computeRewards -> Merkle tree.
async function pipeline(label: string, transfers: TransferLog[], campaign: ReturnType<typeof readCampaignFile>) {
  let rewards = 0;
  const ms = await time(() => {
    rewards = buildDistribution(campaign, transfers).rewards.length;
  });
  console.log(`${label}: ${transfers.length.toLocaleString("en")} transfers -> ${rewards.toLocaleString("en")} rewards in ${ms.toFixed(0)} ms = ${rate(transfers.length, ms)} transfers/s, ${rate(rewards, ms)} rewards/s`);
}
{
  const users = 5_000;
  const synthetic: TransferLog[] = [];
  const ZERO = addr(0);
  for (let i = 0; i < users; i++) synthetic.push(mk(i, ZERO, addr(1 + i), 1_000n, 1_000 + i));
  for (let i = 0; i < 45_000; i++) synthetic.push(mk(users + i, addr(1 + (i % users)), addr(1 + ((i * 7 + 1) % users)), 1n, 10_000 + i));
  const campaign = { id: "bench", chainId: 1, token: addr(0x70), budget: 10n ** 24n, start: 1_000, end: 100_000, type: "erc20-holder" } as ReturnType<typeof readCampaignFile>;
  await pipeline("reward pipeline, synthetic", synthetic, campaign);
}
function mk(i: number, from: `0x${string}`, to: `0x${string}`, value: bigint, timestamp: number): TransferLog {
  return { chainId: 1, blockNumber: BigInt(i), blockHash: "0x00", txHash: `0x${i.toString(16).padStart(64, "0")}`, logIndex: 0, token: addr(0x70), from, to, value, timestamp };
}

// 3. Same pipeline on a real indexed database (optional).
if (values.db && values.campaign) {
  const campaign = readCampaignFile(values.campaign);
  const db = openDb(values.db);
  const transfers = loadTransfers(db, campaign.chainId, campaign.token);
  db.close();
  await pipeline("reward pipeline, real data", transfers, campaign);
}
