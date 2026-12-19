import { closeSync, openSync, writeSync } from "node:fs";
import type { Distribution } from "./distribution.js";

const indent = (json: string, pad: string) => json.split("\n").join(`\n${pad}`);

/**
 * Same bytes as `JSON.stringify(dist, null, 2)`, written by batches of rewards.
 * One big string stops working around 0.5 GB (V8 limit): measured with 500,000 rewards, where
 * `JSON.stringify` threw "Invalid string length" and `distribute` produced nothing.
 */
export function writeDistribution(path: string, dist: Distribution, batch = 2000): void {
  const fd = openSync(path, "w");
  try {
    const put = (s: string) => writeSync(fd, s);
    put(`{\n  "campaign": ${indent(JSON.stringify(dist.campaign, null, 2), "  ")},\n  "root": ${JSON.stringify(dist.root)},\n  "rewards": `);
    if (dist.rewards.length === 0) {
      put("[]\n}");
      return;
    }
    put("[\n");
    for (let i = 0; i < dist.rewards.length; i += batch) {
      const items = dist.rewards.slice(i, i + batch).map((r) => `    ${indent(JSON.stringify(r, null, 2), "    ")}`);
      put(items.join(",\n") + (i + batch < dist.rewards.length ? ",\n" : "\n"));
    }
    put("  ]\n}");
  } finally {
    closeSync(fd);
  }
}
