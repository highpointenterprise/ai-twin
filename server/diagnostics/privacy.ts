import { redactText, safeDetail } from "../observability/diagnostics";
import type { TraceEvent } from "../../lib/types";

export const privateText = (value: string) => redactText(value)
  .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, "[url]")
  .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
  .replace(/\+\d[\d ()-]{6,}\d/g, "[phone]")
  .replace(/\b(?:sk-|twk_|vak_|va_live_)[a-zA-Z0-9_-]{8,}/g, "[credential]");

export function exportDetail(detail: TraceEvent["detail"]) {
  return Object.fromEntries(Object.entries(safeDetail(detail)).map(([key, value]) => [
    key, /argument|result|credential|payload|^headers?$|^(?:from|to|customer|name|memory)$/i.test(key)
      ? "[redacted]" : typeof value === "string" ? privateText(value) : value,
  ]));
}
