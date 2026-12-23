import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Read-only feed for docs/index.html. The view key is checked inside sim_dashboard_data.
const CORS = {
  "Access-Control-Allow-Origin": "https://rubayethasan1910003.github.io",
  "Access-Control-Allow-Headers": "x-dashboard-key",
  "Access-Control-Allow-Methods": "GET",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin",
};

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

const reply = (status: number, body: string): Response =>
  new Response(body, { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "GET") return reply(405, '{"error":"Method Not Allowed"}');

  const candidate = req.headers.get("x-dashboard-key") ?? "";
  if (!/^[0-9a-f]{64}$/.test(candidate)) return reply(401, '{"error":"Unauthorized"}');

  const key = adminKey();
  const headers: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  try {
    const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/sim_dashboard_data`, {
      method: "POST",
      headers,
      body: JSON.stringify({ candidate_key: candidate }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await resp.text();
    if (!resp.ok) {
      console.error(`sim_dashboard_data: ${resp.status} ${body.slice(0, 300)}`);
      return reply(502, '{"error":"Database unavailable"}');
    }
    return body === "null" || body === "" ? reply(401, '{"error":"Unauthorized"}') : reply(200, body);
  } catch (e) {
    console.error(String(e));
    return reply(502, '{"error":"Database unavailable"}');
  }
});
