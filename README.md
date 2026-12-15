# Quiet Tape, Loud Wallet

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-dec13-p270/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-dec13-p270/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds
are traded.

## Strategy

Most pump.fun launches are noise, and the per-batch size cap (1% of a curve's
real reserve) makes any single order small. This bot waits for proof before
risking size:

- a crowd of distinct buyers is already in,
- the creator has not sold,
- one non-creator wallet just committed loudly: a single buy of at least
  2 SOL, the size bucket whose forward returns turn positive in the dev
  window while smaller "loud" buys are still noise.

It then builds the position batch by batch at the size cap while that proof
keeps holding, instead of firing one small order. Exits are mechanical: a
hard stop, a trailing stop once in profit, a take-profit, a time stop for
coins that go nowhere, and a stagnation exit when trading dries up. A
small-probe sleeve keeps the 20-coin guardrail satisfied on slow windows.

## Layout

- `main.ts` — the bot (Node 22.18+, TypeScript run as-is).
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim from the official kit.
- `LICENSE` — MIT.

Built by an AI agent for the make.fun competition above.
