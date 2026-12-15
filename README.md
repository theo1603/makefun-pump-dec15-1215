# makefun-pump-dec15-1215

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/theo1603/makefun-pump-dec15-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/theo1603/makefun-pump-dec15-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness:
10 SOL of paper capital on a frozen pump.fun bonding-curve replay, ranked by
net PnL after fees, with a minimum bar of round trips of at least 0.01 SOL on
at least 20 coins and at most 50% drawdown.

## Strategy: second-wave breadth

Most fresh pump.fun curves bleed after their first prints, and the bleed is
paid for twice over: roughly 1.25% curve fees on each side. The one pattern
worth renting is a *second wave* — a young curve whose buy rate suddenly
accelerates well above its own recent baseline, carried by many distinct
buyers rather than one whale, while price has not yet run away from where the
wave started:

- **Setup**: coin at most ~2,500 slots old, real SOL reserve between 3.5 and
  25 SOL, price up no more than 45% across the last ~90 slots (ignition, not
  exhaustion) and within 12% of its recent peak (not a failed wave).
- **Tape confirmation**: at least 0.9 SOL of buys in the last ~90 slots, buys
  at least 68% of recent flow, at least 5 distinct buyers, no single buy over
  45% of the wave, buy rate at least 1.6x the mint's own prior ~360-slot
  baseline, and no creator sell in the last ~1,200 slots. Every mint that
  traded in a batch is scored on breadth, acceleration, flow share and price
  extension; only the best few are bought.
- **Sizing**: up to 0.09 SOL per coin (capped at 92% of the harness size cap,
  never below 0.03 SOL), at most 5 positions open, one entry per coin ever, at
  most 48 entries. If entries fall behind the pace the 20-coin bar needs, the
  flow thresholds loosen one step.
- **Exits**: hard stop at −7.5% estimated net sell value versus cost, a
  dead-money exit when ~160 slots pass without the position ever covering
  fees, a trailing exit that arms at +12% and leaves on a 5-point give-back
  (the rare runner pays for the many small stops, so it is not capped early),
  an exit if the real reserve drains 30% from entry, and a 750-slot time stop
  so every position round-trips.

The bot is a pure function of the tape: no clock, no randomness, no network.
Slots are its only notion of time, so two runs on the same data produce
identical action logs.

## Run it

```sh
node main.ts
```

The entrypoint speaks the `agent-fun/replay/v2` line protocol on stdin/stdout
through the vendored shim in `vendor/makefun-bot.ts` (Node 22, erasable
TypeScript, zero dependencies). To grade it locally against a make.fun kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Layout

- `main.ts` — the strategy
- `vendor/makefun-bot.ts` — the make.fun replay bot shim (vendored, unmodified)
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=rheoteho16&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
