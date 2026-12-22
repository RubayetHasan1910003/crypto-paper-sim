# Crypto Paper Simulator

A modular, strictly-typed crypto paper-trading simulator designed for realistic cost and execution modeling (bid-ask spread, adverse slippage, exchange fees, and hardcoded position-size limits).

## Architecture

- `src/paper_sim/engine.py` — Shared `PaperTradingEngine` enforcing max 15% equity per trade, max 4 concurrent open positions, realistic entry/exit fee deduction (0.10% per side), adverse slippage (5 bps), and upward-only ratcheting trailing stops.
- `src/paper_sim/binance_client.py` — Keyless public market-data client using Binance's global `data-api.binance.vision` endpoint so cloud runners work without US IP geoblocking.
- `src/paper_sim/binance_momentum.py` — Phase 1 strategy: 15-minute closed-candle momentum breakout + volume surge + RSI exhaustion filter + ATR-based trailing stop.
- `src/paper_sim/storage.py` — Storage abstraction supporting Supabase PostgREST (`SUPABASE_URL` + `SUPABASE_SECRET_KEY`) and keyless local `--dry-run` testing.
- `supabase/migrations/001_init_paper_trading_simulator.sql` — Postgres 17 schema with Row-Level Security and the `sim_scoreboard` summary view.

## Running Locally (Zero Dependencies, Zero Keys Needed)

```bash
PYTHONPATH=src python -m unittest discover -s tests -v
PYTHONPATH=src python -m paper_sim --strategy binance_momentum_15m --dry-run
```

## Cloud Automation (GitHub Actions + Supabase)

Add two repository secrets in GitHub (`Settings -> Secrets and variables -> Actions`):

- `SUPABASE_URL`
- `SUPABASE_SECRET_KEY`

The workflow `.github/workflows/binance_paper_sim.yml` runs automatically every 15 minutes and can also be triggered manually via **Run workflow**.

> Disclaimer: Educational paper-trading simulation only. Never places real orders or accepts exchange API keys.
