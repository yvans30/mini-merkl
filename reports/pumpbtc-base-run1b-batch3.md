# Scan report: pumpbtc-base-run1b-batch3

pumpBTC on chain 8453, token `0xf469fbd2abcd6b9de8e169d128226c0fc90a012e`. Generated 2026-12-10T03:12:52.644Z.


## Performance (how the scan went)

Endpoints: logs `base.api.pocket.network`, blocks `base.drpc.org`. Range 10,000 blocks, 1 worker(s), per-attempt timeout 20s.

| Metric | Value |
|---|---|
| Completed | NO (getBlock (70 blocks from 22703529): context canceled) |
| Transfers indexed in this run | 422 |
| Duration | 5m58s |
| Blocks scanned | 110,000 (22,593,529 to 68,370,284) |
| Throughput | 307 blocks/s, 1.8 chunks/min |
| Chunks | 11 / 4,578 |
| RPC calls: getLogs / getBlock requests / blockNumber | 12 / 127 / 1 |
| Blocks read in batches (batch size 3) | 365 |
| HTTP attempts (incl. retries) | 220 (36.8/min) |
| Retries | 81 (36.8% of attempts) |
| Errors: range or pruned / 429 / 5xx / timeouts / network | 0 / 81 / 0 / 0 / 0 |
| Time waiting: rate limit / backoff | 0s / 5m42s (95.3% of the run) |
| Latency per attempt: average / max | 96 ms / 1,190 ms |
| Downloaded | 5.6 MB |
| Chunks that also read their tip block | 0 |

## Possible improvements (rules applied to the numbers above)

- 95% of the run was spent waiting (rate limit + backoff): the quota of the endpoint is the bottleneck, not the code. More workers will not help; another endpoint or a key will.
- 36.8% of the attempts were retries (0 range/pruned errors, 81 rate limits, 0 timeouts): the endpoint is unreliable at this range size.
- getBlock calls (127) are 1058.3% of the getLogs calls: timestamps cost almost as many requests as the logs.
- The run did not complete: resume it, the cursor keeps the finished chunks.
