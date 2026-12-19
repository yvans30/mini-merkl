import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Distribution } from "../src/distribution.js";
import { writeDistribution } from "../src/distribution-file.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;
const dist = (n: number): Distribution => ({
  campaign: { id: "c", chainId: 1, token: addr(1), budget: "1000", start: 1, end: 2, type: "erc20-holder", params: { minBalance: "5" } },
  root: hash(99),
  rewards: Array.from({ length: n }, (_, i) => ({ user: addr(i + 1), amount: String(i + 1), proof: i % 3 === 0 ? [] : [hash(i), hash(i + 1)] })),
});

describe("writeDistribution", () => {
  // Same bytes as JSON.stringify(.., null, 2): the format other tools (verify, README) rely on does not change.
  it.each([0, 1, 2, 5, 7])("writes exactly what JSON.stringify would, with %i rewards", (n) => {
    const dir = mkdtempSync(join(tmpdir(), "mini-merkl-"));
    dirs.push(dir);
    const path = join(dir, "r.json");
    writeDistribution(path, dist(n), 2); // tiny batches: several flushes, last one partial
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(dist(n), null, 2));
  });
});
