export function backendUrl(path: string): string {
  const origin = process.env.BACKEND_API_URL;
  if (!origin) throw new Error("BACKEND_API_URL is required.");
  const url = new URL(origin);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      !["http:", "https:"].includes(url.protocol) ||
      (process.env.NODE_ENV === "production" && url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new Error("BACKEND_API_URL must be an HTTPS origin in production.");
  }
  return `${url.origin}${path}`;
}
