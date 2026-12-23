import { CRYPTO_BASES, STOCK_SYMBOLS } from "../paper-sim/universe.ts";

export type Kind = "listing" | "delisting" | "security" | "legal" | "other";
export interface NewsItem {
  source: string;
  url: string;
  title: string;
  published_at: string;
  kind: Kind;
  /** Base symbols as traded against USDT on Binance, such as BTC or NVDAB. */
  coins: string[];
}

const MAX_COINS = 5;
const STOCKS = new Set(STOCK_SYMBOLS.map((s) => s.slice(0, -4)));
/** Tickers that are more often an ordinary word or acronym in a headline. */
const NOT_TICKERS = new Set(["NFT", "ONE", "GAS", "ACT", "NOT", "THE", "HOME", "BANK", "SIGN", "PEOPLE", "TRUMP", "DAO", "FORM", "OPEN", "GENIUS"]);

/** Longer names first, so "Bitcoin Cash" is not read as Bitcoin. Case-sensitive on purpose. */
const NAMES: ReadonlyArray<readonly [string, string]> = [
  ["Bitcoin Cash", "BCH"], ["Bitcoin", "BTC"], ["Ethereum", "ETH"], ["Ether", "ETH"], ["Solana", "SOL"], ["Ripple", "XRP"],
  ["Dogecoin", "DOGE"], ["Cardano", "ADA"], ["Zcash", "ZEC"], ["Litecoin", "LTC"], ["Chainlink", "LINK"], ["Avalanche", "AVAX"],
  ["Tron", "TRX"], ["Polkadot", "DOT"], ["Shiba Inu", "SHIB"], ["Uniswap", "UNI"], ["Aave", "AAVE"], ["Arbitrum", "ARB"],
  ["Hyperliquid", "HYPE"], ["Ondo", "ONDO"], ["World Liberty", "WLFI"], ["Bittensor", "TAO"], ["Aptos", "APT"], ["Sui", "SUI"],
  ["Stellar", "XLM"], ["Hedera", "HBAR"], ["Filecoin", "FIL"], ["Worldcoin", "WLD"], ["Ethena", "ENA"], ["Pepe", "PEPE"],
  ["Bonk", "BONK"], ["Internet Computer", "ICP"], ["Algorand", "ALGO"], ["Injective", "INJ"], ["Pump.fun", "PUMP"],
  ["Zilliqa", "ZIL"], ["BNB Chain", "BNB"], ["Nvidia", "NVDAB"], ["Anthropic", "ANTB"], ["SpaceX", "SPCXB"], ["Google", "GOOGLB"],
  ["Tesla", "TSLAB"], ["Apple", "AAPLB"], ["Amazon", "AMZNB"], ["Microsoft", "MSFTB"], ["Coinbase", "COINB"],
  ["MicroStrategy", "MSTRB"], ["Robinhood", "HOODB"], ["Palantir", "PLTRB"], ["Netflix", "NFLXB"], ["Alibaba", "BABAB"], ["Intel", "INTCB"],
];

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NAME_PATTERN = new RegExp(`(?<![\\p{L}\\d])(${NAMES.map(([n]) => escape(n)).join("|")})(?![\\p{L}\\d])`, "gu");
const SYMBOL_OF = new Map(NAMES);

export function findCoins(title: string, official: boolean): string[] {
  const out: string[] = [];
  for (const m of title.matchAll(NAME_PATTERN)) out.push(SYMBOL_OF.get(m[1])!);
  for (const [word] of title.matchAll(/(?<![\p{L}\d])[A-Z0-9]{2,12}(?![\p{L}\d])/gu)) {
    const base = word.length > 6 && word.endsWith("USDT") ? word.slice(0, -4) : word;
    const known = CRYPTO_BASES.has(base) || STOCKS.has(base);
    // An exchange notice names its tickers; elsewhere short or everyday words are more likely noise.
    if (known && (official ? !/^\d+$/.test(base) : base.length >= 3 && !NOT_TICKERS.has(base))) out.push(base);
  }
  // Coins that are leaving may already be off the fixed list, so trust the notice: "Will Delist A, B on ...".
  const leaving = official ? /^Binance Will Delist (.+?)(?: on |$)/.exec(title)?.[1] : undefined;
  for (const [t] of (leaving ?? "").matchAll(/(?<![\p{L}\d])[A-Z0-9]{2,12}(?![\p{L}\d])/gu)) if (!/^\d+$/.test(t)) out.push(t);
  // A brand-new coin is not on the fixed list yet, but its notice gives the ticker in brackets.
  if (official) for (const [, t] of title.matchAll(/\(([A-Z0-9]{2,12})\)/g)) if (!/^\d+$/.test(t)) out.push(t);
  return [...new Set(out)].slice(0, MAX_COINS);
}

/** Only the first two are certain, because the exchange itself says them. The rest is keyword matching. */
export function classify(title: string, official: boolean): Kind {
  if (official) {
    // Futures, margin and Alpha notices leave the coin itself on the exchange.
    if (/^Binance Will Delist /.test(title)) return "delisting";
    if (/^Binance Will List /.test(title)) return "listing";
    return "other";
  }
  if (/\b(hack(s|ed|ers?|ing)?|exploit(s|ed)?|drain(s|ed)?|stolen|theft|heist|breach(es|ed)?|phishing)\b/i.test(title)) return "security";
  if (/\b(SEC|CFTC|DOJ)\b/.test(title) || /\b(lawsuit|sue[sd]?|court|judge|indict(s|ed|ment)?|charged|prosecutors?|bans?|banned|ruling)\b/i.test(title)) return "legal";
  return "other";
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string): string =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x?[\da-f]+|\w+);/gi, (all, e: string) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
      const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/\s+/g, " ").trim();

function toItem(source: string, title: string, link: string, publishedMs: number, official: boolean): NewsItem | null {
  if (!title || Number.isNaN(publishedMs)) return null;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  return {
    source,
    // Without tracking parameters, so the same story is stored once.
    url: `${url.origin}${url.pathname}`,
    title: title.slice(0, 300),
    published_at: new Date(publishedMs).toISOString(),
    kind: classify(title, official),
    coins: findCoins(title, official),
  };
}

export function parseRss(source: string, xml: string): NewsItem[] {
  return xml.split(/<item[\s>]/).slice(1).flatMap((chunk) => {
    const field = (name: string): string => decode(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(chunk)?.[1] ?? "");
    return toItem(source, field("title"), field("link"), Date.parse(field("pubDate")), false) ?? [];
  });
}

/** New listings, delistings and maintenance. The other sections are promotions. */
const BINANCE_SECTIONS = new Set([48, 161, 157]);

export function parseBinance(payload: unknown): NewsItem[] {
  type Article = { title?: unknown; code?: unknown; releaseDate?: unknown };
  const catalogs = (payload as { data?: { catalogs?: Array<{ catalogId?: number; articles?: Article[] }> } })?.data?.catalogs;
  if (!Array.isArray(catalogs)) throw new Error("Unexpected answer from Binance announcements");
  return catalogs.filter((c) => BINANCE_SECTIONS.has(Number(c.catalogId))).flatMap((c) =>
    (c.articles ?? []).flatMap((a) =>
      toItem("Binance", String(a.title ?? "").trim(), `https://www.binance.com/en/support/announcement/detail/${a.code}`, Number(a.releaseDate), true) ?? []
    )
  );
}
