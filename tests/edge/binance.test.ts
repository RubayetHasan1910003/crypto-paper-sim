import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  BINANCE_KEY,
  COSTS_FIRST_KEY,
  evaluateBreakout,
  evaluateNoJump,
  evaluatePullback,
  evaluateSwing,
  evaluateRandom,
  evaluateTrend,
  NO_JUMP_KEY,
  PULLBACK_KEY,
  runBinanceMomentum,
  runCostsFirst,
  runTakeProfit,
  TAKE_PROFIT_KEY,
  runWideStop,
  WIDE_STOP_KEY,
  runNoJump,
  runPullback,
  runSwing,
  SWING_KEY,
  runRandom,
  runTrend,
  runStocksMomentum,
  selectCandidates,
  RANDOM_KEY,
  STOCKS_KEY,
  TREND_KEY,
} from "../../supabase/functions/paper-sim/binance.ts";
import { CRYPTO_BASES } from "../../supabase/functions/paper-sim/universe.ts";
import { clock, FakeDb, mockApi, T0 } from "./helpers.ts";

const MIN = 60_000;
const BAR = 15 * MIN;
type Kline = [number, number, number, number, number, number, number, number];
const k = (t: number, step: number, o: number, h: number, l: number, c: number, q = 1e5): Kline =>
  [t, o, h, l, c, 1000, t + step - 1, q];

let db: FakeDb;
let bids: Record<string, number>;
let minutes: Kline[];
let candlesDown: boolean;
let bars: (sym: string, limit: number) => Kline[] | number;

const flatBars = (_: string, limit: number): Kline[] => {
  const cur = Math.floor(clock.now / BAR) * BAR;
  return Array.from({ length: limit }, (_, i) => k(cur - (limit - 1 - i) * BAR, BAR, 100, 100.1, 99.9, 100));
};
const breakoutBars = (_: string, limit: number): Kline[] => {
  const cur = Math.floor(clock.now / BAR) * BAR;
  const out: Kline[] = [];
  let p = 80;
  for (let i = 0; i < limit - 2; i++) {
    const c = p + (i % 3 ? 0.05 : -0.04);
    out.push(k(cur - (limit - 1 - i) * BAR, BAR, p, Math.max(p, c) + 0.12, Math.min(p, c) - 0.12, c));
    p = c;
  }
  const c = p * 1.016;
  out.push(k(cur - BAR, BAR, p, c * 1.001, p * 0.999, c, 3e5), k(cur, BAR, c, c * 1.002, c * 0.99, c));
  return out;
};

beforeEach(() => {
  db = new FakeDb(BINANCE_KEY);
  clock.now = T0;
  bids = { BTCUSDT: 100 };
  minutes = [];
  candlesDown = false;
  bars = flatBars;
  mockApi((u) => {
    if (u.pathname.endsWith("24hr")) return [];
    if (u.pathname.endsWith("bookTicker")) {
      return Object.entries(bids).map(([symbol, b]) => ({ symbol, bidPrice: b, askPrice: b * 1.0002 }));
    }
    if (u.searchParams.get("interval") === "1m") {
      if (candlesDown) return 503;
      return minutes.filter((m) => m[0] >= Number(u.searchParams.get("startTime")));
    }
    return bars(u.searchParams.get("symbol")!, Number(u.searchParams.get("limit")));
  });
});

test("a trade that only rises is never stopped by its own earlier low", async () => {
  db.hold({});
  minutes.push(k(T0 - MIN, MIN, 90, 130, 90, 100)); // before entry: must be ignored entirely
  for (let i = 0; i < 12; i++) minutes.push(k(T0 + i * MIN, MIN, 100 + i, 101 + i, 100 + i, 101 + i));
  for (let i = 1; i <= 4; i++) {
    clock.now = T0 + i * 3 * MIN;
    bids.DOGEUSDT = 100 + i * 3;
    await runBinanceMomentum(db.asDb());
    assert.equal(db.positions[0].status, "open");
  }
  assert.equal(db.positions[0].highest_price, 112);
  assert.ok(Math.abs(db.positions[0].trailing_stop_price - 112 * 0.98) < 1e-9);
});

