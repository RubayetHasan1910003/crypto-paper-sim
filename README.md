# Crypto Paper Simulator (Binance Spot Momentum + Solana DEX Whale Copy)

A zero-dependency, modular, strictly-typed crypto paper-trading simulator modeling realistic execution costs (bid-ask spread, AMM slippage, exchange/LP swap fees, and hardcoded position-size limits).

## Strategies

1. `binance_momentum_15m` — Scans liquid Binance Spot USDT pairs (majors + memecoins + top 24h movers) via `data-api.binance.vision` for volume-backed 15m candle breakouts with pre-breakout RSI exhaustion filtering and ATR-based ratcheting trailing stops (`0.10%` fee/side, `5 bps` slippage).
2. `solana_whale_copy` — Profiles live `$1,000+` whale wallets across active Solana DEX pools (GeckoTerminal + DexScreener public APIs, zero wallet or API keys required), blocks MEV/sandwich/wash bots (`<=45s` round-trip flippers) and honeypots/thin-liquidity rugs, copies high-conviction whale accumulation, and exits at `+80%`, `14%` trailing stop, rug-liquidity drain, or **as soon as a copied whale starts selling** (`0.25%` DEX LP fee/side, `35 bps` latency/impact slippage).

## Running Locally (Zero Dependencies, Zero Keys Needed)

```bash
PYTHONPATH=src python -m unittest discover -s tests -v
PYTHONPATH=src python -m paper_sim --strategy all --dry-run
```

## Cloud Automation (GitHub Actions + Supabase)

Configured repository secrets in GitHub (`Settings -> Secrets and variables -> Actions`):

- `SUPABASE_URL`
- `SUPABASE_SECRET_KEY`

The workflow `.github/workflows/binance_paper_sim.yml` runs both strategies automatically every 15 minutes and updates `sim_scoreboard`, `sim_positions`, `sim_whale_wallets`, and `sim_runs` in Supabase.

> Disclaimer: Educational paper-trading simulation only. Never places real orders or accepts exchange/wallet private keys.
