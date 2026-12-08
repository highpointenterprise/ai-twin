import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthForm } from "@/features/auth/auth-form";
import { currentUser } from "@/lib/session";
import { safeNext } from "@/lib/navigation";

export const metadata: Metadata = { title: "Log in · AI Twin" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (await currentUser()) redirect("/dashboard");
  const { registered, next, expired } = await searchParams;
  return <AuthForm mode="login" registered={registered === "1"} next={safeNext(next)} expired={expired === "1"} />;
}
