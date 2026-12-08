export function safeNext(value: unknown): string {
  if (typeof value !== "string" || !/^\/(?!\/)/.test(value) || /[\\\u0000-\u0020\u007f]/.test(value)) return "/dashboard";
  try {
    const url = new URL(value, "https://internal.invalid");
    const path = decodeURIComponent(url.pathname);
    if (url.origin !== "https://internal.invalid" || /^\/\//.test(path) || /[\\\u0000-\u001f]/.test(path) || /^\/(login|signup)(\/|$)/.test(path)) return "/dashboard";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/dashboard";
  }
}
