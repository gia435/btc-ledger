# Strategy — BTC Ledger (u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

The score is final BTC × (1 − worst drawdown), every trade pays 0.3%, and the minimum
position is 20% of total holdings. Fees and drawdown both punish activity, so the bot is
deliberately conservative: it trades rarely, small, and only with the trend.

## How it decides

For each asset (ETH, SOL, RAY quoted in BTC) the bot keeps the recent closes and two
exponential moving averages of them: fast (8 candles, 2 h) and slow (32 candles, 8 h),
computed in exact fixed-point integer arithmetic.

- **Buy 20%** of total holdings when, after at least 32 candles of history, the fast EMA is
  above the slow EMA by more than 0.40% and the latest close is above the slow EMA — a
  clear, established uptrend, not a single green candle. At most one position per asset,
  and only when the free BTC balance covers the spend.
- **Sell 100%** of the position when the fast EMA falls below the slow EMA (trend break)
  or the price drops 2.5% below the fill price (stop). After a sell, the asset cools down
  for 16 candles before it can be bought again, which keeps round trips — and their two
  fees — rare.
- **Hold** in every other case, including any line it cannot read.

## Bookkeeping

The bot mirrors the replay rules so it never sends an order blind: orders fill at the next
candle's open only when that candle is the very next step; buys spend floor(E × pct / 100)
of total holdings E and are skipped when they exceed the free BTC balance; quantities and
values use the same exact integer math (10^-12 units, 9970/10000 fee factor) as the engine.

No network, no wall clock, no randomness: the same candles always produce the same
decisions, byte for byte.
