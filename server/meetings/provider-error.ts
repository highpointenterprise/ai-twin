import { redactText } from "../observability/diagnostics";

export async function meetingProviderError(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < 8192) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, 8192 - length));
      length += value.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const text = Buffer.concat(chunks).toString("utf8");
  const clean = (value: unknown, depth = 0): unknown => {
    if (depth > 5) return "[truncated]";
    if (typeof value === "string") return redactText(value).replace(/https?:\/\/[^\s"<>]+/gi, "[URL redacted]").slice(0, 500);
    if (Array.isArray(value)) return value.slice(0, 10).map(item => clean(item, depth + 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 20).map(([key, item]) => [key, /key|token|secret|password|authorization|cookie|url|metadata/i.test(key) ? "[redacted]" : clean(item, depth + 1)]));
    return value;
  };
  try { return JSON.stringify(clean(JSON.parse(text))).slice(0, 1500); }
  catch { return "Provider returned a non-JSON error. Check provider dashboard for details."; }
}
