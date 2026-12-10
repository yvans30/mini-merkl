// Builds a scan report from a SQLite database (volumetrics) and, optionally, the JSON written by
// `go-fetcher -metrics` (performance). Also rebuilds reports/comparison.md from every report found.
//
//   node scripts/report.mjs <name> --db pumpbtc.db --decimals 8 --symbol pumpBTC \
//        [--metrics reports/<name>.metrics.json] [--chain 8453] [--token 0x...]
//
// Writes reports/<name>.report.json (all numbers), reports/<name>.md (readable) and reports/comparison.md.
import Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const REPORTS = "reports";
const ZERO = "0x0000000000000000000000000000000000000000";

const { positionals, values: opt } = parseArgs({
  allowPositionals: true,
  options: {
    db: { type: "string" },
    metrics: { type: "string" },
    decimals: { type: "string", default: "18" },
    symbol: { type: "string", default: "TOKEN" },
    chain: { type: "string" },
    token: { type: "string" },
  },
});
const name = positionals[0];
if (!name || (!opt.db && !opt.metrics)) {
  console.error("usage: node scripts/report.mjs <name> [--db <file.db>] [--metrics <file.json>] [--decimals 18] [--symbol X]");
  process.exit(1);
}
mkdirSync(REPORTS, { recursive: true });

// ---------- formatting helpers ----------
const decimals = Number(opt.decimals);
const fmtInt = (n) => Number(n).toLocaleString("en-US");
const fmtToken = (raw, digits = 6) => {
  const v = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").slice(0, digits);
  return `${whole.toLocaleString("en-US")}.${frac}`;
};
const fmtDuration = (s) => {
  if (s == null) return "n/a";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.round(s % 60);
  return h ? `${h}h${String(m).padStart(2, "0")}m${String(sec).padStart(2, "0")}s` : m ? `${m}m${String(sec).padStart(2, "0")}s` : `${sec}s`;
};
const iso = (ts) => (ts == null ? "n/a" : new Date(ts * 1000).toISOString().slice(0, 10));
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");

// ---------- volumetrics (from the database) ----------
// The database is optional: a partial run whose database no longer exists still has its performance numbers.
const BUCKET = 5_000_000n; // blocks per bucket of the activity histogram
let volumetrics = null;
let chainId = opt.chain ? Number(opt.chain) : null;
let token = opt.token?.toLowerCase() ?? "";
if (opt.db) {
const db = new Database(opt.db, { readonly: true });
chainId ??= db.prepare("SELECT chain_id FROM cursor LIMIT 1").pluck().get();
token ||= db.prepare("SELECT token FROM transfers LIMIT 1").pluck().get() ?? "";
const rows = db
  .prepare(
    `SELECT block_number AS bn, tx_hash, log_index, from_addr AS f, to_addr AS t, value AS v, timestamp AS ts
     FROM transfers WHERE chain_id = ? ORDER BY block_number, log_index`,
  )
  .all(chainId);
const cursor = db.prepare("SELECT last_block FROM cursor WHERE chain_id = ?").pluck().get(chainId) ?? null;
const blocksStored = db.prepare("SELECT COUNT(*) FROM blocks WHERE chain_id = ?").pluck().get(chainId);

const balances = new Map();
const add = (a, d) => balances.set(a, (balances.get(a) ?? 0n) + d);
let minted = 0n, burned = 0n, mints = 0, burns = 0, selfTransfers = 0, zeroValue = 0, volume = 0n, negative = 0;
const blocksWithLogs = new Set(), txs = new Set(), addresses = new Set();
const perMonth = new Map(), perBucket = new Map();
for (const r of rows) {
  const v = BigInt(r.v);
  blocksWithLogs.add(r.bn);
  txs.add(r.tx_hash);
  volume += v;
  if (v === 0n) zeroValue++;
  if (r.f === r.t) selfTransfers++;
  if (r.f === ZERO) { minted += v; mints++; } else { addresses.add(r.f); add(r.f, -v); }
  if (r.t === ZERO) { burned += v; burns++; } else { addresses.add(r.t); add(r.t, v); }
  const month = new Date(r.ts * 1000).toISOString().slice(0, 7);
  perMonth.set(month, (perMonth.get(month) ?? 0) + 1);
  const bucket = (BigInt(r.bn) / BUCKET) * BUCKET;
  perBucket.set(bucket, (perBucket.get(bucket) ?? 0) + 1);
}
for (const b of balances.values()) if (b < 0n) negative++;
const holders = [...balances.entries()].filter(([, b]) => b > 0n).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));
const supply = minted - burned;
const top = (n) => holders.slice(0, n).reduce((s, [, b]) => s + b, 0n);
const share = (n) => (supply > 0n ? Number((top(n) * 10000n) / supply) / 100 : null);
const dust = 10n ** BigInt(Math.max(decimals - 4, 0)); // < 0.0001 token
const dustTransfers = rows.filter((r) => BigInt(r.v) < dust).length;
const first = rows[0], last = rows.at(-1);
const dbBytes = statSync(opt.db).size;