test("a mid-minute quote cannot raise the stop above a low from earlier in that minute", async () => {
  db.hold({});
  minutes = [k(T0, MIN, 100, 100, 100, 100), k(T0 + MIN, MIN, 100, 100, 100, 100)];
  clock.now = T0 + 2 * MIN + 20_000;
  bids.DOGEUSDT = 104;
  await runBinanceMomentum(db.asDb());
  minutes.push(k(T0 + 2 * MIN, MIN, 100, 105, 100, 105));
  clock.now += 3 * MIN;
  bids.DOGEUSDT = 105;
  await runBinanceMomentum(db.asDb());
  assert.equal(db.positions[0].status, "open");
  assert.equal(db.positions[0].highest_price, 105);
});

test("a dip between runs triggers the stop that was active at that moment", async () => {
  db.hold({});
  minutes = [k(T0, MIN, 100, 110, 100, 110), k(T0 + MIN, MIN, 110, 110, 107, 109)];
  clock.now = T0 + 3 * MIN;
  bids.DOGEUSDT = 109;
  await runBinanceMomentum(db.asDb());
  assert.equal(db.positions[0].exit_reason, "trailing_stop");
  assert.ok(Math.abs(db.positions[0].exit_price! - 107.8 * 0.9995) < 1e-9);
  assert.ok(db.cashGap() < 1e-4);
});

test("a gap below the stop fills at the gap price, not at the stop", async () => {
  db.hold({});
  minutes = [k(T0, MIN, 90, 91, 89, 90)];
  clock.now = T0 + 3 * MIN;
  bids.DOGEUSDT = 90;
  await runBinanceMomentum(db.asDb());
  assert.ok(Math.abs(db.positions[0].exit_price! - 90 * 0.9995) < 1e-9);
});

test("one failing coin does not block exits or lose money", async () => {
  db.hold({});
  bids.DOGEUSDT = 97;
  bars = (s, l) => (s === "BTCUSDT" ? 503 : flatBars(s, l));
  await runBinanceMomentum(db.asDb());
  assert.equal(db.positions[0].status, "closed");
  assert.ok(db.cashGap() < 1e-4);
  assert.match(db.commits[0].run.summary, /WARN 1 coins not scanned/);
});

test("without candles the live price still enforces the stop and the time limit", async () => {
  candlesDown = true;
  db.hold({});
  bids.DOGEUSDT = 85;
  await runBinanceMomentum(db.asDb());
  assert.equal(db.positions[0].exit_reason, "trailing_stop");

  db.hold({ symbol: "SOLUSDT" });
  bids.SOLUSDT = 101;
  await runBinanceMomentum(db.asDb());
  assert.equal(db.positions[1].status, "open");
  assert.equal(db.positions[1].last_checked_at, new Date(T0).toISOString());
  clock.now += 37 * 3600_000;
  await runBinanceMomentum(db.asDb());
  assert.equal(db.positions[1].exit_reason, "time_stop_36h");
  assert.ok(db.cashGap() < 1e-4);
});

test("a total outage changes nothing and is recorded as an error", async () => {
  db.hold({});
  mockApi(() => 503);
  await assert.rejects(runBinanceMomentum(db.asDb()));
  assert.equal(db.positions[0].status, "open");
  assert.equal(db.portfolio.cash_usd, 425);
  assert.equal(db.errors.length, 1);
  assert.equal(db.leased, false);
});

test("one breakout candle is traded once, and overlapping runs are skipped", async () => {
  clock.now = T0 - MIN;
  bars = (s, l) => (s === "BTCUSDT" ? breakoutBars(s, l) : flatBars(s, l));
  bids.BTCUSDT = breakoutBars("", 500).at(-1)![4];
  const both = await Promise.all([runBinanceMomentum(db.asDb()), runBinanceMomentum(db.asDb())]);
  assert.equal(both.filter((s) => s.startsWith("Skipped")).length, 1);
  assert.equal(db.positions.length, 1);

  db.positions[0].trailing_stop_price = bids.BTCUSDT * 2;
  for (let i = 0; i < 3; i++) {
    clock.now += 3 * MIN;
    await runBinanceMomentum(db.asDb());
  }
  assert.equal(db.positions.length, 1);
  assert.equal(db.positions[0].status, "closed");
  assert.ok(db.cashGap() < 1e-4);
});

