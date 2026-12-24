import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { SOLANA } from "../../supabase/functions/paper-sim/chains.ts";
import { dexFeeRate, makeDexQuote, runSolanaWhaleCopy } from "../../supabase/functions/paper-sim/dex.ts";
import type { DexSwap, WhaleLot, WhaleProfile } from "../../supabase/functions/paper-sim/types.ts";
import { isProvenWhale, markOpenLot, profileSwaps } from "../../supabase/functions/paper-sim/whales.ts";
import { clock, FakeDb, MINT, mockApi, T0, WSOL } from "./helpers.ts";

const MIN = 60_000;
let db: FakeDb;
let pair: Record<string, unknown> | null;
let poolState: Record<string, unknown> | number;
let trades: (pool: string) => ReturnType<typeof trade>[];
let dexDown: boolean;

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
  db = new FakeDb(SOLANA.strategyKey);
  clock.now = T0;
  pair = makePair();
  poolState = 503;
  dexDown = false;
  trades = () => [];
  mockApi((u) => {
    const rel = {
      base_token: { data: { id: `solana_${MINT}` } },
      quote_token: { data: { id: `solana_${WSOL}` } },
    };
    if (u.pathname.includes("trending")) {
      return { data: [{ attributes: { address: "POOL_TREND", reserve_in_usd: 60000, name: "X" }, relationships: rel }] };
    }
    if (u.host.includes("dexscreener")) return dexDown ? 503 : pair && u.pathname.startsWith("/tokens/v1/solana/") ? [pair] : [];
    if (u.pathname.endsWith("/trades")) {
      const min = Number(u.searchParams.get("trade_volume_in_usd_greater_than"));
      return { data: trades(u.pathname).filter((t) => t.attributes.volume_in_usd > min) };
    }
    return typeof poolState === "number" ? poolState : { data: { attributes: poolState, relationships: rel } };
  });
});

test("an empty DexScreener answer is not a rug; only hours of silence write the trade off", async () => {
  holdX();
  pair = null;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions[0].status, "open");
  assert.ok(db.positions[0].data_missing_since);
  clock.now += 7 * 3600_000;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions[0].exit_reason, "data_unavailable_writeoff");
});

test("missing liquidity is unknown, and a second source can confirm or refute a drain", async () => {
  holdX();
  pair = makePair(0.002, null);
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions[0].status, "open");

  pair = makePair(0.002, 3000);
  poolState = { base_token_price_usd: "0.002", quote_token_price_usd: "100", reserve_in_usd: "90000" };
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions[0].status, "open");

  poolState = { base_token_price_usd: "0.0005", quote_token_price_usd: "100", reserve_in_usd: "3000" };
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions[0].exit_reason, "liquidity_rug_guard");
  assert.ok(db.cashGap() < 1e-4);
});

test("whale exits are watched in the pool the whales traded, and old buys cannot re-enter", async () => {
  let sold = false;
  trades = (path) =>
    path.includes("POOL_TREND")
      ? [
        trade("A", "buy", T0 - 5 * MIN, 2500), trade("B", "buy", T0 - 4 * MIN, 2500), trade("C", "buy", T0 - 3 * MIN, 2500),
        ...(sold ? [trade("A", "sell", T0 + MIN, 1500)] : []),
      ]
      : [];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 1);
  assert.equal(db.positions[0].signal_meta.pool_address, "POOL_TREND");

  sold = true;
  for (let i = 0; i < 3; i++) {
    clock.now += 3 * MIN;
    await runSolanaWhaleCopy(db.asDb(), true, true);
  }
  assert.match(db.positions[0].exit_reason!, /^whale_exit/);
  assert.equal(db.positions.length, 1);
  assert.ok(db.cashGap() < 1e-4);
});

test("throttling is waited out, but only within the time budget", async () => {
  trades = () => [trade("A", "buy", T0 - 5 * MIN, 2500), trade("B", "buy", T0 - 4 * MIN, 2500)];
  const inner = globalThis.fetch;
  const timer = globalThis.setTimeout;
  let blocked = 3;
  let waited = 0;
  // Waiting now advances the clock, so the deadline is really exercised.
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    waited += ms;
    clock.now += ms;
    return setImmediate(fn);
  }) as unknown as typeof setTimeout;
  globalThis.fetch = ((u: string) =>
    String(u).includes("/trades") && blocked-- > 0
      ? Promise.resolve(new Response("", { status: 429 }))
      : inner(u)) as typeof fetch;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 1);

  db = new FakeDb(SOLANA.strategyKey);
  blocked = Infinity;
  waited = 0;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  globalThis.setTimeout = timer;
  assert.ok(waited <= 35_000, `waited ${waited} ms`);
  assert.match(db.commits[0].run.summary, /WARN trades/);
});

test("a whale sale after the price was read is acted on in the next run", async () => {
  holdX();
  trades = () => [trade("A", "sell", T0 + 20_000, 1000)];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions[0].status, "open");
  clock.now += 3 * MIN;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.match(db.positions[0].exit_reason!, /^whale_exit/);
});

