# Scan comparison

Rebuilt from 4 report(s) by `scripts/report.mjs`. "n/a" = not measured for that scan. Runs that cover different block ranges are NOT like for like: dense stretches cost more than empty ones. Durations are active time (the fetcher's clock does not count the time the machine slept).

| Metric | btsla-base-run0 | pumpbtc-base-run1a-nobatch | pumpbtc-base-run1b-batch3 | pumpbtc-base-run1c-logts |
|---|---|---|---|---|
| Token | bTSLA | pumpBTC | pumpBTC | pumpBTC |
| Blocks scanned | n/a | 2,890,000 | 110,000 | 45,508,617 |
| Completed | n/a | no (interrupted) | no (interrupted) | yes |
| Active duration | n/a | 36m39s | 5m58s | 1h37m55s |
| Chunks per minute | n/a | 7.9 | 1.8 | 46.5 |
| Blocks/s | n/a | 1,314 | 307 | 7,746 |
| Block range of the run | n/a | 19,703,529 to 22,593,528 | 22,593,529 to 22,703,528 | 22,863,529 to 68,372,145 |
| Workers / range / block batch | n/a | 1 / 10,000 / 1 | 1 / 10,000 / 3 | 1 / 10,000 / 1 |
| Logs endpoint | n/a | base.api.pocket.network | base.api.pocket.network | base.api.pocket.network |
| Blocks endpoint | n/a | base.drpc.org | base.drpc.org | base.drpc.org |
| HTTP attempts | n/a | 3,077 | 220 | 4,606 |
| getLogs / getBlock calls | n/a | 290 / 2,296 | 12 / 127 | 4,551 / 1 |
| Retry rate | n/a | 16.0% | 36.8% | 1.2% |
| Range / 429 / timeouts | n/a | 0 / 490 / 0 | 0 / 81 / 0 | 38 / 3 / 2 |
| Waiting share of run | n/a | 86.9% | 95.3% | 29.8% |
| Avg latency | n/a | 93 ms | 96 ms | 894 ms |
| Downloaded | n/a | 31.9 MB | 5.6 MB | 58.9 MB |
| Transfers indexed in this run | n/a | 2,851 | 422 | 92,415 |
| Transfers in the whole database | 143 | n/a | n/a | 96,338 |
| Addresses / holders at end | 8 / 3 | n/a | n/a | 4,966 / 1,208 |
| Mints / burns | 1 / 0 | n/a | n/a | 3937 / 1136 |
| Top 1 holder share | 99.99% | n/a | n/a | 85.93% |
| Negative balances | 0 | n/a | n/a | 0 |
| DB size | 0.09 MB | n/a | n/a | 40.97 MB |
