# Rocket Sniper III — $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/iqbalbeladaz/sprint-6h-solana-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/iqbalbeladaz/sprint-6h-solana-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper trading bot for pump.fun bonding curves, entered in the
[make.fun bounty "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot"](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
($2, winner takes all, deadline 1 Dec 2026 18:15 WIB). The bot trades 10 SOL
of paper money on a 6-hour replay of Solana memecoin data
(`agent-fun/replay/v2`), ranked on net PnL above holding cash. It runs on
Node 22 with zero dependencies: `node /bot/main.ts`.

## Strategy

Backtesting the kit's 24h dev window (1,222 coins) shows a coin's whole
launch spike happens in its first 1–3 slots, so indiscriminate sniping buys
the top and loses to the 1.25%-per-side curve fee — all three kit pilot
baselines lose on dev. The only durable edge is **momentum continuation on
the extreme tail**:

- **Entry** — only coins that already ran **+90% over create price within
  their first 3 slots**, with ≥1 SOL bought, creator buys ≤0.2 SOL, exactly
  **2 distinct non-creator buyers** (one buyer is usually the dev's cluster,
  three or more is a bundle waiting to dump), creator not sold, real SOL
  reserve ≥0.3. Stake 0.15 SOL per rocket, buys capped at 100 bps slippage
  so fills only land on a plateau.
- **Exits, tight** — 2% stop loss, 5% trailing stop armed at +3%, 300-slot
  max hold, immediate exit when the creator sells. Rockets spike and dump
  fast; the bot takes the spike and leaves.
- **Guardrail pacing** — the run must end with ≥20 coins on round trips of
  0.01 SOL or more, but the rocket filter only finds ~5 rockets a day, so
  the bot tops up with 0.01 SOL probe round trips on liquid coins until it
  counts 25 coins. Probes switch on from elapsed time (1h into the window),
  never from a fraction of a 24h window, so the 6h final window still gets
  them. One probe costs ~0.0005 SOL, so the insurance is almost free.

## Results (local sim, kit's dev window)

| Variant | Net PnL | Coins |
| --- | --- | --- |
| Rocket Sniper III (shipped) | **+0.0919 SOL** | 29 |
| Same, 35-coin probe target | +0.0860 SOL | 39 |
| Same, 20-coin probe target | +0.0951 SOL | 24 |
| Kit pilot sniper baseline | −0.423 SOL | — |
| Kit pilot momentum baseline | −9.454 SOL | — |
| Kit pilot reversion baseline | −4.369 SOL | — |
| Hold cash | 0.000 SOL | 0 |

6-hour slices of the dev window (proxy for the 6h final window): −0.0008 /
−0.0278 / +0.0555 / −0.0119 SOL, with 25–27 coins in every slice — above
the 20-coin guardrail in all of them. The 20-coin probe target scores a
touch higher on dev but lands exactly on the guardrail in two slices, so
25 is the safer winning trade-off.

Parameter sweeps (32 variants on the full dev window): adding to rockets
(−0.067 SOL) and loosening the entry filter (1–3 buyers: +0.072 SOL;
+100% runup: +0.068 SOL) all lose; stake, trail, hold and stop levels do
not move the result because fills are capped at 1% of real reserve and
rockets gap through stops in a single slot.

## Files

- `main.ts` — entrypoint (`node /bot/main.ts`, Node 22, no dependencies)
- `strategy.ts` — the strategy (integer-lamports bigint math, no floats near
  a price; deterministic: no clock, no randomness, no I/O)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim,
  vendored byte for byte

## License

MIT — see [LICENSE](LICENSE).
