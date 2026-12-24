export type MarketType = "binance_spot" | "solana_dex" | "bsc_dex" | "base_dex" | "eth_dex";
export type PositionStatus = "open" | "closed";

export interface Candle {
  openTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTimeMs: number;
  quoteVolume: number;
}

export interface BookQuote {
  symbol: string;
  bidPrice: number;
  askPrice: number;
  spreadBps: number;
}

export interface PortfolioState {
  id: number;
  strategy_key: string;
  initial_cash_usd: number;
  cash_usd: number;
  realized_pnl_usd: number;
  total_fees_usd: number;
  wins_count: number;
  losses_count: number;
}

export interface Position {
  id?: number;
  portfolio_id: number;
  strategy_key: string;
  market: MarketType;
  symbol: string;
  status: PositionStatus;
  quantity: number;
  notional_entry_usd: number;
  entry_price: number;
  highest_price: number;
  trail_pct: number;
  trailing_stop_price: number;
  take_profit_price: number | null;
  exit_price: number | null;
  entry_fee_usd: number;
  exit_fee_usd: number;
  slippage_bps: number;
  net_pnl_usd: number | null;
  net_pnl_pct: number | null;
  entry_reason: string;
  exit_reason: string | null;
  signal_meta: Record<string, unknown>;
  signal_key: string | null;
  opened_at: string;
  closed_at: string | null;
  /** Prices up to this instant have already been applied to the stop. */
  last_checked_at: string;
  data_missing_since: string | null;
}

export interface EntrySignal {
  symbol: string;
  market: MarketType;
  /** Identifies the market event behind the signal; one event may be traded once. */
  signalKey: string;
  trailPct: number;
  takeProfitPct: number | null;
  feeRate?: number;
  reason: string;
  score: number;
  meta: Record<string, unknown>;
}

export interface EngineConfig {
  feeRate: number;
  slippageBps: number;
  maxPositionPct: number;
  maxOpenPositions: number;
  minNotionalUsd: number;
  maxHoldHours: number;
  /** After this rise in %, or one as large as the trail, keep the stop where a sale covers all costs. */
  lockCosts?: number | "trail";
}

export interface DexSwap {
  txHash: string;
  blockNumber: number;
  timestampMs: number;
  walletAddress: string;
  side: "buy" | "sell";
  tokenMint: string;
  tokenAmount: number;
  tokenPriceUsd: number;
  volumeUsd: number;
  poolAddress: string;
}

export interface TokenSnapshot {
  tokenMint: string;
  baseSymbol: string;
  tokenName: string;
  poolAddress: string;
  dexId: string;
  priceUsd: number;
  /** Null when the provider did not report it, which is not the same as an empty pool. */
  liquidityUsd: number | null;
  buysH1: number;
  sellsH1: number;
  priceChangeH1Pct: number;
  ageMinutes: number;
  /** Null where the snapshot cannot tell; the caller then works it out from the pool. */
  feeRate: number | null;
  positionSymbol: string;
}

export interface WhaleProfile {
  wallet_address: string;
  observed_swaps_count: number;
  completed_roundtrips: number;
  winning_roundtrips: number;
  estimated_pnl_usd: number;
  total_buy_volume_usd: number;
  avg_hold_seconds: number;
  is_flagged_mev_or_wash: boolean;
  trust_score: number;
  last_token_symbol: string | null;
  last_seen_at: string | null;
}

export interface WhaleLot {
  wallet_address: string;
  token_mint: string;
  open_tokens: number;
  open_cost_usd: number;
  /** Largest holding since the lot opened (the column name predates this meaning). */
  bought_tokens: number;
  realized_pnl_usd: number;
  opened_at: string | null;
  last_swap_at: string;
  last_marked_at: string | null;
  last_buy_at: string | null;
  price_missing_since: string | null;
}

export interface RecentTrade {
  symbol: string;
  signal_key: string | null;
  closed_at: string | null;
}

export interface CycleResult {
  portfolio: PortfolioState;
  /** Blockchain the whales and lots belong to. */
  chain?: string;
  updates: Position[];
  inserts: Position[];
  whales: WhaleProfile[];
  lots: WhaleLot[];
  btc_price_usd: number | null;
  run: {
    scanned_count: number;
    opened_count: number;
    closed_count: number;
    equity_usd: number;
    summary: string;
  };
}
