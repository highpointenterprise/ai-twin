"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { signIn } from "next-auth/react";
import { verificationCodeSchema } from "@/lib/auth";
export function VerificationInbox({ email, challengeId: initial = "", changeEmail }: { email: string; challengeId?: string; changeEmail: () => void }) {
  const [challengeId, setChallengeId] = useState(initial), [code, setCode] = useState("");
  const [remaining, setRemaining] = useState(initial ? 60 : 0), [pending, setPending] = useState(false), [notice, setNotice] = useState("");
  useEffect(() => { if (!remaining) return; const timer = setTimeout(() => setRemaining(n => n - 1), 1000); return () => clearTimeout(timer); }, [remaining]);
  async function resend() {
    if (pending || remaining) return;
    setPending(true); setNotice("");
    try {
      const r = await fetch("/api/account-auth/resend-verification", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
      const body = await r.json();
      if (r.ok) { setChallengeId(body.challengeId); setRemaining(60); setCode(""); setNotice("If verification is available, a new code has been sent."); }
      else { setNotice(body.error || "Could not send a code."); if (r.status === 429) setRemaining(Number(r.headers.get("retry-after")) || 60); }
    } catch { setNotice("Connection failed. Please try again."); } finally { setPending(false); }
  }
  async function verify(e: React.FormEvent) {
    e.preventDefault(); if (pending) return;
    const parsed = verificationCodeSchema.safeParse({ challengeId, verificationCode: code });
    if (!parsed.success) { setNotice("Enter the six-digit code from your latest email."); return; }
    setPending(true); setNotice("");
    try { const result = await signIn("credentials", { ...parsed.data, redirect: false }); if (result?.ok && !result.error) window.location.replace(sessionStorage.getItem("organization-invitation") ? "/invite" : "/dashboard"); else setNotice(result?.error === "RateLimited" ? "Too many attempts. Try again later." : "This code is incorrect or expired. Request another code."); }
    catch { setNotice("Connection failed. Please try again."); } finally { setPending(false); }
  }
  return <><h1>Verify your email</h1><p className="muted">Enter the six-digit code sent to <strong>{email}</strong>.</p>
    <form className="auth-form" onSubmit={verify} aria-busy={pending}>
      <label className="form-field" htmlFor="email-code">Verification code<input id="email-code" autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ""))} /></label>
      <button className="primary" disabled={pending || !challengeId}>{pending ? "Verifying…" : "Verify email"}</button>
    </form>
    <button type="button" className="quiet" disabled={pending || remaining > 0} onClick={resend}>{remaining ? `Resend code in ${remaining}s` : "Resend code"}</button>
    <button type="button" className="quiet" disabled={pending} onClick={changeEmail}>Use a different email</button>
    <p role="status" aria-live="polite">{notice}</p><Link href="/login">Back to sign in</Link>
  </>;
}
