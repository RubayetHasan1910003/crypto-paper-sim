import { BASE, BNB_CHAIN, type Chain, ETHEREUM, evmPoolFee, isNotACoin, normAddress, SOLANA } from "./chains.ts";
import { runCycle } from "./cycle.ts";
import type { Lease, SupabaseDb } from "./db.ts";
import { applyQuote, closePosition, computeEquity, handleMissingData, openPosition, round4, signedUsd } from "./engine.ts";
import { errorText, fetchJsonRetry, sleep } from "./http.ts";
import type {
  BookQuote,
  CycleResult,
  EngineConfig,
  EntrySignal,
  Position,
  DexSwap,
  TokenSnapshot,
  WhaleLot,
  WhaleProfile,
} from "./types.ts";
import { isProvenWhale, lotKey, markOpenLot, markVanishedLot, profileSwaps } from "./whales.ts";

export const DEX_CFG: EngineConfig = {
  feeRate: 0.003,
  slippageBps: 35.0,
  maxPositionPct: 0.15,
  maxOpenPositions: 4,
  minNotionalUsd: 15.0,
  maxHoldHours: 24.0,
};

/**
 * Off since 2026-12-24: copying lost money on every chain where it traded. The books still sell what they
 * hold and still record what whales do. Turning it on again needs a new pre-registration.
 */
const WHALE_BUYING: boolean = false;

const GECKO = "https://api.geckoterminal.com/api/v2/networks";
const GECKO_PACE_MS = 1700;
/** GeckoTerminal throttles in bursts and sends no useful Retry-After. */
const GECKO_WAITS_MS = [5000, 10_000, 15_000];
/** Shared by all waits of a run, so it still ends within pg_net's 55-second limit. */
const GECKO_BUDGET_MS = 35_000;
const RUG_LIQUIDITY_USD = 10_000;
/** A copied whale counts as leaving once it has sold this share of what it bought in the signal. */
const WHALE_EXIT_SHARE = 0.5;
/** Trades opened before that rule did not store what the whales bought; they keep the old dollar limit. */
const LEGACY_WHALE_EXIT_USD = 500;
/** Every pool is read with the same floor, so a whale's smaller sells are never invisible. */
const MIN_TRACKED_SWAP_USD = 500;
const MIN_SIGNAL_SWAP_USD = 1000;
const SIGNAL_WINDOW_MS = 20 * 60_000;
const TYPICAL_TRADE_USD = 75;
/** Skip pools where simply getting in and out costs more than this. */
const MAX_ROUNDTRIP_COST_PCT = 3.5;
/** Tokens that take more than this from every transfer are refused. */
const MAX_TOKEN_TAX = 0.01;
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// PumpSwap total fee % per side by market cap (price x 1bn tokens), from https://pump.fun/docs/fees
// (read 2026-12-23). First table: pools paired with SOL; second: pools paired with USDC.
const PUMPSWAP_SOL_TIERS: ReadonlyArray<readonly [number, number]> = [
  [98_240, 0.30], [93_330, 0.325], [88_400, 0.35], [83_500, 0.375], [78_590, 0.40], [73_681, 0.425], [68_770, 0.45],
  [63_860, 0.475], [58_940, 0.50], [54_030, 0.525], [49_120, 0.55], [44_210, 0.60], [39_300, 0.65], [34_380, 0.70],
  [29_470, 0.75], [24_560, 0.80], [19_650, 0.85], [14_740, 0.90], [9_820, 0.95], [4_420, 1.00], [3_440, 1.05],
  [2_460, 1.10], [1_470, 1.15], [420, 1.20], [0, 1.25],
];
const PUMPSWAP_USD_TIERS: ReadonlyArray<readonly [number, number]> = [
  [20e6, 0.30], [19e6, 0.33], [18e6, 0.35], [17e6, 0.38], [16e6, 0.40], [15e6, 0.43], [14e6, 0.45], [13e6, 0.48],
  [12e6, 0.50], [11e6, 0.53], [10e6, 0.55], [9e6, 0.60], [8e6, 0.65], [7e6, 0.70], [6e6, 0.75], [5e6, 0.80],
  [4e6, 0.85], [3e6, 0.90], [2e6, 0.95], [900e3, 1.00], [700e3, 1.05], [500e3, 1.10], [300e3, 1.15], [59e3, 1.20],
  [0, 1.25],
];

