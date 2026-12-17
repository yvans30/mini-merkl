// Offline demo stub of an Ethereum JSON-RPC node. NOT a real chain: it serves a fixed, tiny history
// (head 100, three ERC-20 Transfers) so the whole pipeline can be tried without an RPC provider.
//
//   node scripts/fake-node.mjs            # listens on 127.0.0.1:8599 (override with PORT)
//   HEAD=20000 DELAY_MS=200 RATE_LIMIT=0.05 node scripts/fake-node.mjs
//       # a longer chain, a simulated network latency, and 5% of requests answered HTTP 429: enough to watch
//       # the Go fetcher's live metrics (-metrics-addr) without spending any real RPC quota.
//
// Dense mode, for load tests (default off, the demo and the tests rely on the tiny history above):
//   LOGS_PER_BLOCK=5 USERS=5000 LOG_TIMESTAMPS=1 HEAD=200000 node scripts/fake-node.mjs
//       # block 0 mints 10^12 to each of USERS holders, then every block carries LOGS_PER_BLOCK transfers of 1 unit
//       # between them: balances never go negative, supply = USERS * 10^12, and the expected number of logs of any
//       # range is known (see scripts/loadtest.mjs). LOG_TIMESTAMPS=1 adds `blockTimestamp` to each log like
//       # the pocket gateway does, so the fetcher needs no getBlock.
//   GET /stats  -> request counters and the highest number of requests in flight (GET /stats?reset=1 zeroes them)
//
// Only the methods used by this project are implemented: eth_blockNumber, eth_chainId,
// eth_getBlockByNumber and eth_getLogs. It never reorgs: do not use it to test reorg handling
// (test/helpers/fake-chain.ts does that).
import http from "node:http";

const PORT = Number(process.env.PORT ?? 8599);
const HEAD = Number(process.env.HEAD ?? 100);
const DELAY_MS = Number(process.env.DELAY_MS ?? 0); // simulated latency of every answer
const RATE_LIMIT = Number(process.env.RATE_LIMIT ?? 0); // share of requests refused with HTTP 429 (simulation)

const LOGS_PER_BLOCK = Number(process.env.LOGS_PER_BLOCK ?? 0); // 0 = the tiny fixed history
const USERS = Number(process.env.USERS ?? 5000);
const LOG_TIMESTAMPS = process.env.LOG_TIMESTAMPS === "1";
const DENSE = LOGS_PER_BLOCK > 0;

const stats = { requests: 0, byMethod: {}, rateLimited: 0, logsServed: 0, inFlight: 0, inFlightMax: 0 };

const pad = (n, width = 64) => n.toString(16).padStart(width, "0");
const hash = (n) => "0x" + pad(1_000_000 + n);
const word = (n) => "0x" + pad(n); // a 32-byte topic

export const TOKEN = "0x" + "70".repeat(20);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO = word(0), A = word(0xaa), B = word(0xbb);

// block number -> [from, to, value]. Block n has timestamp 1000 + 10n.
const transfers = {
  3: [ZERO, A, 100n], //        mint 100 to A
  40: [A, B, 50n], //           A sends 50 to B
  70: [ZERO, B, 10n ** 30n], // mint 10^30 to B: bigger than 2^64, checks bigint handling end to end
};

// Dense history: block 0 = one mint per holder, block n >= 1 = LOGS_PER_BLOCK pseudo-random 1-unit transfers.
const holder = (u) => word(0x1000 + u);
function denseTransfer(n, i) {
  if (n === 0) return [ZERO, holder(i + 1), 10n ** 12n];
  const u = ((n * 31 + i * 17) % USERS) + 1;
  let v = ((n * 7 + i * 13 + 1) % USERS) + 1;
  if (v === u) v = (v % USERS) + 1;
  return [holder(u), holder(v), 1n];
}
const logsInBlock = (n) => (n === 0 ? USERS : LOGS_PER_BLOCK);

const toLog = (n, i = 0) => {
  const [from, to, value] = DENSE ? denseTransfer(n, i) : transfers[n];
  return {
    address: TOKEN,
    blockHash: hash(n),
    blockNumber: "0x" + n.toString(16),
    data: "0x" + pad(value),
    logIndex: "0x" + i.toString(16),
    removed: false,
    topics: [TRANSFER_TOPIC, from, to],
    ...(DENSE && LOG_TIMESTAMPS && { blockTimestamp: "0x" + (1000 + n * 10).toString(16) }),
    transactionHash: "0x" + pad(DENSE ? n * Math.max(LOGS_PER_BLOCK, USERS) + i + 7_000_000 : n + 7_000_000),
    transactionIndex: "0x0",
  };
};

// Extra fields are there because viem's block formatter expects them.
const toBlock = (n) => ({
  number: "0x" + n.toString(16),
  hash: hash(n),
  parentHash: hash(n - 1),
  timestamp: "0x" + (1000 + n * 10).toString(16),
  gasLimit: "0x0", gasUsed: "0x0", difficulty: "0x0", totalDifficulty: "0x0", size: "0x0",
  nonce: "0x0000000000000000", miner: "0x" + "00".repeat(20), logsBloom: "0x" + "00".repeat(256),
  extraData: "0x", sha3Uncles: hash(0), stateRoot: hash(0), receiptsRoot: hash(0),
  transactionsRoot: hash(0), mixHash: hash(0), uncles: [], transactions: [],
});

function handle({ method, params }) {
  switch (method) {
    case "eth_blockNumber":
      return "0x" + HEAD.toString(16);
    case "eth_chainId":
      return "0x1";
    case "eth_getBlockByNumber": {
      const n = parseInt(params[0], 16);
      return n > HEAD ? null : toBlock(n);
    }
    case "eth_getLogs": {
      const from = parseInt(params[0].fromBlock, 16);
      const to = parseInt(params[0].toBlock, 16);
      if (DENSE) {
        const logs = [];
        for (let n = from; n <= Math.min(to, HEAD); n++) for (let i = 0; i < logsInBlock(n); i++) logs.push(toLog(n, i));
        stats.logsServed += logs.length;
        return logs;
      }
      return Object.keys(transfers).map(Number).filter((n) => n >= from && n <= to).map(toLog);
    }
    default:
      throw Object.assign(new Error(`method not implemented: ${method}`), { code: -32601 });
  }
}

http
  .createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/stats")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(stats));
      if (req.url.includes("reset=1")) Object.assign(stats, { requests: 0, byMethod: {}, rateLimited: 0, logsServed: 0, inFlightMax: 0 });
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      stats.requests++;
      stats.inFlightMax = Math.max(stats.inFlightMax, ++stats.inFlight);
      res.on("close", () => stats.inFlight--);
      if (DELAY_MS > 0) await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
      if (Math.random() < RATE_LIMIT) {
        stats.rateLimited++;
        res.statusCode = 429;
        res.end();
        return;
      }
      const request = JSON.parse(body);
      stats.byMethod[request.method] = (stats.byMethod[request.method] ?? 0) + 1;
      const reply = { jsonrpc: "2.0", id: request.id };
      try {
        reply.result = handle(request);
      } catch (e) {
        reply.error = { code: e.code ?? -32000, message: e.message };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    });
  })
  .listen(PORT, "127.0.0.1", () =>
    console.log(`fake node on http://127.0.0.1:${PORT} (head ${HEAD}${DENSE ? `, dense: ${LOGS_PER_BLOCK} logs/block, ${USERS} holders` : ""})`),
  );
