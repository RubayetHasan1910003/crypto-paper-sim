import { runCycle } from "./cycle.ts";
import type { Lease, SupabaseDb } from "./db.ts";
import {
  applyCandles,
  applyQuote,
  computeEquity,
  handleMissingData,
  openPosition,
  round4,
  signedUsd,
} from "./engine.ts";
import { errorText, fetchJson } from "./http.ts";
import { atrWilder, ema, rsiWilder } from "./indicators.ts";
import type { BookQuote, Candle, CycleResult, EngineConfig, EntrySignal, Position } from "./types.ts";
import { COINS_SCANNED, CORE_COINS, CRYPTO_BASES, STOCK_SYMBOLS } from "./universe.ts";

/** One $500 book: a list of markets and a rule for buying. Exits are the same for all. */
interface Book {
  key: string;
  cfg: EngineConfig;
  /** What the run summary calls the things scanned. */
  noun: string;
  candidates: () => Promise<string[]>;
  evaluate: (sym: string, candles: Candle[], q: BookQuote, nowMs: number) => EntrySignal | null;
  /** Candles the rule looks at. */
  interval: Interval;
  bars: number;
}

export const BINANCE_KEY = "binance_momentum_15m";
export const STOCKS_KEY = "bstocks_momentum_15m";
export const PULLBACK_KEY = "pullback_15m";
export const TREND_KEY = "trend_daily";
export const RANDOM_KEY = "random_15m";
export const NO_JUMP_KEY = "nojump_15m";
export const COSTS_FIRST_KEY = "costsfirst_15m";
export const TAKE_PROFIT_KEY = "takeprofit_15m";
export const WIDE_STOP_KEY = "widestop_15m";
export const SWING_KEY = "swing_4h";
export const BINANCE_CFG: EngineConfig = {
  feeRate: 0.001,
  slippageBps: 5.0,
  maxPositionPct: 0.15,
  maxOpenPositions: 4,
  minNotionalUsd: 15.0,
  maxHoldHours: 36.0,
};
/** Tokenized stocks trade far less, so filling an order is assumed to cost three times as much. */
export const STOCKS_CFG: EngineConfig = { ...BINANCE_CFG, slippageBps: 15.0 };

type Interval = "1m" | "15m" | "4h" | "1d";
/** Days to weeks instead of hours. The time limit only stops a trade from being held for ever. */
export const TREND_CFG: EngineConfig = { ...BINANCE_CFG, maxHoldHours: 60 * 24, lockCosts: "trail" };
/** Days instead of hours, at most two weeks. Four trades of a quarter each can use the whole account. */
const SWING_CFG: EngineConfig = { ...BINANCE_CFG, maxPositionPct: 0.25, maxHoldHours: 14 * 24 };

const MINUTE_MS = 60_000;
const BAR_MS = 15 * MINUTE_MS;
const KLINE_LIMIT = 500;
/** EMA99 is still dominated by its seed on short histories. */
const MIN_CLOSED_BARS = 400;
const MAX_MINUTE_PAGES = 3;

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

