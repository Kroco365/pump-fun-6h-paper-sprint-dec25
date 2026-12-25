# Broad-Flow Momentum — pump.fun paper bot

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Kroco365/pump-fun-6h-paper-sprint-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Kroco365/pump-fun-6h-paper-sprint-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`). It runs as `node main.ts` with the vendored SDK
shim in `vendor/makefun-bot.ts`; no dependencies, no network, no clock,
no randomness — two executions produce identical orders.

## Strategy

Most pump.fun launches die, and chasing the first vertical candle means
buying the local top. This bot only joins a move once it looks broad
rather than bundled:

- the coin is young and its curve already holds a meaningful real SOL
  reserve, with the price well above the launch price;
- inside a short trailing window (135 slots) at least 14 distinct
  wallets bought, buy volume dominates sell volume, and no single
  wallet accounts for more than 18% of the buying;
- the creator has not sold much yet.

Entries are sized toward 0.45 SOL, bounded by the per-order reserve cap,
with tight buy slippage so a fill that already ran away is refused.
Exits are mechanical and fast, because pump.fun momentum decays in
minutes: take profit at +28%, stop loss at -22%, a trailing stop that
arms after +8% and exits 12% below the best price seen, and a hard
300-slot time stop. At most one entry per coin, ever.

## Layout

- `main.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `LICENSE` — MIT.
- `.makefun/owner.json` — the payout wallet that owns this entry.
