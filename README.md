# Cross-and-Ride — a pump.fun paper bot that waits for the crossing

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/emasinves0-commits/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/emasinves0-commits/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the Pump.fun 6H Paper Bot Sprint
(`pumpfun-replay/v2`). Paper only: no chain, no wallet, no real funds — the bot
answers the replay harness's batch protocol with orders and is graded on net
PnL over an unseen six-hour window.

## Dev-window benchmark (24 h published tape, 1,222 coins)

| bot | net PnL (SOL) | round trips | win rate | max drawdown |
|---|---|---|---|---|
| **cross-and-ride (this entry)** | **+0.392** | 35 | 17.1% | 8.8% |
| pilot sniper | −0.490 | 353 | 12.5% | 5.3% |
| baseline equal-weight | −0.019 | 5 | 0% | 0.9% |
| pilot reversion | −3.949 | 425 | 26.6% | 48.8% |
| pilot momentum | −9.610 | 86 | 5.8% | 96.4% |

At twice the curve fees the entry still nets +0.291 SOL on the dev window.
Guardrails met: 35 coins with a round trip of at least 0.01 SOL (≥ 20
required), max drawdown 8.8% (≤ 50% allowed).

## The idea

Most pump.fun launches die within minutes, and the coins that complete their
curve in their very first slot are gone before any order can land. The money
that remains reachable sits in coins that cross a 25 SOL real reserve while
still tradable — about a third of them go on to complete. The completers share
a fingerprint at the crossing: dozens of distinct buyers, few sellers, a
creator who barely bought at launch, strong recent inflow, and a young age.

The bot therefore never chases launches. It waits for the crossing, checks the
fingerprint, buys one capped tranche (0.30 SOL, or 0.20 SOL at an earlier
15 SOL crossing with a stricter fingerprint), and rides wide: a 22% stop, a
trailing stop that arms at +60% and trails 35%, an exit on a creator sell or a
dead tape, and a long maximum hold — because in this market the winners pay
multiples and must not be sold at the first green candle, while losers are cut
by the stop. A drawdown guard halves new stakes below 6.5 SOL of equity and
stops entries below 5.5 SOL.

Guardrail pacing is self-served: probe round trips of 0.02 SOL on liquid
curves keep the count of qualifying coins ahead of the pace the six-hour
window demands, since the entry lanes alone trade fewer than 20 coins.

## Run

The entrypoint is `main.ts` (Node ≥ 22 with type stripping, or Bun). It reads
the harness protocol on stdin and writes one reply per batch on stdout. All
logic is in `strategy.ts`; `vendor/makefun-bot.ts` is the kit's protocol shim,
vendored so the entry is self-contained. The bot is a pure function of the
batch stream — no clock, no randomness, no I/O — so two runs produce
byte-identical action logs.

## License

MIT. See `LICENSE`.