volumetrics = {
  transfers: rows.length,
  distinctTransactions: txs.size,
  distinctBlocksWithLogs: blocksWithLogs.size,
  distinctAddresses: addresses.size,
  holdersWithBalance: holders.length,
  mints, burns,
  mintedRaw: minted.toString(), burnedRaw: burned.toString(), reconstructedSupplyRaw: supply.toString(),
  negativeBalances: negative,
  selfTransfers, zeroValueTransfers: zeroValue, dustTransfers,
  transferredVolumeRaw: volume.toString(),
  firstTransferBlock: first?.bn ?? null, firstTransferDate: first ? iso(first.ts) : null,
  lastTransferBlock: last?.bn ?? null, lastTransferDate: last ? iso(last.ts) : null,
  cursor, blocksStoredForReorgCheck: blocksStored,
  top1SharePct: share(1), top5SharePct: share(5), top10SharePct: share(10),
  topHolders: holders.slice(0, 5).map(([a, b]) => ({ address: a, balanceRaw: b.toString() })),
  transfersPerMonth: Object.fromEntries([...perMonth.entries()].sort()),
  transfersPerBlockBucket: Object.fromEntries([...perBucket.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => [k.toString(), v])),
  dbSizeBytes: dbBytes,
};
}

// ---------- performance (from the fetcher's metrics file) ----------
let perf = null, run = null;
if (opt.metrics && existsSync(opt.metrics)) {
  run = JSON.parse(readFileSync(opt.metrics, "utf8"));
  chainId ??= run.chainId;
  token ||= run.token;
  const d = run.durationSeconds;
  const rpcs = [run.logsRpc, run.blocksRpc].filter(Boolean);
  const sum = (k) => rpcs.reduce((s, r) => s + (r[k] ?? 0), 0);
  const calls = (m) => rpcs.reduce((s, r) => s + (r.calls?.[m] ?? 0), 0);
  const blocksScanned = run.chunks > 0 ? run.lastBlock - run.fromBlock + 1 : 0; // what was done, not what was planned
  perf = {
    completed: run.completed,
    durationSeconds: d,
    blocksScanned,
    blocksPerSecond: blocksScanned / d,
    chunks: run.chunks, chunksPlanned: run.chunksPlanned, transfersInRun: run.transfers,
    chunksPerMinute: (run.chunks / d) * 60,
    transfersPerSecond: run.transfers / d,
    rpcCalls: sum("attempts") - sum("retries"),
    rpcAttempts: sum("attempts"),
    getLogsCalls: calls("eth_getLogs"),
    getBlockCalls: calls("eth_getBlockByNumber") + calls("eth_getBlockByNumber[batch]"),
    batchedBlocks: sum("batchedBlocks"),
    blockNumberCalls: calls("eth_blockNumber"),
    attemptsPerMinute: (sum("attempts") / d) * 60,
    retries: sum("retries"),
    retryRatePct: sum("attempts") ? (100 * sum("retries")) / sum("attempts") : 0,
    http429: sum("http429"), http5xx: sum("http5xx"),
    rpcRangeErrors: sum("rpcRangeErrors"), rpcOtherErrors: sum("rpcOtherErrors"),
    timeouts: sum("timeouts"), networkErrors: sum("networkErrors"),
    rateLimitWaitSeconds: sum("rateLimitWaitMs") / 1000,
    backoffWaitSeconds: sum("backoffWaitMs") / 1000,
    waitSharePct: (100 * (sum("rateLimitWaitMs") + sum("backoffWaitMs"))) / 1000 / d,
    avgLatencyMs: sum("attempts") ? sum("latencyTotalMs") / sum("attempts") : null,
    maxLatencyMs: Math.max(...rpcs.map((r) => r.latencyMaxMs ?? 0)),
    downloadedMB: sum("responseBytes") / 1e6,
    tipFetches: run.tipFetches,
  };
}

