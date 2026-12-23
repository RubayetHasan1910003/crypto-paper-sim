import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { type NewsItem, parseBinance, parseRss } from "./parse.ts";

// Collects headlines and, later, what the price did. The trading bot never reads any of this.
const UA = "Mozilla/5.0 (compatible; crypto-paper-sim-news/1.0)";
const SOURCES: Array<{ name: string; url: string; parse: (body: string) => NewsItem[] }> = [
  { name: "Cointelegraph", url: "https://cointelegraph.com/rss", parse: (b) => parseRss("Cointelegraph", b) },
  { name: "Decrypt", url: "https://decrypt.co/feed", parse: (b) => parseRss("Decrypt", b) },
  {
    name: "Binance",
    url: "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=20",
    parse: (b) => parseBinance(JSON.parse(b)),
  },
];
const PRICE_BASES = ["https://data-api.binance.vision/api/v3", "https://api.binance.com/api/v3"];
const MINUTE_MS = 60_000;

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

function adminKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}") as Record<string, string>;
    const key = keys.default ?? Object.values(keys)[0];
    if (key) return key;
  } catch {
    // Fall back to the legacy key below.
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

async function rpc(name: string, args: unknown): Promise<unknown> {
  const key = adminKey();
  const headers: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/${name}`, {
    method: "POST", headers, body: JSON.stringify(args), signal: AbortSignal.timeout(15000),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`${name}: ${resp.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function getText(url: string): Promise<string> {
  const resp = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000) });
  const text = await resp.text();
  if (!resp.ok || !text) throw new Error(`HTTP ${resp.status}${text ? "" : ", empty answer"}`);
  return text;
}

/** Price at the first full minute after `atMs`; null when the coin does not trade there; throws when Binance is down. */
async function priceAt(base: string, atMs: number): Promise<number | null> {
  const start = Math.ceil(atMs / MINUTE_MS) * MINUTE_MS;
  let last: unknown;
  for (const host of PRICE_BASES) {
    const resp = await fetch(`${host}/klines?symbol=${encodeURIComponent(base)}USDT&interval=1m&startTime=${start}&limit=1`, {
      signal: AbortSignal.timeout(8000),
    }).catch((e) => {
      last = e;
      return null;
    });
    if (!resp) continue;
    if (resp.status === 400) return null;
    if (!resp.ok) {
      last = new Error(`HTTP ${resp.status}`);
      continue;
    }
    const row = ((await resp.json()) as unknown[][])[0];
    // The next candle may be hours away when trading had not started yet.
    return row && Number(row[0]) - start <= 5 * MINUTE_MS && Number(row[1]) > 0 ? Number(row[1]) : null;
  }
  throw last;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return reply(405, { error: "Method Not Allowed" });
  const token = req.headers.get("x-cron-token") ?? "";
  try {
    if (!token || (await rpc("verify_cron_token", { candidate: token })) !== true) return reply(401, { error: "Unauthorized" });

    // One dead source must not hide the others.
    const status = await Promise.all(SOURCES.map(async (s) => {
      try {
        const items = s.parse(await getText(s.url));
        if (!items.length) throw new Error("No headlines found; the format may have changed");
        return { source: s.name, items, error: null };
      } catch (e) {
        return { source: s.name, items: [] as NewsItem[], error: errorText(e) };
      }
    }));
    let mood: unknown = null;
    try {
      const d = (JSON.parse(await getText("https://api.alternative.me/fng/?limit=1")) as { data: Array<Record<string, string>> }).data[0];
      mood = { value: Number(d.value), label: d.value_classification, day: new Date(Number(d.timestamp) * 1000).toISOString().slice(0, 10) };
    } catch (e) {
      console.error(`mood: ${errorText(e)}`);
    }
    const added = await rpc("sim_news_ingest", {
      p_items: status.flatMap((s) => s.items),
      p_sources: status.map(({ source, error }) => ({ source, error })),
      p_mood: mood,
    });

    const due = (await rpc("sim_news_due", {})) as Array<{ news_id: number; symbol: string; moment: string; at: string }>;
    const cache = new Map<string, Promise<number | null>>();
    const price = (base: string, at: string): Promise<number | null> => {
      const key = `${base}|${at}`;
      if (!cache.has(key)) cache.set(key, priceAt(base, Date.parse(at)));
      return cache.get(key)!;
    };
    const marks: unknown[] = [];
    for (let i = 0; i < due.length; i += 6) {
      await Promise.all(due.slice(i, i + 6).map(async (d) => {
        try {
          marks.push({ news_id: d.news_id, symbol: d.symbol, moment: d.moment, price: await price(d.symbol, d.at), btc: await price("BTC", d.at) });
        } catch (e) {
          // Binance is unreachable: leave it due, so the next call tries again.
          console.error(`price ${d.symbol}: ${errorText(e)}`);
        }
      }));
    }
    if (marks.length) await rpc("sim_news_mark", { p_marks: marks });
    return reply(200, { added, marked: marks.length, failed: status.filter((s) => s.error).map((s) => `${s.source}: ${s.error}`) });
  } catch (e) {
    console.error(errorText(e));
    return reply(500, { error: "Failed" });
  }
});