// Coins paired with anything else pay a flat fee after graduation. Coins with "Holder Rewards" can cost
// more, which the public feeds do not reveal.
const PUMPSWAP_CUSTOM_PAIR_FEE = 0.003;

/**
 * Solana swap fee per side. PumpSwap pools are all treated as "canonical" (the dearer case) because the
 * public feeds do not say. Orca and Meteora fees vary per pool; 0.30% there is an assumption.
 */
export function dexFeeRate(dexId: string, priceUsd: number, priceNative: number, quoteMint: string): number {
  if (dexId === "raydium") return 0.0025;
  if (dexId !== "pumpswap") return DEX_CFG.feeRate;
  if (quoteMint !== WSOL && quoteMint !== USDC) return PUMPSWAP_CUSTOM_PAIR_FEE;
  const [tiers, cap] = quoteMint === WSOL && priceNative > 0
    ? [PUMPSWAP_SOL_TIERS, priceNative * 1e9]
    : [PUMPSWAP_USD_TIERS, priceUsd * 1e9];
  return tiers.find(([min]) => cap >= min)![1] / 100;
}

/** Half-spread plus constant-product price impact for the given trade size. */
export function makeDexQuote(symbol: string, priceUsd: number, liqUsd: number, sizeUsd = TYPICAL_TRADE_USD): BookQuote {
  const half = liqUsd >= 250_000 ? 0.0006 : liqUsd >= 100_000 ? 0.001 : 0.0018;
  const impact = sizeUsd / Math.max(liqUsd / 2, 1);
  const bidPrice = (priceUsd * (1 - half)) / (1 + impact);
  const askPrice = priceUsd * (1 + half) * (1 + impact);
  return { symbol, bidPrice, askPrice, spreadBps: ((askPrice - bidPrice) / bidPrice) * 10000.0 };
}

export function roundtripCostPct(q: BookQuote, feeRate: number): number {
  const slip = DEX_CFG.slippageBps / 10000;
  const kept = (q.bidPrice * (1 - slip) * (1 - feeRate)) / (q.askPrice * (1 + slip) * (1 + feeRate));
  return (1 - kept) * 100;
}

const isTradable = (chain: Chain, s: TokenSnapshot | undefined): boolean =>
  s !== undefined && passesSafety(s) && (chain.id === "solana" || !isNotACoin(s.baseSymbol));

function passesSafety(s: TokenSnapshot): boolean {
  if ((s.liquidityUsd ?? 0) < 35_000) return false;
  if (s.ageMinutes < 45.0) return false;
  if (s.buysH1 < 15 || s.sellsH1 < 8) return false;
  if (s.sellsH1 / Math.max(s.buysH1, 1) < 0.15) return false;
  return s.priceChangeH1Pct >= -25.0 && s.priceChangeH1Pct <= 220.0;
}

type Row = Record<string, unknown>;
const obj = (v: unknown): Row => (v as Row) ?? {};