export async function fetchKlines(symbol: string, interval: Interval, limit: number, startMs?: number): Promise<Candle[]> {
  const start = startMs === undefined ? "" : `&startTime=${startMs}`;
  const raw = (await binanceGet(`klines?symbol=${symbol}&interval=${interval}&limit=${limit}${start}`)) as unknown[][];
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

/** One-minute candles that opened at or after the given instant, so nothing from before it leaks in. */
async function fetchMinutesSince(symbol: string, sinceMs: number, nowMs: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let start = Math.ceil(sinceMs / MINUTE_MS) * MINUTE_MS;
  for (let page = 0; page < MAX_MINUTE_PAGES && start + MINUTE_MS <= nowMs; page++) {
    const batch = await fetchKlines(symbol, "1m", 1000, start);
    out.push(...batch);
    if (batch.length < 1000) break;
    start = batch[batch.length - 1].openTimeMs + MINUTE_MS;
  }
  return out;
}

/** The core coins plus the most traded others, up to COINS_SCANNED. */
export function selectCandidates(tickers: Array<Record<string, unknown>>): string[] {
  const core = CORE_COINS.map((c) => `${c}USDT`);
  const others = tickers
    .map((row) => ({ symbol: String(row.symbol ?? ""), volume: Number(row.quoteVolume ?? 0) }))
    .filter(({ symbol, volume }) =>
      symbol.endsWith("USDT") && CRYPTO_BASES.has(symbol.slice(0, -4)) && !core.includes(symbol) && volume > 0
    )
    .sort((a, b) => b.volume - a.volume)
    .map(({ symbol }) => symbol);
  return [...core, ...others].slice(0, COINS_SCANNED);
}

export function evaluateBreakout(sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null {
  if (q.spreadBps > 25.0) return null;
  const closed = candles.filter((c) => c.closeTimeMs < nowMs);
  if (closed.length < MIN_CLOSED_BARS) return null;

  const sigBar = closed[closed.length - 1];
  const prior = closed.slice(-21, -1);
  if (sigBar.open <= 0 || nowMs - sigBar.closeTimeMs > BAR_MS) return null;

  const bodyPct = ((sigBar.close - sigBar.open) / sigBar.open) * 100.0;
  const range = sigBar.high - sigBar.low;
  if (bodyPct < 0.70 || range <= 0 || (sigBar.close - sigBar.low) / range < 0.65) return null;

  const priorHigh = Math.max(...prior.map((c) => c.high));
  if (sigBar.close <= priorHigh) return null;

  const avgQvol = prior.reduce((a, c) => a + c.quoteVolume, 0) / prior.length;
  const volRatio = avgQvol > 0 ? sigBar.quoteVolume / avgQvol : 0;
  if (volRatio < 1.75) return null;

  const closes = closed.map((c) => c.close);
  const ema25 = ema(closes, 25);
  const ema99 = ema(closes, 99);
  const preRsi = rsiWilder(closes.slice(0, -1), 14);
  const postRsi = rsiWilder(closes, 14);
  const atr14 = atrWilder(closed, 14);
  if (ema25 === null || ema99 === null || preRsi === null || postRsi === null || !atr14) return null;

  if (!(sigBar.close > ema25 && ema25 >= ema99 * 0.995)) return null;
  if (!(preRsi >= 45.0 && preRsi <= 75.0)) return null;
  if (q.askPrice <= sigBar.open) return null;
  const chasePct = ((q.askPrice - sigBar.close) / sigBar.close) * 100.0;
  if (chasePct > 1.50 || chasePct < -0.60) return null;

  const atrPct = (atr14 / q.askPrice) * 100.0;
  const trailPct = round4(Math.min(6.0, Math.max(1.8, atrPct * 2.2)));
  return {
    symbol: sym,
    market: "binance_spot",
    signalKey: `${sym}:${sigBar.openTimeMs}`,
    trailPct,
    takeProfitPct: null,
    reason: `15m breakout +${bodyPct.toFixed(2)}% | vol ${volRatio.toFixed(1)}x | preRSI ${preRsi.toFixed(1)} | trail ${trailPct.toFixed(2)}%`,
    score: round4(volRatio * 10.0 + bodyPct),
    meta: {
      body_pct: round4(bodyPct),
      vol_ratio: round4(volRatio),
      pre_rsi_14: round4(preRsi),
      rsi_14: round4(postRsi),
      atr_pct: round4(atrPct),
      prior_20_high: priorHigh,
      spread_bps: round4(q.spreadBps),
      signal_age_sec: Math.round((nowMs - sigBar.closeTimeMs) / 1000),
    },
  };
}

const DAY_BARS = 96;
const MAX_RISE_PCT = 10;

/**
 * The breakout rule, except that it refuses a coin already 10% or more above its lowest price of the 24 hours
 * before the signal candle. Fixed on 2026-12-24.
 */
export function evaluateNoJump(sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null {
  const signal = evaluateBreakout(sym, candles, q, nowMs);
  if (!signal) return null;
  const closed = candles.filter((c) => c.closeTimeMs < nowMs);
  const dayLow = Math.min(...closed.slice(-1 - DAY_BARS, -1).map((c) => c.low));
  const risePct = (closed[closed.length - 1].close / dayLow - 1) * 100;
  if (!(risePct < MAX_RISE_PCT)) return null;
  return {
    ...signal,
    reason: `${signal.reason} | +${risePct.toFixed(1)}% above the 24h low`,
    meta: { ...signal.meta, rise_24h_pct: round4(risePct) },
  };
}

/** The profit target, as a multiple of how far below the entry the stop starts. */
const TARGET_PER_RISK = 1.5;

/** The breakout rule with a fixed profit target. The 1.5 was fixed on 2026-12-24 without testing alternatives. */
export function evaluateTakeProfit(sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null {
  const signal = evaluateBreakout(sym, candles, q, nowMs);
  if (!signal) return null;
  const takeProfitPct = round4(signal.trailPct * TARGET_PER_RISK);
  return { ...signal, takeProfitPct, reason: `${signal.reason} | target +${takeProfitPct.toFixed(2)}%` };
}

/** The breakout rule with its stop twice as far away. The factor was fixed on 2026-12-25 without testing alternatives. */
export function evaluateWideStop(sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null {
  const signal = evaluateBreakout(sym, candles, q, nowMs);
  if (!signal) return null;
  const trailPct = round4(signal.trailPct * 2);
  return { ...signal, trailPct, reason: `${signal.reason}, doubled to ${trailPct.toFixed(2)}%` };
}

/**
 * Buys the first green candle after a dip in an uptrend, while the price is still below its recent high.
 * The breakout rule buys above that high instead. The numbers are round guesses, fixed on 2026-12-23
 * without looking at what they would have earned.
 */
export const evaluatePullback = (sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null =>
  pullbackSignal({ label: "15m", windowMs: BAR_MS, minVolRatio: 1.2, minChasePct: -0.6, maxChasePct: 0.5, minTrailPct: 1.8, maxTrailPct: 6 }, sym, candles, q, nowMs);

const FOUR_HOURS_MS = 4 * 60 * MINUTE_MS;
/** Only this long after a 4-hour candle closes is there anything new to look for. */
const SWING_WINDOW_MS = 30 * MINUTE_MS;

/**
 * The pullback rule on 4-hour candles: fewer trades, held for days, with a stop far enough away that costs are
 * a small part of the risk. There is no volume condition: over 4 hours, volume mostly follows the time of day.
 * The 4% and 10% were fixed on 2026-12-25 without testing alternatives.
 */
export const evaluateSwing = (sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null =>
  pullbackSignal({ label: "4h", windowMs: SWING_WINDOW_MS, minVolRatio: 0, minChasePct: -1.5, maxChasePct: 1.5, minTrailPct: 4, maxTrailPct: 10 }, sym, candles, q, nowMs);

interface PullbackSettings {
  label: string;
  /** How long after the candle closed it may still be bought. */
  windowMs: number;
  /** Volume of the signal candle against the average of the 20 before it. */
  minVolRatio: number;
  /** How far the price may have moved since that candle closed. */
  minChasePct: number;
  maxChasePct: number;
  minTrailPct: number;
  maxTrailPct: number;
}

function pullbackSignal(
  set: PullbackSettings,
  sym: string,
  candles: Candle[],
  q: BookQuote,
  nowMs: number,
): EntrySignal | null {
  if (q.spreadBps > 25.0) return null;
  const closed = candles.filter((c) => c.closeTimeMs < nowMs);
  if (closed.length < MIN_CLOSED_BARS) return null;

  const sigBar = closed[closed.length - 1];
  const prior = closed.slice(-21, -1);
  const before = prior[prior.length - 1];
  if (sigBar.open <= 0 || nowMs - sigBar.closeTimeMs > set.windowMs) return null;

  // First green after red, closing in the top 40% of its range.
  const range = sigBar.high - sigBar.low;
  if (!(sigBar.close > sigBar.open && before.close < before.open)) return null;
  if (range <= 0 || (sigBar.close - sigBar.low) / range < 0.6) return null;

  const closes = closed.map((c) => c.close);
  const ema25 = ema(closes, 25);
  const ema99 = ema(closes, 99);
  const atr14 = atrWilder(closed, 14);
  if (ema25 === null || ema99 === null || !atr14) return null;
  if (!(ema25 > ema99 && sigBar.close > ema25)) return null;

  // The dip: from the recent high down to the 25-bar average, at least 1.5 ATR deep, trend line unbroken.
  const highAt = prior.reduce((best, c, i) => (c.high >= prior[best].high ? i : best), 0);
  const recentHigh = prior[highAt].high;
  const dipLow = Math.min(sigBar.low, ...prior.slice(highAt + 1).map((c) => c.low));
  const dipAtr = (recentHigh - dipLow) / atr14;
  if (highAt === prior.length - 1 || dipAtr < 1.5 || dipLow > ema25 || dipLow < ema99) return null;
  if (sigBar.close >= recentHigh) return null;

  const bodyAtr = (sigBar.close - sigBar.open) / atr14;
  const avgQvol = prior.reduce((a, c) => a + c.quoteVolume, 0) / prior.length;
  const volRatio = avgQvol > 0 ? sigBar.quoteVolume / avgQvol : 0;
  if (bodyAtr < 0.5 || volRatio < set.minVolRatio) return null;

  const chasePct = ((q.askPrice - sigBar.close) / sigBar.close) * 100.0;
  if (chasePct > set.maxChasePct || chasePct < set.minChasePct) return null;

  const bodyPct = ((sigBar.close - sigBar.open) / sigBar.open) * 100.0;
  const atrPct = (atr14 / q.askPrice) * 100.0;
  const trailPct = round4(Math.min(set.maxTrailPct, Math.max(set.minTrailPct, atrPct * 2.2)));
  return {
    symbol: sym,
    market: "binance_spot",
    signalKey: `${sym}:${sigBar.openTimeMs}`,
    trailPct,
    takeProfitPct: null,
    reason: `${set.label} pullback ${dipAtr.toFixed(1)} ATR, first green +${bodyPct.toFixed(2)}% | vol ${volRatio.toFixed(1)}x | trail ${trailPct.toFixed(2)}%`,
    score: round4(volRatio * 10.0 + bodyAtr),
    meta: {
      body_pct: round4(bodyPct),
      vol_ratio: round4(volRatio),
      dip_atr: round4(dipAtr),
      atr_pct: round4(atrPct),
      prior_20_high: recentHigh,
      spread_bps: round4(q.spreadBps),
      signal_age_sec: Math.round((nowMs - sigBar.closeTimeMs) / 1000),
    },
  };
}

export const DAY_MS = 24 * 60 * MINUTE_MS;
/** Daily candles close at 00:00 UTC. Only then is there anything new to look for. */
const TREND_WINDOW_MS = 2 * 60 * MINUTE_MS;
const TREND_LOOKBACK = 20;

/**
 * Buys a daily close above the highest price of the 20 days before it, and trails far behind: three daily
 * ATRs, between 8% and 25%. Standard textbook numbers, fixed on 2026-12-23 without testing alternatives.
 */
export function evaluateTrend(sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null {
  if (q.spreadBps > 25.0) return null;
  const closed = candles.filter((c) => c.closeTimeMs < nowMs);
  if (closed.length < 60) return null;
  const sigBar = closed[closed.length - 1];
  if (nowMs - sigBar.closeTimeMs > TREND_WINDOW_MS) return null;

  const priorHigh = Math.max(...closed.slice(-1 - TREND_LOOKBACK, -1).map((c) => c.high));
  const atr14 = atrWilder(closed, 14);
  if (!atr14 || sigBar.close <= priorHigh) return null;
  const chasePct = ((q.askPrice - sigBar.close) / sigBar.close) * 100.0;
  if (chasePct > 3.0 || chasePct < -3.0) return null;

  const atrPct = (atr14 / q.askPrice) * 100.0;
  const trailPct = round4(Math.min(25.0, Math.max(8.0, atrPct * 3)));
  const aboveAtr = (sigBar.close - priorHigh) / atr14;
  return {
    symbol: sym,
    market: "binance_spot",
    signalKey: `${sym}:${sigBar.openTimeMs}`,
    trailPct,
    takeProfitPct: null,
    reason: `daily close above the 20-day high by ${aboveAtr.toFixed(2)} ATR | trail ${trailPct.toFixed(2)}%`,
    score: round4(aboveAtr),
    meta: {
      prior_20_high: priorHigh,
      above_atr: round4(aboveAtr),
      atr_pct: round4(atrPct),
      spread_bps: round4(q.spreadBps),
      signal_age_sec: Math.round((nowMs - sigBar.closeTimeMs) / 1000),
    },
  };
}

/** One candle in 128, about 30 a day over 40 coins, which is how often the breakout rule fires. */
const RANDOM_ONE_IN = 128;

/** FNV-1a: the same candle always gives the same draw, so a run can be checked afterwards. */
function draw(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  // Mix the bits: raw FNV is uneven for texts that differ only in the last characters.
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * The control group: buys by lottery, ignoring the chart, with the exits of the breakout book. A rule that
 * cannot beat this has no skill in choosing.
 */
export function evaluateRandom(sym: string, candles: Candle[], q: BookQuote, nowMs: number): EntrySignal | null {
  if (q.spreadBps > 25.0) return null;
  const closed = candles.filter((c) => c.closeTimeMs < nowMs);
  if (closed.length < MIN_CLOSED_BARS) return null;
  const sigBar = closed[closed.length - 1];
  if (nowMs - sigBar.closeTimeMs > BAR_MS) return null;
  const signalKey = `${sym}:${sigBar.openTimeMs}`;
  const number = draw(signalKey);
  const atr14 = atrWilder(closed, 14);
  if (number % RANDOM_ONE_IN !== 0 || !atr14) return null;

  const atrPct = (atr14 / q.askPrice) * 100.0;
  const trailPct = round4(Math.min(6.0, Math.max(1.8, atrPct * 2.2)));
  return {
    symbol: sym,
    market: "binance_spot",
    signalKey,
    trailPct,
    takeProfitPct: null,
    reason: `lottery pick | trail ${trailPct.toFixed(2)}%`,
    score: number,
    meta: {
      atr_pct: round4(atrPct),
      spread_bps: round4(q.spreadBps),
      signal_age_sec: Math.round((nowMs - sigBar.closeTimeMs) / 1000),
    },
  };
}

export async function fetchQuotes(needed: Set<string>): Promise<Map<string, BookQuote>> {
  const quotes = new Map<string, BookQuote>();
  for (const b of (await binanceGet("ticker/bookTicker")) as Array<Record<string, unknown>>) {
    const symbol = String(b.symbol ?? "");
    if (!needed.has(symbol)) continue;
    const bidPrice = Number(b.bidPrice ?? 0);
    const askPrice = Number(b.askPrice ?? 0);
    if (bidPrice > 0 && askPrice >= bidPrice) {
      quotes.set(symbol, { symbol, bidPrice, askPrice, spreadBps: ((askPrice - bidPrice) / bidPrice) * 10000.0 });
    }
  }
  return quotes;
}

/** The coins every Binance book chooses from: the core and the most traded others. */
export const scannedCoins = async (): Promise<string[]> =>
  selectCandidates((await binanceGet("ticker/24hr")) as Array<Record<string, unknown>>);

/** Daily candles for many coins. Fails as a whole if one coin fails. */
export async function fetchDailyBars(symbols: string[], days: number): Promise<Map<string, Candle[]>> {
  const out = new Map<string, Candle[]>();
  for (let i = 0; i < symbols.length; i += 6) {
    const batch = symbols.slice(i, i + 6);
    const loaded = await Promise.all(batch.map((sym) => fetchKlines(sym, "1d", days)));
    loaded.forEach((candles, j) => out.set(batch[j], candles));
  }
  return out;
}

const COINS: Book = {
  key: BINANCE_KEY,
  cfg: BINANCE_CFG,
  noun: "coins",
  candidates: scannedCoins,
  evaluate: evaluateBreakout,
  interval: "15m",
  bars: KLINE_LIMIT,
};
/** The same coins, costs and exits as COINS, so the two entry rules can be compared. */
const PULLBACK: Book = { ...COINS, key: PULLBACK_KEY, evaluate: evaluatePullback };
const SWING: Book = {
  ...COINS,
  key: SWING_KEY,
  cfg: SWING_CFG,
  candidates: () => (Date.now() % FOUR_HOURS_MS <= SWING_WINDOW_MS ? COINS.candidates() : Promise.resolve([])),
  evaluate: evaluateSwing,
  interval: "4h",
};
const RANDOM: Book = { ...COINS, key: RANDOM_KEY, evaluate: evaluateRandom };
const NO_JUMP: Book = { ...COINS, key: NO_JUMP_KEY, evaluate: evaluateNoJump };
/** Buys exactly like COINS; only the stop differs. */
const COSTS_FIRST: Book = { ...COINS, key: COSTS_FIRST_KEY, cfg: { ...BINANCE_CFG, lockCosts: 1 } };
/** Buys exactly like COINS, but sells everything at a profit target. */
const TAKE_PROFIT: Book = { ...COINS, key: TAKE_PROFIT_KEY, evaluate: evaluateTakeProfit };
const WIDE_STOP: Book = { ...COINS, key: WIDE_STOP_KEY, evaluate: evaluateWideStop };
const TREND: Book = {
  key: TREND_KEY,
  cfg: TREND_CFG,
  noun: "coins",
  candidates: () => (Date.now() % DAY_MS <= TREND_WINDOW_MS ? COINS.candidates() : Promise.resolve([])),
  evaluate: evaluateTrend,
  interval: "1d",
  bars: 200,
};
const STOCKS: Book = {
  key: STOCKS_KEY,
  cfg: STOCKS_CFG,
  noun: "stocks",
  candidates: () => Promise.resolve([...STOCK_SYMBOLS]),
  evaluate: evaluateBreakout,
  interval: "15m",
  bars: KLINE_LIMIT,
};

async function decide(book: Book, db: SupabaseDb, { portfolio }: Lease): Promise<CycleResult> {
  const nowMs = Date.now();
  const notes: string[] = [];
  const openPositions = await db.listOpenPositions(book.key);

  let candidates: string[] = [];
  try {
    candidates = await book.candidates();
  } catch (e) {
    notes.push(`WARN no entry scan: ${errorText(e).slice(0, 80)}`);
  }
  const quotes = await fetchQuotes(new Set(["BTCUSDT", ...openPositions.map((p) => p.symbol), ...candidates]));

  const stillOpen: Position[] = [];
  for (const pos of openPositions) {
    const q = quotes.get(pos.symbol);
    let closed: boolean;
    if (!q) {
      closed = handleMissingData(book.cfg, portfolio, pos, nowMs);
    } else {
      let minutes: Candle[] = [];
      try {
        minutes = await fetchMinutesSince(pos.symbol, Date.parse(pos.last_checked_at), nowMs);
      } catch (e) {
        // The live quote below still enforces the stop and the time limit. last_checked_at has not
        // moved, so the next run replays the minutes missed here.
        notes.push(`WARN ${pos.symbol} candles missing: ${errorText(e).slice(0, 80)}`);
      }
      closed = applyCandles(book.cfg, portfolio, pos, minutes, nowMs) ||
        applyQuote(book.cfg, portfolio, pos, q, nowMs);
    }
    if (closed) notes.push(`EXIT ${pos.symbol} (${pos.exit_reason}: ${signedUsd(pos.net_pnl_usd)})`);
    else stillOpen.push(pos);
  }

  const signals: EntrySignal[] = [];
  let scanFailures = 0;
  if (stillOpen.length < book.cfg.maxOpenPositions && candidates.length) {
    const traded = new Set((await db.listRecentTrades(book.key, nowMs - 24 * 3600_000)).map((t) => t.signal_key));
    const openSyms = new Set(stillOpen.map((p) => p.symbol));
    const targets = candidates.filter((s) => !openSyms.has(s) && quotes.has(s));
    for (let i = 0; i < targets.length; i += 6) {
      const batch = targets.slice(i, i + 6);
      const loaded = await Promise.allSettled(batch.map((sym) => fetchKlines(sym, book.interval, book.bars)));
      loaded.forEach((res, j) => {
        if (res.status === "rejected") {
          scanFailures += 1;
          return;
        }
        const sig = book.evaluate(batch[j], res.value, quotes.get(batch[j])!, nowMs);
        if (sig && !traded.has(sig.signalKey)) signals.push(sig);
      });
    }
  }
  if (scanFailures) notes.push(`WARN ${scanFailures} ${book.noun} not scanned`);

  signals.sort((a, b) => b.score - a.score);
  const opened: Position[] = [];
  for (const sig of signals) {
    const q = quotes.get(sig.symbol)!;
    const equity = computeEquity(portfolio, stillOpen, quotes);
    const pos = openPosition(book.cfg, portfolio, sig, q, equity, stillOpen, nowMs);
    if (!pos) continue;
    opened.push(pos);
    stillOpen.push(pos);
    notes.push(`BUY ${sig.symbol} @ ${pos.entry_price.toPrecision(6)}`);
  }

  const equity = computeEquity(portfolio, stillOpen, quotes);
  return {
    portfolio,
    updates: openPositions,
    inserts: opened,
    whales: [],
    lots: [],
    btc_price_usd: quotes.get("BTCUSDT")?.bidPrice ?? null,
    run: {
      scanned_count: candidates.length,
      opened_count: opened.length,
      closed_count: openPositions.filter((p) => p.status === "closed").length,
      equity_usd: equity,
      summary: `Scanned ${candidates.length} ${book.noun} | Open: ${stillOpen.length} | Equity: $${equity.toFixed(2)} (Cash: $${portfolio.cash_usd.toFixed(2)}, Fees: $${portfolio.total_fees_usd.toFixed(4)}) | ${notes.join("; ") || "No new breakouts or exits this cycle"}`,
    },
  };
}

export const runBinanceMomentum = (db: SupabaseDb): Promise<string> =>
  runCycle(db, BINANCE_KEY, (lease) => decide(COINS, db, lease));
export const runStocksMomentum = (db: SupabaseDb): Promise<string> =>
  runCycle(db, STOCKS_KEY, (lease) => decide(STOCKS, db, lease));
export const runPullback = (db: SupabaseDb): Promise<string> =>
  runCycle(db, PULLBACK_KEY, (lease) => decide(PULLBACK, db, lease));
export const runTrend = (db: SupabaseDb): Promise<string> =>
  runCycle(db, TREND_KEY, (lease) => decide(TREND, db, lease));
export const runRandom = (db: SupabaseDb): Promise<string> =>
  runCycle(db, RANDOM_KEY, (lease) => decide(RANDOM, db, lease));
export const runNoJump = (db: SupabaseDb): Promise<string> =>
  runCycle(db, NO_JUMP_KEY, (lease) => decide(NO_JUMP, db, lease));
export const runCostsFirst = (db: SupabaseDb): Promise<string> =>
  runCycle(db, COSTS_FIRST_KEY, (lease) => decide(COSTS_FIRST, db, lease));
export const runTakeProfit = (db: SupabaseDb): Promise<string> =>
  runCycle(db, TAKE_PROFIT_KEY, (lease) => decide(TAKE_PROFIT, db, lease));
export const runWideStop = (db: SupabaseDb): Promise<string> =>
  runCycle(db, WIDE_STOP_KEY, (lease) => decide(WIDE_STOP, db, lease));
export const runSwing = (db: SupabaseDb): Promise<string> =>
  runCycle(db, SWING_KEY, (lease) => decide(SWING, db, lease));
