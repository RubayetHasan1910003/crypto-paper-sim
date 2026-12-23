import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { dexFeeRate, makeDexQuote, runSolanaWhaleCopy, SOLANA_KEY } from "../../supabase/functions/paper-sim/solana.ts";
import { clock, FakeDb, MINT, mockApi, T0, WSOL } from "./helpers.ts";

const MIN = 60_000;
let db: FakeDb;
let pair: Record<string, unknown> | null;
let poolState: Record<string, unknown> | number;
let trades: (pool: string) => unknown[];

const trade = (wallet: string, side: "buy" | "sell", t: number, usd: number, px = 0.002) => ({
  attributes: {
    tx_from_address: wallet, tx_hash: `${wallet}${side}${t}`, block_timestamp: new Date(t).toISOString(),
    block_number: t, volume_in_usd: usd,
    ...(side === "buy"
      ? { to_token_address: MINT, from_token_address: WSOL, to_token_amount: usd / px, price_to_in_usd: px }
      : { from_token_address: MINT, to_token_address: WSOL, from_token_amount: usd / px, price_from_in_usd: px }),
  },
});
const makePair = (priceUsd = 0.002, usd: number | null = 400_000) => ({
  chainId: "solana", pairAddress: "POOL_BEST", dexId: "raydium", baseToken: { address: MINT, symbol: "X", name: "X" },
  quoteToken: { address: WSOL }, priceUsd, priceNative: priceUsd / 100, liquidity: usd === null ? {} : { usd },
  txns: { h1: { buys: 180, sells: 95 } }, priceChange: { h1: 10 }, pairCreatedAt: T0 - 1e8,
});
const holdX = () =>
  db.hold({
    market: "solana_dex", symbol: "X:9Dhqtq", entry_price: 0.002, highest_price: 0.002, trail_pct: 14,
    trailing_stop_price: 0.00172, quantity: 74.925 / 0.002,
    signal_meta: { token_mint: MINT, pool_address: "POOL_TREND", copied_whales: ["A"] },
  });

beforeEach(() => {
  db = new FakeDb(SOLANA_KEY);
  clock.now = T0;
  pair = makePair();
  poolState = 503;
  trades = () => [];
  mockApi((u) => {
    const rel = {
      base_token: { data: { id: `solana_${MINT}` } },
      quote_token: { data: { id: `solana_${WSOL}` } },
    };
    if (u.pathname.includes("trending")) {
      return { data: [{ attributes: { address: "POOL_TREND", reserve_in_usd: 60000, name: "X" }, relationships: rel }] };
    }
    if (u.host.includes("dexscreener")) return { pairs: pair ? [pair] : null };
    if (u.pathname.endsWith("/trades")) return { data: trades(u.pathname) };
    return typeof poolState === "number" ? poolState : { data: { attributes: poolState, relationships: rel } };
  });
});

test("an empty DexScreener answer is not a rug; only hours of silence write the trade off", async () => {
  holdX();
  pair = null;
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions[0].status, "open");
  assert.ok(db.positions[0].data_missing_since);
  clock.now += 7 * 3600_000;
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions[0].exit_reason, "data_unavailable_writeoff");
});

test("missing liquidity is unknown, and a second source can confirm or refute a drain", async () => {
  holdX();
  pair = makePair(0.002, null);
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions[0].status, "open");

  pair = makePair(0.002, 3000);
  poolState = { base_token_price_usd: "0.002", quote_token_price_usd: "100", reserve_in_usd: "90000" };
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions[0].status, "open");

  poolState = { base_token_price_usd: "0.0005", quote_token_price_usd: "100", reserve_in_usd: "3000" };
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions[0].exit_reason, "liquidity_rug_guard");
  assert.ok(db.cashGap() < 1e-4);
});

test("whale exits are watched in the pool the whales traded, and old buys cannot re-enter", async () => {
  let sold = false;
  trades = (path) =>
    path.includes("POOL_TREND")
      ? [
        trade("A", "buy", T0 - 5 * MIN, 2500), trade("B", "buy", T0 - 4 * MIN, 2500), trade("C", "buy", T0 - 3 * MIN, 2500),
        ...(sold ? [trade("A", "sell", T0 + MIN, 1000)] : []),
      ]
      : [];
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions.length, 1);
  assert.equal(db.positions[0].signal_meta.pool_address, "POOL_TREND");

  sold = true;
  for (let i = 0; i < 3; i++) {
    clock.now += 3 * MIN;
    await runSolanaWhaleCopy(db.asDb());
  }
  assert.match(db.positions[0].exit_reason!, /^whale_exit/);
  assert.equal(db.positions.length, 1);
  assert.ok(db.cashGap() < 1e-4);
});

test("a buy sold in four slices is one round trip, not four", async () => {
  for (let n = 0; n <= 4; n++) {
    trades = () => [
      trade("W", "buy", T0 - 10 * MIN, 8000),
      ...Array.from({ length: n }, (_, i) => trade("W", "sell", T0 + i * 3 * MIN - 1000, 2100, 0.0021)),
    ];
    await runSolanaWhaleCopy(db.asDb());
    clock.now += 3 * MIN;
  }
  const w = db.whales.get("W")!;
  assert.equal(w.completed_roundtrips, 1);
  assert.equal(w.winning_roundtrips, 1);
  assert.ok(Math.abs(w.estimated_pnl_usd - 400) < 0.01);
});

test("a whale stuck in a collapsed bag gets a loss, once", async () => {
  trades = () => [trade("L", "buy", T0 - 10 * MIN, 20000)];
  await runSolanaWhaleCopy(db.asDb());
  pair = makePair(0.0002);
  for (let i = 0; i < 2; i++) {
    clock.now += 3 * MIN;
    await runSolanaWhaleCopy(db.asDb());
  }
  const w = db.whales.get("L")!;
  assert.equal(w.completed_roundtrips, 1);
  assert.equal(w.winning_roundtrips, 0);
  assert.ok(w.trust_score < 0);
});

test("losing the discovery feed does not stop exits", async () => {
  holdX();
  pair = makePair(0.0016);
  const inner = globalThis.fetch;
  globalThis.fetch = ((u: string) =>
    String(u).includes("trending") ? Promise.resolve(new Response("", { status: 429 })) : inner(u)) as typeof fetch;
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions[0].exit_reason, "trailing_stop");
});

test("costs: PumpSwap tiers, dearer thin pools, and entries refused when costs are too high", async () => {
  assert.equal(dexFeeRate("pumpswap", 0.00005, 0.0000003, WSOL), 0.0125);
  assert.equal(dexFeeRate("pumpswap", 0.0017, 0.0000289, WSOL), 0.008);
  assert.equal(dexFeeRate("pumpswap", 0.0017, 0.0017, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), 0.01);
  assert.equal(dexFeeRate("pumpswap", 0.0001, 0.05, "SomeOtherCoin"), 0.003);
  assert.ok(makeDexQuote("X", 1, 10_000).bidPrice < makeDexQuote("X", 1, 100_000).bidPrice);

  pair = { ...makePair(0.0001, 40_000), dexId: "pumpswap" };
  trades = () => [trade("A", "buy", T0 - 5 * MIN, 2500), trade("B", "buy", T0 - 4 * MIN, 2500)];
  await runSolanaWhaleCopy(db.asDb());
  assert.equal(db.positions.length, 0);
});
