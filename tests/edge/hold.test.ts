import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { HOLD_KEY, runHold } from "../../supabase/functions/paper-sim/hold.ts";
import { clock, FakeDb, mockApi } from "./helpers.ts";

let db: FakeDb;
let bid: number | null;
const run = () => runHold(db.asDb());

beforeEach(() => {
  db = new FakeDb(HOLD_KEY);
  clock.now = Date.UTC(2026, 11, 25, 17, 0);
  bid = 50_000;
  mockApi((u) => {
    assert.ok(u.pathname.endsWith("bookTicker"));
    return bid === null ? [] : [{ symbol: "BTCUSDT", bidPrice: bid, askPrice: bid * 1.0001 }];
  });
});

test("hold: buys BTC once with the whole account and keeps it through a crash and for a year", async () => {
  await run();
  assert.equal(db.positions.length, 1);
  assert.ok(db.portfolio.cash_usd >= 0 && db.portfolio.cash_usd < 0.01, String(db.portfolio.cash_usd));
  assert.deepEqual([db.positions[0].trailing_stop_price, db.positions[0].take_profit_price], [0, null]);
  assert.ok(db.cashGap() < 1e-4);

  for (const price of [5_000, 150_000, 40_000]) {
    clock.now += 120 * 24 * 3600_000;
    bid = price;
    await run();
    assert.equal(db.positions.length, 1);
    assert.equal(db.positions[0].status, "open");
  }
  assert.equal(db.portfolio.wins_count + db.portfolio.losses_count, 0);
});

test("hold: an outage neither buys nor writes the coin off", async () => {
  bid = null;
  await assert.rejects(run(), /no price/);
  assert.equal(db.positions.length, 0);
  bid = 50_000;
  await run();
  bid = null;
  clock.now += 48 * 3600_000;
  await assert.rejects(run(), /no price/);
  assert.equal(db.positions[0].status, "open");
});
