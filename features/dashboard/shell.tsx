"use client";
import "@/features/organizations/organizations.css";
import { OrganizationMenu } from "@/features/organizations/menu";
import type { AuthUser } from "@/lib/auth";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Dialog } from "@/components/ui/dialog";
import { WorkspaceIcon } from "@/components/ui/workspace-icon";
import { LogoutButton } from "@/app/components/logout-button";
import { CopyValue } from "@/app/components/copy-value";
import { dashboardHref, groups, navigation, sectionFromSlug, type DashboardSection } from "./navigation";

type Theme = "system" | "light" | "dark";

const ShellContext = createContext<{
  user: AuthUser;
  section: DashboardSection;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  navigate: (section: DashboardSection) => boolean;
  guard: React.MutableRefObject<() => boolean>;
  updateAccount: (user: { name: string; email: string }) => void;
} | null>(null);

export function useDashboardShell() {
  const context = useContext(ShellContext);
  if (!context) throw new Error("Dashboard shell is missing");
  return context;
}

export function ThemePicker() {
  const { theme, setTheme } = useDashboardShell();
  return <label>Appearance
    <select value={theme} onChange={(event) => setTheme(event.target.value as Theme)}>
      <option value="system">System</option>
      <option value="light">Light</option>
      <option value="dark">Dark</option>
    </select>
  </label>;
}

export function DashboardShell({ user, children }: { user: AuthUser; children: React.ReactNode }) {
  useLayoutEffect(() => { document.documentElement.dataset.organizationId = user.organization?.id || user.id; return () => { delete document.documentElement.dataset.organizationId; }; }, [user.organization?.id, user.id]);
  const pathname = usePathname();
  const router = useRouter();
  const params = useSearchParams();
  const section = sectionFromSlug(pathname === "/dashboard/settings" ? "settings" : params.get("view") ?? undefined);
  const [account, updateAccount] = useState(user);
  const guard = useRef<() => boolean>(() => true);
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const [query, setQuery] = useState("");
  const [theme, setThemeState] = useState<Theme>("system");
  const setTheme = (value: Theme) => { localStorage.setItem("zynapt-theme", value); setThemeState(value); };
  useEffect(() => { const saved = localStorage.getItem("zynapt-theme"); if (saved === "light" || saved === "dark" || saved === "system") setThemeState(saved); }, []);
  const profile = useRef<HTMLDetailsElement>(null);

  const navigate = useCallback((target: DashboardSection) => {
    if (target !== section && !guard.current()) return false;
    if (target !== section) router.push(dashboardHref(target));
    setDrawer(false);
    setPalette(false);
    if (profile.current) profile.current.open = false;
    return true;
  }, [section, router]);

  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    return () => { delete document.documentElement.dataset.theme; };
  }, [theme]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setQuery("");
        setPalette(true);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  function links() {
    return <nav aria-label="Workspace">{groups.map((group) => <div className="shell-nav-group" key={group.name}>
      <p>{group.name}</p>
      {group.items.filter(item => item.name === "Activity" || item.name === "Diagnostics" ? user.organization?.role === "admin" : item.name === "Team" ? user.organization?.role === "admin" || user.organization?.permissions.invite : true).map((item) => (
        <Link
          className="quiet shell-nav-link"
          key={item.name}
          href={dashboardHref(item.name)}
          prefetch={false}
          title={item.name}
          aria-label={item.name}
          aria-current={item.name === section ? "page" : undefined}
          onNavigate={(event) => {
            if (item.name === section) {
              event.preventDefault();
              setDrawer(false);
            } else if (!guard.current()) {
              event.preventDefault();
            } else {
              setDrawer(false);
            }
          }}
        >
          <WorkspaceIcon name={item.icon} /><span>{item.name}</span>
        </Link>
      ))}
    </div>)}</nav>;
  }

  const results = navigation.filter((item) => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <ShellContext.Provider value={{ user, section, navigate, guard, theme, setTheme, updateAccount: (details) => updateAccount({ ...user, ...details }) }}>
    <div className="app-shell" data-collapsed={collapsed}>
      <a className="skip-link" href="#workspace-content">Skip to content</a>
      <aside className="shell-sidebar">
        <button className="quiet product-mark" aria-label="AI Twin overview" onClick={() => navigate("Overview")}><span aria-hidden="true">✦</span><strong>AI Twin</strong></button>
        <OrganizationMenu user={{ ...user, ...account }} appearance={<ThemePicker />} canLeave={() => guard.current()} />
        {links()}
      </aside>
      <div className="shell-body">
        <header className="shell-toolbar">
          <button type="button" className="quiet shell-collapse" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><WorkspaceIcon name="sidebar" /></button>
          <button type="button" className="quiet shell-mobile" aria-label="Open navigation" aria-expanded={drawer} onClick={() => setDrawer(true)}><WorkspaceIcon name="sidebar" /></button>
          <nav aria-label="Breadcrumb" className="breadcrumbs"><button className="quiet" onClick={() => navigate("Overview")}>Dashboard</button><span aria-hidden="true">/</span><span aria-current="page">{section}</span></nav>
          <div className="toolbar-actions">
            <button className="quiet toolbar-search" aria-label="Search workspace" onClick={() => { setQuery(""); setPalette(true); }}><WorkspaceIcon name="search" /><span>Search</span><kbd>⌘ K</kbd></button>
            <details className="toolbar-popover"><summary aria-label="Notifications"><WorkspaceIcon name="bell" /></summary><div className="surface popover-content"><h2>Notifications</h2><p className="muted">You’re all caught up.</p></div></details>
            <details ref={profile} className="toolbar-popover"><summary aria-label="Profile menu"><span className="avatar" aria-hidden="true">{Array.from(account.name.trim())[0]?.toUpperCase() || "A"}</span></summary>
              <div className="surface popover-content">
                <strong>{account.name}</strong><p className="muted">{account.email}</p>
                <CopyValue label="Organization ID" value={user.organization?.id || user.id} />
                <CopyValue label="User ID" value={user.id} />
                <button className="quiet" onClick={() => navigate("Account settings")}>Account settings</button>
                <ThemePicker />
                <LogoutButton />
              </div>
            </details>
          </div>
        </header>
        <main id="workspace-content" tabIndex={-1}>{children}</main>
      </div>
      <Dialog open={drawer} title="Workspace navigation" onClose={() => setDrawer(false)}><button className="quiet" onClick={() => setDrawer(false)}>Close navigation</button><OrganizationMenu user={{ ...user, ...account }} appearance={<ThemePicker />} canLeave={() => guard.current()} />{links()}</Dialog>
      <Dialog open={palette} title="Search workspace" onClose={() => setPalette(false)}>
        <label>Find a page<input autoFocus type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <div className="palette-results" aria-live="polite">{results.length ? results.map((item) => <button className="quiet shell-nav-link" key={item.slug} onClick={() => navigate(item.name)}><WorkspaceIcon name={item.icon} />{item.name}</button>) : <p>No pages match. Try a different search.</p>}</div>
        <button className="quiet" onClick={() => setPalette(false)}>Close search</button>
      </Dialog>
    </div>
  </ShellContext.Provider>;
}