test("the 40 coins are real coins by volume; stablecoins, gold and stocks stay out", () => {
  const row = (base: string, quoteVolume: number) => ({ symbol: `${base}USDT`, quoteVolume, priceChangePercent: 5 });
  const fillers = [...CRYPTO_BASES].slice(0, 60).map((b, i) => row(b, 1000 + i));
  const picked = selectCandidates([...fillers, row("ZEC", 9e8), row("USD1", 9e9), row("RLUSD", 9e9), row("XAUT", 9e9), row("NVDAB", 9e9), row("U", 9e9)]);
  assert.equal(picked.length, 40);
  assert.equal(new Set(picked).size, 40);
  assert.equal(picked[12], "ZECUSDT");
  assert.ok(!picked.some((s) => /USD1|RLUSD|XAUT|NVDAB|^UUSDT/.test(s)));
});

test("stocks trade in their own book, at a higher slippage, and never coins", async () => {
  db = new FakeDb(STOCKS_KEY);
  bars = breakoutBars;
  const last = breakoutBars("", 500).at(-2)![4];
  bids = { BTCUSDT: last, ZECUSDT: last, NVDABUSDT: last, ANTBUSDT: last };
  await runStocksMomentum(db.asDb());
  assert.deepEqual(db.positions.map((p) => p.symbol).sort(), ["ANTBUSDT", "NVDABUSDT"]);
  assert.ok(db.positions.every((p) => p.slippage_bps === 15 && p.strategy_key === STOCKS_KEY));
  assert.ok(db.cashGap() < 1e-4);
});

/** A steady rise, a dip to the 25-bar average, then one closed green candle. */
const pullbackBars = (over: { dip?: number; lastRed?: boolean; volume?: number; above?: boolean } = {}) => (_: string, limit: number): Kline[] => {
  const cur = Math.floor(clock.now / BAR) * BAR;
  const out: Kline[] = [];
  let p = 80;
  const bar = (c: number, q = 1e5) => {
    out.push(k(cur - (limit - 1 - out.length) * BAR, BAR, p, Math.max(p, c) + 0.05, Math.min(p, c) - 0.05, c, q));
    p = c;
  };
  while (out.length < limit - 8) bar(p + (out.length % 3 ? 0.12 : -0.06));
  for (let i = 0; i < 6; i++) bar(p - (over.dip ?? 0.2));
  if (over.lastRed) out[out.length - 1][1] = out[out.length - 1][4] - 0.01;
  bar(p + (over.above ? 3 : 0.7), over.volume ?? 2e5);
  bar(p);
  return out;
};
const signal = (b: (s: string, l: number) => Kline[]) => {
  const raw = b("", 500);
  const candles = raw.map((r) => ({ openTimeMs: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5], closeTimeMs: r[6], quoteVolume: r[7] }));
  const last = raw.at(-2)![4];
  return evaluatePullback("X", candles, { symbol: "X", bidPrice: last, askPrice: last * 1.0002, spreadBps: 2 }, clock.now);
};

test("pullback: buys the first green candle after a dip, and nothing else", () => {
  assert.ok(signal(pullbackBars()), "the textbook case");
  assert.equal(signal(pullbackBars({ dip: 0.02 })), null, "no real dip");
  assert.equal(signal(pullbackBars({ dip: 1.5 })), null, "a dip that breaks the trend");
  assert.equal(signal(pullbackBars({ lastRed: true })), null, "the candle before was already green");
  assert.equal(signal(pullbackBars({ volume: 1e5 })), null, "no extra volume");
  assert.equal(signal(pullbackBars({ above: true })), null, "above the old high is a breakout, not a pullback");
  assert.equal(signal(breakoutBars), null, "a breakout is not a pullback");
});

/** The textbook breakout, with one candle `barsAgo` before the signal that dipped `pct` below its close. */
const afterRise = (pct: number, barsAgo: number) => (s: string, l: number): Kline[] => {
  const out = breakoutBars(s, l), sig = out.at(-2)!;
  out[out.length - 2 - barsAgo][3] = sig[4] / (1 + pct / 100);
  return out;
};

