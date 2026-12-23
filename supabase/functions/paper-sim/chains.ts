/** Everything that differs between the blockchains the whale-copy strategy runs on. */
export interface Chain {
  id: "solana" | "bsc" | "base" | "eth";
  strategyKey: string;
  label: string;
  market: "solana_dex" | "bsc_dex" | "base_dex" | "eth_dex";
  /** Network name in GeckoTerminal and in DexScreener. */
  gecko: string;
  dexscreener: string;
  /** GoPlus network number for the scam check; null where the check is not used. */
  goplus: string | null;
  /** Coins that others are priced in, plus stablecoins and wrapped majors. Never bought. */
  quoteTokens: ReadonlySet<string>;
  /** Assumed network fee per swap, set well above the level seen on 2026-12-23 because gas can jump. */
  gasUsd: number;
}

const NATIVE = "0x0000000000000000000000000000000000000000";

export const SOLANA: Chain = {
  id: "solana",
  strategyKey: "solana_whale_copy",
  label: "Solana",
  market: "solana_dex",
  gecko: "solana",
  dexscreener: "solana",
  goplus: null,
  quoteTokens: new Set([
    "So11111111111111111111111111111111111111112",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
    "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
    "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1",
  ]),
  gasUsd: 0,
};

export const BNB_CHAIN: Chain = {
  id: "bsc",
  strategyKey: "bnb_whale_copy",
  label: "BNB Chain",
  market: "bsc_dex",
  gecko: "bsc",
  dexscreener: "bsc",
  goplus: "56",
  quoteTokens: new Set([
    NATIVE,
    "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", // WBNB
    "0x55d398326f99059ff775485246999027b3197955", // USDT
    "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", // USDC
    "0xe9e7cea3dedca5984780bafc599bd69add087d56", // BUSD
    "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", // USD1
    "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409", // FDUSD
    "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c", // BTCB
    "0x2170ed0880ac9a755fd29b2688956bd959f933f8", // ETH
  ]),
  gasUsd: 0.05,
};

export const BASE: Chain = {
  id: "base",
  strategyKey: "base_whale_copy",
  label: "Base",
  market: "base_dex",
  gecko: "base",
  dexscreener: "base",
  goplus: "8453",
  quoteTokens: new Set([
    NATIVE,
    "0x4200000000000000000000000000000000000006", // WETH
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC
    "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca", // USDbC
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", // cbBTC
    "0x50c5725949a6f0c72e6c4a641f24049a917db0cb", // DAI
    "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22", // cbETH
  ]),
  gasUsd: 0.05,
};

export const ETHEREUM: Chain = {
  id: "eth",
  strategyKey: "eth_whale_copy",
  label: "Ethereum",
  market: "eth_dex",
  gecko: "eth",
  dexscreener: "ethereum",
  goplus: "1",
  quoteTokens: new Set([
    NATIVE,
    "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", // WETH
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
    "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
    "0x6b175474e89094c44da98b954eedeac495271d0f", // DAI
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // WBTC
    "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0", // wstETH
    "0xae7ab96520de3a18e5e111b5eaab095312d7fe84", // stETH
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", // cbBTC
  ]),
  gasUsd: 0.3,
};

/** Ethereum-style addresses come in mixed case from some providers; Solana's are case-sensitive. */
export const normAddress = (chain: Chain, address: string): string =>
  chain.id === "solana" ? address : address.toLowerCase();

/** Stablecoins, gold, wrapped majors and tokenized stocks (NVDAc, ANTc) that the address list does not know. */
export const isNotACoin = (symbol: string): boolean =>
  /USD|DAI$|BTC$|ETH$|EUR|XAU|PAXG/i.test(symbol) || /^[A-Z]{1,5}(c|x|on)$/.test(symbol);

/**
 * Pool fee per side on the Ethereum-style chains. GeckoTerminal puts it in the pool name when it knows
 * it. Otherwise 0.30% for the classic v2 pools and a deliberately dear 1% for everything else.
 */
export function evmPoolFee(poolName: string, dexId: string): number {
  const named = /(\d+(?:\.\d+)?)%\s*$/.exec(poolName);
  if (named) return Number(named[1]) / 100;
  return /(_|-)v2(-|$)/.test(dexId) ? 0.003 : 0.01;
}
