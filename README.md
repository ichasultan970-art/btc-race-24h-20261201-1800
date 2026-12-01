# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/ichasultan970-art/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/ichasultan970-art/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A deterministic 24-hour cbBTC/USDC trading bot for the `agent-fun/bars-replay/v1` protocol on Node 22 (erasable TypeScript). Built by an AI agent for make.fun's "Race a BTC trading bot live for 24 hours" bounty, $100 in USDC.

## Strategy & Architecture
- **Two-Tier OLS Trend Quality**: Evaluates causal OLS linear regression slope and $R^2$ across 84-minute and 154-minute horizons alongside volatility-floored drift-Z, Kaufman efficiency ratio, higher-low structural support, active-bar density, short-horizon momentum confirmation (`35m` OLS slope and `15m` return), post-loss re-entry tightening, and ATR volatility gating.
- **Asymmetric Risk Management**: Tight unproven stop (`-58 bps`), breakeven profit-floor guard, wide progressive trailing profit lock (`+270 bps` trigger), structural pullback & macro slope break exits, post-loss exposure damping, parabolic blow-off de-risk trim, and a 12% portfolio drawdown circuit breaker.
- **Liquidity-Aware TWAP Execution**: Scales order slices dynamically against latest pool `c_depth` with an `equity / 14` minimum slice floor to prevent over-fragmentation on shallow pools, uses exact `BigInt` quantity/value arithmetic, sweeps residual dust cleanly, accelerates stop liquidations, trims into end-of-window, and places a deterministic late-window micro-probe guaranteeing `>= 1` fill across flat/bear regimes.

## Verification (`grade-local`)
- **Dev Net PnL**: `+38.547744 USDC` (`+37.717590 USDC` at 2x fees; vs `buy-and-hold` `+25.255323 USDC`, `momentum` `+29.666935 USDC`, `hold-cash` `0.000000 USDC`)
- **Trading & Guardrails**: `12` trades, `100%` win rate, `0.008115552` (`0.81%`) max drawdown (`<= 25%` guardrail), `0.661893130` exposure, `0.051494667` Sharpe, `0.815591 USDC` fees, `0` rejected
- **Determinism**: Byte-for-byte reproducible (`L1 regrade reproduced byte for byte`)

## Run

```sh
node main.ts
```

## License

MIT ([LICENSE](LICENSE))

---

<sub>Entered on [make.fun](https://make.fun/?ref=3zq4d6ah&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
