from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone

from paper_sim.engine import EngineConfig, PaperTradingEngine
from paper_sim.models import (
    BookQuote,
    Candle,
    EntrySignal,
    Position,
    RunRecord,
    SolanaSwap,
    SolanaTokenSnapshot,
    WhaleWalletProfile,
)
from paper_sim.solana_client import SolanaPublicDexClient, make_dex_book_quote
from paper_sim.storage import StorageBackend

STRATEGY_KEY = "solana_whale_copy"
DISPLAY_NAME = "Solana DEX Whale Copy + Anti-Rug ($500 Paper)"
INITIAL_CASH_USD = 500.0

# Realistic Solana DEX swap costs:
# - 0.25% AMM LP fee per side (0.50% round-trip)
# - 35 bps (0.35%) block-latency + priority-tip + AMM price impact per side
SOLANA_DEX_ENGINE_CONFIG = EngineConfig(
    fee_rate=0.0025,
    slippage_bps=35.0,
    max_position_pct=0.15,
    max_open_positions=4,
    min_notional_usd=15.0,
    max_hold_hours=24.0,
)


@dataclass(frozen=True, slots=True)
class WhaleCopyParams:
    max_pools_to_scan: int = 10
    max_safe_pools_to_inspect_trades: int = 4
    min_swap_usd: float = 1000.0
    min_whale_net_buy_usd: float = 1500.0
    min_cluster_total_buy_usd: float = 3500.0
    signal_window_minutes: float = 20.0
    mev_flip_threshold_sec: float = 45.0
    min_liquidity_usd: float = 35_000.0
    rug_emergency_liquidity_usd: float = 10_000.0
    min_age_minutes: float = 45.0
    min_h1_buys: int = 15
    min_h1_sells: int = 8
    min_sell_to_buy_ratio: float = 0.15  # Blocks honeypots where nobody can sell
    min_h1_change_pct: float = -25.0
    max_h1_change_pct: float = 220.0
    proven_whale_trust_score: float = 12.0
    whale_exit_sell_usd: float = 500.0
    trail_pct: float = 14.0
    take_profit_pct: float = 80.0  # Mirrors +80% take-profit target


def passes_token_safety(
    snap: SolanaTokenSnapshot,
    params: WhaleCopyParams | None = None,
) -> bool:
    """Reject low-liquidity rugs, brand-new traps, honeypots, and blown-off tops."""
    cfg = params or WhaleCopyParams()
    if snap.liquidity_usd < cfg.min_liquidity_usd:
        return False
    if snap.age_minutes < cfg.min_age_minutes:
        return False
    if snap.buys_h1 < cfg.min_h1_buys or snap.sells_h1 < cfg.min_h1_sells:
        return False
    if (snap.sells_h1 / float(max(snap.buys_h1, 1))) < cfg.min_sell_to_buy_ratio:
        return False
    if not (cfg.min_h1_change_pct <= snap.price_change_h1_pct <= cfg.max_h1_change_pct):
        return False
    return True


def compute_trust_score(profile: WhaleWalletProfile) -> float:
    if profile.is_flagged_mev_or_wash:
        return -100.0
    win_bonus = profile.winning_roundtrips * 8.0
    loss_count = max(0, profile.completed_roundtrips - profile.winning_roundtrips)
    loss_penalty = loss_count * 6.0
    pnl_points = max(-30.0, min(50.0, profile.estimated_pnl_usd / 150.0))
    vol_points = min(12.0, profile.total_buy_volume_usd / 5000.0)
    return round(win_bonus - loss_penalty + pnl_points + vol_points, 4)


