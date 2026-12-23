import "jsr:@supabase/functions-js/edge-runtime.d.ts";

type MarketType = "binance_spot" | "solana_dex";
type PositionStatus = "open" | "closed";

interface Candle {
  openTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTimeMs: number;
  quoteVolume: number;
}

interface BookQuote {
  symbol: string;
  bidPrice: number;
  askPrice: number;
  spreadBps: number;
}

interface PortfolioState {
  id: number;
  strategy_key: string;
  display_name: string;
  initial_cash_usd: number;
  cash_usd: number;
  realized_pnl_usd: number;
  total_fees_usd: number;
  wins_count: number;
  losses_count: number;
}

interface Position {
  id?: number;
  portfolio_id: number;
  strategy_key: string;
  market: MarketType;
  symbol: string;
  status: PositionStatus;
  quantity: number;
  notional_entry_usd: number;
  entry_price: number;
  highest_price: number;
  trail_pct: number;
  trailing_stop_price: number;
  take_profit_price: number | null;
  exit_price: number | null;
  entry_fee_usd: number;
  exit_fee_usd: number;
  slippage_bps: number;
  net_pnl_usd: number | null;
  net_pnl_pct: number | null;
  entry_reason: string;
  exit_reason: string | null;
  signal_meta: Record<string, unknown>;
  opened_at: string;
  closed_at: string | null;
}

interface EntrySignal {
  symbol: string;
  market: MarketType;
  trailPct: number;
  takeProfitPct: number | null;
  reason: string;
  score: number;
  meta: Record<string, unknown>;
}

interface EngineConfig {
  feeRate: number;
  slippageBps: number;
  maxPositionPct: number;
  maxOpenPositions: number;
  minNotionalUsd: number;
  maxHoldHours: number;
}

interface SolanaSwap {
  txHash: string;
  blockNumber: number;
  timestampMs: number;
  walletAddress: string;
  side: "buy" | "sell";
  tokenMint: string;
  tokenAmount: number;
  tokenPriceUsd: number;
  volumeUsd: number;
  poolAddress: string;
}

interface SolanaTokenSnapshot {
  tokenMint: string;
  baseSymbol: string;
  tokenName: string;
  poolAddress: string;
  dexId: string;
  priceUsd: number;
  liquidityUsd: number;
  volumeH24Usd: number;
  buysH1: number;
  sellsH1: number;
  priceChangeH1Pct: number;
  ageMinutes: number;
  positionSymbol: string;
}

interface WhaleProfile {
  wallet_address: string;
  observed_swaps_count: number;
  completed_roundtrips: number;
  winning_roundtrips: number;
  estimated_pnl_usd: number;
  total_buy_volume_usd: number;
  avg_hold_seconds: number;
  is_flagged_mev_or_wash: boolean;
  trust_score: number;
  last_token_symbol: string | null;
  last_seen_at: string | null;
}

const BINANCE_CFG: EngineConfig = {
  feeRate: 0.001,
  slippageBps: 5.0,
  maxPositionPct: 0.15,
  maxOpenPositions: 4,
  minNotionalUsd: 15.0,
  maxHoldHours: 36.0,
};

const SOLANA_CFG: EngineConfig = {
  feeRate: 0.0025,
  slippageBps: 35.0,
  maxPositionPct: 0.15,
  maxOpenPositions: 4,
  minNotionalUsd: 15.0,
  maxHoldHours: 24.0,
};

const CORE_WATCHLIST = [
  "BTCUSDT",
  "ETHUSDT",
  "SOLUSDT",
  "DOGEUSDT",
  "PEPEUSDT",
  "SHIBUSDT",
  "BONKUSDT",
  "WIFUSDT",
  "FLOKIUSDT",
  "SUIUSDT",
  "XRPUSDT",
  "AVAXUSDT",
];

const EXCLUDED_BASES = new Set([
  "USDC", "FDUSD", "TUSD", "USDP", "DAI", "BUSD", "USDE",
  "EUR", "GBP", "TRY", "BRL", "AEUR", "EURI", "PAXG", "WBTC",
]);

const SOLANA_QUOTE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1",
]);

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

