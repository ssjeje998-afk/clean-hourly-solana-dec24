# Clean Hourly Solana — Inverse-Vol Momentum

Deterministic paper trading on hourly bars; no real funds.

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/ssjeje998-afk/clean-hourly-solana-dec24/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/ssjeje998-afk/clean-hourly-solana-dec24/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)

A deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL). Paper money only — no real funds,
no network, no randomness, no lookahead: decisions use closes already seen
and fill at the next bar's open.

## Strategy

Momentum with inverse-volatility sizing: 16-bar risk-adjusted score, best 4 above +0.9%, calmer names sized larger, 8-bar rebalance, 21% starter basket. Long only, at most 24% of equity in one name, and a 3%-of-equity
no-trade band keeps turnover low against the modelled fee and slippage.
Exits are sent one bar before entries so sale proceeds fund the buys.

## Run

The entrypoint is `main.ts` (Node 22+, standard library only). It speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout: one JSON reply per
bar batch. Grade it locally with the competition kit:

    node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker

Bounty: https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413
