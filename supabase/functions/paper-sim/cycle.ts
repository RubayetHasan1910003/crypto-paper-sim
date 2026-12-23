import type { Lease, SupabaseDb } from "./db.ts";
import { errorText } from "./http.ts";
import type { CycleResult } from "./types.ts";

/**
 * Lease, decide in memory, then commit everything in one database transaction. A failure at any
 * point leaves the books untouched and is written to sim_runs as an error.
 */
export async function runCycle(
  db: SupabaseDb,
  strategyKey: string,
  decide: (lease: Lease) => Promise<CycleResult>,
): Promise<string> {
  const lease = await db.acquireLease(strategyKey);
  if (!lease) return "Skipped: another run is in progress";
  try {
    const result = await decide(lease);
    await db.commitCycle(strategyKey, lease.token, result);
    return result.run.summary;
  } catch (err) {
    try {
      await db.failCycle(strategyKey, lease.token, err);
    } catch (logErr) {
      console.error(`Could not record failure for ${strategyKey}: ${errorText(logErr)}`);
    }
    throw err;
  }
}
