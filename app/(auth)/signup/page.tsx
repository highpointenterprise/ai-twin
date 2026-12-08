import { redirect } from "next/navigation";
import { currentUser } from "@/lib/session";
import type { Metadata } from "next";
import { AuthForm } from "@/features/auth/auth-form";

export const metadata: Metadata = { title: "Sign up · AI Twin" };

export default async function SignupPage() {
  if (await currentUser()) redirect("/dashboard");
  return <AuthForm mode="signup" />;
}