test("daily trend: after a rise as large as the trail, the stop covers all costs; other books are unchanged", async () => {
  const play = async (key: string, run: typeof runTrend, high: number) => {
    db = new FakeDb(key);
    clock.now = T0;
    db.hold({ symbol: "SOLUSDT", trail_pct: 25, trailing_stop_price: 75 });
    bids = { BTCUSDT: 100, SOLUSDT: 110 };
    minutes = [k(T0, MIN, 100, high, 100, 110)];
    clock.now += 3 * MIN;
    await run(db.asDb());
    return db.positions[0];
  };
  assert.equal((await play(TREND_KEY, runTrend, 124)).trailing_stop_price, 93, "not far enough yet");
  assert.equal((await play(BINANCE_KEY, runBinanceMomentum, 126)).trailing_stop_price, 94.5, "the breakout book keeps its rule");
  const p = await play(TREND_KEY, runTrend, 126);
  assert.ok(p.trailing_stop_price > 100.3 && p.trailing_stop_price < 100.4, String(p.trailing_stop_price));

  minutes = [k(clock.now, MIN, 110, 110, 95, 96)];
  bids.SOLUSDT = 96;
  clock.now += 3 * MIN;
  await runTrend(db.asDb());
  assert.equal(db.positions[0].status, "closed");
  assert.ok(db.positions[0].net_pnl_usd! > 0 && db.positions[0].net_pnl_usd! < 0.15, "costs covered, nothing lost");
  assert.ok(db.cashGap() < 1e-4);
});

test("costs first: buys like the breakout book, and from +1% the stop covers all costs", async () => {
  const buy = async (key: string, run: typeof runCostsFirst) => {
    db = new FakeDb(key);
    clock.now = T0;
    minutes = [];
    bids = { BTCUSDT: 100, SOLUSDT: breakoutBars("", 500).at(-2)![4] };
    bars = (s, l) => (s === "SOLUSDT" ? breakoutBars(s, l) : flatBars(s, l));
    await run(db.asDb());
    const p = db.positions[0];
    return [p.symbol, p.signal_key, p.entry_price, p.trail_pct, p.trailing_stop_price, p.notional_entry_usd];
  };
  assert.deepEqual(await buy(COSTS_FIRST_KEY, runCostsFirst), await buy(BINANCE_KEY, runBinanceMomentum));

  bars = flatBars;
  const play = async (high: number) => {
    db = new FakeDb(COSTS_FIRST_KEY);
    clock.now = T0;
    db.hold({ symbol: "SOLUSDT" });
    bids = { BTCUSDT: 100, SOLUSDT: 100.8 };
    minutes = [k(T0, MIN, 100, high, 100, 100.8)];
    clock.now += 3 * MIN;
    await runCostsFirst(db.asDb());
    return db.positions[0].trailing_stop_price;
  };
  assert.ok(Math.abs((await play(100.9)) - 100.9 * 0.98) < 1e-9, "not yet at +1%");
  const stop = await play(101);
  assert.ok(stop > 100.3 && stop < 100.4, String(stop));
  assert.ok(Math.abs((await play(104)) - 104 * 0.98) < 1e-9, "further up it trails as before");

  await play(101);
  minutes = [k(clock.now, MIN, 100.8, 100.8, 99, 99.5)];
  bids.SOLUSDT = 99.5;
  clock.now += 3 * MIN;
  await runCostsFirst(db.asDb());
  assert.equal(db.positions[0].status, "closed");
  assert.ok(db.positions[0].net_pnl_usd! > 0 && db.positions[0].net_pnl_usd! < 0.15);
  assert.ok(db.cashGap() < 1e-4);
});