/** Adds to `answered` every token the provider replied about, whether or not it still lists it. */
async function fetchSnapshots(
  chain: Chain,
  mints: string[],
  nowMs: number,
  answered: Set<string>,
): Promise<Map<string, TokenSnapshot>> {
  const unique = [...new Set(mints.filter((m) => m && !chain.quoteTokens.has(m)))];
  const out = new Map<string, TokenSnapshot>();
  const liquidity = (p: Row): number | null => {
    const v = obj(p.liquidity).usd;
    return v == null ? null : Number(v);
  };
  for (let i = 0; i < unique.length; i += 25) {
    const chunk = new Set(unique.slice(i, i + 25));
    const list = [...chunk].join(",");
    // Not /latest/dex/tokens: it returns 30 pools at most, so live tokens at the end of a list went missing.
    const pairs = await fetchJsonRetry(`https://api.dexscreener.com/tokens/v1/${chain.dexscreener}/${list}`);
    for (const m of chunk) answered.add(m);
    const best = new Map<string, Row>();
    for (const pair of (pairs as Row[] | null) ?? []) {
      const mint = normAddress(chain, String(obj(pair.baseToken).address ?? ""));
      if (pair.chainId !== chain.dexscreener || !chunk.has(mint) || !(Number(pair.priceUsd) > 0)) continue;
      const prev = best.get(mint);
      if (!prev || (liquidity(pair) ?? -1) > (liquidity(prev) ?? -1)) best.set(mint, pair);
    }
    for (const [mint, pair] of best) {
      const tok = obj(pair.baseToken);
      const h1 = obj(obj(pair.txns).h1);
      const created = Number(pair.pairCreatedAt ?? 0);
      const dexId = String(pair.dexId ?? "solana_dex");
      const priceUsd = Number(pair.priceUsd);
      const ticker = String(tok.symbol ?? "SPL").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) || "SPL";
      out.set(mint, {
        tokenMint: mint,
        baseSymbol: String(tok.symbol ?? "SPL"),
        tokenName: String(tok.name ?? ""),
        poolAddress: normAddress(chain, String(pair.pairAddress ?? "")),
        dexId,
        priceUsd,
        liquidityUsd: liquidity(pair),
        buysH1: Number(h1.buys ?? 0),
        sellsH1: Number(h1.sells ?? 0),
        priceChangeH1Pct: Number(obj(pair.priceChange).h1 ?? 0),
        // Unknown age counts as brand new, so the safety check rejects it.
        ageMinutes: created > 0 ? Math.max(0, (nowMs - created) / 60000.0) : 0,
        feeRate: chain.id === "solana"
          ? dexFeeRate(dexId, priceUsd, Number(pair.priceNative ?? 0), String(obj(pair.quoteToken).address ?? ""))
          : null,
        positionSymbol: `${ticker}:${mint.slice(0, chain.id === "solana" ? 6 : 8)}`,
      });
    }
  }
  return out;
}

interface TrendingPool {
  poolAddress: string;
  tokenMint: string;
  name: string;
  dexId: string;
}

const geckoGet = (chain: Chain, path: string, deadlineMs: number): Promise<unknown> =>
  fetchJsonRetry(`${GECKO}/${chain.gecko}/${path}`, GECKO_WAITS_MS, deadlineMs);

async function fetchTrendingPools(chain: Chain, deadlineMs: number): Promise<TrendingPool[]> {
  const payload = obj(await geckoGet(chain, "trending_pools?page=1", deadlineMs));
  const pools: TrendingPool[] = [];
  for (const item of (payload.data as Row[] | null) ?? []) {
    const attrs = obj(item.attributes);
    const rels = obj(item.relationships);
    const mints = [rels.base_token, rels.quote_token]
      .map((t) => String(obj(obj(t).data).id ?? ""))
      .map((id) => (id.startsWith(`${chain.gecko}_`) ? normAddress(chain, id.slice(chain.gecko.length + 1)) : ""));
    const tokenMint = mints.find((m) => m && !chain.quoteTokens.has(m)) ?? "";
    const poolAddress = normAddress(chain, String(attrs.address ?? ""));
    if (poolAddress && tokenMint && Number(attrs.reserve_in_usd ?? 0) >= 25_000) {
      pools.push({ poolAddress, tokenMint, name: String(attrs.name ?? "SPL"), dexId: String(obj(obj(rels.dex).data).id ?? "") });
    }
    if (pools.length >= 10) break;
  }
  return pools;
}

/** Second opinion on price and liquidity before believing a rug or a gap. */
async function fetchPoolState(
  chain: Chain,
  pool: string,
  mint: string,
  deadlineMs: number,
): Promise<{ priceUsd: number; liquidityUsd: number } | null> {
  if (!pool) return null;
  try {
    await sleep(GECKO_PACE_MS);
    const data = obj(obj(await geckoGet(chain, `pools/${pool}`, deadlineMs)).data);
    const attrs = obj(data.attributes);
    const baseId = String(obj(obj(obj(data.relationships).base_token).data).id ?? "");
    const priceUsd = Number(normAddress(chain, baseId) === `${chain.gecko}_${mint}` ? attrs.base_token_price_usd : attrs.quote_token_price_usd);
    if (!(priceUsd > 0) || attrs.reserve_in_usd == null) return null;
    return { priceUsd, liquidityUsd: Number(attrs.reserve_in_usd) };
  } catch {
    return null;
  }
}