test("a buy sold in four slices is one round trip, not four", async () => {
  for (let n = 0; n <= 4; n++) {
    trades = () => [
      trade("W", "buy", T0 - 10 * MIN, 8000),
      ...Array.from({ length: n }, (_, i) => trade("W", "sell", T0 + i * 3 * MIN - 1000, 2100, 0.0021)),
    ];
    await runSolanaWhaleCopy(db.asDb(), true, true);
    clock.now += 3 * MIN;
  }
  const w = db.whales.get("W")!;
  assert.equal(w.completed_roundtrips, 1);
  assert.equal(w.winning_roundtrips, 1);
  assert.ok(Math.abs(w.estimated_pnl_usd - 400) < 0.01);
});

test("a whale stuck in a collapsed bag gets a loss, once", async () => {
  trades = () => [trade("L", "buy", T0 - 10 * MIN, 20000)];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  pair = makePair(0.0002);
  for (let i = 0; i < 2; i++) {
    clock.now += 3 * MIN;
    await runSolanaWhaleCopy(db.asDb(), true, true);
  }
  const w = db.whales.get("L")!;
  assert.equal(w.completed_roundtrips, 1);
  assert.equal(w.winning_roundtrips, 0);
  assert.ok(w.trust_score < 0);
});

test("a drained side pool during a DexScreener outage is not a rug", async () => {
  holdX();
  dexDown = true;
  poolState = { base_token_price_usd: "0.0023", quote_token_price_usd: "100", reserve_in_usd: "8000" };
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions[0].status, "open");
  assert.ok(db.positions[0].data_missing_since);
});

test("a token that disappears becomes a loss for its holder, but an outage does not", async () => {
  trades = () => [trade("L", "buy", T0 - 10 * MIN, 20000)];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  trades = () => [];
  pair = null;
  dexDown = true;
  clock.now += 60 * 3600_000;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  dexDown = false;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.whales.get("L")!.completed_roundtrips, 0);
  clock.now += 49 * 3600_000;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  const w = db.whales.get("L")!;
  assert.deepEqual([w.completed_roundtrips, w.winning_roundtrips, w.estimated_pnl_usd], [1, 0, -20000]);
});

test("sells between $500 and $1,000 are seen, so a winner is not booked as a loser", async () => {
  trades = () => [
    trade("Q", "buy", T0 - 40 * MIN, 1800),
    ...[29, 28, 27].map((m) => trade("Q", "sell", T0 - m * MIN, 650, 0.0021)),
  ];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  pair = makePair(0.0008);
  clock.now += 3 * MIN;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  const w = db.whales.get("Q")!;
  assert.deepEqual([w.completed_roundtrips, w.winning_roundtrips], [1, 1]);
});

const swap = (side: "buy" | "sell", t: number, amount: number): DexSwap => ({
  txHash: `${side}${t}`, blockNumber: t, timestampMs: t, walletAddress: "K", side, tokenMint: MINT,
  tokenAmount: amount, tokenPriceUsd: 700, volumeUsd: amount * 700, poolAddress: "P",
});

test("a large core holding is not dust just because the whale trades around it", () => {
  const profiles = new Map<string, WhaleProfile>();
  const lots = new Map<string, WhaleLot>();
  const swaps = [swap("buy", T0, 15)];
  for (let i = 0; i < 14; i++) swaps.push(swap("buy", T0 + (2 * i + 1) * MIN, 10), swap("sell", T0 + (2 * i + 2) * MIN, 10));
  profileSwaps(swaps, profiles, lots, "X");
  assert.ok(Math.abs([...lots.values()][0].open_tokens - 15) < 1e-9);
  assert.equal(profiles.get("K")!.completed_roundtrips, 0);
});

test("a 15-second flip is flagged even when the two halves arrive in different runs", () => {
  const profiles = new Map<string, WhaleProfile>();
  const lots = new Map<string, WhaleLot>();
  profileSwaps([swap("buy", T0, 10)], profiles, lots, "X");
  profileSwaps([swap("sell", T0 + 15_000, 10)], profiles, lots, "X");
  assert.equal(profiles.get("K")!.is_flagged_mev_or_wash, true);
  assert.equal(profiles.get("K")!.winning_roundtrips, 0);
  assert.equal([...lots.values()][0].open_tokens, 0, "a bot leaves no open lot behind");
});

test("an open lot left by a wallet flagged earlier is cleared without touching its record", () => {
  const profiles = new Map<string, WhaleProfile>();
  const lots = new Map<string, WhaleLot>();
  profileSwaps([swap("buy", T0, 10)], profiles, lots, "X");
  const [prof, lot] = [profiles.get("K")!, [...lots.values()][0]];
  prof.is_flagged_mev_or_wash = true;
  markOpenLot(prof, lot, 700, T0 + MIN);
  assert.deepEqual([lot.open_tokens, prof.completed_roundtrips], [0, 0]);
});

