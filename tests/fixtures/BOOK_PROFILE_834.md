# Order book snapshots for the profile's flow and wall layers (CE #834)

All files hold live public market data. Times are UTC.

| File | Source | Time |
|---|---|---|
| `bookProfile834/btcusdt-depth-1000.json` | Binance USD-M futures public depth endpoint, BTCUSDT, 1,000 levels a side, response as received | 2026-12-30 15:48:14.552 (`E`) |
| `bookProfile834/ethusdt-depth-1000.json` | Same endpoint, ETHUSDT | 2026-12-30 15:48:30.402 (`E`) |
| `bookProfile834/btc-aggregate-flow.json` | Live aggregated BTC book: 17 spot and perpetual books, the 12 best 25 USD buckets a side of each, in USD | levels 2026-12-30 15:52:14.924 (`ts`), flow since 15:41:10.486 (`from`) |
| `bookProfile834/draw-calls-0.24.0.json` | Not market data: canvas calls of the 0.24.0 build for the aggregated book, recorded with `tests/support/bookProfileCanvas.mjs` | |

The flow in `btc-aggregate-flow.json` comes from four snapshots (15:41:10, 15:41:19, 15:51:27, 15:52:14).
Between two snapshots each book is compared with itself only, bucket by bucket, and only where both
snapshots list the bucket. Increases are summed as added, decreases as reduced. Each value is a 25 USD
bucket, given at the bucket's middle price.

## Walls at 4 times the side's median (0.25.0 to 0.26.1)

Since 0.26.2 a bucket is compared with its neighbours instead, see [BOOK_PROFILE_847.md](BOOK_PROFILE_847.md).

Buckets marked per side, bids / asks, among the 25 and 50 buckets nearest the best price
(12 and 6 px rows on a 600 px plot). The two depth files reach about 135 USD (BTC) and 11 USD (ETH)
from the best price, so coarser steps leave fewer buckets than that, shown in brackets.

| Book | Step | 25 rows | 50 rows |
|---|---|---|---|
| BTC | 1 | 0 / 2 | 1 / 3 |
| BTC | 2 | 0 / 1 | 1 / 1 |
| BTC | 2.5 | 0 / 1 | 1 / 2 |
| BTC | 5 | 1 / 0 | 1 / 0 (28 / 26) |
| BTC | 10 | 0 / 0 (15 / 13) | same |
| ETH | 0.05 | 1 / 0 | 2 / 2 |
| ETH | 0.1 | 2 / 1 | 3 / 1 |
| ETH | 0.2 | 0 / 1 | 0 / 1 |
| ETH | 0.25 | 0 / 1 | 0 / 1 (46 / 46) |
| ETH | 0.5 | 0 / 0 (24 / 23) | same |
| ETH | 1 | 0 / 0 (12 / 12) | same |

At most three per side, so the multiple stays at 4. With 3 the ETH book at 0.1 marks six bids. With every
bucket of the files in view the finest steps mark more (BTC at 1: 7 / 13 of 136 / 128, ETH at 0.05:
28 / 21 of 229 / 223), but those rows are thinner than 3 px on a 600 px plot.
