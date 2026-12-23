import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { runBinanceMomentum } from "./binance.ts";
import { SupabaseDb } from "./db.ts";
import { errorText } from "./http.ts";
import { runSolanaWhaleCopy } from "./solana.ts";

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

  const results: Record<string, string> = {};
  let ok = true;
  for (const [key, run] of [
    ["binance_momentum_15m", runBinanceMomentum],
    ["solana_whale_copy", runSolanaWhaleCopy],
  ] as const) {
    try {
      results[key] = await run(db);
    } catch (err) {
      ok = false;
      results[key] = `ERROR: ${errorText(err)}`;
      console.error(`${key}: ${errorText(err)}`);
    }
  }
  return reply(ok ? 200 : 500, { ok, results });
});
