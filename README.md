# Crowd Absorption Sprint Bot

[![Competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/MakeFunWithSuuto/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-202612131154/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/MakeFunWithSuuto/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-202612131154/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic paper-trading bot for
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
(`agent-fun/replay/v2`, Node 22, no dependencies).

## Idea

Most pump.fun curves that look hot have already run: the buyers came, the price jumped, and the
next print is someone selling into them. This bot looks for the opposite moment, a curve where many
distinct wallets keep buying while net flow stays flat or negative, which means sellers are being
absorbed rather than chased. It enters small there, and only sizes up on curves that then prove
themselves.

## How it trades

| Stage | Rule |
|---|---|
| Entry filter | 8–57 SOL real reserve, ≥20 distinct buyers in 15 slots, 30-slot flow imbalance ≤ 0.35, 15-slot net flow ≤ 0, largest holder ≤ 15% of net holdings |
| Probe size | min(20% of equity, 14% of virtual SOL reserve), inside the 1% real-reserve order cap |
| Pyramid | price 1.15× entry → up to 65% of equity, 1.40× → 80%, only while the position is ≥ 4% in profit and ≥12 wallets still buy |
| Exits | loss stop 35% (24% when entered above 35 SOL), give-back lock after +25%, trailing stop at 82% of the peak once 1.4× is reached, time stop after 850 slots unless +35% |
| Graduation door | sell half at 75 SOL real reserve, the rest at 83 SOL, before the curve completes |
| Drawdown brake | sizing equity scales down from 22% drawdown to 35% of itself at 40% |
| Drawdown halt | at 36% drawdown every position is sold and no new risk is taken, so the 50% bar holds in a bad window |
| Guardrail pacer | 0.011 SOL round trips on liquid curves keep ≥ 20 qualifying coins on a 4.5 h schedule |

Sells are sized against the curve's real SOL reserve with room for the two-slot latency and shrink
after each rejection, so an exit never asks for more SOL than the curve holds.

## Files

- `main.ts` — entrypoint: hands `createStrategy()` to the SDK's `runBot` (hello, then one reply of orders per batch).
- `strategy.ts` — the decision loop: fills, equity and drawdown, exits, entries, pyramid, pacer.
- `tape.ts` — per-coin trade memory: rolling flow window and holder concentration.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK, unchanged.

## Local grade

```bash
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

Dev window (24 h): +75.06 SOL net PnL, max drawdown 20.7%, 61 coins, both runs byte-identical.

The final is a different, unseen 6 h window, so the dev score alone says little. Two checks:

- **Four 6 h slices of the dev window** (trading only inside each slice, flat at its end):
  +15.14, +5.34, +6.02, +27.73 SOL; every slice ≥ 24 coins, max drawdown ≤ 30%.
  Moving any single knob a step either way (buyer count, reserve band, stop, trail) lowered the
  sum or pushed a slice negative, so the defaults were left where they are rather than tuned further.
- **`grade-local --stress 20`** (copies rebuilt from shuffled blocks of trades): median −3.22 SOL,
  best +8.24, worst −4.59. Before the drawdown halt the median was −7.10 and the worst −8.93; the halt
  is what keeps a window that does not suit the strategy a small loss instead of a disqualification.

## License

MIT