async function fetchPoolSwaps(chain: Chain, pool: string, mint: string, minUsd: number, deadlineMs: number): Promise<DexSwap[]> {
  await sleep(GECKO_PACE_MS);
  const data = obj(await geckoGet(chain, `pools/${pool}/trades?trade_volume_in_usd_greater_than=${minUsd}`, deadlineMs));
  const swaps: DexSwap[] = [];
  for (const row of (data.data as Row[] | null) ?? []) {
    const a = obj(row.attributes);
    if (a.is_anomalous === true) continue;
    const isBuy = normAddress(chain, String(a.to_token_address ?? "")) === mint;
    if (!isBuy && normAddress(chain, String(a.from_token_address ?? "")) !== mint) continue;
    const swap: DexSwap = {
      txHash: String(a.tx_hash ?? "").trim(),
      blockNumber: Number(a.block_number ?? 0),
      timestampMs: Date.parse(String(a.block_timestamp ?? "")),
      walletAddress: normAddress(chain, String(a.tx_from_address ?? "").trim()),
      side: isBuy ? "buy" : "sell",
      tokenMint: mint,
      tokenAmount: Number((isBuy ? a.to_token_amount : a.from_token_amount) ?? 0),
      tokenPriceUsd: Number((isBuy ? a.price_to_in_usd : a.price_from_in_usd) ?? 0),
      volumeUsd: Number(a.volume_in_usd ?? 0),
      poolAddress: pool,
    };
    if (
      swap.walletAddress && swap.txHash && !Number.isNaN(swap.timestampMs) &&
      swap.volumeUsd > 0 && swap.tokenAmount > 0 && swap.tokenPriceUsd > 0
    ) swaps.push(swap);
  }
  return swaps;
}

/**
 * Sells after `nowMs`, when the price was read, wait for the next run: filling them now would use a price
 * from before the sale. Sales are added up in the trade itself, because the feed forgets old ones.
 */
export function findWhaleSeller(pos: Position, swaps: DexSwap[], nowMs: number): string | null {
  const meta = pos.signal_meta;
  const bought = meta.copied_buys as Record<string, number> | undefined;
  const tracked = new Set((meta.copied_whales as string[] | undefined) ?? []);
  const seenUntil = Number(meta.whale_sold_until ?? Date.parse(pos.opened_at));
  const sales = swaps.filter((s) =>
    s.side === "sell" && tracked.has(s.walletAddress) && s.timestampMs > seenUntil && s.timestampMs <= nowMs
  );

  if (!bought) {
    const usd = new Map<string, number>();
    for (const s of sales) {
      usd.set(s.walletAddress, (usd.get(s.walletAddress) ?? 0) + s.volumeUsd);
      if (usd.get(s.walletAddress)! >= LEGACY_WHALE_EXIT_USD) {
        return `${s.walletAddress.slice(0, 6)}..($${Math.round(usd.get(s.walletAddress)!)})`;
      }
    }
    return null;
  }

  if (!sales.length) return null;
  const sold: Record<string, number> = { ...(meta.whale_sold as Record<string, number> | undefined) };
  for (const s of sales) sold[s.walletAddress] = (sold[s.walletAddress] ?? 0) + s.tokenAmount;
  pos.signal_meta = { ...meta, whale_sold: sold, whale_sold_until: Math.max(...sales.map((s) => s.timestampMs)) };
  const leaver = Object.keys(sold).find((wallet) => bought[wallet] > 0 && sold[wallet] >= bought[wallet] * WHALE_EXIT_SHARE);
  return leaver ? `${leaver.slice(0, 6)}..(${Math.round((sold[leaver] / bought[leaver]) * 100)}%)` : null;
}