// ---------- hints (rules on the measured numbers, nothing more) ----------
const hints = [];
if (perf) {
  if (perf.waitSharePct > 30) hints.push(`${perf.waitSharePct.toFixed(0)}% of the run was spent waiting (rate limit + backoff): the quota of the endpoint is the bottleneck, not the code. More workers will not help; another endpoint or a key will.`);
  if (perf.retryRatePct > 10) hints.push(`${perf.retryRatePct.toFixed(1)}% of the attempts were retries (${perf.rpcRangeErrors} range/pruned errors, ${perf.http429} rate limits, ${perf.timeouts} timeouts): the endpoint is unreliable at this range size.`);
  if (perf.getBlockCalls > perf.getLogsCalls * 0.5) hints.push(`getBlock calls (${fmtInt(perf.getBlockCalls)}) are ${pct(perf.getBlockCalls, perf.getLogsCalls)} of the getLogs calls: timestamps cost almost as many requests as the logs.`);
  if (perf.avgLatencyMs > 1500) hints.push(`Average request latency is ${Math.round(perf.avgLatencyMs)} ms: a closer or faster endpoint would speed the scan up.`);
  if (!perf.completed) hints.push("The run did not complete: resume it, the cursor keeps the finished chunks.");
  if (!hints.length) hints.push("No obvious bottleneck in these numbers.");
}

const report = {
  name, generatedAt: new Date().toISOString(), symbol: opt.symbol, decimals, chainId, token,
  run: run && { startedAt: run.startedAt, startBlock: run.startBlock, fromBlock: run.fromBlock, safeHead: run.safeHead,
    rangeSize: run.rangeSize, blockBatch: run.blockBatch ?? 1, workers: run.workers, retries: run.retries, attemptTimeoutSeconds: run.attemptTimeoutSeconds,
    logsEndpoint: run.logsEndpoint, blocksEndpoint: run.blocksEndpoint || null, error: run.error ?? null },
  performance: perf, volumetrics, hints,
};
writeFileSync(join(REPORTS, `${name}.report.json`), JSON.stringify(report, null, 2) + "\n");

