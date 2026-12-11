import type { CallRecord } from "./types";
export interface CallCostTotals { calls: number; knownSubtotalUsd: number; pendingCalls: number; incompleteCalls: number }
export function costCsvCell(value: string | number): string {
 const raw = String(value);
 const safe = typeof value === "string" && /^[\s]*[=+@-]/.test(raw) ? "'" + raw : raw;
 return '"' + safe.replaceAll('"', '""') + '"';
}
export const callCostCsvHeader = "Call ID,Requested voice mode,Direction,From,To,Status,Cost status,Known subtotal USD,Provider charges USD,Measured usage USD,Estimated USD,Pricing version\r\n";
export function callCostCsvRow(call: CallRecord): string {
 return [call.sid, call.voiceMode ?? "classic", call.direction, call.from, call.to, call.status, call.cost?.status ?? "pending", call.cost?.totalUsd ?? "", call.cost?.reportedUsd ?? "", call.cost?.calculatedUsd ?? "", call.cost?.estimatedUsd ?? "", call.cost?.pricingVersion ?? ""].map(costCsvCell).join(",") + "\r\n";
}
