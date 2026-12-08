import Link from "next/link";
export default function NotFound() {
  return <main className="auth-shell"><div className="surface auth-card"><h1>Page not found</h1><p className="muted">Check the address or return to your dashboard.</p><Link href="/dashboard">Open dashboard</Link></div></main>;
}
