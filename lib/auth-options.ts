import "server-only";
import type { NextAuthOptions } from "next-auth";
import GoogleProvider from "next-auth/providers/google";
import CredentialsProvider from "next-auth/providers/credentials";
import { verificationCodeSchema, loginSchema, SESSION_MAX_AGE, type AuthSession } from "./auth";
import { authRequest, backendFetch, BackendError } from "./backend";

export const authOptions: NextAuthOptions = {
  secret: process.env.NEXTAUTH_SECRET,
  session: { strategy: "jwt", maxAge: SESSION_MAX_AGE },
  pages: { signIn: "/login", error: "/login" },
  providers: [
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? [GoogleProvider({ clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, checks: ["pkce", "state", "nonce"] })] : []),
    CredentialsProvider({
      name: "Email and password",
      credentials: {
        challengeId: { label: "Challenge", type: "text" },
        verificationCode: { label: "Email code", type: "text" },
        remember: { label: "Keep me signed in", type: "text" },
        email: { label: "Email", type: "email" },
        code: { label: "Security code", type: "text" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        const verifying = !!credentials?.challengeId;
        const parsed = verifying ? verificationCodeSchema.safeParse({ challengeId: credentials?.challengeId, verificationCode: credentials?.verificationCode }) : loginSchema.safeParse({ ...credentials, remember: credentials?.remember !== "false" });
        if (!parsed.success) return null;
        try {
          const session = await authRequest<AuthSession>(verifying ? "verify-code" : "login", parsed.data);
          return { ...session.user, backendToken: session.token, backendExpiresAt: session.expiresAt };
        } catch (error) {
          if (error instanceof BackendError && error.code && ["EmailNotVerified", "MfaRequired", "MfaInvalid"].includes(error.code)) throw new Error(error.code);
          if (verifying && error instanceof BackendError && error.status === 400) throw new Error("InvalidCode");
          if (error instanceof BackendError && error.status === 401) return null;
          if (error instanceof BackendError && error.status === 429) throw new Error("RateLimited");
          throw new Error("ServiceUnavailable");
        }
      },
    }),
  ],
  callbacks: {
    async signIn({ user, account }) {
      if (account?.provider !== "google") return true;
      if (!account.id_token) return false;
      try {
        const session = await authRequest<AuthSession>("google", { idToken: account.id_token });
        Object.assign(user, session.user, { backendToken: session.token, backendExpiresAt: session.expiresAt });
        return true;
      } catch { return "/login?error=GoogleSignInFailed"; }
    },
    async jwt({ token, user, trigger }) {
      if (user) {
        token.sub = user.id;
        token.organizationId = user.organization?.id;
        token.backendToken = user.backendToken;
        token.backendExpiresAt = user.backendExpiresAt;
      }
      if (trigger === "update" && token.backendToken) {
        const response = await backendFetch("/api/v1/auth/session", { headers: { Authorization: `Bearer ${token.backendToken}` } });
        if (response.ok) token.organizationId = (await response.json()).user.organization?.id;
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) { session.user.id = token.sub!; session.user.organizationId = token.organizationId; }
      if (token.backendExpiresAt) session.expires = token.backendExpiresAt;
      return session;
    },
    async redirect({ url, baseUrl }) {
      if (url.startsWith("/") && !url.startsWith("//")) return `${baseUrl}${url}`;
      if (new URL(url, baseUrl).origin === baseUrl) return url;
      return `${baseUrl}/dashboard`;
    },
  },
  events: {
    async signOut({ token }) {
      if (!token?.backendToken) return;
      try {
        const response = await backendFetch("/api/v1/auth/session", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token.backendToken}` },
        });
        if (!response.ok && response.status !== 401) console.error("auth.session_revocation_failed");
      } catch {
        console.error("auth.session_revocation_failed");
      }
    },
  },
};