def profile_whales_from_swaps(
    swaps: list[SolanaSwap],
    existing: dict[str, WhaleWalletProfile],
    token_symbol: str,
    params: WhaleCopyParams | None = None,
) -> dict[str, WhaleWalletProfile]:
    """Update whale reputation and flag MEV/sandwich/wash wallets that flip inside <=45s."""
    cfg = params or WhaleCopyParams()
    by_wallet: dict[str, list[SolanaSwap]] = defaultdict(list)
    for sw in swaps:
        by_wallet[sw.wallet_address].append(sw)

    updated: dict[str, WhaleWalletProfile] = dict(existing)

    for wallet, w_swaps in by_wallet.items():
        w_swaps.sort(key=lambda s: (s.timestamp, s.block_number))
        prev_prof = updated.get(wallet)
        last_seen_cutoff = prev_prof.last_seen_at if prev_prof else None

        fresh_swaps = [
            s
            for s in w_swaps
            if last_seen_cutoff is None or s.timestamp > last_seen_cutoff
        ]
        if not fresh_swaps:
            continue

        prof = prev_prof or WhaleWalletProfile(wallet_address=wallet)
        buys = [s for s in w_swaps if s.side == "buy"]
        sells = [s for s in w_swaps if s.side == "sell"]

        # Detect MEV sandwich / wash bots: buy & sell in same block or within <=45 seconds
        for b in buys:
            for s in sells:
                dt_sec = abs((s.timestamp - b.timestamp).total_seconds())
                if b.block_number == s.block_number or dt_sec <= cfg.mev_flip_threshold_sec:
                    prof.is_flagged_mev_or_wash = True
                    break
            if prof.is_flagged_mev_or_wash:
                break

        prof.observed_swaps_count += len(fresh_swaps)
        fresh_buys = [s for s in fresh_swaps if s.side == "buy"]
        fresh_sells = [s for s in fresh_swaps if s.side == "sell"]
        prof.total_buy_volume_usd += sum(s.volume_usd for s in fresh_buys)

        # Estimate round-trip outcome if wallet both bought and sold (>45s apart) in window
        if not prof.is_flagged_mev_or_wash and buys and fresh_sells:
            first_buy = buys[0]
            valid_sells = [
                s
                for s in fresh_sells
                if (s.timestamp - first_buy.timestamp).total_seconds()
                > cfg.mev_flip_threshold_sec
            ]
            if valid_sells:
                total_buy_tok = sum(b.token_amount for b in buys)
                total_buy_usd = sum(b.volume_usd for b in buys)
                avg_buy_px = total_buy_usd / max(total_buy_tok, 1e-12)

                sold_tok = sum(s.token_amount for s in valid_sells)
                sold_usd = sum(s.volume_usd for s in valid_sells)
                avg_sell_px = sold_usd / max(sold_tok, 1e-12)

                matched_tok = min(total_buy_tok, sold_tok)
                est_pnl = matched_tok * (avg_sell_px - avg_buy_px)
                hold_sec = int((valid_sells[-1].timestamp - first_buy.timestamp).total_seconds())

                prof.completed_roundtrips += 1
                if est_pnl > 0:
                    prof.winning_roundtrips += 1
                prof.estimated_pnl_usd += est_pnl
                if prof.avg_hold_seconds == 0:
                    prof.avg_hold_seconds = hold_sec
                else:
                    prof.avg_hold_seconds = int((prof.avg_hold_seconds + hold_sec) / 2)

        prof.last_token_symbol = token_symbol
        prof.last_seen_at = max(s.timestamp for s in fresh_swaps)
        prof.trust_score = compute_trust_score(prof)
        updated[wallet] = prof

    return updated


