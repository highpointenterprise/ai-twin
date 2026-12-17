import "@/features/auth/auth.css";
import Link from "next/link";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="auth-shell">
      <Link href="/" className="product-mark" aria-label="Zynapt AI home">Zynapt AI</Link>
      <div className="surface auth-card">{children}</div>
      <p className="auth-fine-print">By continuing, you agree to our <Link href="https://www.zynaptai.com/terms">Terms</Link> and <Link href="https://www.zynaptai.com/privacy">Privacy Policy</Link>.</p>
    </main>
  );
}