async function fetchJson(url: string, init?: RequestInit, timeoutMs = 10000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "crypto-paper-sim-edge/0.2.0",
        ...(init?.headers ?? {}),
      },
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} for ${url}: ${text.slice(0, 220)}`);
    }
    return text.trim() ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

class SupabaseDb {
  private restBase: string;
  private headers: Record<string, string>;

  constructor(url: string, serviceKey: string) {
    this.restBase = `${url.replace(/\/$/, "")}/rest/v1`;
    this.headers = {
      apikey: serviceKey,
      "Content-Type": "application/json",
    };
    if (!serviceKey.startsWith("sb_")) {
      this.headers.Authorization = `Bearer ${serviceKey}`;
    }
  }

  async verifyCronToken(candidate: string): Promise<boolean> {
    if (!candidate) return false;
    const res = await fetchJson(`${this.restBase}/rpc/verify_cron_token`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ candidate }),
    });
    return res === true;
  }

  async hasRecentRunWithinSeconds(strategyKey: string, seconds: number): Promise<boolean> {
    const rows = (await fetchJson(
      `${this.restBase}/sim_runs?strategy_key=eq.${encodeURIComponent(strategyKey)}&select=ran_at&order=ran_at.desc&limit=1`,
      { headers: this.headers },
    )) as Array<{ ran_at: string }>;
    if (!rows || rows.length === 0) return false;
    const lastMs = Date.parse(rows[0].ran_at);
    return !Number.isNaN(lastMs) && Date.now() - lastMs < seconds * 1000;
  }

  async getOrCreatePortfolio(strategyKey: string, displayName: string, initialUsd = 500): Promise<PortfolioState> {
    const rows = (await fetchJson(
      `${this.restBase}/sim_portfolios?strategy_key=eq.${encodeURIComponent(strategyKey)}&select=*`,
      { headers: this.headers },
    )) as Array<Record<string, unknown>>;
    if (rows && rows.length > 0) return this.toPortfolio(rows[0]);

    const inserted = (await fetchJson(`${this.restBase}/sim_portfolios`, {
      method: "POST",
      headers: { ...this.headers, Prefer: "return=representation" },
      body: JSON.stringify({
        strategy_key: strategyKey,
        display_name: displayName,
        initial_cash_usd: initialUsd,
        cash_usd: initialUsd,
      }),
    })) as Array<Record<string, unknown>>;
    return this.toPortfolio(inserted[0]);
  }

  async updatePortfolio(p: PortfolioState): Promise<void> {
    await fetchJson(`${this.restBase}/sim_portfolios?id=eq.${p.id}`, {
      method: "PATCH",
      headers: this.headers,
      body: JSON.stringify({
        cash_usd: p.cash_usd,
        realized_pnl_usd: p.realized_pnl_usd,
        total_fees_usd: p.total_fees_usd,
        wins_count: p.wins_count,
        losses_count: p.losses_count,
        updated_at: new Date().toISOString(),
      }),
    });
  }

  async listOpenPositions(strategyKey: string): Promise<Position[]> {
    const rows = (await fetchJson(
      `${this.restBase}/sim_positions?strategy_key=eq.${encodeURIComponent(strategyKey)}&status=eq.open&select=*&order=opened_at.asc`,
      { headers: this.headers },
    )) as Array<Record<string, unknown>>;
    return (rows ?? []).map((r) => this.toPosition(r));
  }

  async insertPosition(pos: Position): Promise<Position> {
    const payload = { ...pos };
    delete payload.id;
    const inserted = (await fetchJson(`${this.restBase}/sim_positions`, {
      method: "POST",
      headers: { ...this.headers, Prefer: "return=representation" },
      body: JSON.stringify(payload),
    })) as Array<Record<string, unknown>>;
    pos.id = Number(inserted[0].id);
    return pos;
  }

  async updatePosition(pos: Position): Promise<void> {
    await fetchJson(`${this.restBase}/sim_positions?id=eq.${pos.id}`, {
      method: "PATCH",
      headers: this.headers,
      body: JSON.stringify({
        status: pos.status,
        highest_price: pos.highest_price,
        trailing_stop_price: pos.trailing_stop_price,
        exit_price: pos.exit_price,
        exit_fee_usd: pos.exit_fee_usd,
        net_pnl_usd: pos.net_pnl_usd,
        net_pnl_pct: pos.net_pnl_pct,
        exit_reason: pos.exit_reason,
        closed_at: pos.closed_at,
        updated_at: new Date().toISOString(),
      }),
    });
  }

  async insertRun(run: Record<string, unknown>): Promise<void> {
    await fetchJson(`${this.restBase}/sim_runs`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(run),
    });
  }

  async getWhaleWallets(addresses: string[]): Promise<Map<string, WhaleProfile>> {
    const unique = [...new Set(addresses.filter(Boolean))];
    const map = new Map<string, WhaleProfile>();
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const rows = (await fetchJson(
        `${this.restBase}/sim_whale_wallets?wallet_address=in.(${chunk.join(",")})&select=*`,
        { headers: this.headers },
      )) as Array<Record<string, unknown>>;
      for (const r of rows ?? []) {
        const w: WhaleProfile = {
          wallet_address: String(r.wallet_address),
          observed_swaps_count: Number(r.observed_swaps_count ?? 0),
          completed_roundtrips: Number(r.completed_roundtrips ?? 0),
          winning_roundtrips: Number(r.winning_roundtrips ?? 0),
          estimated_pnl_usd: Number(r.estimated_pnl_usd ?? 0),
          total_buy_volume_usd: Number(r.total_buy_volume_usd ?? 0),
          avg_hold_seconds: Number(r.avg_hold_seconds ?? 0),
          is_flagged_mev_or_wash: Boolean(r.is_flagged_mev_or_wash),
          trust_score: Number(r.trust_score ?? 0),
          last_token_symbol: r.last_token_symbol ? String(r.last_token_symbol) : null,
          last_seen_at: r.last_seen_at ? String(r.last_seen_at) : null,
        };
        map.set(w.wallet_address, w);
      }
    }
    return map;
  }

  async upsertWhaleWallets(profiles: WhaleProfile[]): Promise<void> {
    if (profiles.length === 0) return;
    const nowIso = new Date().toISOString();
    const rows = profiles.map((p) => ({
      wallet_address: p.wallet_address,
      observed_swaps_count: p.observed_swaps_count,
      completed_roundtrips: p.completed_roundtrips,
      winning_roundtrips: p.winning_roundtrips,
      estimated_pnl_usd: round4(p.estimated_pnl_usd),
      total_buy_volume_usd: round4(p.total_buy_volume_usd),
      avg_hold_seconds: Math.trunc(p.avg_hold_seconds),
      is_flagged_mev_or_wash: p.is_flagged_mev_or_wash,
      trust_score: round4(p.trust_score),
      last_token_symbol: p.last_token_symbol,
      last_seen_at: p.last_seen_at ?? nowIso,
      updated_at: nowIso,
    }));
    for (let i = 0; i < rows.length; i += 100) {
      await fetchJson(`${this.restBase}/sim_whale_wallets?on_conflict=wallet_address`, {
        method: "POST",
        headers: { ...this.headers, Prefer: "resolution=merge-duplicates" },
        body: JSON.stringify(rows.slice(i, i + 100)),
      });
    }
  }

  private toPortfolio(r: Record<string, unknown>): PortfolioState {
    return {
      id: Number(r.id),
      strategy_key: String(r.strategy_key),
      display_name: String(r.display_name),
      initial_cash_usd: Number(r.initial_cash_usd),
      cash_usd: Number(r.cash_usd),
      realized_pnl_usd: Number(r.realized_pnl_usd ?? 0),
      total_fees_usd: Number(r.total_fees_usd ?? 0),
      wins_count: Number(r.wins_count ?? 0),
      losses_count: Number(r.losses_count ?? 0),
    };
  }

  private toPosition(r: Record<string, unknown>): Position {
    return {
      id: Number(r.id),
      portfolio_id: Number(r.portfolio_id),
      strategy_key: String(r.strategy_key),
      market: r.market === "solana_dex" ? "solana_dex" : "binance_spot",
      symbol: String(r.symbol),
      status: r.status === "closed" ? "closed" : "open",
      quantity: Number(r.quantity),
      notional_entry_usd: Number(r.notional_entry_usd),
      entry_price: Number(r.entry_price),
      highest_price: Number(r.highest_price),
      trail_pct: Number(r.trail_pct),
      trailing_stop_price: Number(r.trailing_stop_price),
      take_profit_price: r.take_profit_price != null ? Number(r.take_profit_price) : null,
      exit_price: r.exit_price != null ? Number(r.exit_price) : null,
      entry_fee_usd: Number(r.entry_fee_usd ?? 0),
      exit_fee_usd: Number(r.exit_fee_usd ?? 0),
      slippage_bps: Number(r.slippage_bps ?? 0),
      net_pnl_usd: r.net_pnl_usd != null ? Number(r.net_pnl_usd) : null,
      net_pnl_pct: r.net_pnl_pct != null ? Number(r.net_pnl_pct) : null,
      entry_reason: String(r.entry_reason),
      exit_reason: r.exit_reason ? String(r.exit_reason) : null,
      signal_meta: (r.signal_meta as Record<string, unknown>) ?? {},
      opened_at: String(r.opened_at),
      closed_at: r.closed_at ? String(r.closed_at) : null,
    };
  }
}

// Indicators
function sma(vals: number[], period: number): number | null {
  if (vals.length < period || period <= 0) return null;
  const slice = vals.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

function ema(vals: number[], period: number): number | null {
  if (vals.length < period || period <= 0) return null;
  const mult = 2.0 / (period + 1.0);
  let cur = vals.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < vals.length; i++) {
    cur = (vals[i] - cur) * mult + cur;
  }
  return cur;
}

function rsiWilder(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  const gains: number[] = [];
  const losses: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gains.push(d > 0 ? d : 0);
    losses.push(d < 0 ? -d : 0);
  }
  let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < gains.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
  }
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function atrWilder(candles: Candle[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const pc = candles[i - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return atr;
}

// Shared Paper Engine methods
function computeEquity(
  portfolio: PortfolioState,
  openPositions: Position[],
  quotes: Map<string, BookQuote>,
): number {
  let openVal = 0;
  for (const pos of openPositions) {
    const q = quotes.get(pos.symbol);
    const mark = q && q.bidPrice > 0 ? q.bidPrice : pos.entry_price;
    openVal += pos.quantity * mark;
  }
  return round6(portfolio.cash_usd + openVal);
}

function closePositionInPlace(
  cfg: EngineConfig,
  portfolio: PortfolioState,
  pos: Position,
  fillExitPrice: number,
  reason: string,
  nowIso: string,
): void {
  const gross = pos.quantity * fillExitPrice;
  const exitFee = gross * cfg.feeRate;
  const netProceeds = gross - exitFee;
  const totalCost = pos.notional_entry_usd + pos.entry_fee_usd;
  const netPnl = netProceeds - totalCost;
  const netPnlPct = totalCost > 0 ? (netPnl / totalCost) * 100 : 0;

  pos.status = "closed";
  pos.exit_price = fillExitPrice;
  pos.exit_fee_usd = round6(exitFee);
  pos.net_pnl_usd = round6(netPnl);
  pos.net_pnl_pct = round4(netPnlPct);
  pos.exit_reason = reason;
  pos.closed_at = nowIso;

  portfolio.cash_usd = round6(portfolio.cash_usd + netProceeds);
  portfolio.total_fees_usd = round6(portfolio.total_fees_usd + exitFee);
  portfolio.realized_pnl_usd = round6(portfolio.realized_pnl_usd + netPnl);
  if (netPnl > 0) portfolio.wins_count += 1;
  else portfolio.losses_count += 1;
}

function evaluateOpenPosition(
  cfg: EngineConfig,
  portfolio: PortfolioState,
  pos: Position,
  quote: BookQuote,
  intervalHigh: number,
  intervalLow: number,
  nowMs: number,
): { closed: boolean; modified: boolean } {
  const nowIso = new Date(nowMs).toISOString();
  const slipSell = 1.0 - cfg.slippageBps / 10000.0;

  const effLow = Math.min(quote.bidPrice, intervalLow);
  if (effLow <= pos.trailing_stop_price) {
    const rawExit = Math.min(quote.bidPrice, pos.trailing_stop_price);
    closePositionInPlace(cfg, portfolio, pos, Math.max(rawExit * slipSell, 1e-12), "trailing_stop", nowIso);
    return { closed: true, modified: true };
  }

  const effHigh = Math.max(quote.bidPrice, intervalHigh);
  if (pos.take_profit_price != null && effHigh >= pos.take_profit_price) {
    closePositionInPlace(cfg, portfolio, pos, Math.max(pos.take_profit_price * slipSell, 1e-12), "take_profit", nowIso);
    return { closed: true, modified: true };
  }

  let modified = false;
  if (effHigh > pos.highest_price) {
    pos.highest_price = effHigh;
    const candStop = effHigh * (1.0 - pos.trail_pct / 100.0);
    if (candStop > pos.trailing_stop_price) {
      pos.trailing_stop_price = candStop;
    }
    modified = true;
  }

  if (quote.bidPrice <= pos.trailing_stop_price) {
    closePositionInPlace(cfg, portfolio, pos, Math.max(quote.bidPrice * slipSell, 1e-12), "trailing_reversal", nowIso);
    return { closed: true, modified: true };
  }

  const ageHours = (nowMs - Date.parse(pos.opened_at)) / 3600000.0;
  if (ageHours >= cfg.maxHoldHours) {
    closePositionInPlace(
      cfg,
      portfolio,
      pos,
      Math.max(quote.bidPrice * slipSell, 1e-12),
      `time_stop_${Math.trunc(cfg.maxHoldHours)}h`,
      nowIso,
    );
    return { closed: true, modified: true };
  }

  return { closed: false, modified };
}

function openPosition(
  cfg: EngineConfig,
  portfolio: PortfolioState,
  signal: EntrySignal,
  quote: BookQuote,
  equityUsd: number,
  openPositions: Position[],
  nowIso: string,
): Position | null {
  if (openPositions.length >= cfg.maxOpenPositions) return null;
  if (openPositions.some((p) => p.symbol === signal.symbol)) return null;
  if (quote.askPrice <= 0) return null;

  const budget = Math.min(equityUsd * cfg.maxPositionPct, portfolio.cash_usd);
  if (budget < cfg.minNotionalUsd) return null;

  const fillEntry = quote.askPrice * (1.0 + cfg.slippageBps / 10000.0);
  const notional = budget / (1.0 + cfg.feeRate);
  const entryFee = budget - notional;
  const qty = notional / fillEntry;
  const stopPx = fillEntry * (1.0 - signal.trailPct / 100.0);
  const tpPx = signal.takeProfitPct != null ? fillEntry * (1.0 + signal.takeProfitPct / 100.0) : null;

  portfolio.cash_usd = Math.max(0, round6(portfolio.cash_usd - budget));
  portfolio.total_fees_usd = round6(portfolio.total_fees_usd + entryFee);

  return {
    portfolio_id: portfolio.id,
    strategy_key: portfolio.strategy_key,
    market: signal.market,
    symbol: signal.symbol,
    status: "open",
    quantity: qty,
    notional_entry_usd: round6(notional),
    entry_price: fillEntry,
    highest_price: fillEntry,
    trail_pct: signal.trailPct,
    trailing_stop_price: stopPx,
    take_profit_price: tpPx,
    exit_price: null,
    entry_fee_usd: round6(entryFee),
    exit_fee_usd: 0,
    slippage_bps: cfg.slippageBps,
    net_pnl_usd: null,
    net_pnl_pct: null,
    entry_reason: signal.reason,
    exit_reason: null,
    signal_meta: signal.meta,
    opened_at: nowIso,
    closed_at: null,
  };
}

// ---------------- STRATEGY 1: BINANCE 15m MOMENTUM ----------------
const BINANCE_BASES = ["https://data-api.binance.vision/api/v3", "https://api.binance.com/api/v3"];

async function binanceGet(path: string): Promise<unknown> {
  let lastErr: unknown;
  for (const base of BINANCE_BASES) {
    try {
      return await fetchJson(`${base}/${path}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function fetchBinanceKlines(symbol: string, limit: number): Promise<Candle[]> {
  const raw = (await binanceGet(`klines?symbol=${symbol}&interval=15m&limit=${limit}`)) as unknown[][];
  return raw.map((r) => ({
    openTimeMs: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
    closeTimeMs: Number(r[6]),
    quoteVolume: Number(r[7]),
  }));
}