test("take profit: buys like the breakout book and sells everything at 1.5 times the stop distance", async () => {
  const buy = async (key: string, run: typeof runTakeProfit) => {
    db = new FakeDb(key);
    clock.now = T0;
    minutes = [];
    bids = { BTCUSDT: 100, SOLUSDT: breakoutBars("", 500).at(-2)![4] };
    bars = (s, l) => (s === "SOLUSDT" ? breakoutBars(s, l) : flatBars(s, l));
    await run(db.asDb());
    bars = flatBars;
    return db.positions[0];
  };
  const entry = (p: Awaited<ReturnType<typeof buy>>) =>
    [p.symbol, p.signal_key, p.entry_price, p.trail_pct, p.trailing_stop_price, p.notional_entry_usd];
  const plain = await buy(BINANCE_KEY, runBinanceMomentum);
  assert.equal(plain.take_profit_price, null);
  const bought = await buy(TAKE_PROFIT_KEY, runTakeProfit);
  assert.deepEqual(entry(bought), entry(plain));
  const e = bought.entry_price, target = bought.take_profit_price!;
  assert.ok(Math.abs((target / e - 1) * 100 - bought.trail_pct * 1.5) < 1e-3, String(target));

  // One minute that peaks just under or just over the target and stays above the stop.
  const play = async (high: number) => {
    await buy(TAKE_PROFIT_KEY, runTakeProfit);
    minutes = [k(T0, MIN, e, high, e, high * 0.999)];
    bids.SOLUSDT = high * 0.999;
    clock.now += 3 * MIN;
    await runTakeProfit(db.asDb());
    return db.positions[0];
  };
  const under = await play(target * 0.9999);
  assert.equal(under.status, "open");
  assert.ok(under.trailing_stop_price > e * (1 - under.trail_pct / 100), "below the target it trails as before");

  const sold = await play(target * 1.05);
  assert.equal(sold.exit_reason, "take_profit");
  assert.ok(Math.abs(sold.exit_price! / (target * 0.9995) - 1) < 1e-9, "sold at the target, not at the peak");
  assert.ok(sold.net_pnl_usd! > 0 && db.cashGap() < 1e-4);
});

test("wide stop: buys like the breakout book, with the stop twice as far away", async () => {
  const buy = async (key: string, run: typeof runWideStop) => {
    db = new FakeDb(key);
    bids = { BTCUSDT: 100, SOLUSDT: breakoutBars("", 500).at(-2)![4] };
    bars = (s, l) => (s === "SOLUSDT" ? breakoutBars(s, l) : flatBars(s, l));
    await run(db.asDb());
    return db.positions[0];
  };
  const plain = await buy(BINANCE_KEY, runBinanceMomentum), wide = await buy(WIDE_STOP_KEY, runWideStop);
  const entry = (p: typeof plain) => [p.symbol, p.signal_key, p.entry_price, p.notional_entry_usd, p.take_profit_price];
  assert.deepEqual(entry(wide), entry(plain));
  assert.equal(wide.trail_pct, plain.trail_pct * 2);
  assert.ok(Math.abs(wide.trailing_stop_price / wide.entry_price - (1 - wide.trail_pct / 100)) < 1e-9);
});

test("daily trend: a trade that was already far enough up gets the new stop without a new high", async () => {
  db = new FakeDb(TREND_KEY);
  db.hold({ symbol: "SOLUSDT", trail_pct: 25, highest_price: 132, trailing_stop_price: 99 });
  bids = { BTCUSDT: 100, SOLUSDT: 110 };
  minutes = [k(T0, MIN, 110, 111, 109, 110)];
  clock.now += 3 * MIN;
  await runTrend(db.asDb());
  assert.equal(db.positions[0].status, "open");
  assert.ok(db.positions[0].trailing_stop_price > 100.3);
});

test("no-jump: the breakout rule, minus coins already 10% above their 24-hour low", () => {
  const run = (fn: typeof evaluateNoJump, make: (s: string, l: number) => Kline[]) => {
    const candles = make("X", 500).map((r) => ({
      openTimeMs: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5], closeTimeMs: r[6], quoteVolume: r[7],
    }));
    const last = candles.at(-2)!.close;
    return fn("X", candles, { symbol: "X", bidPrice: last, askPrice: last * 1.0002, spreadBps: 2 }, clock.now);
  };
  const [plain, same] = [run(evaluateBreakout, breakoutBars)!, run(evaluateNoJump, breakoutBars)!];
  assert.deepEqual([same.signalKey, same.trailPct, same.score], [plain.signalKey, plain.trailPct, plain.score]);
  assert.ok(run(evaluateNoJump, afterRise(9.9, 50)), "9.9% is allowed");
  assert.equal(run(evaluateNoJump, afterRise(10.1, 50)), null, "10.1% is not");
  assert.equal(run(evaluateNoJump, afterRise(10.1, 96)), null, "the oldest candle of the 24 hours counts");
  assert.ok(run(evaluateNoJump, afterRise(10.1, 97)), "older than 24 hours does not");
  assert.ok(run(evaluateBreakout, afterRise(10.1, 50)), "the original rule still buys it");
});