/** Only buys made after `ignoreBeforeMs` (our last exit from this token) can justify a new entry. */
export function evaluateWhaleEntry(
  chain: Chain,
  snap: TokenSnapshot,
  pool: TrendingPool,
  swaps: DexSwap[],
  profiles: Map<string, WhaleProfile>,
  nowMs: number,
  ignoreBeforeMs: number,
  feeRate: number,
): EntrySignal | null {
  const buys = new Map<string, DexSwap[]>();
  const sellers = new Set<string>();
  let buySum = 0;
  let sellSum = 0;
  for (const s of swaps) {
    const age = nowMs - s.timestampMs;
    if (s.volumeUsd < MIN_SIGNAL_SWAP_USD || age < 0 || age > SIGNAL_WINDOW_MS) continue;
    if (profiles.get(s.walletAddress)?.is_flagged_mev_or_wash) continue;
    if (s.side === "sell") {
      sellSum += s.volumeUsd;
      sellers.add(s.walletAddress);
    } else if (s.timestampMs > ignoreBeforeMs) {
      buySum += s.volumeUsd;
      buys.set(s.walletAddress, [...(buys.get(s.walletAddress) ?? []), s]);
    }
  }
  if (buySum < Math.max(1500, sellSum * 1.8)) return null;

  const conviction = [...buys]
    .map(([wallet, list]) => ({
      wallet,
      list,
      usd: list.reduce((a, s) => a + s.volumeUsd, 0),
      trust: profiles.get(wallet)?.trust_score ?? 0,
    }))
    .filter((c) => !sellers.has(c.wallet) && c.usd >= 1500 && c.trust >= 0)
    .sort((a, b) => b.trust - a.trust || b.usd - a.usd);
  if (!conviction.length) return null;

  const clusterUsd = conviction.reduce((a, c) => a + c.usd, 0);
  const proven = conviction.filter((c) => isProvenWhale(profiles.get(c.wallet))).length;
  if (!(proven >= 1 || (conviction.length >= 2 && clusterUsd >= 3500))) return null;

  const all = conviction.flatMap((c) => c.list);
  const latest = all.reduce((a, s) => (s.timestampMs > a.timestampMs ? s : a));
  const whalePrice = clusterUsd / all.reduce((a, s) => a + s.tokenAmount, 0);
  const liq = snap.liquidityUsd ?? 0;
  const tag = proven >= 1 ? "proven-whale" : `${conviction.length}-whale-cluster`;
  return {
    symbol: snap.positionSymbol,
    market: chain.market,
    signalKey: `${snap.tokenMint}:${latest.txHash}`,
    trailPct: 14.0,
    takeProfitPct: 80.0,
    feeRate,
    reason: `${chain.label} ${tag} bought $${Math.round(clusterUsd).toLocaleString("en-US")} in 20m | liq $${Math.round(liq).toLocaleString("en-US")} | TP +80% / trail 14%`,
    score: round4(clusterUsd / 500.0 + proven * 15.0 + conviction[0].trust),
    meta: {
      token_mint: snap.tokenMint,
      token_name: snap.tokenName,
      // The pool the whales traded in, which is where their exit will show up.
      pool_address: pool.poolAddress,
      // The deepest pool, which set our price, fee and safety check.
      price_pool_address: snap.poolAddress,
      dex_id: snap.dexId,
      fee_rate: feeRate,
      liquidity_usd: round4(liq),
      whale_cluster_buy_usd: round4(clusterUsd),
      copied_whales: conviction.slice(0, 5).map((c) => c.wallet),
      /** Tokens each of them bought in the signal, to recognise when they leave. */
      copied_buys: Object.fromEntries(
        conviction.slice(0, 5).map((c) => [c.wallet, c.list.reduce((a, s) => a + s.tokenAmount, 0)]),
      ),
      top_whale_trust_score: round4(conviction[0].trust),
      signal_age_sec: Math.round((nowMs - latest.timestampMs) / 1000),
      price_vs_whale_pct: round4((snap.priceUsd / whalePrice - 1) * 100),
    },
  };
}