async function runBinanceMomentum(db: SupabaseDb): Promise<string> {
  const strategyKey = "binance_momentum_15m";
  if (await db.hasRecentRunWithinSeconds(strategyKey, 90)) {
    return "Skipped duplicate run within 90s";
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const portfolio = await db.getOrCreatePortfolio(
    strategyKey,
    "Binance 15m Momentum + Trailing Stop ($500 Paper)",
    500,
  );
  const openPositions = await db.listOpenPositions(strategyKey);

  const tickers = (await binanceGet("ticker/24hr")) as Array<Record<string, unknown>>;
  const movers: Array<[number, string]> = [];
  for (const row of tickers) {
    const sym = String(row.symbol ?? "");
    if (!sym.endsWith("USDT")) continue;
    const base = sym.slice(0, -4);
    if (EXCLUDED_BASES.has(base) || /(UP|DOWN|BULL|BEAR)$/.test(base)) continue;
    const qv = Number(row.quoteVolume ?? 0);
    const pct = Number(row.priceChangePercent ?? 0);
    if (qv >= 20_000_000 && pct > 1.0) movers.push([pct, sym]);
  }
  movers.sort((a, b) => b[0] - a[0]);
  const candidates = [...CORE_WATCHLIST];
  for (const [, sym] of movers.slice(0, 12)) {
    if (!candidates.includes(sym)) candidates.push(sym);
  }

  const needed = new Set([...openPositions.map((p) => p.symbol), ...candidates]);
  const rawBooks = (await binanceGet("ticker/bookTicker")) as Array<Record<string, unknown>>;
  const quotes = new Map<string, BookQuote>();
  for (const b of rawBooks) {
    const sym = String(b.symbol ?? "");
    if (!needed.has(sym)) continue;
    const bid = Number(b.bidPrice ?? 0);
    const ask = Number(b.askPrice ?? 0);
    if (bid > 0 && ask >= bid) {
      quotes.set(sym, {
        symbol: sym,
        bidPrice: bid,
        askPrice: ask,
        spreadBps: ((ask - bid) / bid) * 10000.0,
      });
    }
  }

  let closedCount = 0;
  const notes: string[] = [];
  const stillOpen: Position[] = [];

  for (const pos of openPositions) {
    const q = quotes.get(pos.symbol);
    if (!q) {
      stillOpen.push(pos);
      continue;
    }
    const candles = await fetchBinanceKlines(pos.symbol, 6);
    const openedMs = Date.parse(pos.opened_at);
    const rel = candles.filter((c) => c.closeTimeMs >= openedMs);
    const hi = rel.length ? Math.max(...rel.map((c) => c.high), q.bidPrice) : q.bidPrice;
    const lo = rel.length ? Math.min(...rel.map((c) => c.low), q.bidPrice) : q.bidPrice;

    const res = evaluateOpenPosition(BINANCE_CFG, portfolio, pos, q, hi, lo, nowMs);
    if (res.closed) {
      await db.updatePosition(pos);
      closedCount += 1;
      notes.push(`EXIT ${pos.symbol} (${pos.exit_reason}: ${(pos.net_pnl_usd ?? 0) >= 0 ? "+" : ""}${(pos.net_pnl_usd ?? 0).toFixed(2)} USD)`);
    } else {
      if (res.modified) await db.updatePosition(pos);
      stillOpen.push(pos);
    }
  }

  const signals: EntrySignal[] = [];
  const openSyms = new Set(stillOpen.map((p) => p.symbol));
  if (stillOpen.length < BINANCE_CFG.maxOpenPositions) {
    const scanTargets = candidates.filter((s) => !openSyms.has(s) && quotes.has(s));
    for (let i = 0; i < scanTargets.length; i += 4) {
      const batch = scanTargets.slice(i, i + 4);
      const batchCandles = await Promise.all(batch.map((sym) => fetchBinanceKlines(sym, 120)));
      for (let j = 0; j < batch.length; j++) {
        const sym = batch[j];
        const q = quotes.get(sym)!;
        const candles = batchCandles[j];
        if (candles.length < 105 || q.spreadBps > 25.0) continue;

        const closed = candles.slice(0, -1);
        const sigBar = closed[closed.length - 1];
        const prior = closed.slice(-21, -1);
        if (prior.length < 20 || sigBar.open <= 0) continue;

        const bodyPct = ((sigBar.close - sigBar.open) / sigBar.open) * 100.0;
        const range = sigBar.high - sigBar.low;
        if (bodyPct < 0.70 || range <= 0 || (sigBar.close - sigBar.low) / range < 0.65) continue;

        const priorHigh = Math.max(...prior.map((c) => c.high));
        if (sigBar.close <= priorHigh) continue;

        const avgQvol = prior.reduce((a, c) => a + c.quoteVolume, 0) / prior.length;
        const volRatio = avgQvol > 0 ? sigBar.quoteVolume / avgQvol : 0;
        if (volRatio < 1.75) continue;

        const closes = closed.map((c) => c.close);
        const ema25 = ema(closes, 25);
        const ema99 = ema(closes, 99);
        const sma25 = sma(closes, 25);
        const preRsi = rsiWilder(closes.slice(0, -1), 14);
        const postRsi = rsiWilder(closes, 14);
        const atr14 = atrWilder(closed, 14);
        if (!ema25 || !ema99 || !sma25 || !preRsi || !postRsi || !atr14) continue;

        if (!(sigBar.close > ema25 && ema25 >= ema99 * 0.995)) continue;
        if (!(preRsi >= 45.0 && preRsi <= 75.0)) continue;
        if (q.askPrice <= sigBar.open) continue;

        const chasePct = ((q.askPrice - sigBar.close) / sigBar.close) * 100.0;
        if (chasePct > 1.50 || chasePct < -0.60) continue;

        const atrPct = (atr14 / q.askPrice) * 100.0;
        const trailPct = round4(Math.min(6.0, Math.max(1.8, atrPct * 2.2)));
        const score = round4(volRatio * 10.0 + bodyPct);
        signals.push({
          symbol: sym,
          market: "binance_spot",
          trailPct,
          takeProfitPct: null,
          reason: `15m breakout +${bodyPct.toFixed(2)}% | vol ${volRatio.toFixed(1)}x | preRSI ${preRsi.toFixed(1)} | trail ${trailPct.toFixed(2)}%`,
          score,
          meta: {
            body_pct: round4(bodyPct),
            vol_ratio: round4(volRatio),
            pre_rsi_14: round4(preRsi),
            rsi_14: round4(postRsi),
            atr_pct: round4(atrPct),
            prior_20_high: priorHigh,
            spread_bps: round4(q.spreadBps),
          },
        });
      }
    }
  }

  signals.sort((a, b) => b.score - a.score);
  let openedCount = 0;
  for (const sig of signals) {
    if (stillOpen.length >= BINANCE_CFG.maxOpenPositions) break;
    const q = quotes.get(sig.symbol);
    if (!q) continue;
    const eq = computeEquity(portfolio, stillOpen, quotes);
    const pos = openPosition(BINANCE_CFG, portfolio, sig, q, eq, stillOpen, nowIso);
    if (pos) {
      const saved = await db.insertPosition(pos);
      stillOpen.push(saved);
      openedCount += 1;
      notes.push(`BUY ${sig.symbol} @ ${saved.entry_price.toPrecision(6)}`);
    }
  }

  const finalEq = computeEquity(portfolio, stillOpen, quotes);
  await db.updatePortfolio(portfolio);
  const noteStr = notes.length ? notes.join("; ") : "No new breakouts or exits this cycle";
  const summary = `Scanned ${candidates.length} coins | Open: ${stillOpen.length} | Equity: $${finalEq.toFixed(2)} (Cash: $${portfolio.cash_usd.toFixed(2)}, Fees: $${portfolio.total_fees_usd.toFixed(4)}) | ${noteStr}`;

  await db.insertRun({
    portfolio_id: portfolio.id,
    strategy_key: strategyKey,
    scanned_count: candidates.length,
    opened_count: openedCount,
    closed_count: closedCount,
    open_positions_count: stillOpen.length,
    cash_usd: portfolio.cash_usd,
    equity_usd: finalEq,
    status: "ok",
    summary,
  });
  return summary;
}

// ---------------- STRATEGY 2: SOLANA WHALE COPY ----------------
function makeDexQuote(symbol: string, priceUsd: number, liqUsd: number): BookQuote {
  const half = liqUsd >= 250_000 ? 0.0006 : liqUsd >= 100_000 ? 0.001 : 0.0018;
  const bid = Math.max(priceUsd * (1 - half), 1e-12);
  const ask = Math.max(priceUsd * (1 + half), bid);
  return { symbol, bidPrice: bid, askPrice: ask, spreadBps: ((ask - bid) / bid) * 10000.0 };
}

function passesSolanaSafety(s: SolanaTokenSnapshot): boolean {
  if (s.liquidityUsd < 35_000) return false;
  if (s.ageMinutes < 45.0) return false;
  if (s.buysH1 < 15 || s.sellsH1 < 8) return false;
  if (s.sellsH1 / Math.max(s.buysH1, 1) < 0.15) return false;
  if (s.priceChangeH1Pct < -25.0 || s.priceChangeH1Pct > 220.0) return false;
  return true;
}

function computeTrustScore(p: WhaleProfile): number {
  if (p.is_flagged_mev_or_wash) return -100.0;
  const winBonus = p.winning_roundtrips * 8.0;
  const lossPenalty = Math.max(0, p.completed_roundtrips - p.winning_roundtrips) * 6.0;
  const pnlPts = Math.max(-30, Math.min(50, p.estimated_pnl_usd / 150.0));
  const volPts = Math.min(12, p.total_buy_volume_usd / 5000.0);
  return round4(winBonus - lossPenalty + pnlPts + volPts);
}

async function fetchDexScreenerSnapshots(mints: string[], nowMs: number): Promise<Map<string, SolanaTokenSnapshot>> {
  const unique = [...new Set(mints.filter((m) => m && !SOLANA_QUOTE_MINTS.has(m)))];
  const out = new Map<string, SolanaTokenSnapshot>();
  if (!unique.length) return out;

  for (let i = 0; i < unique.length; i += 25) {
    const chunk = unique.slice(i, i + 25);
    const data = (await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${chunk.join(",")}`)) as {
      pairs?: Array<Record<string, unknown>>;
    };
    const best = new Map<string, Record<string, unknown>>();
    for (const pair of data?.pairs ?? []) {
      if (pair.chainId !== "solana") continue;
      const baseTok = (pair.baseToken as Record<string, unknown>) ?? {};
      const mint = String(baseTok.address ?? "");
      if (!chunk.includes(mint)) continue;
      const liq = Number(((pair.liquidity as Record<string, unknown>) ?? {}).usd ?? 0);
      const prev = best.get(mint);
      const prevLiq = prev ? Number(((prev.liquidity as Record<string, unknown>) ?? {}).usd ?? 0) : -1;
      if (liq > prevLiq) best.set(mint, pair);
    }

    for (const [mint, pair] of best.entries()) {
      const baseTok = (pair.baseToken as Record<string, unknown>) ?? {};
      const txH1 = (((pair.txns as Record<string, unknown>) ?? {}).h1 as Record<string, unknown>) ?? {};
      const priceUsd = Number(pair.priceUsd ?? 0);
      if (!(priceUsd > 0)) continue;
      const liqUsd = Number(((pair.liquidity as Record<string, unknown>) ?? {}).usd ?? 0);
      const vol24 = Number(((pair.volume as Record<string, unknown>) ?? {}).h24 ?? 0);
      const chgH1 = Number(((pair.priceChange as Record<string, unknown>) ?? {}).h1 ?? 0);
      const created = Number(pair.pairCreatedAt ?? 0);
      const ageMin = created > 0 ? Math.max(0, (nowMs - created) / 60000.0) : 1440.0;
      const rawSym = String(baseTok.symbol ?? "SPL").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) || "SPL";
      out.set(mint, {
        tokenMint: mint,
        baseSymbol: String(baseTok.symbol ?? "SPL"),
        tokenName: String(baseTok.name ?? ""),
        poolAddress: String(pair.pairAddress ?? ""),
        dexId: String(pair.dexId ?? "solana_dex"),
        priceUsd,
        liquidityUsd: liqUsd,
        volumeH24Usd: vol24,
        buysH1: Number(txH1.buys ?? 0),
        sellsH1: Number(txH1.sells ?? 0),
        priceChangeH1Pct: chgH1,
        ageMinutes: ageMin,
        positionSymbol: `${rawSym}:${mint.slice(0, 6)}`,
      });
    }
  }
  return out;
}

async function fetchPoolWhaleSwaps(poolAddr: string, targetMint: string, minUsd: number): Promise<SolanaSwap[]> {
  const data = (await fetchJson(
    `https://api.geckoterminal.com/api/v2/networks/solana/pools/${poolAddr}/trades?trade_volume_in_usd_greater_than=${Math.trunc(minUsd)}`,
  )) as { data?: Array<{ attributes?: Record<string, unknown> }> };
  const swaps: SolanaSwap[] = [];
  for (const row of data?.data ?? []) {
    const a = row.attributes ?? {};
    if (a.is_anomalous === true) continue;
    const wallet = String(a.tx_from_address ?? "").trim();
    const txHash = String(a.tx_hash ?? "").trim();
    const tsMs = Date.parse(String(a.block_timestamp ?? ""));
    if (!wallet || !txHash || Number.isNaN(tsMs)) continue;

    const fromTok = String(a.from_token_address ?? "");
    const toTok = String(a.to_token_address ?? "");
    const volUsd = Number(a.volume_in_usd ?? 0);
    const blockNumber = Number(a.block_number ?? 0);
    let side: "buy" | "sell";
    let tokAmt = 0;
    let tokPx = 0;
    if (toTok === targetMint) {
      side = "buy";
      tokAmt = Number(a.to_token_amount ?? 0);
      tokPx = Number(a.price_to_in_usd ?? 0);
    } else if (fromTok === targetMint) {
      side = "sell";
      tokAmt = Number(a.from_token_amount ?? 0);
      tokPx = Number(a.price_from_in_usd ?? 0);
    } else {
      continue;
    }
    if (volUsd > 0 && tokAmt > 0 && tokPx > 0) {
      swaps.push({
        txHash,
        blockNumber,
        timestampMs: tsMs,
        walletAddress: wallet,
        side,
        tokenMint: targetMint,
        tokenAmount: tokAmt,
        tokenPriceUsd: tokPx,
        volumeUsd: volUsd,
        poolAddress: poolAddr,
      });
    }
  }
  return swaps;
}

async function runSolanaWhaleCopy(db: SupabaseDb): Promise<string> {
  const strategyKey = "solana_whale_copy";
  if (await db.hasRecentRunWithinSeconds(strategyKey, 90)) {
    return "Skipped duplicate run within 90s";
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const portfolio = await db.getOrCreatePortfolio(
    strategyKey,
    "Solana DEX Whale Copy + Anti-Rug ($500 Paper)",
    500,
  );
  const openPositions = await db.listOpenPositions(strategyKey);

  const trendPayload = (await fetchJson(
    "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1",
  )) as { data?: Array<Record<string, unknown>> };

  const trendingPools: Array<{ poolAddress: string; tokenMint: string; name: string }> = [];
  for (const item of trendPayload?.data ?? []) {
    const attrs = (item.attributes as Record<string, unknown>) ?? {};
    const rels = (item.relationships as Record<string, unknown>) ?? {};
    const baseId = String((((rels.base_token as Record<string, unknown>)?.data as Record<string, unknown>)?.id) ?? "");
    const quoteId = String((((rels.quote_token as Record<string, unknown>)?.data as Record<string, unknown>)?.id) ?? "");
    const baseMint = baseId.startsWith("solana_") ? baseId.slice(7) : "";
    const quoteMint = quoteId.startsWith("solana_") ? quoteId.slice(7) : "";
    const targetMint = baseMint && !SOLANA_QUOTE_MINTS.has(baseMint)
      ? baseMint
      : quoteMint && !SOLANA_QUOTE_MINTS.has(quoteMint)
      ? quoteMint
      : "";
    const poolAddr = String(attrs.address ?? "");
    const reserve = Number(attrs.reserve_in_usd ?? 0);
    if (poolAddr && targetMint && reserve >= 25_000) {
      trendingPools.push({ poolAddress: poolAddr, tokenMint: targetMint, name: String(attrs.name ?? "SPL") });
    }
    if (trendingPools.length >= 10) break;
  }

  const openMints = openPositions.map((p) => String(p.signal_meta.token_mint ?? "")).filter(Boolean);
  const allMints = [...new Set([...openMints, ...trendingPools.map((p) => p.tokenMint)])];
  const snapshots = await fetchDexScreenerSnapshots(allMints, nowMs);

  const quotes = new Map<string, BookQuote>();
  for (const snap of snapshots.values()) {
    quotes.set(snap.positionSymbol, makeDexQuote(snap.positionSymbol, snap.priceUsd, snap.liquidityUsd));
  }

  const swapsByPool = new Map<string, SolanaSwap[]>();
  let closedCount = 0;
  const notes: string[] = [];
  const stillOpen: Position[] = [];

  for (const pos of openPositions) {
    const mint = String(pos.signal_meta.token_mint ?? "");
    const poolAddr = String(pos.signal_meta.pool_address ?? "");
    const snap = snapshots.get(mint);

    if (!snap || snap.liquidityUsd < 10_000) {
      const fallbackPx = snap ? snap.priceUsd : pos.entry_price * 0.25;
      closePositionInPlace(SOLANA_CFG, portfolio, pos, Math.max(fallbackPx * 0.70, 1e-12), "liquidity_rug_guard", nowIso);
      await db.updatePosition(pos);
      closedCount += 1;
      notes.push(`RUG-EXIT ${pos.symbol} (${(pos.net_pnl_usd ?? 0).toFixed(2)} USD)`);
      continue;
    }

    const q = makeDexQuote(pos.symbol, snap.priceUsd, snap.liquidityUsd);
    quotes.set(pos.symbol, q);

    const activePool = poolAddr || snap.poolAddress;
    if (activePool && mint) {
      if (!swapsByPool.has(activePool)) {
        await sleep(1600);
        try {
          swapsByPool.set(activePool, await fetchPoolWhaleSwaps(activePool, mint, 500));
        } catch {
          swapsByPool.set(activePool, []);
        }
      }
      const tracked = new Set((pos.signal_meta.copied_whales as string[]) ?? []);
      const openedMs = Date.parse(pos.opened_at);
      const soldByWhale = new Map<string, number>();
      for (const sw of swapsByPool.get(activePool) ?? []) {
        if (sw.side === "sell" && tracked.has(sw.walletAddress) && sw.timestampMs > openedMs) {
          soldByWhale.set(sw.walletAddress, (soldByWhale.get(sw.walletAddress) ?? 0) + sw.volumeUsd);
        }
      }
      let sellerTag: string | null = null;
      for (const [w, usd] of soldByWhale.entries()) {
        if (usd >= 500) {
          sellerTag = `${w.slice(0, 6)}..($${Math.round(usd)})`;
          break;
        }
      }
      if (sellerTag) {
        const fillPx = Math.max(q.bidPrice * (1 - SOLANA_CFG.slippageBps / 10000.0), 1e-12);
        closePositionInPlace(SOLANA_CFG, portfolio, pos, fillPx, `whale_exit(${sellerTag})`, nowIso);
        await db.updatePosition(pos);
        closedCount += 1;
        notes.push(`WHALE-SELL ${pos.symbol} (${(pos.net_pnl_usd ?? 0) >= 0 ? "+" : ""}${(pos.net_pnl_usd ?? 0).toFixed(2)} USD)`);
        continue;
      }
    }

    const res = evaluateOpenPosition(SOLANA_CFG, portfolio, pos, q, q.bidPrice, q.bidPrice, nowMs);
    if (res.closed) {
      await db.updatePosition(pos);
      closedCount += 1;
      notes.push(`EXIT ${pos.symbol} (${pos.exit_reason}: ${(pos.net_pnl_usd ?? 0) >= 0 ? "+" : ""}${(pos.net_pnl_usd ?? 0).toFixed(2)} USD)`);
    } else {
      if (res.modified) await db.updatePosition(pos);
      stillOpen.push(pos);
    }
  }

  // Pre-filter trending pools via DexScreener safety checks before calling GeckoTerminal /trades
  const safePools = trendingPools
    .filter((p) => {
      const s = snapshots.get(p.tokenMint);
      return s != null && passesSolanaSafety(s);
    })
    .slice(0, 4);

  const inspectedPools: typeof safePools = [];
  for (const p of safePools) {
    if (!swapsByPool.has(p.poolAddress)) {
      await sleep(1700);
      try {
        swapsByPool.set(p.poolAddress, await fetchPoolWhaleSwaps(p.poolAddress, p.tokenMint, 1000));
        inspectedPools.push(p);
      } catch {
        break;
      }
    } else {
      inspectedPools.push(p);
    }
  }

  const allWallets: string[] = [];
  for (const list of swapsByPool.values()) {
    for (const sw of list) allWallets.push(sw.walletAddress);
  }
  const whaleMap = await db.getWhaleWallets(allWallets);
  const dirty = new Map<string, WhaleProfile>();

  const signals: EntrySignal[] = [];
  const openSyms = new Set(stillOpen.map((p) => p.symbol));

  for (const p of inspectedPools) {
    const snap = snapshots.get(p.tokenMint);
    const poolSwaps = swapsByPool.get(p.poolAddress) ?? [];
    const byWallet = new Map<string, SolanaSwap[]>();
    for (const sw of poolSwaps) {
      const arr = byWallet.get(sw.walletAddress) ?? [];
      arr.push(sw);
      byWallet.set(sw.walletAddress, arr);
    }

    for (const [wallet, wSwaps] of byWallet.entries()) {
      wSwaps.sort((a, b) => a.timestampMs - b.timestampMs || a.blockNumber - b.blockNumber);
      const prev = whaleMap.get(wallet);
      const cutoff = prev?.last_seen_at ? Date.parse(prev.last_seen_at) : 0;
      const fresh = wSwaps.filter((s) => s.timestampMs > cutoff);
      if (!fresh.length) continue;

      const prof: WhaleProfile = prev ?? {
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

      const buys = wSwaps.filter((s) => s.side === "buy");
      const sells = wSwaps.filter((s) => s.side === "sell");
      for (const b of buys) {
        for (const s of sells) {
          if (b.blockNumber === s.blockNumber || Math.abs(s.timestampMs - b.timestampMs) <= 45_000) {
            prof.is_flagged_mev_or_wash = true;
            break;
          }
        }
        if (prof.is_flagged_mev_or_wash) break;
      }

      prof.observed_swaps_count += fresh.length;
      prof.total_buy_volume_usd += fresh.filter((s) => s.side === "buy").reduce((a, s) => a + s.volumeUsd, 0);

      const freshSells = fresh.filter((s) => s.side === "sell");
      if (!prof.is_flagged_mev_or_wash && buys.length && freshSells.length) {
        const firstBuy = buys[0];
        const validSells = freshSells.filter((s) => s.timestampMs - firstBuy.timestampMs > 45_000);
        if (validSells.length) {
          const buyTok = buys.reduce((a, b) => a + b.tokenAmount, 0);
          const buyUsd = buys.reduce((a, b) => a + b.volumeUsd, 0);
          const sellTok = validSells.reduce((a, s) => a + s.tokenAmount, 0);
          const sellUsd = validSells.reduce((a, s) => a + s.volumeUsd, 0);
          const estPnl = Math.min(buyTok, sellTok) * (sellUsd / Math.max(sellTok, 1e-12) - buyUsd / Math.max(buyTok, 1e-12));
          const holdSec = Math.trunc((validSells[validSells.length - 1].timestampMs - firstBuy.timestampMs) / 1000);
          prof.completed_roundtrips += 1;
          if (estPnl > 0) prof.winning_roundtrips += 1;
          prof.estimated_pnl_usd += estPnl;
          prof.avg_hold_seconds = prof.avg_hold_seconds === 0 ? holdSec : Math.trunc((prof.avg_hold_seconds + holdSec) / 2);
        }
      }

      prof.last_token_symbol = snap?.baseSymbol ?? p.name;
      prof.last_seen_at = new Date(Math.max(...fresh.map((s) => s.timestampMs))).toISOString();
      prof.trust_score = computeTrustScore(prof);
      whaleMap.set(wallet, prof);
      dirty.set(wallet, prof);
    }

    if (!snap || openSyms.has(snap.positionSymbol) || stillOpen.length >= SOLANA_CFG.maxOpenPositions) continue;

    const recent = poolSwaps.filter((s) => nowMs - s.timestampMs >= 0 && nowMs - s.timestampMs <= 20 * 60_000);
    if (!recent.length) continue;

    let buySum = 0;
    let sellSum = 0;
    const wBuy = new Map<string, number>();
    const wSell = new Map<string, number>();
    for (const sw of recent) {
      if (whaleMap.get(sw.walletAddress)?.is_flagged_mev_or_wash) continue;
      if (sw.side === "buy") {
        buySum += sw.volumeUsd;
        wBuy.set(sw.walletAddress, (wBuy.get(sw.walletAddress) ?? 0) + sw.volumeUsd);
      } else {
        sellSum += sw.volumeUsd;
        wSell.set(sw.walletAddress, (wSell.get(sw.walletAddress) ?? 0) + sw.volumeUsd);
      }
    }
    if (buySum < Math.max(1500, sellSum * 1.8)) continue;

    const conviction: Array<{ trust: number; wallet: string; usd: number }> = [];
    let provenCount = 0;
    for (const [w, usd] of wBuy.entries()) {
      if ((wSell.get(w) ?? 0) > 0 || usd < 1500) continue;
      const prof = whaleMap.get(w);
      if (prof?.is_flagged_mev_or_wash) continue;
      const trust = prof?.trust_score ?? 0;
      if (prof && trust >= 12.0 && prof.winning_roundtrips >= 1) provenCount += 1;
      conviction.push({ trust, wallet: w, usd });
    }
    if (!conviction.length) continue;
    conviction.sort((a, b) => b.trust - a.trust || b.usd - a.usd);
    const clusterUsd = conviction.reduce((a, x) => a + x.usd, 0);
    if (!(provenCount >= 1 || (conviction.length >= 2 && clusterUsd >= 3500))) continue;

    const tag = provenCount >= 1 ? "proven-whale" : `${conviction.length}-whale-cluster`;
    signals.push({
      symbol: snap.positionSymbol,
      market: "solana_dex",
      trailPct: 14.0,
      takeProfitPct: 80.0,
      reason: `Solana ${tag} bought $${Math.round(clusterUsd).toLocaleString()} in 20m | liq $${Math.round(snap.liquidityUsd).toLocaleString()} | TP +80% / trail 14%`,
      score: round4(clusterUsd / 500.0 + provenCount * 15.0 + conviction[0].trust),
      meta: {
        token_mint: snap.tokenMint,
        token_name: snap.tokenName,
        pool_address: snap.poolAddress,
        dex_id: snap.dexId,
        liquidity_usd: round4(snap.liquidityUsd),
        whale_cluster_buy_usd: round4(clusterUsd),
        copied_whales: conviction.slice(0, 5).map((x) => x.wallet),
        top_whale_trust_score: round4(conviction[0].trust),
      },
    });
  }

  if (dirty.size > 0) {
    await db.upsertWhaleWallets([...dirty.values()]);
  }

  signals.sort((a, b) => b.score - a.score);
  let openedCount = 0;
  for (const sig of signals) {
    if (stillOpen.length >= SOLANA_CFG.maxOpenPositions) break;
    const q = quotes.get(sig.symbol);
    if (!q) continue;
    const eq = computeEquity(portfolio, stillOpen, quotes);
    const pos = openPosition(SOLANA_CFG, portfolio, sig, q, eq, stillOpen, nowIso);
    if (pos) {
      const saved = await db.insertPosition(pos);
      stillOpen.push(saved);
      openedCount += 1;
      notes.push(`COPY-BUY ${sig.symbol} @ ${saved.entry_price.toPrecision(6)}`);
    }
  }

  const finalEq = computeEquity(portfolio, stillOpen, quotes);
  await db.updatePortfolio(portfolio);
  const flaggedMev = [...dirty.values()].filter((p) => p.is_flagged_mev_or_wash).length;
  const noteStr = notes.length ? notes.join("; ") : "No qualified whale cluster entries this cycle";
  const summary = `Scanned ${trendingPools.length} Solana pools (${inspectedPools.length} passed safety, ${dirty.size} whales profiled, ${flaggedMev} MEV/wash blocked) | Open: ${stillOpen.length} | Equity: $${finalEq.toFixed(2)} (Cash: $${portfolio.cash_usd.toFixed(2)}, Fees: $${portfolio.total_fees_usd.toFixed(4)}) | ${noteStr}`;

  await db.insertRun({
    portfolio_id: portfolio.id,
    strategy_key: strategyKey,
    scanned_count: trendingPools.length,
    opened_count: openedCount,
    closed_count: closedCount,
    open_positions_count: stillOpen.length,
    cash_usd: portfolio.cash_usd,
    equity_usd: finalEq,
    status: "ok",
    summary,
  });
  return summary;
}

function resolveSupabaseAdminKey(): string {
  const rawSecretMap = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (rawSecretMap) {
    try {
      const parsed = JSON.parse(rawSecretMap) as Record<string, string>;
      const firstKey = parsed.default ?? Object.values(parsed)[0];
      if (firstKey) return firstKey;
    } catch {
      // Fall back to legacy SUPABASE_SERVICE_ROLE_KEY if JSON parsing fails
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = resolveSupabaseAdminKey();
  if (!supabaseUrl || !serviceKey) {
    return new Response(JSON.stringify({ error: "Server misconfigured" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const db = new SupabaseDb(supabaseUrl, serviceKey);
  const cronToken = req.headers.get("x-cron-token") ?? "";
  const authorized = await db.verifyCronToken(cronToken);
  if (!authorized) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const results: Record<string, string> = {};
  try {
    results.binance_momentum_15m = await runBinanceMomentum(db);
  } catch (err) {
    results.binance_momentum_15m = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }

  try {
    results.solana_whale_copy = await runSolanaWhaleCopy(db);
  } catch (err) {
    results.solana_whale_copy = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }

  return new Response(JSON.stringify({ ok: true, results }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});