test("no-jump: trades in its own book and records the rise", async () => {
  db = new FakeDb(NO_JUMP_KEY);
  bids = { BTCUSDT: 100, SOLUSDT: breakoutBars("", 500).at(-2)![4] };
  bars = (s, l) => (s === "SOLUSDT" ? breakoutBars(s, l) : flatBars(s, l));
  await runNoJump(db.asDb());
  assert.deepEqual(db.positions.map((p) => [p.symbol, p.strategy_key]), [["SOLUSDT", NO_JUMP_KEY]]);
  assert.ok(Number(db.positions[0].signal_meta.rise_24h_pct) < 10);
  assert.ok(db.cashGap() < 1e-4);
});

test("pullback: trades in its own book, once per candle", async () => {
  db = new FakeDb(PULLBACK_KEY);
  bars = (s, l) => (s === "SOLUSDT" ? pullbackBars()(s, l) : flatBars(s, l));
  bids = { BTCUSDT: 100, SOLUSDT: pullbackBars()("", 500).at(-2)![4] };
  await runPullback(db.asDb());
  clock.now += MIN;
  await runPullback(db.asDb());
  assert.deepEqual(db.positions.map((p) => [p.symbol, p.strategy_key]), [["SOLUSDT", PULLBACK_KEY]]);
  assert.match(db.positions[0].entry_reason, /pullback/);
  assert.ok(db.cashGap() < 1e-4);
});

const DAY = 86_400_000;
const daily = (lastClose: number, count = 100) => {
  const today = Math.floor(clock.now / DAY) * DAY;
  return Array.from({ length: count + 1 }, (_, i): Kline => {
    const c = i === count - 1 ? lastClose : 100;
    return k(today - (count - i) * DAY, DAY, 100, Math.max(c, 103), 97, c);
  });
};
const asCandles = (rows: Kline[]) =>
  rows.map((x) => ({ openTimeMs: x[0], open: x[1], high: x[2], low: x[3], close: x[4], volume: x[5], closeTimeMs: x[6], quoteVolume: x[7] }));
const at = (p: number) => ({ symbol: "X", bidPrice: p, askPrice: p * 1.0002, spreadBps: 2 });

test("trend: buys a fresh daily close above the 20-day high, with a wide stop", () => {
  clock.now = Math.floor(T0 / DAY) * DAY + 5 * MIN;
  const sig = evaluateTrend("X", asCandles(daily(106)), at(106), clock.now);
  assert.ok(sig);
  assert.ok(sig.trailPct >= 8 && sig.trailPct <= 25);
  assert.equal(evaluateTrend("X", asCandles(daily(102)), at(102), clock.now), null, "below the high");
  assert.equal(evaluateTrend("X", asCandles(daily(106)), at(112), clock.now), null, "already ran away");
  assert.equal(evaluateTrend("X", asCandles(daily(106, 40)), at(106), clock.now), null, "too little history");
  clock.now += 3 * 60 * MIN;
  assert.equal(evaluateTrend("X", asCandles(daily(106)), at(106), clock.now), null, "stale signal");
});

test("trend: scans only after the daily close, and holds for longer than the other books", async () => {
  db = new FakeDb(TREND_KEY);
  clock.now = Math.floor(T0 / DAY) * DAY + 5 * MIN;
  bars = (s) => daily(s === "SOLUSDT" ? 106 : 100);
  bids = { BTCUSDT: 100, SOLUSDT: 106 };
  await runTrend(db.asDb());
  assert.deepEqual(db.positions.map((p) => p.symbol), ["SOLUSDT"]);
  clock.now += 40 * 60 * MIN;
  await runTrend(db.asDb());
  assert.equal(db.positions[0].status, "open", "the 36-hour limit of the fast books does not apply");
  assert.equal(db.commits[1].run.scanned_count, 0);
});

