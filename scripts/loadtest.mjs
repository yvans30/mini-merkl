// Load test of the Go fetcher against the dense fake node. No network, no RPC quota.
//
//   node scripts/loadtest.mjs                                   # defaults below
//   node scripts/loadtest.mjs --workers 1,4,16 --blocks 50000 --logs-per-block 5 --range 1000 --delay 50
//   node scripts/loadtest.mjs --rate-limit 0.05 --no-log-timestamps   # 5% of answers are HTTP 429; blocks read via getBlock
//
// For each worker count it starts a fresh fake node and an empty database, runs the fetcher to the head, then prints:
//   - speed (chunks/s, logs/s) and how many requests the node saw at the same time (proof that workers run in parallel)
//   - whether the database holds exactly the expected rows (no loss, no duplicate)
// The fake node is one Node process: if it saturates a CPU core it becomes the bottleneck, so read the speed-up as
// "what this machine and this code can do", not as a model of a real provider (which has quotas, see the README).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";

const { values: o } = parseArgs({
  options: {
    workers: { type: "string", default: "1,4,16" },
    blocks: { type: "string", default: "20000" }, // head of the fake chain
    "logs-per-block": { type: "string", default: "5" },
    users: { type: "string", default: "1000" },
    range: { type: "string", default: "1000" }, // blocks per getLogs
    delay: { type: "string", default: "50" }, // simulated latency of every answer, ms
    "rate-limit": { type: "string", default: "0" },
    "no-log-timestamps": { type: "boolean", default: false },
    port: { type: "string", default: "8611" },
    keep: { type: "boolean", default: false }, // keep the databases and reports (path printed)
  },
});

const root = resolve(import.meta.dirname, "..");
const head = Number(o.blocks);
const perBlock = Number(o["logs-per-block"]);
const users = Number(o.users);
const port = Number(o.port);
const url = `http://127.0.0.1:${port}`;
const TOKEN = "0x7070707070707070707070707070707070707070";
// Block 0 = one mint per holder, every other block = perBlock transfers. confirmations = 0 so the fetcher reaches the head.
const expectedLogs = users + head * perBlock;

const build = spawnSync("go", ["build", "-o", join(root, "bin/go-fetcher"), "."], { cwd: join(root, "go-fetcher"), stdio: "inherit" });
if (build.status !== 0) throw new Error("go build failed");

const work = mkdtempSync(join(tmpdir(), "mini-merkl-load-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startNode() {
  const env = {
    ...process.env,
    PORT: String(port),
    HEAD: String(head),
    LOGS_PER_BLOCK: String(perBlock),
    USERS: String(users),
    LOG_TIMESTAMPS: o["no-log-timestamps"] ? "0" : "1",
    DELAY_MS: o.delay,
    RATE_LIMIT: o["rate-limit"],
  };
  const node = spawn("node", [join(root, "scripts/fake-node.mjs")], { env, stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    if (await fetch(`${url}/stats`).then((r) => r.ok, () => false)) return node;
  }
  node.kill();
  throw new Error("fake node did not start");
}

async function runOnce(workers) {
  const node = await startNode();
  try {
    const db = join(work, `w${workers}.db`);
    const report = join(work, `w${workers}.json`);
    const env = {
      PATH: process.env.PATH,
      RPC_URL: url,
      BLOCK_RPC_URL: url, // never a real node
      CHAIN_ID: "1",
      START_BLOCK: "0",
      CONFIRMATIONS: "0",
      TOKEN,
      DB_PATH: db,
    };
    const t0 = performance.now();
    // cwd = work dir: the fetcher must not pick up the repository's .env
    const res = spawnSync(
      join(root, "bin/go-fetcher"),
      ["-workers", String(workers), "-range", o.range, "-retries", "15", "-metrics", report],
      { cwd: work, env, encoding: "utf8" },
    );
    const seconds = (performance.now() - t0) / 1000;
    const stats = await fetch(`${url}/stats`).then((r) => r.json());
    const rep = JSON.parse(readFileSync(report, "utf8"));
    // The report has a blocksRpc section only when blocks come from another endpoint than logs.
    const sum = (field) => (rep.logsRpc?.[field] ?? 0) + (rep.blocksRpc?.[field] ?? 0);
    const d = new Database(db, { readonly: true });
    const rows = d.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT tx_hash || ':' || log_index) AS u FROM transfers").get();
    d.close();
    return {
      workers,
      ok: res.status === 0,
      seconds,
      chunks: rep.chunks,
      rows: rows.n,
      unique: rows.u,
      retries: sum("retries"),
      http429: sum("http429"),
      waitPct: (100 * (sum("rateLimitWaitMs") + sum("backoffWaitMs"))) / 1000 / seconds,
      nodeRequests: stats.requests,
      nodeMaxInFlight: stats.inFlightMax,
      getBlocks: stats.byMethod.eth_getBlockByNumber ?? 0,
      stderr: res.stderr?.trim().split("\n").slice(-2).join(" | "),
    };
  } finally {
    node.kill();
    await sleep(200);
  }
}

console.log(
  `fake chain: ${head.toLocaleString("en")} blocks x ${perBlock} logs (+ ${users} mints) = ${expectedLogs.toLocaleString("en")} logs, ` +
    `range ${o.range}, latency ${o.delay} ms, ${o["rate-limit"]} of answers refused with 429, ` +
    `blockTimestamp in logs: ${!o["no-log-timestamps"]}\n`,
);
const results = [];
for (const w of o.workers.split(",").map(Number)) results.push(await runOnce(w));

const base = results[0];
const rows = [["workers", "seconds", "chunks/s", "logs/s", "speed-up", "node max in flight", "node requests", "getBlock calls", "retries", "429", "waiting", "db rows", "check"]];
for (const r of results) {
  const complete = r.rows === expectedLogs && r.unique === r.rows;
  rows.push([
    r.workers, r.seconds.toFixed(1), (r.chunks / r.seconds).toFixed(1), Math.round(r.rows / r.seconds).toLocaleString("en"),
    `x${(base.seconds / r.seconds).toFixed(1)}`, r.nodeMaxInFlight, r.nodeRequests, r.getBlocks, r.retries, r.http429,
    `${r.waitPct.toFixed(0)}%`, r.rows.toLocaleString("en"), r.ok && complete ? "ok" : `FAILED ${r.stderr ?? ""}`,
  ]);
}
const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => String(row[i]).length)));
for (const row of rows) console.log(row.map((c, i) => String(c).padStart(widths[i])).join("  "));

if (o.keep) console.log(`\nkept: ${work}`);
else rmSync(work, { recursive: true, force: true });
process.exit(results.every((r) => r.ok && r.rows === expectedLogs && r.unique === r.rows) ? 0 : 1);
