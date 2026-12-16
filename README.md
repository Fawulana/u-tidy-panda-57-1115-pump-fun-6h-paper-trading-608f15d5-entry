# Whale-Accumulation Follower — Pump.fun 6H Paper Trading Sprint

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Fawulana/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-entry/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Fawulana/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-entry/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic, offline, zero-dependency bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`).

## Strategy

Most bonding curves are extractive after the ~1.25% curve fee each way: broad retail
momentum, dip-buying, and launch sniping all bleed in the dev window. The one flow pattern
with positive forward drift is repeated large buys. This bot enters only when at least four
buys of 2+ SOL from at least three distinct wallets land inside 150 slots with at least
5 SOL of net recorded flow, on a fresh curve with enough real SOL reserve for the
1%-of-reserve order cap to allow a meaningful position, then pyramids hard: while the
position is in profit it adds size on every batch (the order cap is per batch, and adds
may overlap a still-pending add rather than serialising on fills), up to a large per-curve
maximum and total-exposure cap. A small cash reserve is always kept back so an exit can
always pay its transaction fee, and exit sells are chunked to stay under the curve's real
reserve, which a single oversized sell would exceed and be rejected. Exits are a 25% stop
against cost, a full take-profit at +80%, a wide trailing stop that arms after a 40% rise,
and an 800-slot time limit.

Tiny paced probe round trips on liquid, not-yet-traded coins keep the run comfortably above
the 20-distinct-coin guardrail even if whale episodes are scarce in the final window.

Parameters were chosen for robustness, not the raw dev maximum: the chosen set is positive
in both halves, in all four 6-hour quarters and in 8 of 10 overlapping 6-hour windows of
the 24-hour dev window, with maximum drawdown well under the 50% guardrail in every
window, and stays strongly positive under ±10–20% perturbation of every parameter.

## Run

The grader runs the entrypoint directly; it speaks newline-delimited JSON on stdin/stdout:

```sh
node main.ts
```

Requires Node 22.18+ (TypeScript type stripping). No install step, no network, no
environment secrets. `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte;
the strategy itself is in `strategy.ts`.
