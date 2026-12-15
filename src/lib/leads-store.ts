import "server-only";

/**
 * Persists submissions to Supabase over its REST API (no SDK needed). Server-side env vars:
 *   SUPABASE_URL                      -> project URL
 *   SUPABASE_PUBLISHABLE_KEY          -> insert-only access via RLS (default setup)
 *   SUPABASE_SERVICE_ROLE_KEY         -> optional; used instead when set
 */
type Row = Record<string, unknown>;

const tables = {
  leads: "ceynx_leads",
  newsletter: "ceynx_newsletter_subscribers",
} as const;

function storageKey() {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || "";
}

export function storageConfigured() {
  return Boolean(process.env.SUPABASE_URL && storageKey());
}

/** Inserts one row. Returns "duplicate" when a unique constraint already holds the value. */
export async function insertRow(table: keyof typeof tables, row: Row): Promise<"ok" | "duplicate"> {
  const url = process.env.SUPABASE_URL;
  const key = storageKey();
  if (!url || !key) {
    if (process.env.NODE_ENV !== "production") {
      console.info(`[dev] ${table} submission (storage not configured):`, row);
      return "ok";
    }
    throw new Error("Lead storage is not configured");
  }
  const headers: Record<string, string> = {
    apikey: key,
    "Content-Type": "application/json",
    Prefer: "return=minimal",
  };
  // Legacy JWT keys also go in Authorization; new sb_publishable_/sb_secret_ keys must not.
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  const endpoint = `${url.replace(/\/$/, "")}/rest/v1/${tables[table]}`;
  const body = JSON.stringify(row);
  // Supabase's gateway occasionally answers 5xx (e.g. 520/522/526) or drops the connection
  // for a moment; retry those so a visitor's message isn't lost. 4xx errors are not retried.
  const attempts = 3;
  let lastError = "";
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 409) return "duplicate";
      if (res.ok) return "ok";
      lastError = `${res.status} ${(await res.text()).slice(0, 500)}`;
      if (res.status < 500) break;
    } catch (err) {
      lastError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    console.warn(`Supabase insert into ${tables[table]} failed (attempt ${i}/${attempts}): ${lastError}`);
    if (i < attempts) await new Promise((r) => setTimeout(r, 400 * i));
  }
  throw new Error(`Supabase insert into ${tables[table]} failed: ${lastError}`);
}

/** Best-effort, per-instance rate limit. Use a shared store (e.g. Redis) for strict limits. */
const hits = new Map<string, number[]>();
export function rateLimited(key: string, limit = 5, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > limit;
}
