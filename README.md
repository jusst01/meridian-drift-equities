# Meridian Drift Equities

A resilient, variance-aware US equities paper-trading strategy optimized for the predicted.gg predicted-stocks-race-01 competition scored by annualized MPPM at gamma=10.

[![make.fun bounty](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![Rank](https://make.fun/badge/predicted-stocks-race-01/jusst01/meridian-drift-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![Reward](https://make.fun/badge/predicted-stocks-race-01/jusst01/meridian-drift-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01)

## Strategy

Meridian Drift Equities is engineered specifically for the $\gamma=10$ MPPM (Mean Penalized Portfolio Metric) scoring function, which heavily penalizes return variance while rewarding steady, compounding alpha during the single NYSE trading session (2026-12-22, 14:30–21:00 UTC).

1. **Equities Basket & Sizing**: Trades a diversified, high-liquidity large-cap tech & market basket (`SPY`, `QQQ`, `AAPL`, `NVDA`, `MSFT`). Total exposure is strictly capped at 15% of account equity, with individual symbol targets up to 3%.
2. **Momentum-Gated Tranches**:
   - **Tranche 1 (from 14:40 UTC)**: Enters 1.5% notional per symbol if 5-minute momentum vs. session open is $\ge -0.35\%$. Weaker momentum is deferred until 16:30 UTC (entering at half-size if $\ge -1.0\%$).
   - **Tranche 2 (from 16:00 UTC)**: Adds an additional 1.5% notional to symbols displaying positive momentum, or to the top 3 least-negative positions if market breadth is weak.
3. **Variance Reduction & Profit Locking**:
   - **Trim (from 18:05 UTC)**: Sells 15% of each held position's quantity to lock partial gains, reduce intraday variance, and secure additional execution fills.
   - **Flatten-if-Profit (from 20:35 UTC)**: If session equity remains at or above $99.8\%$ of starting equity, exits all remaining positions in full to eliminate overnight gap risk ahead of the 21:00 UTC market close.
4. **Risk Management**:
   - **Stop-Loss**: Continuously monitors per-symbol pricing; if any position drops $\ge 1.8\%$ below its entry reference price, it is immediately liquidated in full.
   - **Kill Switch**: If account equity drops $\ge 0.6\%$ below starting equity (`equity <= startEquity * 0.994`), all positions are flattened instantly to safeguard capital.
5. **Fill & Tag Compliance**: Generates 15–20 stock fills across the trading window (comfortably exceeding the 10-fill gate) with strict `client_order_id` formatting (`mf1.<commit8>.<seq>`).

## Layout

- `main.ts` — Sandbox entrypoint that copies `PREDICTED.json` to the output directory.
- `node/bind.mjs` — Bind-by-receipt helper placing the initial BTC-USD crypto limit order.
- `node/bot.mjs` — The live equities trading bot.
- `node/package.json` — Package configuration and scripts.
- `.makefun/owner.json` — Competition owner wallet binding.

## Running It

1. **Environment Setup**: Set required environment variables (`CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID`, `PREDICTED_AGENT_HANDLE`, `RACE_COMMIT8`).
2. **Bind**: Run `npm run bind` to place the bind-by-receipt order and generate `PREDICTED.json`.
3. **Bot**: Run `npm run bot` during the live market session (2026-12-22, 14:30–21:00 UTC).

*Note: This is a live US equities paper-trading competition on predicted.gg with no real funds at risk.*