/**
 * Ethereum-style chains are full of tokens that can be bought but not sold, or that skim every transfer.
 * Returns the tax to charge per side, or null when the token is unsafe or GoPlus cannot vouch for it.
 * Pausing and blacklisting are not refused: established coins such as PEPE have them too.
 */
async function fetchTokenTax(chain: Chain, mint: string): Promise<number | null> {
  const answer = obj(await fetchJsonRetry(
    `https://api.gopluslabs.io/api/v1/token_security/${chain.goplus}?contract_addresses=${mint}`,
  ));
  const info = obj(obj(answer.result)[mint]);
  const tax = (v: unknown): number => (v == null || v === "" ? NaN : Number(v));
  const worst = Math.max(tax(info.buy_tax), tax(info.sell_tax));
  if (info.is_honeypot !== "0" || info.cannot_sell_all === "1" || info.cannot_buy === "1") return null;
  return worst <= MAX_TOKEN_TAX ? worst : null;
}

/**
 * Pools whose trades one scan reads. GeckoTerminal starts refusing after roughly five calls a minute, so
 * every open trade, whose whale watch costs a call of its own, takes one away.
 */
const poolsToInspect = (openTrades: number): number => Math.max(1, 3 - openTrades);

const SCAN_ORDER = [SOLANA, BNB_CHAIN, BASE, ETHEREUM];
const SCAN_TURN_MS = 3 * 60_000;
/**
 * Every chain checks its open trades on every run, but only one looks for new ones, because
 * GeckoTerminal cannot serve four scans at once. Each chain's turn comes round every 12 minutes.
 */
export const isScanTurn = (chain: Chain, nowMs: number): boolean =>
  SCAN_ORDER[Math.floor(nowMs / SCAN_TURN_MS) % SCAN_ORDER.length].id === chain.id;

