import { requireUser } from "@/lib/session";
import { DashboardShell } from "@/features/dashboard/shell";
import { SessionTimeout } from "@/features/dashboard/session-timeout";

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  return <DashboardShell user={{ id: user.id, name: user.name, email: user.email }}><SessionTimeout />{children}</DashboardShell>;
}
