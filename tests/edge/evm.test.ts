import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { BASE, BNB_CHAIN, ETHEREUM, evmPoolFee, isNotACoin, SOLANA } from "../../supabase/functions/paper-sim/chains.ts";
import { isScanTurn, runEthWhaleCopy } from "../../supabase/functions/paper-sim/dex.ts";
import { clock, FakeDb, mockApi, T0 } from "./helpers.ts";

const MIN = 60_000;
const TOKEN = "0xAbCdEf0000000000000000000000000000000001";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const low = (a: string) => a.toLowerCase();

let db: FakeDb;
let token: Record<string, unknown> | number;
let symbol: string;
let trades: Array<{ wallet: string; side: "buy" | "sell"; t: number; usd: number }>;
let calls: string[];
let pools: number;

beforeEach(() => {
  db = new FakeDb(ETHEREUM.strategyKey);
  clock.now = T0;
  token = { is_honeypot: "0", buy_tax: "0", sell_tax: "0", cannot_sell_all: "0", is_blacklisted: "1", transfer_pausable: "1" };
  symbol = "PEPE";
  trades = [{ wallet: "0xAA", side: "buy", t: T0 - 5 * MIN, usd: 2500 }, { wallet: "0xBB", side: "buy", t: T0 - 4 * MIN, usd: 2500 }];
  calls = [];
  pools = 1;
  mockApi((u) => {
    calls.push(u.host + u.pathname);
    if (u.host.includes("goplus")) return typeof token === "number" ? token : { code: 1, result: { [low(TOKEN)]: token } };
    // DexScreener writes addresses in mixed case, GeckoTerminal in lower case.
    if (u.host.includes("dexscreener")) {
      return [{
        chainId: "ethereum", pairAddress: "0xP00L", dexId: "uniswap", baseToken: { address: TOKEN, symbol, name: "X" },
        quoteToken: { address: WETH }, priceUsd: "0.002", priceNative: "0.000001", liquidity: { usd: 900_000 },
        txns: { h1: { buys: 180, sells: 95 } }, priceChange: { h1: 10 }, pairCreatedAt: T0 - 1e8,
      }];
    }
    if (u.pathname.includes("trending")) {
      return {
        data: Array.from({ length: pools }, (_, i) => ({
          attributes: { address: i ? `0xp00l${i}` : "0xp00l", reserve_in_usd: "900000", name: `${symbol} / WETH 0.3%` },
          relationships: {
            dex: { data: { id: "uniswap_v3" } },
            base_token: { data: { id: `eth_${low(TOKEN)}` } }, quote_token: { data: { id: `eth_${low(WETH)}` } },
          },
        })),
      };
    }
    return {
      data: trades.map((s) => ({
        attributes: {
          tx_from_address: s.wallet, tx_hash: `${s.wallet}${s.side}${s.t}`, block_timestamp: new Date(s.t).toISOString(),
          block_number: s.t, volume_in_usd: s.usd,
          ...(s.side === "buy"
            ? { to_token_address: low(TOKEN), from_token_address: low(WETH), to_token_amount: s.usd / 0.002, price_to_in_usd: 0.002 }
            : { from_token_address: low(TOKEN), to_token_address: low(WETH), from_token_amount: s.usd / 0.002, price_from_in_usd: 0.002 }),
        },
      })),
    };
  });
});

test("a cluster is copied and the exit follows the whale, whatever case addresses arrive in", async () => {
  await runEthWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 1);
  const p = db.positions[0];
  assert.equal(p.market, "eth_dex");
  assert.equal(p.signal_meta.token_mint, low(TOKEN));
  // 0.30% pool fee plus $0.30 gas on a $75 trade.
  assert.ok(Math.abs(p.entry_fee_usd / p.notional_entry_usd - 0.007) < 1e-6);
  assert.equal(db.commits[0].chain, "eth");
  assert.ok([...db.whales.keys()].every((w) => w === low(w)));

  clock.now += 6 * MIN;
  trades = [...trades, { wallet: "0xaa", side: "sell", t: clock.now - MIN, usd: 1500 }];
  await runEthWhaleCopy(db.asDb(), true, true);
  assert.match(db.positions[0].exit_reason!, /^whale_exit/);
  assert.ok(Math.abs(db.positions[0].exit_fee_usd / (db.positions[0].quantity * db.positions[0].exit_price!) - 0.007) < 1e-6);
  assert.ok(db.cashGap() < 1e-4);
});

test("traps and tokens nobody can vouch for are refused", async () => {
  for (const bad of [
    { is_honeypot: "1", buy_tax: "0", sell_tax: "0" }, { is_honeypot: "0", buy_tax: "0", sell_tax: "0.1" },
    { is_honeypot: "0", buy_tax: "", sell_tax: "" }, { is_honeypot: "0", buy_tax: "0", sell_tax: "0", cannot_sell_all: "1" }, {}, 503,
  ]) {
    token = bad;
    db = new FakeDb(ETHEREUM.strategyKey);
    await runEthWhaleCopy(db.asDb(), true, true);
    assert.equal(db.positions.length, 0, JSON.stringify(bad));
    assert.match(db.commits[0].run.summary, /SKIP PEPE/);
  }
});

