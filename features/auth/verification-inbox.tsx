"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";

const rateLimited = "Too many attempts. Wait a few minutes and try again.";

export function VerificationInbox({ email, changeEmail }: { email: string; changeEmail: () => void }) {
  const [remaining, setRemaining] = useState(60);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const locked = useRef(false);

  async function resend() {
    if (locked.current || remaining > 0) return;
    locked.current = true;
    setPending(true);
    try {
      const response = await fetch("/api/account-auth/resend-verification", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
      setNotice(response.ok ? "If verification is available, we’ve sent another link." : response.status === 429 ? rateLimited : "We couldn’t send a link. Try again shortly.");
      if (response.ok || response.status === 429) setRemaining(60);
    } catch {
      setNotice("We couldn’t connect. Try again shortly.");
    } finally {
      locked.current = false;
      setPending(false);
    }
  }

  return <><h1>Check your inbox</h1><p className="muted">Open the verification link sent to <strong>{email}</strong>.</p>
    <div className="auth-form">
      <button className="primary" disabled={pending || remaining > 0} onClick={resend}>{pending ? "Sending…" : remaining ? <>Resend in <Countdown value={remaining} tick={setRemaining} />s</> : "Resend verification email"}</button>
      <button className="quiet" onClick={changeEmail}>Change email</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    <Link href="/login">Back to sign in</Link>
  </>;
}

function Countdown({ value, tick }: { value: number; tick: (value: number) => void }) {
  useEffect(() => {
    const timer = window.setTimeout(() => tick(value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [value, tick]);
  return <>{value}</>;
}
