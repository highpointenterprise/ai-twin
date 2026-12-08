"use client";
import Link from "next/link";
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return <main className="auth-shell"><div className="surface auth-card"><h1>Something went wrong</h1><p className="muted">Try loading this page again.</p><div className="action-row"><button className="primary" type="button" onClick={reset}>Try again</button><Link href="/login">Back to sign in</Link></div></div></main>;
}
