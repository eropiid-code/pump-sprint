# pump-sprint

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/eropiid-code/pump-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/eropiid-code/pump-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A graduation-lane paper-trading bot for the pump.fun replay, written for
make.fun's "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid" bounty.

## How it works

Most launches die, but a curve that has survived a few hundred slots, pulled
in real SOL from a broad crowd of distinct buyers, and is still accelerating
has a real chance to run toward completion, where the price is many times
the entry price. The bot therefore:

- enters only proven "survivor" curves: old enough, enough real reserve,
  strong net inflow over the last 45 slots from at least 32 distinct buyers,
  with no single buyer dominating and no heavy selling into the rise;
- starts small and only pyramids size into a position that is already in
  profit with live inflow ("earned size"), capped as a share of equity;
- exits on a stop loss, a trailing stop once well in profit, a shock sell,
  flow reversal, staleness, or a hard time stop; banks part of a large win
  and most of the position near completion;
- late in the window, places tiny round-trip probes on liquid curves if it
  still needs distinct coins for the 20-coin guardrail.

It is deterministic: no clock, no randomness, insertion-ordered maps only.
The protocol shim in `vendor/makefun-bot.ts` is the kit's SDK file.

## Run it

```sh
node main.ts
```

The grader speaks the `agent-fun/replay/v2` protocol over stdin/stdout.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
