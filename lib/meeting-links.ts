export type MeetingPlatform = "google_meet" | "zoom" | "microsoft_teams";

export function meetingLink(value: string): { url: string; platform: MeetingPlatform } {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || value.length > 4096)
    throw new Error("Use a valid HTTPS meeting invitation link.");
  let platform: MeetingPlatform;
  const query = new URLSearchParams();
  if (url.hostname === "meet.google.com" && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(url.pathname)) {
    platform = "google_meet";
  } else if ((url.hostname === "zoom.us" || /^[a-z0-9-]+\.zoom\.us$/.test(url.hostname)) && /^\/j\/\d{9,11}\/?$/.test(url.pathname)) {
    platform = "zoom";
    if (url.searchParams.has("pwd")) query.set("pwd", url.searchParams.get("pwd")!);
  } else if (["teams.microsoft.com", "teams.live.com"].includes(url.hostname) &&
    (/^\/l\/meetup-join\/[^/]+\/\d+\/?$/.test(url.pathname) || /^\/meet\/\d+\/?$/.test(url.pathname))) {
    platform = "microsoft_teams";
    for (const key of ["context", "p"])
      if (url.searchParams.has(key)) query.set(key, url.searchParams.get(key)!);
  } else throw new Error("Use a Google Meet, Zoom, or Microsoft Teams meeting invitation link.");
  const suffix = query.toString();
  return { platform, url: `${url.origin}${url.pathname.replace(/\/$/, "")}${suffix ? `?${suffix}` : ""}` };
}
