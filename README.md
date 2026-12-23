# Crypto Paper Simulator (Binance Spot Momentum + Solana DEX Whale Copy)

A zero-dependency, modular, strictly-typed crypto paper-trading simulator modeling realistic execution costs (bid-ask spread, AMM slippage, exchange/LP swap fees, and hardcoded position-size limits).

## Strategies

1. `binance_momentum_15m` — Scans liquid Binance Spot USDT pairs (majors + memecoins + top 24h movers) via `data-api.binance.vision` for volume-backed 15m closed-candle breakouts with pre-breakout RSI exhaustion filtering and ATR-based ratcheting trailing stops (`0.10%` fee/side, `5 bps` slippage).
2. `solana_whale_copy` — Profiles live `$1,000+` whale wallets across active Solana DEX pools (GeckoTerminal + DexScreener public APIs, zero wallet or API keys required), blocks MEV/sandwich/wash bots (`<=45s` or same-block round-trip flippers) and honeypots/thin-liquidity rugs, copies high-conviction whale accumulation, and exits at `+80%`, `14%` trailing stop, rug-liquidity drain (`<$10k`), or **as soon as a copied whale starts selling** (`0.25%` DEX LP fee/side, `35 bps` latency/impact slippage).

## Dual-Runtime Layout

- `supabase/functions/paper-sim/index.ts` — Production TypeScript/Deno Supabase Edge Function triggered every **3 minutes** (`*/3 * * * *`) by Postgres `pg_cron` + `pg_net`, authenticated via a 256-bit token stored in Supabase Vault (`rpc/verify_cron_token`).
- `src/paper_sim/` — Zero-dependency Python 3.11+ package + CLI (`python -m paper_sim --strategy all --dry-run`) and unit test suite (`tests/`), used for local dry-runs, CI verification, and manual GitHub Actions `workflow_dispatch` runs.
- `supabase/migrations/` — Sequential Postgres 17 migrations (`001` core tables/RLS/`sim_scoreboard` view, `002` `sim_whale_wallets`, `003` `pg_cron` + `pg_net` + Vault auth + 14-day `sim_runs` log pruning).

## Running Locally (Zero Dependencies, Zero Keys Needed)

```bash
PYTHONPATH=src python -m unittest discover -s tests -v
PYTHONPATH=src python -m paper_sim --strategy all --dry-run
```

> Disclaimer: Educational paper-trading simulation only. Never places real orders or accepts exchange/wallet private keys.