// ---------- readable report ----------
const na = "not measured";
const V = volumetrics, P = perf;
const md = [];
md.push(`# Scan report: ${name}`, "");
md.push(`${opt.symbol} on chain ${chainId}, token \`${token}\`. Generated ${report.generatedAt}.`, "");
if (V) {
md.push("## Volumetrics (what was indexed)", "", "| Metric | Value |", "|---|---|");
const vrows = [
  ["Transfers", fmtInt(V.transfers)],
  ["Distinct transactions / blocks with logs", `${fmtInt(V.distinctTransactions)} / ${fmtInt(V.distinctBlocksWithLogs)}`],
  ["Distinct addresses seen / with a balance at the end", `${fmtInt(V.distinctAddresses)} / ${fmtInt(V.holdersWithBalance)}`],
  ["Mints / burns", `${V.mints} / ${V.burns}`],
  ["Reconstructed supply", `${fmtToken(V.reconstructedSupplyRaw)} ${opt.symbol}`],
  ["Negative balances (must be 0)", V.negativeBalances],
  ["Self-transfers / zero-value / dust (< 0.0001)", `${fmtInt(V.selfTransfers)} / ${fmtInt(V.zeroValueTransfers)} / ${fmtInt(V.dustTransfers)}`],
  ["Top 1 / 5 / 10 holders share of supply", `${V.top1SharePct}% / ${V.top5SharePct}% / ${V.top10SharePct}%`],
  ["First transfer", `block ${V.firstTransferBlock} (${V.firstTransferDate})`],
  ["Last transfer", `block ${V.lastTransferBlock} (${V.lastTransferDate})`],
  ["Cursor (last indexed block)", fmtInt(V.cursor)],
  ["Database size", `${(V.dbSizeBytes / 1e6).toFixed(2)} MB`],
];
for (const [k, v] of vrows) md.push(`| ${k} | ${v} |`);
md.push("", "Transfers per month:", "", "| Month | Transfers |", "|---|---|");
for (const [m, n] of Object.entries(V.transfersPerMonth)) md.push(`| ${m} | ${fmtInt(n)} |`);
md.push("", `Transfers per ${fmtInt(BUCKET)}-block bucket:`, "", "| From block | Transfers |", "|---|---|");
for (const [b, n] of Object.entries(V.transfersPerBlockBucket)) md.push(`| ${fmtInt(b)} | ${fmtInt(n)} |`);

}
md.push("", "## Performance (how the scan went)", "");
if (!P) md.push(`${na}: this scan was done before the fetcher recorded metrics.`);
else {
  md.push(`Endpoints: logs \`${run.logsEndpoint}\`, blocks \`${run.blocksEndpoint || "same"}\`. Range ${fmtInt(run.rangeSize)} blocks, ${run.workers} worker(s), per-attempt timeout ${run.attemptTimeoutSeconds}s.`, "");
  md.push("| Metric | Value |", "|---|---|");
  const prows = [
    ["Completed", P.completed ? "yes" : `NO (${run.error})`],
    ["Transfers indexed in this run", fmtInt(P.transfersInRun)],
    ["Duration", fmtDuration(P.durationSeconds)],
    ["Blocks scanned", `${fmtInt(P.blocksScanned)} (${fmtInt(run.fromBlock)} to ${fmtInt(run.safeHead)})`],
    ["Throughput", `${fmtInt(Math.round(P.blocksPerSecond))} blocks/s, ${P.chunksPerMinute.toFixed(1)} chunks/min`],
    ["Chunks", `${fmtInt(P.chunks)} / ${fmtInt(P.chunksPlanned)}`],
    ["RPC calls: getLogs / getBlock requests / blockNumber", `${fmtInt(P.getLogsCalls)} / ${fmtInt(P.getBlockCalls)} / ${fmtInt(P.blockNumberCalls)}`],
    ["Blocks read in batches (batch size " + (run.blockBatch || 1) + ")", fmtInt(P.batchedBlocks)],
    ["HTTP attempts (incl. retries)", `${fmtInt(P.rpcAttempts)} (${P.attemptsPerMinute.toFixed(1)}/min)`],
    ["Retries", `${fmtInt(P.retries)} (${P.retryRatePct.toFixed(1)}% of attempts)`],
    ["Errors: range or pruned / 429 / 5xx / timeouts / network", `${P.rpcRangeErrors} / ${P.http429} / ${P.http5xx} / ${P.timeouts} / ${P.networkErrors}`],
    ["Time waiting: rate limit / backoff", `${fmtDuration(P.rateLimitWaitSeconds)} / ${fmtDuration(P.backoffWaitSeconds)} (${P.waitSharePct.toFixed(1)}% of the run)`],
    ["Latency per attempt: average / max", `${Math.round(P.avgLatencyMs)} ms / ${fmtInt(P.maxLatencyMs)} ms`],
    ["Downloaded", `${P.downloadedMB.toFixed(1)} MB`],
    ["Chunks that also read their tip block", fmtInt(P.tipFetches)],
  ];
  for (const [k, v] of prows) md.push(`| ${k} | ${v} |`);
}
if (hints.length) md.push("", "## Possible improvements (rules applied to the numbers above)", "", ...hints.map((h) => `- ${h}`));
writeFileSync(join(REPORTS, `${name}.md`), md.join("\n") + "\n");

