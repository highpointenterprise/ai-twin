"use client";
import { useEffect, useRef, useState } from "react";
import { signOut } from "next-auth/react";
import { SESSION_IDLE_MS } from "@/lib/auth";
import { Dialog } from "@/components/ui/dialog";

const warningMs = 60_000;
export function SessionTimeout() {
  const [warning, setWarning] = useState(false);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const lastActivity = useRef(0);
  const signingOut = useRef(false);
  const warningRef = useRef(false);
  const signOutFailed = useRef(false);

  useEffect(() => {
    lastActivity.current = Date.now();
    let timer: number | undefined;
    function check() {
      window.clearTimeout(timer);
      const idle = Date.now() - lastActivity.current;
      if (idle >= SESSION_IDLE_MS && !signingOut.current && !signOutFailed.current) {
        signingOut.current = true;
        void signOut({ callbackUrl: "/login?expired=1" }).catch(() => {
          setError("We couldn’t sign you out. Check your connection and try again.");
          signingOut.current = false;
          signOutFailed.current = true;
        });
      }
      const show = idle >= SESSION_IDLE_MS - warningMs;
      warningRef.current = show;
      setWarning(show);
      if (idle < SESSION_IDLE_MS) {
        const nextCheck = show ? SESSION_IDLE_MS : SESSION_IDLE_MS - warningMs;
        timer = window.setTimeout(check, nextCheck - idle);
      }
    }
    function activity() {
      check();
      if (!warningRef.current) lastActivity.current = Date.now();
    }
    const events = ["pointerdown", "keydown", "scroll"] as const;
    events.forEach((event) => window.addEventListener(event, activity, { passive: true }));
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      window.clearTimeout(timer);
      events.forEach((event) => window.removeEventListener(event, activity));
      document.removeEventListener("visibilitychange", check);
    };
  }, []);

  async function staySignedIn() {
    if (signingOut.current || refreshing || signOutFailed.current) return;
    setRefreshing(true);
    setError("");
    try {
      const response = await fetch("/api/account", { cache: "no-store" });
      if (response.status === 401) {
        await signOut({ callbackUrl: "/login?expired=1" });
      } else if (response.ok && !signingOut.current) {
        lastActivity.current = Date.now();
        warningRef.current = false;
        setWarning(false);
      } else if (!response.ok) {
        setError("We couldn’t check your session. Try again.");
      }
    } catch {
      setError("We couldn’t check your session. Try again.");
    } finally {
      setRefreshing(false);
    }
  }
  return <Dialog open={warning} title="Your session is about to expire" onClose={() => {}}>
    <p>For your security, you’ll be signed out soon. Stay signed in to keep working.</p>
    {error && <p role="alert" className="field-error">{error}</p>}
    <div className="action-row">
      <button className="primary" disabled={refreshing || signOutFailed.current} onClick={staySignedIn}>{refreshing ? "Checking session…" : "Stay signed in"}</button>
      <button className="quiet" onClick={() => { void signOut({ callbackUrl: "/login?expired=1" }).catch(() => setError("We couldn’t sign you out. Try again.")); }}>Sign out</button>
    </div>
  </Dialog>;
}
