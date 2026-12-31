# Aggregated ETH and BTC books for the wall highlight (CE #847)

Live public market data, all responses taken within six seconds. Times are UTC.

| File | Source | Time |
|---|---|---|
| `bookProfile847/eth-aggregate.json` | Seven public ETH books summed: Binance spot (1,000 levels a side) and USD-M futures (1,000), Bybit spot and linear (200 each), OKX spot and swap (400 each), Coinbase spot (whole book) | 2026-12-31 10:42:04 to 10:42:06 |
| `bookProfile847/btc-aggregate.json` | The same seven BTC books, Binance spot with 5,000 levels a side | 2026-12-31 10:42:08 to 10:42:10 |

Every level was converted to USD (swap contracts with their contract size) and summed into buckets of
`step`, 0.05 USD for ETH and 5 USD for BTC. A level is `[bucket start price, USD]`, whole dollars, within
2.5% of `mid`. Coarser steps that are a multiple of `step` give the same buckets as the raw levels to within
4 USD. The sources end at different distances: most of them within 0.05% to 0.7% of the price, the futures
book of ETH at 0.7%, and only one or two go on to 2% and beyond. That is what makes the far buckets small.

## Three rules on these books

Buckets marked per side, bids / asks, with the view reaching the given distance on both sides of the price.

- **Before:** more than 4 times the median of the side's visible buckets.
- **Limit only:** the same, then the three largest. In brackets: how many of those do not stand out from
  the five buckets on each side of them.
- **Neighbours only:** more than 4 times the median of the bucket and its five neighbours on each side, and
  above the side's median.
- **0.26.2:** neighbours, then the largest walls until three buckets are marked, adjacent ones kept together.

| Book | Step | View | Visible | Before | Limit only | Neighbours only | 0.26.2 |
|---|---|---|---|---|---|---|---|
| ETH | 0.1 | ±0.5% | 86 / 102 | 0 / 0 | 0 / 0 | 3 / 6 | 3 / 3 |
| ETH | 0.1 | ±1% | 168 / 184 | 45 / 56 | 3 / 3 (1 / 0) | 15 / 16 | 3 / 4 |
| ETH | 0.1 | ±2% | 266 / 320 | 114 / 142 | 3 / 3 (1 / 0) | 28 / 49 | 3 / 4 |
| ETH | 0.25 | ±0.5% | 35 / 41 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| ETH | 0.25 | ±1% | 68 / 74 | 12 / 8 | 3 / 3 (2 / 3) | 1 / 2 | 1 / 2 |
| ETH | 0.25 | ±2% | 122 / 137 | 57 / 57 | 3 / 3 (2 / 3) | 11 / 18 | 3 / 3 |
| ETH | 0.5 | ±0.5% | 18 / 21 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| ETH | 0.5 | ±1% | 34 / 37 | 0 / 0 | 0 / 0 | 1 / 0 | 1 / 0 |
| ETH | 0.5 | ±2% | 66 / 70 | 27 / 24 | 3 / 3 (3 / 3) | 2 / 10 | 2 / 3 |
| ETH | 1 | ±1% | 17 / 19 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| ETH | 1 | ±2% | 34 / 36 | 13 / 12 | 3 / 3 (3 / 3) | 1 / 1 | 1 / 1 |
| ETH | 2 | ±2% | 17 / 19 | 7 / 7 | 3 / 3 (3 / 3) | 0 / 0 | 0 / 0 |
| BTC | 5 | ±0.5% | 56 / 64 | 2 / 20 | 2 / 3 (2 / 3) | 1 / 2 | 1 / 2 |
| BTC | 5 | ±1% | 107 / 115 | 37 / 31 | 3 / 3 (3 / 3) | 14 / 13 | 3 / 3 |
| BTC | 5 | ±2% | 209 / 217 | 61 / 60 | 3 / 3 (3 / 2) | 47 / 43 | 3 / 3 |
| BTC | 10 | ±0.5% | 28 / 32 | 0 / 11 | 0 / 3 (0 / 3) | 1 / 0 | 1 / 0 |
| BTC | 10 | ±1% | 54 / 58 | 18 / 15 | 3 / 3 (3 / 3) | 5 / 3 | 3 / 3 |
| BTC | 10 | ±2% | 105 / 109 | 31 / 24 | 3 / 3 (3 / 2) | 15 / 12 | 3 / 3 |
| BTC | 25 | ±0.5% | 12 / 13 | 0 / 5 | 0 / 3 (0 / 3) | 0 / 0 | 0 / 0 |
| BTC | 25 | ±1% | 23 / 23 | 9 / 6 | 3 / 3 (3 / 3) | 1 / 1 | 1 / 1 |
| BTC | 25 | ±2% | 43 / 44 | 10 / 9 | 3 / 3 (3 / 3) | 3 / 4 | 3 / 3 |

The limit alone hides the crowd and keeps the mistake: 75 of its 89 marks are ordinary buckets near the
price, and at ETH 0.5, ±2%, the largest bid far from the price (3.3M USD at 1,622) is not among them. The
neighbours alone find that bid in every view, and still mark many small round prices where the book is thin.
