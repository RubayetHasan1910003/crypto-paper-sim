import { BINANCE_CFG, fetchQuotes } from "./binance.ts";
import { runCycle } from "./cycle.ts";
import type { Lease, SupabaseDb } from "./db.ts";
import { applyQuote, computeEquity, openPosition } from "./engine.ts";
import type { CycleResult, EngineConfig, Position } from "./types.ts";

export const HOLD_KEY = "hold_btc";
const SYMBOL = "BTCUSDT";

/** Everything in one coin, for good: no stop, no target, no time limit. */
const HOLD_CFG: EngineConfig = { ...BINANCE_CFG, maxPositionPct: 1, maxOpenPositions: 1, maxHoldHours: Infinity };
/** A trail of 100% puts the stop at zero, which is how "no stop" is stored. */
const NO_STOP_PCT = 100;

/** Buys BTC with the whole account in its first run and never sells. */
async function decide(db: SupabaseDb, { portfolio }: Lease): Promise<CycleResult> {
  const nowMs = Date.now();
  const held = await db.listOpenPositions(HOLD_KEY);
  const quotes = await fetchQuotes(new Set([SYMBOL]));
  const quote = quotes.get(SYMBOL);
  // A run without a price fails and changes nothing. Writing off BTC because of an outage would be wrong.
  if (!quote) throw new Error(`no price for ${SYMBOL}`);

  const inserts: Position[] = [];
  if (held.length) {
    for (const pos of held) {
      applyQuote(HOLD_CFG, portfolio, pos, quote, nowMs, { raiseStop: true });
      pos.last_checked_at = new Date(nowMs).toISOString();
    }
  } else {
    const signal = {
      symbol: SYMBOL,
      market: "binance_spot" as const,
      signalKey: `${SYMBOL}:hold`,
      trailPct: NO_STOP_PCT,
      takeProfitPct: null,
      reason: "buy once and hold",
      score: 0,
      meta: {},
    };
    const pos = openPosition(HOLD_CFG, portfolio, signal, quote, portfolio.cash_usd, held, nowMs);
    if (pos) inserts.push(pos);
  }

  const open = [...held, ...inserts];
  const equity = computeEquity(portfolio, open, quotes);
  const bought = inserts.length ? ` | BUY ${SYMBOL} @ ${inserts[0].entry_price.toPrecision(6)}` : "";
  return {
    portfolio,
    updates: held,
    inserts,
    whales: [],
    lots: [],
    btc_price_usd: quote.bidPrice,
    run: {
      scanned_count: 1,
      opened_count: inserts.length,
      closed_count: 0,
      equity_usd: equity,
      summary: `Holding BTC | Open: ${open.length} | Equity: $${equity.toFixed(2)} (Cash: $${portfolio.cash_usd.toFixed(2)}, Fees: $${portfolio.total_fees_usd.toFixed(4)})${bought}`,
    },
  };
}

export const runHold = (db: SupabaseDb): Promise<string> => runCycle(db, HOLD_KEY, (lease) => decide(db, lease));