async function decide(chain: Chain, scan: boolean, buy: boolean, db: SupabaseDb, { portfolio }: Lease): Promise<CycleResult> {
  const nowMs = Date.now();
  const geckoDeadline = nowMs + GECKO_BUDGET_MS;
  const notes: string[] = [];
  const attempt = async <T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      notes.push(`WARN ${label}: ${errorText(e).slice(0, 80)}`);
      return fallback;
    }
  };

  // Losing the discovery feed must not stop the exit checks below.
  const openPositions = await db.listOpenPositions(chain.strategyKey);
  const trending = scan
    ? await attempt("trending feed", [] as TrendingPool[], () => fetchTrendingPools(chain, geckoDeadline))
    : [];
  const lotsToMark = await db.getLotsToMark(chain.id, 200);
  const markMints = [...new Set(lotsToMark.map((l) => l.token_mint))].slice(0, 25);
  const mintOf = (p: Position) => String(p.signal_meta.token_mint ?? "");
  const answered = new Set<string>();
  const snapshots = await attempt("DexScreener", new Map<string, TokenSnapshot>(), () =>
    fetchSnapshots(chain, [...openPositions.map(mintOf), ...trending.map((p) => p.tokenMint)], nowMs, answered));
  const markSnapshots = await attempt("lot prices", new Map<string, TokenSnapshot>(), () =>
    fetchSnapshots(chain, markMints.filter((m) => !snapshots.has(m)), nowMs, answered));

  const quotes = new Map<string, BookQuote>();
  const swapsByPool = new Map<string, DexSwap[]>();
  const stillOpen: Position[] = [];

  for (const pos of openPositions) {
    const mint = mintOf(pos);
    const pool = String(pos.signal_meta.pool_address ?? "");
    const snap = snapshots.get(mint);
    let price = snap?.priceUsd ?? 0;
    let liq = snap?.liquidityUsd ?? null;
    if (!snap || liq === null || liq < RUG_LIQUIDITY_USD) {
      const pricePool = String(pos.signal_meta.price_pool_address ?? snap?.poolAddress ?? pool);
      const second = await fetchPoolState(chain, pricePool, mint, geckoDeadline);
      // One pool running dry is only a rug when DexScreener has answered. During its outage the
      // liquidity may simply sit in another pool, so treat that as "unknown" and look again next run.
      if (second && (second.liquidityUsd >= RUG_LIQUIDITY_USD || answered.has(mint))) {
        price = second.priceUsd;
        liq = second.liquidityUsd;
      }
    }

    let closed: boolean;
    if (!(price > 0) || liq === null) {
      closed = handleMissingData(DEX_CFG, portfolio, pos, nowMs);
    } else {
      const feeRate = snap?.feeRate ?? Number(pos.signal_meta.fee_rate ?? DEX_CFG.feeRate);
      const quote = makeDexQuote(pos.symbol, price, liq, pos.quantity * price);
      const fill = quote.bidPrice * (1 - DEX_CFG.slippageBps / 10000);
      quotes.set(pos.symbol, quote);
      if (liq < RUG_LIQUIDITY_USD) {
        closePosition(feeRate, portfolio, pos, Math.min(price * 0.70, fill), "liquidity_rug_guard", nowMs);
        closed = true;
      } else {
        if (pool && !swapsByPool.has(pool)) {
          const swaps = await attempt(`whale watch ${pos.symbol}`, null, () => fetchPoolSwaps(chain, pool, mint, MIN_TRACKED_SWAP_USD, geckoDeadline));
          if (swaps) swapsByPool.set(pool, swaps);
        }
        const seller = findWhaleSeller(pos, swapsByPool.get(pool) ?? [], nowMs);
        if (seller) {
          closePosition(feeRate, portfolio, pos, fill, `whale_exit(${seller})`, nowMs);
          closed = true;
        } else {
          closed = applyQuote(DEX_CFG, portfolio, pos, quote, nowMs, { feeRate, raiseStop: true });
        }
      }
      pos.last_checked_at = new Date(nowMs).toISOString();
    }
    if (closed) notes.push(`EXIT ${pos.symbol} (${pos.exit_reason}: ${signedUsd(pos.net_pnl_usd)})`);
    else stillOpen.push(pos);
  }

  const inspected: TrendingPool[] = [];
  for (const p of trending.filter((t) => isTradable(chain, snapshots.get(t.tokenMint))).slice(0, poolsToInspect(openPositions.length))) {
    if (!swapsByPool.has(p.poolAddress)) {
      const swaps = await attempt(`trades ${p.name}`, null, () => fetchPoolSwaps(chain, p.poolAddress, p.tokenMint, MIN_TRACKED_SWAP_USD, geckoDeadline));
      if (!swaps) break;
      swapsByPool.set(p.poolAddress, swaps);
    }
    inspected.push(p);
  }

  const markable = lotsToMark.filter((l) => markMints.includes(l.token_mint));
  const wallets = inspected.flatMap((p) => (swapsByPool.get(p.poolAddress) ?? []).map((s) => s.walletAddress));
  const profiles = await db.getWhaleWallets(chain.id, [...wallets, ...markable.map((l) => l.wallet_address)]);
  const lots = new Map<string, WhaleLot>();
  for (const l of [...markable, ...(await db.getWhaleLots(chain.id, wallets, inspected.map((p) => p.tokenMint)))]) {
    lots.set(lotKey(l.wallet_address, l.token_mint), l);
  }

  const touched = new Set<string>();
  for (const p of inspected) {
    const symbol = snapshots.get(p.tokenMint)?.baseSymbol ?? p.name;
    for (const w of profileSwaps(swapsByPool.get(p.poolAddress) ?? [], profiles, lots, symbol)) touched.add(w);
  }
  for (const lot of lots.values()) {
    const price = (snapshots.get(lot.token_mint) ?? markSnapshots.get(lot.token_mint))?.priceUsd;
    const prof = profiles.get(lot.wallet_address);
    if (!prof) continue;
    if (price !== undefined) markOpenLot(prof, lot, price, nowMs);
    else if (answered.has(lot.token_mint)) markVanishedLot(prof, lot, nowMs);
    touched.add(lot.wallet_address);
  }

  const recent = await db.listRecentTrades(chain.strategyKey, nowMs - 48 * 3600_000);
  const lastExit = new Map<string, number>();
  for (const t of [...recent, ...openPositions]) {
    if (t.closed_at) lastExit.set(t.symbol, Math.max(lastExit.get(t.symbol) ?? 0, Date.parse(t.closed_at)));
  }
  const traded = new Set(recent.map((t) => t.signal_key));
  const openSyms = new Set(stillOpen.map((p) => p.symbol));
  const signals: EntrySignal[] = [];
  for (const p of buy ? inspected : []) {
    const snap = snapshots.get(p.tokenMint)!;
    if (openSyms.has(snap.positionSymbol)) continue;
    const quote = makeDexQuote(snap.positionSymbol, snap.priceUsd, snap.liquidityUsd ?? 0);
    let feeRate = snap.feeRate ?? evmPoolFee(p.name, p.dexId) + chain.gasUsd / TYPICAL_TRADE_USD;
    if (roundtripCostPct(quote, feeRate) > MAX_ROUNDTRIP_COST_PCT) continue;
    const exitMs = lastExit.get(snap.positionSymbol) ?? 0;
    const evaluate = () =>
      evaluateWhaleEntry(chain, snap, p, swapsByPool.get(p.poolAddress) ?? [], profiles, nowMs, exitMs, feeRate);
    let sig = evaluate();
    if (!sig || traded.has(sig.signalKey)) continue;
    if (chain.goplus) {
      const tax = await attempt(`token check ${snap.positionSymbol}`, null, () => fetchTokenTax(chain, p.tokenMint));
      if (tax === null) {
        notes.push(`SKIP ${snap.positionSymbol} (token check failed)`);
        continue;
      }
      feeRate += tax;
      sig = evaluate()!;
    }
    const costPct = roundtripCostPct(quote, feeRate);
    if (costPct > MAX_ROUNDTRIP_COST_PCT) continue;
    sig.meta.roundtrip_cost_pct = round4(costPct);
    quotes.set(snap.positionSymbol, quote);
    signals.push(sig);
  }

  signals.sort((a, b) => b.score - a.score);
  const opened: Position[] = [];
  for (const sig of signals) {
    const equity = computeEquity(portfolio, stillOpen, quotes);
    const pos = openPosition(DEX_CFG, portfolio, sig, quotes.get(sig.symbol)!, equity, stillOpen, nowMs);
    if (!pos) continue;
    opened.push(pos);
    stillOpen.push(pos);
    notes.push(`COPY-BUY ${sig.symbol} @ ${pos.entry_price.toPrecision(6)}`);
  }

  const equity = computeEquity(portfolio, stillOpen, quotes);
  const whales = [...touched].map((w) => profiles.get(w)!);
  const flagged = whales.filter((p) => p.is_flagged_mev_or_wash).length;
  return {
    portfolio,
    chain: chain.id,
    updates: openPositions,
    inserts: opened,
    whales,
    lots: [...lots.values()].filter((l) => touched.has(l.wallet_address)),
    btc_price_usd: null,
    run: {
      scanned_count: trending.length,
      opened_count: opened.length,
      closed_count: openPositions.filter((p) => p.status === "closed").length,
      equity_usd: equity,
      summary: `${
        scan
          ? `Scanned ${trending.length} ${chain.label} pools (${inspected.length} inspected, ${whales.length} whales updated, ${flagged} MEV/wash flagged)`
          : `Checked open trades only (${chain.label})`
      } | Open: ${stillOpen.length} | Equity: $${equity.toFixed(2)} (Cash: $${portfolio.cash_usd.toFixed(2)}, Fees: $${portfolio.total_fees_usd.toFixed(4)}) | ${notes.join("; ") || (!buy ? "Buying is switched off" : scan ? "No qualified whale cluster entries this cycle" : "No exits this cycle")}`,
    },
  };
}

const run = (chain: Chain) => (db: SupabaseDb, scan = isScanTurn(chain, Date.now()), buy = WHALE_BUYING): Promise<string> =>
  runCycle(db, chain.strategyKey, (lease) => decide(chain, scan, buy, db, lease));

export const runSolanaWhaleCopy = run(SOLANA);
export const runBnbWhaleCopy = run(BNB_CHAIN);
export const runBaseWhaleCopy = run(BASE);
export const runEthWhaleCopy = run(ETHEREUM);
