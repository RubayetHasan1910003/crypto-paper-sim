import { round4 } from "./engine.ts";
import type { DexSwap, WhaleLot, WhaleProfile } from "./types.ts";

const MEV_FLIP_MS = 45_000;
/** A lot counts as sold once 90% of its largest size is gone; dust should not keep it open. */
const LOT_DUST_FRACTION = 0.10;
const LOT_LOSS_FRACTION = 0.50;
const LOT_STALE_MS = 24 * 3600_000;
const LOT_VANISHED_MS = 48 * 3600_000;

export const lotKey = (wallet: string, mint: string): string => `${wallet}|${mint}`;

export function computeTrustScore(p: WhaleProfile): number {
  if (p.is_flagged_mev_or_wash) return -100.0;
  const winBonus = p.winning_roundtrips * 8.0;
  const lossPenalty = Math.max(0, p.completed_roundtrips - p.winning_roundtrips) * 6.0;
  const pnlPts = Math.max(-30, Math.min(50, p.estimated_pnl_usd / 150.0));
  const volPts = Math.min(12, p.total_buy_volume_usd / 5000.0);
  return round4(winBonus - lossPenalty + pnlPts + volPts);
}

/** At least 5 won trades, no more losses than wins, a net profit, and serious money put in. */
export const isProvenWhale = (p: WhaleProfile | undefined): boolean =>
  p !== undefined && !p.is_flagged_mev_or_wash && p.trust_score >= 12.0 && p.winning_roundtrips >= 5 &&
  p.winning_roundtrips * 2 >= p.completed_roundtrips && p.estimated_pnl_usd > 0 &&
  p.total_buy_volume_usd >= 10_000;

function newProfile(wallet: string): WhaleProfile {
  return {
    wallet_address: wallet,
    observed_swaps_count: 0,
    completed_roundtrips: 0,
    winning_roundtrips: 0,
    estimated_pnl_usd: 0,
    total_buy_volume_usd: 0,
    avg_hold_seconds: 0,
    is_flagged_mev_or_wash: false,
    trust_score: 0,
    last_token_symbol: null,
    last_seen_at: null,
  };
}

function clearLot(lot: WhaleLot): void {
  lot.open_tokens = 0;
  lot.open_cost_usd = 0;
  lot.bought_tokens = 0;
  lot.realized_pnl_usd = 0;
  lot.opened_at = null;
  lot.last_buy_at = null;
  lot.price_missing_since = null;
}

function completeRoundtrip(prof: WhaleProfile, lot: WhaleLot, pnlUsd: number, endMs: number): void {
  const holdSec = lot.opened_at ? Math.max(0, Math.trunc((endMs - Date.parse(lot.opened_at)) / 1000)) : 0;
  prof.avg_hold_seconds = Math.trunc(
    (prof.avg_hold_seconds * prof.completed_roundtrips + holdSec) / (prof.completed_roundtrips + 1),
  );
  prof.completed_roundtrips += 1;
  if (pnlUsd > 0) prof.winning_roundtrips += 1;
  prof.estimated_pnl_usd = round4(prof.estimated_pnl_usd + pnlUsd);
  clearLot(lot);
}

function applySwapToLot(prof: WhaleProfile, lot: WhaleLot, s: DexSwap): void {
  if (s.side === "buy") {
    lot.opened_at ??= new Date(s.timestampMs).toISOString();
    lot.open_tokens += s.tokenAmount;
    // Peak, not a running total: an active trader's total would make a large holding look like dust.
    lot.bought_tokens = Math.max(lot.bought_tokens, lot.open_tokens);
    lot.open_cost_usd += s.volumeUsd;
    lot.last_buy_at = new Date(s.timestampMs).toISOString();
    return;
  }
  // The buy may have scrolled out of the feed since the last run, so check the stored one too.
  if (lot.last_buy_at && s.timestampMs - Date.parse(lot.last_buy_at) <= MEV_FLIP_MS) {
    prof.is_flagged_mev_or_wash = true;
    return;
  }
  // A sell without an observed buy has an unknown cost, so it says nothing about skill.
  if (lot.open_tokens <= 0) return;
  const matched = Math.min(lot.open_tokens, s.tokenAmount);
  const cost = lot.open_cost_usd * (matched / lot.open_tokens);
  lot.realized_pnl_usd += s.volumeUsd * (matched / s.tokenAmount) - cost;
  lot.open_tokens -= matched;
  lot.open_cost_usd = Math.max(0, lot.open_cost_usd - cost);
  if (lot.open_tokens <= lot.bought_tokens * LOT_DUST_FRACTION) {
    completeRoundtrip(prof, lot, lot.realized_pnl_usd, s.timestampMs);
  }
}

