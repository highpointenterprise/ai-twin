"use client";
import { AccountSettings } from "@/app/components/account-settings";
import { PageLayout } from "@/components/ui/page-layout";
import { ThemePicker } from "./shell";
import type { AuthUser } from "@/lib/auth";

export function Settings({ onUser }: { onUser: (user: AuthUser) => void }) {
  return <PageLayout title="Settings" description="Manage your profile, security, and workspace appearance.">
    <AccountSettings onUser={onUser} />
    <section className="surface settings-appearance"><h2>Appearance</h2><ThemePicker /></section>
  </PageLayout>;
}