test("the scam check is only asked about tokens with a signal, and a small tax is charged", async () => {
  trades = [];
  await runEthWhaleCopy(db.asDb(), true, true);
  assert.ok(!calls.some((c) => c.includes("goplus")));

  token = { is_honeypot: "0", buy_tax: "0.005", sell_tax: "0" };
  trades = [{ wallet: "0xAA", side: "buy", t: T0 - 5 * MIN, usd: 2500 }, { wallet: "0xBB", side: "buy", t: T0 - 4 * MIN, usd: 2500 }];
  await runEthWhaleCopy(db.asDb(), true, true);
  assert.ok(Math.abs(Number(db.positions[0].signal_meta.fee_rate) - 0.012) < 1e-9);
});

test("stablecoins, gold, wrapped majors and tokenized stocks are not coins", async () => {
  for (const s of ["crvUSD", "cirBTC", "XAUt", "PAXG", "NVDAc", "ANTc", "wstETH", "TSLAx"]) assert.ok(isNotACoin(s), s);
  for (const s of ["PEPE", "SPX", "AERO", "noice", "MIGGLES", "vanry", "VVV", "SKYAI"]) assert.ok(!isNotACoin(s), s);
  symbol = "ANTc";
  await runEthWhaleCopy(db.asDb(), true, true);
  assert.equal(db.positions.length, 0);
});

test("pool fees: read from the name, else 0.30% for v2 and a dear 1% for the unknown", () => {
  assert.equal(evmPoolFee("DRB / WETH 1%", "uniswap-v3-base"), 0.01);
  assert.ok(Math.abs(evmPoolFee("NVDAc / USDC 0.532%", "x") - 0.00532) < 1e-12);
  assert.equal(evmPoolFee("PEPE / WETH", "uniswap_v2"), 0.003);
  assert.equal(evmPoolFee("MIGGLES / WETH", "uniswap-v2-base"), 0.003);
  assert.equal(evmPoolFee("QUADRA / ETH", "uniswap-v4-base"), 0.01);
});

test("one chain scans at a time, each every 12 minutes, whatever second its job starts", () => {
  const chains = [SOLANA, BNB_CHAIN, BASE, ETHEREUM];
  const turns = new Map(chains.map((c) => [c.id, 0]));
  const start = Math.ceil(T0 / (12 * MIN)) * 12 * MIN;
  for (let run = 0; run < 20; run++) {
    // The jobs start in different minutes of the same three-minute window.
    const due = chains.filter((c, i) => isScanTurn(c, start + run * 3 * MIN + [0, 1, 2, 2][i] * MIN + 7000));
    assert.equal(due.length, 1);
    turns.set(due[0].id, turns.get(due[0].id)! + 1);
  }
  assert.deepEqual([...turns.values()], [5, 5, 5, 5]);
});

test("between turns an open trade is still watched, with one GeckoTerminal call and no new buys", async () => {
  await runEthWhaleCopy(db.asDb(), true, true);
  calls = [];
  clock.now += 3 * MIN;
  await runEthWhaleCopy(db.asDb(), false, true);
  assert.equal(calls.filter((c) => c.includes("geckoterminal")).length, 1);
  assert.match(db.commits[1].run.summary, /^Checked open trades only \(Ethereum\)/);

  trades = [...trades, { wallet: "0xaa", side: "sell", t: clock.now + MIN, usd: 1500 }];
  clock.now += 3 * MIN;
  await runEthWhaleCopy(db.asDb(), false, true);
  assert.match(db.positions[0].exit_reason!, /^whale_exit/);

  db = new FakeDb(ETHEREUM.strategyKey);
  calls = [];
  await runEthWhaleCopy(db.asDb(), false, true);
  assert.equal(db.positions.length, 0);
  assert.ok(!calls.some((c) => c.includes("geckoterminal")));
});

test("a scan reads three pools, and fewer while trades are open, so the whale watch keeps its place", async () => {
  pools = 10;
  trades = [];
  for (const [open, reads] of [[0, 3], [1, 2], [2, 1], [4, 1]]) {
    db = new FakeDb(ETHEREUM.strategyKey);
    for (let i = 0; i < open; i++) {
      db.hold({
        market: "eth_dex", symbol: `X:${i}`, entry_price: 0.002, highest_price: 0.002, trail_pct: 14, trailing_stop_price: 0.0017,
        quantity: 74.925 / 0.002, signal_meta: { token_mint: low(TOKEN), pool_address: `0xheld${i}`, copied_whales: ["0xaa"] },
      });
    }
    calls = [];
    await runEthWhaleCopy(db.asDb(), true, true);
    const read = calls.filter((c) => c.endsWith("/trades"));
    assert.equal(read.filter((c) => c.includes("0xheld")).length, open);
    assert.equal(read.filter((c) => c.includes("0xp00l")).length, reads);
  }
});
