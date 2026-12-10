import { describe, expect, it } from "vitest";
import { parseCampaign } from "../src/campaign-file.js";
import { loadConfig } from "../src/config.js";
import { buildDistribution, verifyUser } from "../src/distribution.js";
import { loadTransfers, openDb, runIndexer } from "../src/indexer/indexer.js";
import { FakeChain } from "./helpers/fake-chain.js";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const TOKEN = addr(0x70);
const ZERO = addr(0);
const [A, B] = [addr(0xa), addr(0xb)];

const campaignJson = {
  id: "demo",
  chainId: 1,
  token: TOKEN,
  budget: "1000000",
  start: 1_000,
  end: 1_300,
  type: "erc20-holder",
};

describe("campaign file", () => {
  it("converts strings to bigint and lowercases the token", () => {
    const c = parseCampaign({ ...campaignJson, token: TOKEN.toUpperCase().replace("0X", "0x") });
    expect(c.budget).toBe(1_000_000n);
    expect(c.token).toBe(TOKEN);
  });

  it("rejects a bad budget and an inverted window", () => {
    expect(() => parseCampaign({ ...campaignJson, budget: "1.5" })).toThrow(/budget/);
    expect(() => parseCampaign({ ...campaignJson, end: 10 })).toThrow(/end/);
  });
});

describe("config", () => {
  it("parses env vars and applies defaults", () => {
    const c = loadConfig({ RPC_URL: "http://localhost:8545", CHAIN_ID: "8453", TOKEN: TOKEN, START_BLOCK: "100" });
    expect(c).toMatchObject({ CHAIN_ID: 8453, START_BLOCK: 100n, CONFIRMATIONS: 12n, DB_PATH: "mini-merkl.db" });
  });

  it("accepts a separate block endpoint and a custom range", () => {
    const c = loadConfig({
      RPC_URL: "http://localhost:8545",
      BLOCK_RPC_URL: "http://localhost:9545",
      MAX_RANGE: "10000",
      CHAIN_ID: "8453",
      TOKEN: TOKEN,
      START_BLOCK: "0",
    });
    expect(c.BLOCK_RPC_URL).toBe("http://localhost:9545");
    expect(c.MAX_RANGE).toBe(10000n);
    const d = loadConfig({ RPC_URL: "http://localhost:8545", CHAIN_ID: "1", TOKEN: TOKEN, START_BLOCK: "0" });
    expect(d.BLOCK_RPC_URL).toBeUndefined();
    expect(d.MAX_RANGE).toBe(2000n);
  });

  it("rejects a zero range", () => {
    expect(() =>
      loadConfig({ RPC_URL: "http://localhost:8545", CHAIN_ID: "1", TOKEN: TOKEN, START_BLOCK: "0", MAX_RANGE: "0" }),
    ).toThrow(/Invalid configuration/);
  });

  it("fails with a readable message when something is missing", () => {
    expect(() => loadConfig({})).toThrow(/Invalid configuration/);
  });
});

describe("index -> distribute -> verify (fake chain)", () => {
  async function run() {
    const chain = new FakeChain(40); // block n has timestamp 1000 + 10n
    chain.addTransfer(0, ZERO, A, 100n); // mint to A at t=1000
    chain.addTransfer(15, A, B, 50n); // A -> B at t=1150: halfway through the window
    const db = openDb(":memory:");
    await runIndexer(chain, db, { chainId: 1, token: TOKEN, startBlock: 0n, confirmations: 0n });
    const transfers = loadTransfers(db, 1, TOKEN);
    return buildDistribution(parseCampaign(campaignJson), transfers);
  }

  it("splits the budget by time-weighted balance and every proof verifies", async () => {
    const dist = await run();
    // A holds 100 for 150s then 50 for 150s = 22500; B holds 50 for 150s = 7500 -> 75% / 25%.
    expect(dist.rewards.map((r) => [r.user, r.amount])).toEqual([
      [A, "750000"],
      [B, "250000"],
    ]);
    for (const r of dist.rewards) expect(verifyUser(dist, r.user).status).toBe("valid");
  });

  it("survives a JSON round trip (what out/rewards.json contains)", async () => {
    const dist = JSON.parse(JSON.stringify(await run()));
    expect(verifyUser(dist, A.toUpperCase().replace("0X", "0x"))).toEqual({ status: "valid", amount: "750000" });
  });

  it("detects a tampered amount and an unknown user", async () => {
    const dist = await run();
    dist.rewards[0]!.amount = "999999";
    expect(verifyUser(dist, A).status).toBe("invalid");
    expect(verifyUser(dist, addr(0xdead)).status).toBe("not-found");
  });
});
