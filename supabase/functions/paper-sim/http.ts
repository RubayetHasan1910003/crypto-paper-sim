export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));

export async function fetchJson(url: string, init?: RequestInit, timeoutMs = 10000): Promise<unknown> {
  const resp = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: "application/json",
      "User-Agent": "crypto-paper-sim-edge/0.3.0",
      ...(init?.headers ?? {}),
    },
  });
  const text = await resp.text();
  if (!resp.ok) throw new HttpError(resp.status, `HTTP ${resp.status} for ${url.slice(0, 160)}: ${text.slice(0, 300)}`);
  return text.trim() ? JSON.parse(text) : null;
}

/** One retry for throttling and server errors. Only for idempotent GETs. */
export async function fetchJsonRetry(url: string, retryDelayMs = 2500): Promise<unknown> {
  try {
    return await fetchJson(url);
  } catch (e) {
    if (e instanceof HttpError && e.status !== 429 && e.status < 500) throw e;
    await sleep(retryDelayMs);
    return await fetchJson(url);
  }
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
