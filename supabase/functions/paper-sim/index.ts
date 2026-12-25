import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  runBinanceMomentum,
  runCostsFirst,
  runNoJump,
  runPullback,
  runRandom,
  runStocksMomentum,
  runSwing,
  runTakeProfit,
  runTrend,
  runWideStop,
} from "./binance.ts";
import { SupabaseDb } from "./db.ts";
import { runBaseWhaleCopy, runBnbWhaleCopy, runEthWhaleCopy, runSolanaWhaleCopy } from "./dex.ts";
import { runHold } from "./hold.ts";
import { errorText } from "./http.ts";
import { runMaxProfit } from "./rotation.ts";

const STRATEGIES: Record<string, (db: SupabaseDb) => Promise<string>> = {
  binance_momentum_15m: runBinanceMomentum,
  bstocks_momentum_15m: runStocksMomentum,
  pullback_15m: runPullback,
  trend_daily: runTrend,
  random_15m: runRandom,
  nojump_15m: runNoJump,
  costsfirst_15m: runCostsFirst,
  takeprofit_15m: runTakeProfit,
  widestop_15m: runWideStop,
  maxprofit_weekly: runMaxProfit,
  hold_btc: runHold,
  swing_4h: runSwing,
  solana_whale_copy: runSolanaWhaleCopy,
  bnb_whale_copy: runBnbWhaleCopy,
  base_whale_copy: runBaseWhaleCopy,
  eth_whale_copy: runEthWhaleCopy,
};
/** What a call without a list runs, as the first version of the schedule did. */
const DEFAULT_RUN = ["binance_momentum_15m", "solana_whale_copy"];

function resolveSupabaseAdminKey(): string {
  const rawSecretMap = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (rawSecretMap) {
    try {
      const parsed = JSON.parse(rawSecretMap) as Record<string, string>;
      const firstKey = parsed.default ?? Object.values(parsed)[0];
      if (firstKey) return firstKey;
    } catch {
      // Fall back to legacy SUPABASE_SERVICE_ROLE_KEY if JSON parsing fails
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return reply(405, { error: "Method Not Allowed" });

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = resolveSupabaseAdminKey();
  if (!supabaseUrl || !serviceKey) return reply(500, { error: "Server misconfigured" });

  const db = new SupabaseDb(supabaseUrl, serviceKey);
  if (!(await db.verifyCronToken(req.headers.get("x-cron-token") ?? ""))) return reply(401, { error: "Unauthorized" });

  const body = (await req.json().catch(() => null)) as { strategies?: unknown } | null;
  const wanted = Array.isArray(body?.strategies) ? body.strategies.map(String) : DEFAULT_RUN;
  const unknown = wanted.filter((key) => !Object.hasOwn(STRATEGIES, key));
  if (unknown.length) return reply(400, { error: `Unknown strategies: ${unknown.join(", ").slice(0, 200)}` });

  const results: Record<string, string> = {};
  let ok = true;
  for (const key of wanted) {
    try {
      results[key] = await STRATEGIES[key](db);
    } catch (err) {
      ok = false;
      results[key] = `ERROR: ${errorText(err)}`;
      console.error(`${key}: ${errorText(err)}`);
    }
  }
  return reply(ok ? 200 : 500, { ok, results });
});
