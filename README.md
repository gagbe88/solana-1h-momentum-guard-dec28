# Trend Momentum With a Drawdown Guard

Entry for make.fun's **Solana 1H Bar Paper Sprint (Dec 26)** contest, slug `u-bryanphan-solana-1h-bar-paper-00ada55c` — a deterministic, long-only paper-trading bot that trades hourly Solana DEX bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. `main.ts` scores every symbol by multi-horizon momentum (6, 24 and 72 bars) divided by its realised hourly volatility, keeps only names whose price sits clearly above a slow EMA trend filter, and builds a target portfolio of the strongest few, each capped at the contest's weight limit and sized by `targetVol / realised vol` and by how many symbols are in an uptrend; the rest of the capital stays in cash. Positions leave on score reversal, a trend break, a trailing stop off the highest close since entry, a time stop, or a portfolio drawdown guard that first halves and then liquidates exposure, and a stopped-out name sits out a short cooldown. A small always-on core position in the two strongest names keeps the book trading enough to clear the contest's minimum-trade guardrail. It is honest about what that buys: I tuned it on the kit's dev window with my own reimplementation of the documented fill model, where it loses about 0.3% against buy-and-hold's 5%-plus drawdown, and on drift-free block-bootstrap windows it is roughly flat, beating buy-and-hold in most draws by staying out of falling markets — but on an inverted (rising) copy of the same data it only participates at roughly 30% average exposure, so it will trail a strong rally. No clock, no environment, no `Math.random`; the two graded runs must produce byte-identical action logs.

[![make.fun contest](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![contest rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/gagbe88/solana-1h-momentum-guard-dec28/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![contest reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/gagbe88/solana-1h-momentum-guard-dec28/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

## Layout

```
main.ts                  the bot: runBars({ onBatch }) and the strategy
vendor/makefun-bars.ts   the contest kit's agent-fun/bars-replay/v1 shim, copied verbatim
```

Run it the way the grader does, from this directory:

```
node main.ts < batches.ndjson
```

## Notes on the simulation

The numbers quoted above come from a local replay I wrote for development (not shipped here): it speaks
`agent-fun/bars-replay/v1` to `main.ts` through the vendored shim and resolves orders with the fill
model the protocol header documents — 10 bps fee, 5 bps slippage, constant-product impact against the
bar's open depth, orders decided on bar *k* filled at bar *k+1*'s open, positions flattened at the end
against the last close's depth. The dev windows are six overlapping 72-hour slices of
`dataset/bars/*.ndjson.gz`; the buy-and-hold comparison is the house baseline (an equal slice of every
symbol on the first bar it can trade, then hold).
