import { HttpError } from "../core/errors";
import { z } from "zod";
export const callCostFiltersSchema = z.object({
 assistantId: z.string().trim().min(1).max(128).optional(),
 voiceMode: z.enum(["classic", "live"]).optional(),
 status: z.enum(["initiating", "ringing", "connected", "in-progress", "completed", "failed"]).optional(),
 costStatus: z.enum(["pending", "incomplete", "estimated", "final"]).optional(),
 from: z.string().datetime().optional(), to: z.string().datetime().optional(),
});
export function callCostFilter(q: z.infer<typeof callCostFiltersSchema>): Record<string, unknown> {
 if (q.from && q.to && q.from >= q.to) throw new HttpError(400, "Choose an increasing date range.");
 const clauses: Record<string, unknown>[] = [];
 if (q.assistantId) clauses.push({ assistantId: q.assistantId });
 if (q.status) clauses.push({ status: q.status });
 if (q.voiceMode === "live") clauses.push({ voiceMode: "live" });
 if (q.voiceMode === "classic") clauses.push({ voiceMode: { $ne: "live" } });
 if (q.costStatus === "pending") clauses.push({ cost: null });
 else if (q.costStatus) clauses.push({ "cost.status": q.costStatus });
 if (q.from || q.to) clauses.push({ createdAt: { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lt: q.to } : {}) } });
 return clauses.length ? { $and: clauses } : {};
}
