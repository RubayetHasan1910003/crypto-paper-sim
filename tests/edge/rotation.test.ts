import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { btcAboveAveragePct, MAX_PROFIT_KEY, rankByMonth, runMaxProfit } from "../../supabase/functions/paper-sim/rotation.ts";
import type { Candle } from "../../supabase/functions/paper-sim/types.ts";
import { clock, FakeDb, mockApi } from "./helpers.ts";

const DAY = 24 * 3600_000;
/** A Wednesday, one minute after the daily close. */
const WED = Date.UTC(2026, 11, 23, 0, 1);
const MONDAY = Date.UTC(2026, 11, 28, 0, 1);

let db: FakeDb;
/** % per day for each coin. */
let slope: Record<string, number>;
let prices: Record<string, number>;
let down: string[];
let spread: Record<string, number>;

/** Daily candles up to and including the unfinished one of today. */
const daily = (perDay: number, limit: number): number[][] => {
  const today = Math.floor(clock.now / DAY) * DAY;
  return Array.from({ length: limit }, (_, i) => {
    const c = 100 * (1 + perDay / 100) ** (i - limit);
    return [today - (limit - 1 - i) * DAY, c, c, c, c, 1, today - (limit - 1 - i) * DAY + DAY - 1, 1];
  });
};
const candles = (perDay: number, limit: number): Candle[] =>
  daily(perDay, limit).map((r) => ({ openTimeMs: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: 1, closeTimeMs: r[6], quoteVolume: 1 }));
const held = () => db.positions.filter((p) => p.status === "open").map((p) => p.symbol).sort();
const run = () => runMaxProfit(db.asDb());

beforeEach(() => {
  db = new FakeDb(MAX_PROFIT_KEY);
  clock.now = WED;
  down = [];
  spread = {};
  slope = { BTCUSDT: 0.1, ETHUSDT: 0.5, SOLUSDT: 0.9, DOGEUSDT: 0.7, XRPUSDT: 0.6, SUIUSDT: 0.4 };
  prices = { BTCUSDT: 100, ETHUSDT: 100, SOLUSDT: 100, DOGEUSDT: 100, XRPUSDT: 100, SUIUSDT: 100, PEPEUSDT: 100 };
  mockApi((u) => {
    if (u.pathname.endsWith("24hr")) return [];
    if (u.pathname.endsWith("bookTicker")) {
      return Object.entries(prices).map(([symbol, b]) => ({ symbol, bidPrice: b, askPrice: b * (1 + (spread[symbol] ?? 0.0002)) }));
    }
    const symbol = u.searchParams.get("symbol")!;
    assert.equal(u.searchParams.get("interval"), "1d");
    return down.includes(symbol) ? 503 : daily(slope[symbol] ?? -0.1, Number(u.searchParams.get("limit")));
  });
});

test("max profit: the filter and the ranking use closed days only", () => {
  const up = candles(0.5, 60);
  assert.ok(btcAboveAveragePct(up, WED)! > 0);
  assert.ok(btcAboveAveragePct(candles(-0.5, 60), WED)! < 0);
  // Today's unfinished candle must not count, whatever it says.
  const spike = up.map((c, i) => (i === 59 ? { ...c, close: 1 } : c));
  assert.equal(btcAboveAveragePct(spike, WED), btcAboveAveragePct(up, WED));
  assert.equal(btcAboveAveragePct(up.slice(-40), WED), null, "too short");
  assert.equal(btcAboveAveragePct(up, WED + 3 * DAY), null, "too old");

  const ranked = rankByMonth(new Map([["A", candles(0.2, 35)], ["B", candles(0.4, 35)], ["C", candles(-0.1, 35)], ["NEW", candles(9, 20)]]), WED);
  assert.deepEqual(ranked.map((r) => r.symbol), ["B", "A"]);
  assert.ok(Math.abs(ranked[1].risePct - (1.002 ** 30 - 1) * 100) < 1e-9);
});

test("max profit: puts the whole account into the four strongest coins, without a stop", async () => {
  await run();
  assert.deepEqual(held(), ["DOGEUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"]);
  assert.ok(db.portfolio.cash_usd >= 0 && db.portfolio.cash_usd < 1, String(db.portfolio.cash_usd));
  for (const p of db.positions) assert.deepEqual([p.trailing_stop_price, p.take_profit_price], [0, null]);
  assert.ok(db.cashGap() < 1e-4);

  // Down 60% in the middle of the week: still held, because only the filter and the weekly check sell.
  clock.now += DAY;
  prices.SOLUSDT = 40;
  await run();
  assert.equal(held().length, 4);
  assert.equal(db.commits.at(-1)!.run.scanned_count, 0, "no new ranking in the same week");
  assert.deepEqual(db.errors, []);
});

test("max profit: on Monday it swaps only what fell off the list, once", async () => {
  await run();
  clock.now = MONDAY;
  slope.SUIUSDT = 1.2;
  slope.ETHUSDT = 0.3;
  await run();
  assert.deepEqual(held(), ["DOGEUSDT", "SOLUSDT", "SUIUSDT", "XRPUSDT"]);
  assert.equal(db.positions.find((p) => p.symbol === "ETHUSDT")!.exit_reason, "rotated_out");
  assert.equal(db.positions.length, 5, "the other three were kept");
  assert.ok(db.cashGap() < 1e-4 && db.portfolio.cash_usd >= 0);

  clock.now += 3 * 60_000;
  slope.ETHUSDT = 5;
  await run();
  assert.equal(db.positions.length, 5, "one check a week");
});

test("max profit: sells everything when BTC closes below its average, and stays in cash", async () => {
  await run();
  clock.now += DAY;
  slope.BTCUSDT = -0.1;
  await run();
  assert.deepEqual(held(), []);
  assert.ok(db.positions.every((p) => p.exit_reason === "market_filter"));
  assert.ok(db.cashGap() < 1e-4);
  clock.now += 3 * 60_000;
  await run();
  assert.equal(db.positions.length, 4);
  assert.match(db.commits.at(-1)!.run.summary, /below its 50-day average, so everything stays in cash/);

  // Back above it two days later, with the same four coins.
  clock.now += 2 * DAY;
  slope.BTCUSDT = 0.1;
  await run();
  assert.equal(held().length, 4);
  assert.equal(new Set(db.positions.map((p) => p.signal_key)).size, 8);
});

test("max profit: missing data never sells or buys by accident", async () => {
  await run();
  clock.now = MONDAY;
  down = ["XRPUSDT"];
  await run();
  assert.equal(held().length, 4);
  assert.match(db.commits.at(-1)!.run.summary, /WARN no weekly check/);

  down = ["BTCUSDT"];
  slope.BTCUSDT = -1;
  await run();
  assert.equal(held().length, 4, "an unknown market is not a falling one");

  // One coin without a price: valued at cost, not at zero. The check still happens for the others.
  down = [];
  slope.BTCUSDT = 0.1;
  delete prices.SOLUSDT;
  await run();
  assert.equal(held().length, 4);
  assert.ok(db.commits.at(-1)!.run.equity_usd > 490);
  assert.ok(db.positions.every((p) => p.signal_meta.week === "2026-12-28"));
});

test("max profit: skips a coin with a wide spread and one that did not rise", async () => {
  spread.SOLUSDT = 0.01;
  slope.XRPUSDT = -0.2;
  slope.SUIUSDT = -0.2;
  await run();
  assert.deepEqual(held(), ["BTCUSDT", "DOGEUSDT", "ETHUSDT"]);
  assert.ok(Math.abs(db.portfolio.cash_usd - 125) < 1, "the empty quarter stays in cash");
});
