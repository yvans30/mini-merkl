# Scan report: pumpbtc-base-run1c-logts

pumpBTC on chain 8453, token `0xf469fbd2abcd6b9de8e169d128226c0fc90a012e`. Generated 2026-12-10T03:12:57.794Z.

## Volumetrics (what was indexed)

| Metric | Value |
|---|---|
| Transfers | 96,338 |
| Distinct transactions / blocks with logs | 68,719 / 67,699 |
| Distinct addresses seen / with a balance at the end | 4,966 / 1,208 |
| Mints / burns | 3937 / 1136 |
| Reconstructed supply | 19.862790 pumpBTC |
| Negative balances (must be 0) | 0 |
| Self-transfers / zero-value / dust (< 0.0001) | 13 / 260 / 9,195 |
| Top 1 / 5 / 10 holders share of supply | 85.93% / 99.36% / 99.53% |
| First transfer | block 20084921 (2024-09-21) |
| Last transfer | block 66222404 (2026-12-05) |
| Cursor (last indexed block) | 68,372,145 |
| Database size | 40.97 MB |

Transfers per month:

| Month | Transfers |
|---|---|
| 2024-09 | 84 |
| 2024-10 | 736 |
| 2024-11 | 9,493 |
| 2024-12 | 25,898 |
| 2025-01 | 12,794 |
| 2025-02 | 3,097 |
| 2025-03 | 5,933 |
| 2025-04 | 4,541 |
| 2025-05 | 3,965 |
| 2025-06 | 3,320 |
| 2025-07 | 2,429 |
| 2025-08 | 4,117 |
| 2025-09 | 3,869 |
| 2025-10 | 4,128 |
| 2025-11 | 3,049 |
| 2025-12 | 3,097 |
| 2026-01 | 3,144 |
| 2026-02 | 2,375 |
| 2026-03 | 41 |
| 2026-04 | 30 |
| 2026-05 | 55 |
| 2026-06 | 43 |
| 2026-07 | 14 |
| 2026-08 | 45 |
| 2026-09 | 10 |
| 2026-10 | 22 |
| 2026-11 | 5 |
| 2026-12 | 4 |

Transfers per 5,000,000-block bucket:

| From block | Transfers |
|---|---|
| 20,000,000 | 45,943 |
| 25,000,000 | 18,018 |
| 30,000,000 | 12,597 |
| 35,000,000 | 13,455 |
| 40,000,000 | 6,104 |
| 45,000,000 | 161 |
| 50,000,000 | 53 |
| 55,000,000 | 1 |
| 60,000,000 | 4 |
| 65,000,000 | 2 |

## Performance (how the scan went)

Endpoints: logs `base.api.pocket.network`, blocks `base.drpc.org`. Range 10,000 blocks, 1 worker(s), per-attempt timeout 20s.

| Metric | Value |
|---|---|
| Completed | yes |
| Transfers indexed in this run | 92,415 |
| Duration | 1h37m55s |
| Blocks scanned | 45,508,617 (22,863,529 to 68,372,145) |
| Throughput | 7,746 blocks/s, 46.5 chunks/min |
| Chunks | 4,551 / 4,551 |
| RPC calls: getLogs / getBlock requests / blockNumber | 4,551 / 1 / 1 |
| Blocks read in batches (batch size 1) | 0 |
| HTTP attempts (incl. retries) | 4,606 (47.0/min) |
| Retries | 53 (1.2% of attempts) |
| Errors: range or pruned / 429 / 5xx / timeouts / network | 38 / 3 / 9 / 2 / 1 |
| Time waiting: rate limit / backoff | 28m51s / 22s (29.8% of the run) |
| Latency per attempt: average / max | 894 ms / 20,004 ms |
| Downloaded | 58.9 MB |
| Chunks that also read their tip block | 1 |

## Possible improvements (rules applied to the numbers above)

- No obvious bottleneck in these numbers.
