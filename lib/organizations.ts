import { z } from "zod";
import { emailSchema } from "./auth";
export const permissionNames = ["assistants", "settings", "prompts", "tools", "apiKeys", "invite"] as const;
export type Permission = typeof permissionNames[number];
export const permissionsSchema = z.object(Object.fromEntries(permissionNames.map(p => [p, z.boolean().default(false)])) as Record<Permission, z.ZodDefault<z.ZodBoolean>>).strict();
export const accessSchema = z.object({ role: z.enum(["admin", "user"]), permissions: permissionsSchema }).strict();
export const organizationSchema = z.object({ name: z.string().trim().min(1).max(80), billingEmail: emailSchema }).strict();
export const invitationSchema = accessSchema.extend({ email: emailSchema, allOwned: z.boolean().default(false) });
export type Access = z.infer<typeof accessSchema>;
export interface OrganizationContext extends Access { id: string; name: string; ownerId: string }
export const viewOnly = (): Access => ({ role: "user", permissions: permissionsSchema.parse({}) });
export function can(access: Access | undefined, permission: Permission) { return !!access && (access.role === "admin" || access.permissions[permission]); }
