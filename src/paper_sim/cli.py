from __future__ import annotations

import argparse
import sys

from paper_sim.binance_momentum import run_binance_momentum_cycle
from paper_sim.storage import MemoryStorage, StorageBackend, SupabaseRestStorage


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="paper-sim",
        description="Modular Crypto Paper-Trading Simulator",
    )
    parser.add_argument(
        "--strategy",
        choices=["binance_momentum_15m"],
        default="binance_momentum_15m",
        help="Paper-trading strategy to execute.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Run against live market data using in-memory storage (no Supabase credentials required).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    storage: StorageBackend
    if args.dry_run:
        storage = MemoryStorage()
    else:
        storage = SupabaseRestStorage.from_env()

    if args.strategy == "binance_momentum_15m":
        result = run_binance_momentum_cycle(storage=storage)
        print(f"[{result.status.upper()}] {result.summary}")
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
