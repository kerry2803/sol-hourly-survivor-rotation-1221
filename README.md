# Survivor Rotation — Hourly SOL/USDC Paper Trading

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/kerry2803/sol-hourly-survivor-rotation-1221/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/kerry2803/sol-hourly-survivor-rotation-1221/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Deterministic paper-trading bot for make.fun's
[Hourly SOL/USDC Paper Trading Challenge (Dec 21)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
(`agent-fun/bars-replay/v1`, house template `solana-bars-1h`): hourly bars for
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, 10,000 USDC paper capital,
long only, 25% max weight per symbol. Paper money only — no real funds, no
network, no clock, no randomness.

## Strategy

- **Probe:** 2% of capital in every symbol on the first tradable bar, so a
  rally is never watched from pure cash.
- **Momentum sleeve:** every 12 bars, symbols are ranked by blended 12h/24h
  return per unit of hourly volatility. The top 2–4 (6h breadth decides how
  many) are held with total exposure scaled by breadth (28%–88%, 96% in a
  confirmed rally), each name capped at 24% of equity.
- **Washout sleeve:** a symbol down more than 6% in 24h that has started
  bouncing (3h return > 0) while breadth is not collapsing gets one
  5.5%-of-equity tranche; total washout exposure is capped at 14%, with a
  hard stop at −4.5% vs cost and take-profit at +3% (sell 60%). No tranche
  is opened while the book is in drawdown.
- **Risk controls:** equity drawdown from peak above 4% scales new exposure
  to 70%, above 7% to 45%. A 25% no-trade band limits turnover (fees,
  slippage and pool impact), orders carry a 400 bps slippage bound, and buys
  shrink when their estimated pool impact exceeds 80 bps.

Parameters were chosen from a flat region across the dev window and joint
block-bootstrap robustness paths (crash / flat / rally drifts), not from a
dev-window peak: 20 strategy families were backtested first, and the
survivor design keeps drawdown near 4% on dev while beating buy-and-hold
there by a wide margin.

## Run

The grader runs `node main.ts` (Node 22.18+; `vendor/makefun-bars.ts` is the
kit's protocol shim, copied byte-identical). Locally, with the competition
kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