/** Folds unseen swaps of one pool into wallet reputations and lots. Mutates the maps, returns touched wallets. */
export function profileSwaps(
  swaps: DexSwap[],
  profiles: Map<string, WhaleProfile>,
  lots: Map<string, WhaleLot>,
  tokenSymbol: string,
): Set<string> {
  const touched = new Set<string>();
  const byWallet = new Map<string, DexSwap[]>();
  for (const sw of swaps) byWallet.set(sw.walletAddress, [...(byWallet.get(sw.walletAddress) ?? []), sw]);

  for (const [wallet, mine] of byWallet) {
    mine.sort((a, b) => a.timestampMs - b.timestampMs || a.blockNumber - b.blockNumber);
    const mint = mine[0].tokenMint;
    const known = lots.get(lotKey(wallet, mint));
    // The watermark is per token: activity in one pool must not hide older swaps in another.
    const seenUntil = known ? Date.parse(known.last_swap_at) : 0;
    const fresh = mine.filter((s) => s.timestampMs > seenUntil);
    if (!fresh.length) continue;

    const prof = profiles.get(wallet) ?? newProfile(wallet);
    const lastMs = fresh[fresh.length - 1].timestampMs;
    const lot: WhaleLot = known ?? {
      wallet_address: wallet,
      token_mint: mint,
      open_tokens: 0,
      open_cost_usd: 0,
      bought_tokens: 0,
      realized_pnl_usd: 0,
      opened_at: null,
      last_swap_at: new Date(0).toISOString(),
      last_marked_at: null,
      last_buy_at: null,
      price_missing_since: null,
    };

    const buys = mine.filter((s) => s.side === "buy");
    const sells = mine.filter((s) => s.side === "sell");
    if (buys.some((b) => sells.some((s) =>
      (b.blockNumber > 0 && b.blockNumber === s.blockNumber) || Math.abs(s.timestampMs - b.timestampMs) <= MEV_FLIP_MS
    ))) {
      prof.is_flagged_mev_or_wash = true;
    }

    prof.observed_swaps_count += fresh.length;
    for (const s of fresh) {
      if (s.side === "buy") prof.total_buy_volume_usd += s.volumeUsd;
      if (!prof.is_flagged_mev_or_wash) applySwapToLot(prof, lot, s);
    }
    // A bot's holdings say nothing about skill; left open they would be priced for ever.
    if (prof.is_flagged_mev_or_wash) clearLot(lot);
    lot.last_swap_at = new Date(lastMs).toISOString();
    prof.last_token_symbol = tokenSymbol;
    prof.last_seen_at = new Date(Math.max(lastMs, prof.last_seen_at ? Date.parse(prof.last_seen_at) : 0)).toISOString();
    prof.trust_score = computeTrustScore(prof);
    profiles.set(wallet, prof);
    lots.set(lotKey(wallet, mint), lot);
    touched.add(wallet);
  }
  return touched;
}

/**
 * A token that providers answered about but no longer list. After two days it counts as worthless;
 * otherwise the worst rugs would be the only losses never recorded.
 */
export function markVanishedLot(prof: WhaleProfile, lot: WhaleLot, nowMs: number): void {
  if (prof.is_flagged_mev_or_wash) return markOpenLot(prof, lot, 0, nowMs);
  lot.price_missing_since ??= new Date(nowMs).toISOString();
  if (nowMs - Date.parse(lot.price_missing_since) >= LOT_VANISHED_MS) markOpenLot(prof, lot, 0, nowMs);
  else lot.last_marked_at = new Date(nowMs).toISOString();
}

/**
 * Holding a collapsed bag is a loss even if the whale never sells. Without this, losers stay
 * invisible and every wallet looks skilled. Paper gains are deliberately not credited.
 */
export function markOpenLot(prof: WhaleProfile, lot: WhaleLot, priceUsd: number, nowMs: number): void {
  lot.last_marked_at = new Date(nowMs).toISOString();
  if (priceUsd > 0) lot.price_missing_since = null;
  if (prof.is_flagged_mev_or_wash) clearLot(lot);
  if (lot.open_tokens <= 0) return;
  const unrealized = lot.open_tokens * priceUsd - lot.open_cost_usd;
  const total = lot.realized_pnl_usd + unrealized;
  const ageMs = lot.opened_at ? nowMs - Date.parse(lot.opened_at) : 0;
  if (unrealized <= -LOT_LOSS_FRACTION * lot.open_cost_usd || (ageMs >= LOT_STALE_MS && total < 0)) {
    completeRoundtrip(prof, lot, total, nowMs);
    prof.trust_score = computeTrustScore(prof);
  }
}
