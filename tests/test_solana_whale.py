from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from paper_sim.models import Position, SolanaSwap, SolanaTokenSnapshot
from paper_sim.solana_whale import (
    WhaleCopyParams,
    did_copied_whale_sell,
    evaluate_whale_entry_signal,
    passes_token_safety,
    profile_whales_from_swaps,
)


def _make_snapshot(
    *,
    liquidity_usd: float = 120_000.0,
    buys_h1: int = 180,
    sells_h1: int = 95,
    age_minutes: float = 240.0,
    price_change_h1_pct: float = 14.5,
) -> SolanaTokenSnapshot:
    return SolanaTokenSnapshot(
        token_mint="9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC",
        base_symbol="SOLC",
        token_name="Solana Classic",
        pool_address="3EEzxPgc5z3Ezx1YmqmxYEko96hohke8DXpNQAq9qnTC",
        dex_id="raydium",
        price_usd=0.0020,
        liquidity_usd=liquidity_usd,
        volume_h24_usd=650_000.0,
        buys_h1=buys_h1,
        sells_h1=sells_h1,
        price_change_h1_pct=price_change_h1_pct,
        age_minutes=age_minutes,
    )


class SolanaWhaleStrategyTests(unittest.TestCase):
    def test_honeypot_and_low_liquidity_tokens_are_rejected(self) -> None:
        # Honeypot: 200 buys, 1 sell -> blocked
        honeypot = _make_snapshot(buys_h1=200, sells_h1=1)
        self.assertFalse(passes_token_safety(honeypot))

        # Low liquidity ($8k pool) -> blocked
        thin_pool = _make_snapshot(liquidity_usd=8_000.0)
        self.assertFalse(passes_token_safety(thin_pool))

        # Brand new 5-minute launch -> blocked
        too_young = _make_snapshot(age_minutes=5.0)
        self.assertFalse(passes_token_safety(too_young))

        # Healthy liquid token -> passes
        healthy = _make_snapshot()
        self.assertTrue(passes_token_safety(healthy))

    def test_mev_sandwich_bot_is_flagged_and_disqualified_from_copying(self) -> None:
        t0 = datetime(2026, 12, 22, 20, 0, 0, tzinfo=timezone.utc)
        swaps = [
            SolanaSwap(
                tx_hash="tx1",
                block_number=484700001,
                timestamp=t0,
                wallet_address="MEVBot111111111111111111111111111111111111",
                side="buy",
                token_mint="9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC",
                token_amount=1_500_000.0,
                token_price_usd=0.0020,
                volume_usd=3000.0,
                pool_address="pool1",
            ),
            # Dumps 4 seconds later -> classic sandwich / wash bot
            SolanaSwap(
                tx_hash="tx2",
                block_number=484700010,
                timestamp=t0 + timedelta(seconds=4),
                wallet_address="MEVBot111111111111111111111111111111111111",
                side="sell",
                token_mint="9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC",
                token_amount=1_500_000.0,
                token_price_usd=0.00205,
                volume_usd=3075.0,
                pool_address="pool1",
            ),
        ]
        profiles = profile_whales_from_swaps(swaps, {}, "SOLC")
        mev_prof = profiles["MEVBot111111111111111111111111111111111111"]
        self.assertTrue(mev_prof.is_flagged_mev_or_wash)
        self.assertLess(mev_prof.trust_score, 0.0)

        # Even if MEV bot buys $5,000 later, signal evaluator ignores it
        later_buy = [
            SolanaSwap(
                tx_hash="tx3",
                block_number=484700500,
                timestamp=t0 + timedelta(minutes=10),
                wallet_address="MEVBot111111111111111111111111111111111111",
                side="buy",
                token_mint="9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC",
                token_amount=2_500_000.0,
                token_price_usd=0.0020,
                volume_usd=5000.0,
                pool_address="pool1",
            )
        ]
        sig = evaluate_whale_entry_signal(
            snap=_make_snapshot(),
            swaps=later_buy,
            profiles=profiles,
            now_utc=t0 + timedelta(minutes=12),
        )
        self.assertIsNone(sig)

    def test_genuine_whale_cluster_triggers_copy_buy_and_detects_whale_exit(self) -> None:
        now = datetime(2026, 12, 22, 20, 15, 0, tzinfo=timezone.utc)
        swaps = [
            SolanaSwap(
                tx_hash="w1_buy",
                block_number=484701000,
                timestamp=now - timedelta(minutes=6),
                wallet_address="WhaleAlpha111111111111111111111111111111111",
                side="buy",
                token_mint="9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC",
                token_amount=1_200_000.0,
                token_price_usd=0.0020,
                volume_usd=2400.0,
                pool_address="pool1",
            ),
            SolanaSwap(
                tx_hash="w2_buy",
                block_number=484701050,
                timestamp=now - timedelta(minutes=3),
                wallet_address="WhaleBravo222222222222222222222222222222222",
                side="buy",
                token_mint="9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC",
                token_amount=1_000_000.0,
                token_price_usd=0.00205,
                volume_usd=2050.0,
                pool_address="pool1",
            ),
        ]
        profiles = profile_whales_from_swaps(swaps, {}, "SOLC")
        sig = evaluate_whale_entry_signal(
            snap=_make_snapshot(),
            swaps=swaps,
            profiles=profiles,
            now_utc=now,
            params=WhaleCopyParams(),
        )
        self.assertIsNotNone(sig)
        assert sig is not None
        self.assertEqual(sig.market, "solana_dex")
        self.assertEqual(sig.take_profit_pct, 80.0)
        self.assertIn("WhaleAlpha111111111111111111111111111111111", sig.meta["copied_whales"])

        # Now simulate our open position and test whale exit detection when WhaleAlpha sells
        pos = Position(
            id=1,
            portfolio_id=2,
            strategy_key="solana_whale_copy",
            market="solana_dex",
            symbol=sig.symbol,
            status="open",
            quantity=35000.0,
            notional_entry_usd=74.81,
            entry_price=0.0021,
            highest_price=0.0025,
            trail_pct=14.0,
            trailing_stop_price=0.00215,
            entry_reason=sig.reason,
            signal_meta=sig.meta,
            opened_at=now,
        )
        later_sell = SolanaSwap(
            tx_hash="w1_sell",
            block_number=484702000,
            timestamp=now + timedelta(minutes=10),
            wallet_address="WhaleAlpha111111111111111111111111111111111",
            side="sell",
            token_mint="9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC",
            token_amount=600_000.0,
            token_price_usd=0.0026,
            volume_usd=1560.0,
            pool_address="pool1",
        )
        seller = did_copied_whale_sell(pos, swaps + [later_sell], min_sell_usd=500.0)
        self.assertIsNotNone(seller)
        assert seller is not None
        self.assertIn("WhaleA", seller)


if __name__ == "__main__":
    unittest.main()
