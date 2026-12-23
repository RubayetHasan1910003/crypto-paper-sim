from __future__ import annotations

import argparse
import sys
import traceback

from paper_sim.binance_momentum import run_binance_momentum_cycle
from paper_sim.solana_whale import run_solana_whale_cycle
from paper_sim.storage import MemoryStorage


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="paper-sim",
        description="Modular Crypto Paper-Trading Simulator (Binance Spot & Solana DEX Whales)",
    )
    parser.add_argument(
        "--strategy",
        choices=["all", "binance_momentum_15m", "solana_whale_copy"],
        default="all",
        help="Paper-trading strategy to execute (defaults to 'all').",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Default and only mode: live public data, in-memory books. The live portfolio is written "
        "solely by the Supabase Edge Function, so two runtimes can never trade the same cash.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    storage = MemoryStorage()

    runners = []
    if args.strategy in ("all", "binance_momentum_15m"):
        runners.append(("binance_momentum_15m", run_binance_momentum_cycle))
    if args.strategy in ("all", "solana_whale_copy"):
        runners.append(("solana_whale_copy", run_solana_whale_cycle))

    failures = 0
    for name, fn in runners:
        try:
            result = fn(storage=storage)
            print(f"[{name}] [{result.status.upper()}] {result.summary}")
        except Exception as exc:
            failures += 1
            print(f"[{name}] [ERROR] {exc}", file=sys.stderr)
            traceback.print_exc()

    return 1 if failures == len(runners) else 0


if __name__ == "__main__":
    sys.exit(main())
