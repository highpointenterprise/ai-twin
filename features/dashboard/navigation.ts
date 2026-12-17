export const groups = [
  { name: "Workspace", items: [
    { name: "Overview", icon: "grid", slug: "overview" },
    { name: "Assistants", icon: "wave", slug: "assistants" },
    { name: "Calls", icon: "phone", slug: "calls" },
    { name: "WhatsApp Agent", icon: "phone", slug: "whatsapp" },
    { name: "Meetings", icon: "video", slug: "meetings" },
    { name: "Phone numbers", icon: "hash", slug: "phone-numbers" },
    { name: "Tools", icon: "tool", slug: "tools" },
  ] },
  { name: "Management", items: [
    { name: "Usage & costs", icon: "chart", slug: "usage" },
    { name: "API keys", icon: "key", slug: "api-keys" },
    { name: "Team", icon: "settings", slug: "team" },
    { name: "Activity", icon: "pulse", slug: "activity" },
    { name: "Help", icon: "settings", slug: "help" },
    { name: "Diagnostics", icon: "pulse", slug: "diagnostics" },
    { name: "Account settings", icon: "settings", slug: "settings" },
  ] },
] as const;

export type NavigationItem = (typeof groups)[number]["items"][number];
export type DashboardSection = NavigationItem["name"];
export const navigation = groups.flatMap<NavigationItem>((group) => group.items);
export function sectionFromSlug(slug?: string) {
  return navigation.find((item) => item.slug === slug)?.name ?? "Overview";
}

export function dashboardHref(section: DashboardSection) {
  const slug = navigation.find((item) => item.name === section)?.slug;
  if (slug === "settings") return "/dashboard/settings";
  return slug && slug !== "overview" ? `/dashboard?view=${slug}` : "/dashboard";
}
