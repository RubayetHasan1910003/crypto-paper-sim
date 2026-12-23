import { errorText, fetchJson } from "./http.ts";
import type { CycleResult, MarketType, PortfolioState, Position, RecentTrade, WhaleLot, WhaleProfile } from "./types.ts";

type Row = Record<string, unknown>;
const num = (v: unknown): number => Number(v ?? 0);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v == null ? null : String(v));

export interface Lease {
  token: string;
  portfolio: PortfolioState;
}

export class SupabaseDb {
  private readonly restBase: string;
  private readonly headers: Record<string, string>;

  constructor(url: string, serviceKey: string) {
    this.restBase = `${url.replace(/\/$/, "")}/rest/v1`;
    this.headers = { apikey: serviceKey, "Content-Type": "application/json" };
    if (!serviceKey.startsWith("sb_")) this.headers.Authorization = `Bearer ${serviceKey}`;
  }

  private rpc(name: string, args: Row): Promise<unknown> {
    return fetchJson(`${this.restBase}/rpc/${name}`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(args),
    }, 20000);
  }

  private async select(query: string): Promise<Row[]> {
    return ((await fetchJson(`${this.restBase}/${query}`, { headers: this.headers })) as Row[] | null) ?? [];
  }

  async verifyCronToken(candidate: string): Promise<boolean> {
    return candidate !== "" && (await this.rpc("verify_cron_token", { candidate })) === true;
  }

  async acquireLease(strategyKey: string): Promise<Lease | null> {
    const r = (await this.rpc("sim_acquire_lease", { p_strategy_key: strategyKey })) as Row | null;
    if (!r) return null;
    return {
      token: String(r.lease_token),
      portfolio: {
        id: num(r.id),
        strategy_key: String(r.strategy_key),
        initial_cash_usd: num(r.initial_cash_usd),
        cash_usd: num(r.cash_usd),
        realized_pnl_usd: num(r.realized_pnl_usd),
        total_fees_usd: num(r.total_fees_usd),
        wins_count: num(r.wins_count),
        losses_count: num(r.losses_count),
      },
    };
  }

  async commitCycle(strategyKey: string, leaseToken: string, cycle: CycleResult): Promise<void> {
    await this.rpc("sim_commit_cycle", { p_strategy_key: strategyKey, p_lease_token: leaseToken, p_cycle: cycle });
  }

  async failCycle(strategyKey: string, leaseToken: string, error: unknown): Promise<void> {
    await this.rpc("sim_fail_cycle", {
      p_strategy_key: strategyKey,
      p_lease_token: leaseToken,
      p_message: `ERROR: ${errorText(error)}`,
    });
  }

  async listOpenPositions(strategyKey: string): Promise<Position[]> {
    const rows = await this.select(
      `sim_positions?strategy_key=eq.${encodeURIComponent(strategyKey)}&status=eq.open&select=*&order=opened_at.asc`,
    );
    return rows.map(toPosition);
  }

  async listRecentTrades(strategyKey: string, sinceMs: number): Promise<RecentTrade[]> {
    const rows = await this.select(
      `sim_positions?strategy_key=eq.${encodeURIComponent(strategyKey)}` +
        `&opened_at=gte.${encodeURIComponent(new Date(sinceMs).toISOString())}&select=symbol,signal_key,closed_at`,
    );
    return rows.map((r) => ({
      symbol: String(r.symbol),
      signal_key: strOrNull(r.signal_key),
      closed_at: strOrNull(r.closed_at),
    }));
  }

  async getWhaleWallets(chain: string, addresses: string[]): Promise<Map<string, WhaleProfile>> {
    const rows = await this.selectByWallet("sim_whale_wallets", chain, addresses, "");
    return new Map(rows.map((r) => [String(r.wallet_address), toWhale(r)]));
  }

  async getWhaleLots(chain: string, addresses: string[], mints: string[]): Promise<WhaleLot[]> {
    if (!mints.length) return [];
    return (await this.selectByWallet("sim_whale_lots", chain, addresses, `&token_mint=in.(${mints.join(",")})`)).map(toLot);
  }

  /** Open lots that have waited longest for a price check. */
  async getLotsToMark(chain: string, limit: number): Promise<WhaleLot[]> {
    const rows = await this.select(
      `sim_whale_lots?chain=eq.${chain}&open_tokens=gt.0&select=*&order=last_marked_at.asc.nullsfirst&limit=${limit}`,
    );
    return rows.map(toLot);
  }

  private async selectByWallet(table: string, chain: string, addresses: string[], extra: string): Promise<Row[]> {
    const unique = [...new Set(addresses.filter(Boolean))];
    const out: Row[] = [];
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += 50) chunks.push(unique.slice(i, i + 50));
    for (let i = 0; i < chunks.length; i += 4) {
      const parts = await Promise.all(
        chunks.slice(i, i + 4).map((c) => this.select(`${table}?chain=eq.${chain}&wallet_address=in.(${c.join(",")})${extra}&select=*`)),
      );
      out.push(...parts.flat());
    }
    return out;
  }
}