def evaluate_whale_entry_signal(
    snap: SolanaTokenSnapshot,
    swaps: list[SolanaSwap],
    profiles: dict[str, WhaleWalletProfile],
    now_utc: datetime,
    params: WhaleCopyParams | None = None,
) -> EntrySignal | None:
    """Emit a copy-buy signal when trusted or clustered non-wash whales accumulate."""
    cfg = params or WhaleCopyParams()
    if not passes_token_safety(snap, cfg):
        return None

    window_sec = cfg.signal_window_minutes * 60.0
    recent = [
        s for s in swaps if 0.0 <= (now_utc - s.timestamp).total_seconds() <= window_sec
    ]
    if not recent:
        return None

    total_recent_buy_usd = 0.0
    total_recent_sell_usd = 0.0
    buy_by_wallet: dict[str, float] = defaultdict(float)
    sell_by_wallet: dict[str, float] = defaultdict(float)

    for sw in recent:
        prof = profiles.get(sw.wallet_address)
        if prof and prof.is_flagged_mev_or_wash:
            continue
        if sw.side == "buy":
            total_recent_buy_usd += sw.volume_usd
            buy_by_wallet[sw.wallet_address] += sw.volume_usd
        else:
            total_recent_sell_usd += sw.volume_usd
            sell_by_wallet[sw.wallet_address] += sw.volume_usd

    # Require clean net buying pressure across whales
    if total_recent_buy_usd < max(cfg.min_whale_net_buy_usd, total_recent_sell_usd * 1.8):
        return None

    conviction_whales: list[tuple[float, str, float]] = []
    proven_whales_count = 0

    for wallet, bought_usd in buy_by_wallet.items():
        if sell_by_wallet.get(wallet, 0.0) > 0.0:
            # Skip wallets already unloading in the same 20m window
            continue
        net_buy = bought_usd
        if net_buy < cfg.min_whale_net_buy_usd:
            continue
        prof = profiles.get(wallet)
        if prof and prof.is_flagged_mev_or_wash:
            continue
        t_score = prof.trust_score if prof else 0.0
        if prof and t_score >= cfg.proven_whale_trust_score and prof.winning_roundtrips >= 1:
            proven_whales_count += 1
        conviction_whales.append((t_score, wallet, net_buy))

    if not conviction_whales:
        return None

    conviction_whales.sort(key=lambda x: (x[0], x[2]), reverse=True)
    cluster_buy_usd = sum(item[2] for item in conviction_whales)

    has_proven_leader = proven_whales_count >= 1
    has_whale_cluster = (
        len(conviction_whales) >= 2 and cluster_buy_usd >= cfg.min_cluster_total_buy_usd
    )
    if not (has_proven_leader or has_whale_cluster):
        return None

    copied_wallets = [w for _, w, _ in conviction_whales[:5]]
    top_trust = conviction_whales[0][0]
    score = round((cluster_buy_usd / 500.0) + (proven_whales_count * 15.0) + top_trust, 3)

    mode_tag = "proven-whale" if has_proven_leader else f"{len(conviction_whales)}-whale-cluster"
    reason = (
        f"Solana {mode_tag} bought ${cluster_buy_usd:,.0f} in 20m | "
        f"liq ${snap.liquidity_usd:,.0f} | TP +{cfg.take_profit_pct:.0f}% / trail {cfg.trail_pct:.0f}%"
    )
    return EntrySignal(
        symbol=snap.position_symbol,
        market="solana_dex",
        trail_pct=cfg.trail_pct,
        take_profit_pct=cfg.take_profit_pct,
        reason=reason,
        score=score,
        meta={
            "token_mint": snap.token_mint,
            "token_name": snap.token_name,
            "pool_address": snap.pool_address,
            "dex_id": snap.dex_id,
            "liquidity_usd": round(snap.liquidity_usd, 2),
            "whale_cluster_buy_usd": round(cluster_buy_usd, 2),
            "copied_whales": copied_wallets,
            "top_whale_trust_score": round(top_trust, 2),
        },
    )


def did_copied_whale_sell(
    position: Position,
    swaps: list[SolanaSwap],
    min_sell_usd: float = 500.0,
) -> str | None:
    """Return wallet short-tag if any copied whale sold after our entry timestamp."""
    tracked = set(position.signal_meta.get("copied_whales") or [])
    if not tracked:
        return None

    sold_by_whale: dict[str, float] = defaultdict(float)
    for sw in swaps:
        if sw.side == "sell" and sw.wallet_address in tracked and sw.timestamp > position.opened_at:
            sold_by_whale[sw.wallet_address] += sw.volume_usd

    for wallet, sold_usd in sold_by_whale.items():
        if sold_usd >= min_sell_usd:
            return f"{wallet[:6]}..(${sold_usd:.0f})"
    return None


