import { requireUser } from "@/lib/session";
import { redirect } from "next/navigation";
import Dashboard from "../dashboard/dashboard";
export default async function AdminPage() { const user = await requireUser(); if (user.organization?.role !== "admin") redirect("/dashboard"); return <Dashboard user={{ id: user.id }} />; }