function toPosition(r: Row): Position {
  return {
    id: num(r.id),
    portfolio_id: num(r.portfolio_id),
    strategy_key: String(r.strategy_key),
    market: String(r.market) as MarketType,
    symbol: String(r.symbol),
    status: r.status === "closed" ? "closed" : "open",
    quantity: num(r.quantity),
    notional_entry_usd: num(r.notional_entry_usd),
    entry_price: num(r.entry_price),
    highest_price: num(r.highest_price),
    trail_pct: num(r.trail_pct),
    trailing_stop_price: num(r.trailing_stop_price),
    take_profit_price: numOrNull(r.take_profit_price),
    exit_price: numOrNull(r.exit_price),
    entry_fee_usd: num(r.entry_fee_usd),
    exit_fee_usd: num(r.exit_fee_usd),
    slippage_bps: num(r.slippage_bps),
    net_pnl_usd: numOrNull(r.net_pnl_usd),
    net_pnl_pct: numOrNull(r.net_pnl_pct),
    entry_reason: String(r.entry_reason),
    exit_reason: strOrNull(r.exit_reason),
    signal_meta: (r.signal_meta as Row) ?? {},
    signal_key: strOrNull(r.signal_key),
    opened_at: String(r.opened_at),
    closed_at: strOrNull(r.closed_at),
    last_checked_at: String(r.last_checked_at),
    data_missing_since: strOrNull(r.data_missing_since),
  };
}

function toWhale(r: Row): WhaleProfile {
  return {
    wallet_address: String(r.wallet_address),
    observed_swaps_count: num(r.observed_swaps_count),
    completed_roundtrips: num(r.completed_roundtrips),
    winning_roundtrips: num(r.winning_roundtrips),
    estimated_pnl_usd: num(r.estimated_pnl_usd),
    total_buy_volume_usd: num(r.total_buy_volume_usd),
    avg_hold_seconds: num(r.avg_hold_seconds),
    is_flagged_mev_or_wash: Boolean(r.is_flagged_mev_or_wash),
    trust_score: num(r.trust_score),
    last_token_symbol: strOrNull(r.last_token_symbol),
    last_seen_at: strOrNull(r.last_seen_at),
  };
}

function toLot(r: Row): WhaleLot {
  return {
    wallet_address: String(r.wallet_address),
    token_mint: String(r.token_mint),
    open_tokens: num(r.open_tokens),
    open_cost_usd: num(r.open_cost_usd),
    bought_tokens: num(r.bought_tokens),
    realized_pnl_usd: num(r.realized_pnl_usd),
    opened_at: strOrNull(r.opened_at),
    last_swap_at: String(r.last_swap_at),
    last_marked_at: strOrNull(r.last_marked_at),
    last_buy_at: strOrNull(r.last_buy_at),
    price_missing_since: strOrNull(r.price_missing_since),
  };
}