// ---------- comparison table over every report ----------
const all = readdirSync(REPORTS).filter((f) => f.endsWith(".report.json")).sort()
  .map((f) => JSON.parse(readFileSync(join(REPORTS, f), "utf8")));
const cols = all.map((r) => r.name);
const cell = (r, f) => { try { const x = f(r); return x == null ? "n/a" : x; } catch { return "n/a"; } };
const line = (label, f) => `| ${label} | ${all.map((r) => cell(r, f)).join(" | ")} |`;
const cmp = [
  "# Scan comparison", "", `Rebuilt from ${all.length} report(s) by \`scripts/report.mjs\`. "n/a" = not measured for that scan. Runs that cover different block ranges are NOT like for like: dense stretches cost more than empty ones. Durations are active time (the fetcher's clock does not count the time the machine slept).`, "",
  `| Metric | ${cols.join(" | ")} |`, `|---|${cols.map(() => "---").join("|")}|`,
  line("Token", (r) => r.symbol),
  line("Blocks scanned", (r) => fmtInt(r.performance.blocksScanned)),
  line("Completed", (r) => (r.performance.completed ? "yes" : "no (interrupted)")),
  line("Active duration", (r) => fmtDuration(r.performance.durationSeconds)),
  line("Chunks per minute", (r) => r.performance.chunksPerMinute.toFixed(1)),
  line("Blocks/s", (r) => fmtInt(Math.round(r.performance.blocksPerSecond))),
  line("Block range of the run", (r) => `${fmtInt(r.run.fromBlock)} to ${fmtInt(r.run.fromBlock + r.performance.blocksScanned - 1)}`),
  line("Workers / range / block batch", (r) => `${r.run.workers} / ${fmtInt(r.run.rangeSize)} / ${r.run.blockBatch ?? 1}`),
  line("Logs endpoint", (r) => r.run.logsEndpoint),
  line("Blocks endpoint", (r) => r.run.blocksEndpoint ?? "same"),
  line("HTTP attempts", (r) => fmtInt(r.performance.rpcAttempts)),
  line("getLogs / getBlock calls", (r) => `${fmtInt(r.performance.getLogsCalls)} / ${fmtInt(r.performance.getBlockCalls)}`),
  line("Retry rate", (r) => `${r.performance.retryRatePct.toFixed(1)}%`),
  line("Range / 429 / timeouts", (r) => `${r.performance.rpcRangeErrors} / ${r.performance.http429} / ${r.performance.timeouts}`),
  line("Waiting share of run", (r) => `${r.performance.waitSharePct.toFixed(1)}%`),
  line("Avg latency", (r) => `${Math.round(r.performance.avgLatencyMs)} ms`),
  line("Downloaded", (r) => `${r.performance.downloadedMB.toFixed(1)} MB`),
  line("Transfers indexed in this run", (r) => fmtInt(r.performance.transfersInRun)),
  line("Transfers in the whole database", (r) => fmtInt(r.volumetrics.transfers)),
  line("Addresses / holders at end", (r) => `${fmtInt(r.volumetrics.distinctAddresses)} / ${fmtInt(r.volumetrics.holdersWithBalance)}`),
  line("Mints / burns", (r) => `${r.volumetrics.mints} / ${r.volumetrics.burns}`),
  line("Top 1 holder share", (r) => `${r.volumetrics.top1SharePct}%`),
  line("Negative balances", (r) => r.volumetrics.negativeBalances),
  line("DB size", (r) => `${(r.volumetrics.dbSizeBytes / 1e6).toFixed(2)} MB`),
  "",
];
writeFileSync(join(REPORTS, "comparison.md"), cmp.join("\n"));
console.log(`wrote reports/${name}.report.json, reports/${name}.md, reports/comparison.md`);