test("switched off, a book buys nothing but still sells and still records whales", async () => {
  trades = () => [trade("A", "buy", T0 - 5 * MIN, 2500), trade("B", "buy", T0 - 4 * MIN, 2500)];
  await runSolanaWhaleCopy(db.asDb(), true);
  assert.equal(db.positions.length, 0);
  assert.equal(db.whales.size, 2);
  assert.match(db.commits[0].run.summary, /Buying is switched off/);

  holdX();
  clock.now += 3 * MIN;
  trades = () => [trade("A", "sell", clock.now - MIN, 1500)];
  await runSolanaWhaleCopy(db.asDb(), false);
  assert.match(db.positions[0].exit_reason!, /^whale_exit/);
});

test("proven needs five won trades, a profit and real money", () => {
  const base = {
    wallet_address: "P", observed_swaps_count: 20, completed_roundtrips: 8, winning_roundtrips: 5, estimated_pnl_usd: 900,
    total_buy_volume_usd: 10_000, avg_hold_seconds: 900, is_flagged_mev_or_wash: false, trust_score: 30,
    last_token_symbol: "X", last_seen_at: null,
  };
  assert.equal(isProvenWhale(base), true);
  for (const bad of [{ winning_roundtrips: 4 }, { completed_roundtrips: 11 }, { estimated_pnl_usd: -1 }, { total_buy_volume_usd: 9_999 }, { is_flagged_mev_or_wash: true }]) {
    assert.equal(isProvenWhale({ ...base, ...bad }), false, JSON.stringify(bad));
  }
});

const whale = (wallet: string, over: Partial<WhaleProfile>): void => {
  db.whales.set(wallet, {
    wallet_address: wallet, observed_swaps_count: 9, completed_roundtrips: 6, winning_roundtrips: 3,
    estimated_pnl_usd: 0, total_buy_volume_usd: 70_000, avg_hold_seconds: 900, is_flagged_mev_or_wash: false,
    trust_score: 0, last_token_symbol: "X", last_seen_at: null, ...over,
  });
};

test("known losers are never copied, and volume alone does not make a whale proven", async () => {
  whale("A", { winning_roundtrips: 0, estimated_pnl_usd: -500, trust_score: -44 });
  whale("B", { winning_roundtrips: 0, estimated_pnl_usd: -500, trust_score: -44 });
  trades = () => [trade("A", "buy", T0 - 5 * MIN, 1800), trade("B", "buy", T0 - 4 * MIN, 1800)];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 0);

  whale("C", { estimated_pnl_usd: -63.84, trust_score: 17.6 });
  trades = () => [trade("C", "buy", T0 - 3 * MIN, 2500)];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 0);
});

test("a pool of unknown age is refused", async () => {
  pair = { ...makePair(), pairCreatedAt: undefined };
  trades = () => [trade("A", "buy", T0 - 5 * MIN, 2500), trade("B", "buy", T0 - 4 * MIN, 2500)];
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 0);
});

test("losing the discovery feed does not stop exits", async () => {
  holdX();
  pair = makePair(0.0016);
  const inner = globalThis.fetch;
  globalThis.fetch = ((u: string) =>
    String(u).includes("trending") ? Promise.resolve(new Response("", { status: 429 })) : inner(u)) as typeof fetch;
  await runSolanaWhaleCopy(db.asDb(), true, true);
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
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 0);
});

test("a whale trimming its position is not an exit; selling half of it, even in slices the feed forgets, is", async () => {
  const buys = [trade("A", "buy", T0 - 5 * MIN, 2500), trade("B", "buy", T0 - 4 * MIN, 2500)];
  trades = () => buys;
  await runSolanaWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 1);

  // $900 of $2,500: over the old $500 limit, but only a trim.
  trades = () => [trade("A", "sell", T0 + MIN, 900)];
  clock.now += 3 * MIN;
  await runSolanaWhaleCopy(db.asDb(), false, true);
  await runSolanaWhaleCopy(db.asDb(), false, true);
  assert.equal(db.positions[0].status, "open");

  // A stranger's sale and another whale's trim do not add up to an exit either.
  trades = () => [trade("Z", "sell", clock.now - MIN, 9000), trade("B", "sell", clock.now - MIN, 900)];
  clock.now += 3 * MIN;
  await runSolanaWhaleCopy(db.asDb(), false, true);
  assert.equal(db.positions[0].status, "open");

  // The first sale has scrolled out of the feed; together they are 60%.
  trades = () => [trade("A", "sell", clock.now - MIN + 1, 600)];
  clock.now += 3 * MIN;
  await runSolanaWhaleCopy(db.asDb(), false, true);
  assert.match(db.positions[0].exit_reason!, /^whale_exit\(A\.\.\(60%\)\)/);
  assert.ok(db.cashGap() < 1e-4);
});