test("random: draws about one candle in 128, the same way every time, whatever the chart looks like", async () => {
  const flat = asCandles(flatBars("", 500));
  let hits = 0;
  for (let i = 0; i < 20_000; i++) {
    const sig = evaluateRandom(`C${i}USDT`, flat, at(100), clock.now);
    if (sig) hits++;
    if (i < 300) assert.deepEqual(evaluateRandom(`C${i}USDT`, flat, at(100), clock.now), sig);
  }
  assert.ok(hits > 110 && hits < 210, `${hits} hits`);

  db = new FakeDb(RANDOM_KEY);
  bids = Object.fromEntries([...CRYPTO_BASES].map((b) => [`${b}USDT`, 100]));
  for (let i = 0; i < 40 && !db.positions.length; i++) {
    await runRandom(db.asDb());
    clock.now += BAR;
  }
  assert.match(db.positions[0].entry_reason, /^lottery pick/);
  assert.ok(db.cashGap() < 1e-4);
});

test("4-hour pullback: buys just after a 4-hour close, with a wide stop, and holds for up to 14 days", async () => {
  const H4 = 4 * 3600_000;
  const close = Date.UTC(2026, 11, 26, 8);
  // The textbook 15m dip, stretched to 4-hour candles and, as said in the rules, without extra volume.
  const swingBars = (sym: string, limit: number): Kline[] =>
    pullbackBars({ volume: 1e5 })(sym, limit).map((r, i) => k(close - (limit - 1 - i) * H4, H4, r[1], r[2], r[3], r[4], r[7]));
  db = new FakeDb(SWING_KEY);
  bars = (s, l) => (s === "SOLUSDT" ? swingBars(s, l) : flatBars(s, l).map((r, i) => k(close - (l - 1 - i) * H4, H4, r[1], r[2], r[3], r[4])));
  clock.now = close + MIN;
  const last = swingBars("", 500).at(-2)![4];
  bids = { BTCUSDT: 100, SOLUSDT: last };

  const candles = swingBars("", 500).map((r) => ({ openTimeMs: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: 1, closeTimeMs: r[6], quoteVolume: r[7] }));
  const quote = { symbol: "X", bidPrice: last, askPrice: last * 1.0002, spreadBps: 2 };
  assert.ok(evaluateSwing("X", candles, quote, close + 29 * MIN));
  assert.equal(evaluateSwing("X", candles, quote, close + 31 * MIN), null, "too late");
  const moved = (pct: number) => ({ ...quote, bidPrice: last * (1 + pct / 100), askPrice: last * (1 + pct / 100) });
  for (const pct of [-1.4, 1.4]) assert.ok(evaluateSwing("X", candles, moved(pct), close + MIN), `${pct}% is close enough`);
  for (const pct of [-1.6, 1.6]) assert.equal(evaluateSwing("X", candles, moved(pct), close + MIN), null, `${pct}% is too far`);
  assert.equal(evaluatePullback("X", candles, quote, close + MIN), null, "the 15m rule still wants volume");

  clock.now = close + 60 * MIN;
  await runSwing(db.asDb());
  assert.equal(db.positions.length, 0, "no scan in the middle of a candle");
  clock.now = close + MIN;
  await runSwing(db.asDb());
  await runSwing(db.asDb());
  assert.equal(db.positions.length, 1, "one candle is bought once");
  const pos = db.positions[0];
  assert.ok(pos.trail_pct >= 4 && pos.trail_pct <= 10, String(pos.trail_pct));
  assert.match(pos.entry_reason, /4h pullback/);
  assert.ok(Math.abs(pos.notional_entry_usd + pos.entry_fee_usd - 125) < 1e-6, "a quarter of $500");

  clock.now += 13 * 24 * 3600_000;
  await runSwing(db.asDb());
  assert.equal(db.positions[0].status, "open");
  clock.now += 24 * 3600_000;
  await runSwing(db.asDb());
  assert.equal(db.positions[0].exit_reason, "time_stop_336h");
  assert.ok(db.cashGap() < 1e-4);
});
