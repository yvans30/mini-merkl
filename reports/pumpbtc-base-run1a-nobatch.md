# Scan report: pumpbtc-base-run1a-nobatch

pumpBTC on chain 8453, token `0xf469fbd2abcd6b9de8e169d128226c0fc90a012e`. Generated 2026-12-10T03:12:52.554Z.


## Performance (how the scan went)

Endpoints: logs `base.api.pocket.network`, blocks `base.drpc.org`. Range 10,000 blocks, 1 worker(s), per-attempt timeout 20s.

| Metric | Value |
|---|---|
| Completed | NO (interrupted after 289/4866 chunks: context canceled) |
| Transfers indexed in this run | 2,851 |
| Duration | 36m39s |
| Blocks scanned | 2,890,000 (19,703,529 to 68,359,243) |
| Throughput | 1,314 blocks/s, 7.9 chunks/min |
| Chunks | 289 / 4,866 |
| RPC calls: getLogs / getBlock requests / blockNumber | 290 / 2,296 / 1 |
| Blocks read in batches (batch size 1) | 0 |
| HTTP attempts (incl. retries) | 3,077 (83.9/min) |
| Retries | 491 (16.0% of attempts) |
| Errors: range or pruned / 429 / 5xx / timeouts / network | 0 / 490 / 1 / 0 / 0 |
| Time waiting: rate limit / backoff | 0s / 31m52s (86.9% of the run) |
| Latency per attempt: average / max | 93 ms / 3,426 ms |
| Downloaded | 31.9 MB |
| Chunks that also read their tip block | 0 |

## Possible improvements (rules applied to the numbers above)

- 87% of the run was spent waiting (rate limit + backoff): the quota of the endpoint is the bottleneck, not the code. More workers will not help; another endpoint or a key will.
- 16.0% of the attempts were retries (0 range/pruned errors, 490 rate limits, 0 timeouts): the endpoint is unreliable at this range size.
- getBlock calls (2,296) are 791.7% of the getLogs calls: timestamps cost almost as many requests as the logs.
- The run did not complete: resume it, the cursor keeps the finished chunks.
