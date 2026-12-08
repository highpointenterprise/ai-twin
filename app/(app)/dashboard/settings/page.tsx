import { requireUser } from "@/lib/session";
import Dashboard from "../dashboard";

export default async function SettingsPage() {
  const user = await requireUser();
  return <Dashboard user={{ id: user.id }} />;
}