def run_solana_whale_cycle(
    storage: StorageBackend,
    client: SolanaPublicDexClient | None = None,
    engine: PaperTradingEngine | None = None,
    params: WhaleCopyParams | None = None,
) -> RunRecord:
    api = client or SolanaPublicDexClient()
    sim = engine or PaperTradingEngine(SOLANA_DEX_ENGINE_CONFIG)
    cfg = params or WhaleCopyParams()
    now_utc = datetime.now(timezone.utc)

    portfolio = storage.get_or_create_portfolio(
        strategy_key=STRATEGY_KEY,
        display_name=DISPLAY_NAME,
        initial_cash_usd=INITIAL_CASH_USD,
    )
    open_positions = storage.list_open_positions(STRATEGY_KEY)

    trending_pools = api.fetch_trending_pools(max_pools=cfg.max_pools_to_scan)
    open_mints = [
        str(p.signal_meta.get("token_mint", ""))
        for p in open_positions
        if p.signal_meta.get("token_mint")
    ]
    trending_mints = [str(p["token_mint"]) for p in trending_pools]
    all_mints = list(dict.fromkeys(open_mints + trending_mints))

    snapshots = api.fetch_token_snapshots(all_mints, now_utc=now_utc)
    quotes: dict[str, BookQuote] = {}
    for mint, snap in snapshots.items():
        quotes[snap.position_symbol] = make_dex_book_quote(
            snap.position_symbol,
            snap.price_usd,
            snap.liquidity_usd,
        )

    swaps_by_pool: dict[str, list[SolanaSwap]] = {}

    # Step 1: Evaluate exits on all open Solana DEX positions (rug guard + whale-sell exit + trailing/+80% TP)
    closed_count = 0
    closed_notes: list[str] = []
    still_open: list[Position] = []

    for pos in open_positions:
        mint = str(pos.signal_meta.get("token_mint", ""))
        pool_addr = str(pos.signal_meta.get("pool_address", ""))
        snap = snapshots.get(mint)

        # Rug-pull / liquidity drain guard
        if snap is None:
            # "No data" is not "worth zero": hold, and write off only after hours of silence.
            if sim.handle_missing_data(portfolio, pos, now_utc):
                closed_count += 1
                closed_notes.append(f"EXIT {pos.symbol} ({pos.exit_reason})")
            else:
                still_open.append(pos)
            storage.update_position(pos)
            continue
        pos.data_missing_since = None
        if snap.liquidity_usd < cfg.rug_emergency_liquidity_usd:
            rug_fill = max(snap.price_usd * 0.70, 1e-12)
            sim._close_position(portfolio, pos, rug_fill, "liquidity_rug_guard", now_utc)
            storage.update_position(pos)
            closed_count += 1
            pnl = pos.net_pnl_usd or 0.0
            closed_notes.append(f"RUG-EXIT {pos.symbol} ({pnl:+.2f} USD)")
            continue

        quote = make_dex_book_quote(pos.symbol, snap.price_usd, snap.liquidity_usd)
        quotes[pos.symbol] = quote

        active_pool = pool_addr or snap.pool_address
        if active_pool and mint:
            if active_pool not in swaps_by_pool:
                try:
                    swaps_by_pool[active_pool] = api.fetch_pool_whale_swaps(
                        active_pool,
                        mint,
                        min_volume_usd=cfg.whale_exit_sell_usd,
                    )
                except RuntimeError:
                    swaps_by_pool[active_pool] = []
            seller_tag = did_copied_whale_sell(
                pos,
                swaps_by_pool[active_pool],
                min_sell_usd=cfg.whale_exit_sell_usd,
            )
            if seller_tag is not None:
                slip_sell = 1.0 - (sim.config.slippage_bps / 10_000.0)
                fill_px = max(quote.bid_price * slip_sell, 1e-12)
                sim._close_position(
                    portfolio,
                    pos,
                    fill_px,
                    f"whale_exit({seller_tag})",
                    now_utc,
                )
                storage.update_position(pos)
                closed_count += 1
                pnl = pos.net_pnl_usd or 0.0
                closed_notes.append(f"WHALE-SELL {pos.symbol} ({pnl:+.2f} USD)")
                continue

        minutes: list[Candle] = []
        if active_pool:
            try:
                minutes = api.fetch_pool_ohlcv_1m(active_pool)
            except RuntimeError:
                minutes = []
        was_closed = sim.apply_new_candles(portfolio, pos, minutes, now_utc)
        if not was_closed:
            _, was_closed, _ = sim.evaluate_open_position(
                portfolio,
                pos,
                quote,
                quote.bid_price,
                quote.bid_price,
                now_utc,
                raise_stop=not minutes,
            )
        storage.update_position(pos)
        if was_closed:
            closed_count += 1
            pnl = pos.net_pnl_usd or 0.0
            closed_notes.append(f"EXIT {pos.symbol} ({pos.exit_reason}: {pnl:+.2f} USD)")
        else:
            still_open.append(pos)

    # Step 2: Pre-filter pools via batched DexScreener safety checks BEFORE calling
    # rate-limited GeckoTerminal /trades endpoint on shared cloud runner IPs.
    safe_pools: list[dict[str, object]] = []
    for pool_info in trending_pools:
        t_mint = str(pool_info["token_mint"])
        snap = snapshots.get(t_mint)
        if snap is not None and passes_token_safety(snap, cfg):
            safe_pools.append(pool_info)
        if len(safe_pools) >= cfg.max_safe_pools_to_inspect_trades:
            break

    inspected_pools: list[dict[str, object]] = []
    for pool_info in safe_pools:
        p_addr = str(pool_info["pool_address"])
        t_mint = str(pool_info["token_mint"])
        if p_addr not in swaps_by_pool:
            try:
                swaps_by_pool[p_addr] = api.fetch_pool_whale_swaps(
                    p_addr,
                    t_mint,
                    min_volume_usd=cfg.min_swap_usd,
                )
                inspected_pools.append(pool_info)
            except RuntimeError:
                # Graceful degradation if shared GitHub runner IP hits 429 on later pool
                break
        else:
            inspected_pools.append(pool_info)

    all_seen_wallets = list(
        dict.fromkeys(
            sw.wallet_address
            for pool_swaps in swaps_by_pool.values()
            for sw in pool_swaps
        )
    )
    whale_profiles = storage.get_whale_wallets(all_seen_wallets)
    dirty_wallets: dict[str, WhaleWalletProfile] = {}

    signals: list[EntrySignal] = []
    open_syms = {p.symbol for p in still_open}

    for pool_info in inspected_pools:
        p_addr = str(pool_info["pool_address"])
        t_mint = str(pool_info["token_mint"])
        snap = snapshots.get(t_mint)
        pool_swaps = swaps_by_pool.get(p_addr, [])
        tok_sym = snap.base_symbol if snap else str(pool_info.get("name", "SPL"))

        updated_map = profile_whales_from_swaps(
            swaps=pool_swaps,
            existing=whale_profiles,
            token_symbol=tok_sym,
            params=cfg,
        )
        for w_addr, prof in updated_map.items():
            whale_profiles[w_addr] = prof
            dirty_wallets[w_addr] = prof

        if snap is None or snap.position_symbol in open_syms:
            continue
        if len(still_open) >= sim.config.max_open_positions:
            continue

        sig = evaluate_whale_entry_signal(
            snap=snap,
            swaps=pool_swaps,
            profiles=whale_profiles,
            now_utc=now_utc,
            params=cfg,
        )
        if sig is not None:
            # Watch the pool the whales traded in; that is where their exit will show up.
            sig.meta["pool_address"] = p_addr
            signals.append(sig)

    if dirty_wallets:
        storage.upsert_whale_wallets(list(dirty_wallets.values()))

    signals.sort(key=lambda s: s.score, reverse=True)

    opened_count = 0
    opened_notes: list[str] = []
    for sig in signals:
        if len(still_open) >= sim.config.max_open_positions:
            break
        quote = quotes.get(sig.symbol)
        if quote is None:
            continue
        equity_now = sim.compute_equity(portfolio, still_open, quotes)
        new_pos = sim.open_position(
            portfolio=portfolio,
            signal=sig,
            quote=quote,
            current_equity_usd=equity_now,
            open_positions=still_open,
            now_utc=now_utc,
        )
        if new_pos is not None:
            saved_pos = storage.insert_position(new_pos)
            still_open.append(saved_pos)
            opened_count += 1
            opened_notes.append(f"COPY-BUY {sig.symbol} @ {saved_pos.entry_price:.6g}")

    final_equity = sim.compute_equity(portfolio, still_open, quotes)
    storage.update_portfolio(portfolio)

    flagged_mev = sum(1 for p in dirty_wallets.values() if p.is_flagged_mev_or_wash)
    notes = closed_notes + opened_notes
    note_str = "; ".join(notes) if notes else "No qualified whale cluster entries this cycle"
    summary = (
        f"Scanned {len(trending_pools)} Solana pools ({len(inspected_pools)} passed safety, "
        f"{len(dirty_wallets)} whales profiled, {flagged_mev} MEV/wash blocked) | "
        f"Open: {len(still_open)} | Equity: ${final_equity:.2f} "
        f"(Cash: ${portfolio.cash_usd:.2f}, Fees: ${portfolio.total_fees_usd:.4f}) | {note_str}"
    )

    run_rec = RunRecord(
        portfolio_id=portfolio.id,
        strategy_key=STRATEGY_KEY,
        scanned_count=len(trending_pools),
        opened_count=opened_count,
        closed_count=closed_count,
        open_positions_count=len(still_open),
        cash_usd=portfolio.cash_usd,
        equity_usd=final_equity,
        status="ok",
        summary=summary,
    )
    storage.insert_run(run_rec)
    return run_rec
