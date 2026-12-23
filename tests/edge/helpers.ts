import type { SupabaseDb } from "../../supabase/functions/paper-sim/db.ts";
import type {
  CycleResult,
  PortfolioState,
  Position,
  WhaleLot,
  WhaleProfile,
} from "../../supabase/functions/paper-sim/types.ts";

export const MINT = "9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC";
export const WSOL = "So11111111111111111111111111111111111111112";
export const T0 = Date.UTC(2026, 11, 22, 12, 2, 0);

/** In-memory stand-in with the same all-or-nothing contract as the SQL functions. */
export class FakeDb {
  portfolio: PortfolioState;
  positions: Position[] = [];
  whales = new Map<string, WhaleProfile>();
  lots = new Map<string, WhaleLot>();
  errors: string[] = [];
  commits: CycleResult[] = [];
  leased = false;

  constructor(key: string) {
    this.portfolio = {
      id: 1, strategy_key: key, initial_cash_usd: 500, cash_usd: 500, realized_pnl_usd: 0,
      total_fees_usd: 0, wins_count: 0, losses_count: 0,
    };
  }
  asDb(): SupabaseDb {
    return this as unknown as SupabaseDb;
  }
  acquireLease() {
    if (this.leased) return Promise.resolve(null);
    this.leased = true;
    return Promise.resolve({ token: "t", portfolio: structuredClone(this.portfolio) });
  }
  commitCycle(_k: string, _t: string, c: CycleResult) {
    c = structuredClone(c);
    this.leased = false;
    this.commits.push(c);
    this.portfolio = c.portfolio;
    this.positions = this.positions.map((p) => c.updates.find((u) => u.id === p.id) ?? p);
    for (const p of c.inserts) this.positions.push({ ...p, id: this.positions.length + 1 });
    for (const w of c.whales) this.whales.set(w.wallet_address, w);
    for (const l of c.lots) this.lots.set(`${l.wallet_address}|${l.token_mint}`, l);
    return Promise.resolve();
  }
  failCycle(_k: string, _t: string, e: unknown) {
    this.leased = false;
    this.errors.push(String(e));
    return Promise.resolve();
  }
  listOpenPositions() {
    return Promise.resolve(structuredClone(this.positions.filter((p) => p.status === "open")));
  }
  listRecentTrades() {
    return Promise.resolve(this.positions.map(({ symbol, signal_key, closed_at }) => ({ symbol, signal_key, closed_at })));
  }
  getWhaleWallets(_chain: string, a: string[]) {
    return Promise.resolve(new Map([...this.whales].filter(([k]) => a.includes(k)).map(([k, v]) => [k, structuredClone(v)])));
  }
  getWhaleLots(_chain: string, a: string[], m: string[]) {
    return Promise.resolve(
      structuredClone([...this.lots.values()].filter((l) => a.includes(l.wallet_address) && m.includes(l.token_mint))),
    );
  }
  getLotsToMark() {
    return Promise.resolve(structuredClone([...this.lots.values()].filter((l) => l.open_tokens > 0)));
  }
  /** Adds an open trade that cost exactly $75. */
  hold(over: Partial<Position>): void {
    this.portfolio.cash_usd -= 75;
    const at = new Date(T0).toISOString();
    this.positions.push({
      id: this.positions.length + 1, portfolio_id: 1, strategy_key: this.portfolio.strategy_key,
      market: "binance_spot", symbol: "DOGEUSDT", status: "open", quantity: 74.925 / 100, notional_entry_usd: 74.925,
      entry_price: 100, highest_price: 100, trail_pct: 2, trailing_stop_price: 98, take_profit_price: null,
      exit_price: null, entry_fee_usd: 0.075, exit_fee_usd: 0, slippage_bps: 5, net_pnl_usd: null, net_pnl_pct: null,
      entry_reason: "test", exit_reason: null, signal_meta: {}, signal_key: null, opened_at: at, closed_at: null,
      last_checked_at: at, data_missing_since: null, ...over,
    });
  }
  cashGap(): number {
    let expected = this.portfolio.initial_cash_usd;
    for (const p of this.positions) {
      expected += p.status === "closed" ? p.net_pnl_usd! : -(p.notional_entry_usd + p.entry_fee_usd);
    }
    return Math.abs(expected - this.portfolio.cash_usd);
  }
}

export const clock = { now: T0 };
Date.now = () => clock.now;
// Provider pacing is irrelevant against a mocked network.
globalThis.setTimeout = ((fn: () => void) => setImmediate(fn)) as unknown as typeof setTimeout;

export function mockApi(handler: (u: URL) => unknown): void {
  globalThis.fetch = ((input: string | URL | Request) => {
    const body = handler(new URL(String(input)));
    return Promise.resolve(
      typeof body === "number" ? new Response("down", { status: body }) : new Response(JSON.stringify(body)),
    );
  }) as typeof fetch;
}
