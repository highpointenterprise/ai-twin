import type { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: DefaultSession["user"] & { id: string; organizationId?: string };
  }
  interface User {
    organization?: import("../lib/organizations").OrganizationContext;
    backendToken: string;
    backendExpiresAt: string;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    organizationId?: string;
    backendToken?: string;
    backendExpiresAt?: string;
  }
}
