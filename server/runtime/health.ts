import type { RequestHandler } from "express";

export interface HealthReport { status: "ok" | "unavailable"; checks: Record<string, boolean>; revision?: string }
export function readiness(checks: Record<string, () => unknown | Promise<unknown>>, cacheMs = 2000) {
  let cached: { until: number; result: Promise<HealthReport> } | undefined;
  return (): Promise<HealthReport> => {
    if (cached && Date.now() < cached.until) return cached.result;
    const result = Promise.all(Object.entries(checks).map(async ([name, check]) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const value = await Promise.race([Promise.resolve().then(check), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Readiness check timed out.")), 1800);
        })]);
        return [name, value !== false] as const;
      } catch { return [name, false] as const; }
      finally { clearTimeout(timer); }
    })).then(entries => ({ status: entries.every(([, ok]) => ok) ? "ok" as const : "unavailable" as const,
      checks: Object.fromEntries(entries), ...(process.env.APP_REVISION ? { revision: process.env.APP_REVISION } : {}) }));
    cached = { until: Date.now() + cacheMs, result };
    return result;
  };
}
export const healthHandler = (check: () => Promise<HealthReport>): RequestHandler => (_req, res) => {
  void check().then(report => res.set("cache-control", "no-store").status(report.status === "ok" ? 200 : 503).json(report),
    () => res.set("cache-control", "no-store").status(503).json({ status: "unavailable" }));
};
