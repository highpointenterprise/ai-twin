import Link from "next/link";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="auth-shell">
      <Link href="/" className="product-mark" aria-label="AI Twin home"><span aria-hidden="true">✦</span> AI Twin</Link>
      <div className="surface auth-card">{children}</div>
    </main>
  );
}
