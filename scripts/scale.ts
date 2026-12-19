// How the reward pipeline grows with the data. Prints what it measured on this machine.
//   npm run scale                                   # three sizes
//   npm run scale -- --sizes 1000000:100000 --out /tmp/x.json     transfers:users, and also write the file
// Memory is the resident size of the whole process after each step (stages share one process: read it as an
// upper bound, the garbage collector may not have freed earlier stages yet).
import { statSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { erc20Holder } from "../src/campaigns/erc20-holder.js";
import type { CampaignFile } from "../src/campaign-file.js";
import { buildDistribution, verifyUser } from "../src/distribution.js";
import { writeDistribution } from "../src/distribution-file.js";
import { computeRewards } from "../src/engine/rewards.js";
import { buildTree } from "../src/merkle/tree.js";
import type { TransferLog } from "../src/types.js";

const { values } = parseArgs({
  options: { sizes: { type: "string", default: "100000:5000,1000000:100000,3000000:500000" }, out: { type: "string" } },
});
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const ZERO = addr(0);
const mb = () => Math.round(process.memoryUsage().rss / 1e6);
function step<T>(label: string, fn: () => T): T {
  const s = performance.now();
  const r = fn();
  console.log(`  ${label.padEnd(30)} ${(performance.now() - s).toFixed(0).padStart(8)} ms   rss ${mb()} MB`);
  return r;
}

for (const size of values.sizes!.split(",")) {
  const [transfers, users] = size.split(":").map(Number) as [number, number];
  console.log(`\n${transfers.toLocaleString("en")} transfers, ${users.toLocaleString("en")} users`);
  const mk = (i: number, from: `0x${string}`, to: `0x${string}`, value: bigint, timestamp: number): TransferLog => ({
    chainId: 1, blockNumber: BigInt(i), blockHash: "0x00", txHash: "0x00", logIndex: 0, token: addr(0x70), from, to, value, timestamp,
  });
  const logs: TransferLog[] = [];
  for (let i = 0; i < users; i++) logs.push(mk(i, ZERO, addr(1 + i), 1000n, 1000 + i));
  for (let i = users; i < transfers; i++) logs.push(mk(i, addr(1 + (i % users)), addr(1 + ((i * 7 + 1) % users)), 1n, 10_000 + i));
  const campaign = { id: "x", chainId: 1, token: addr(0x70), budget: 10n ** 24n, start: 1000, end: 10_000_000, type: "erc20-holder" } as CampaignFile;

  const deltas = step("decode", () => logs.flatMap((l) => erc20Holder.decode(l, campaign)));
  const rewards = step("computeRewards", () => computeRewards(campaign, deltas));
  step("buildTree (hashes + proofs)", () => buildTree(rewards));
  const dist = step("buildDistribution (all)", () => buildDistribution(campaign, logs));
  step("verifyUser (one lookup)", () => verifyUser(dist, dist.rewards[dist.rewards.length - 1]!.user));
  if (values.out) {
    step("writeDistribution", () => writeDistribution(values.out!, dist));
    console.log(`  file: ${(statSync(values.out).size / 1e6).toFixed(0)} MB`);
    rmSync(values.out);
  }
}
