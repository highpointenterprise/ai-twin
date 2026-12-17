import { isDeepStrictEqual } from "node:util";
import type { RequestHandler } from "express";
import { can, type Access, type Permission } from "../../lib/organizations";
import { agentInputSchema } from "../core/schemas";
import { newAssistantInput } from "../../lib/assistant-defaults";
export function assistantPermissions(previous: Record<string, unknown>, next: Record<string, unknown>): Permission[] {
  const needed = new Set<Permission>();
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (["id", "createdAt", "updatedAt"].includes(key) || isDeepStrictEqual(previous[key], next[key])) continue;
    if (key === "liveConfig" && previous[key] && next[key]) { for (const permission of assistantPermissions(previous[key] as Record<string, unknown>, next[key] as Record<string, unknown>)) needed.add(permission); continue; }
    if (["personalityPacks", "systemPrompt", "speakerPrompt", "reasonerPrompt", "speakerInstructions", "firstMessage", "prompt"].includes(key)) needed.add("prompts");
    else if (["name", "description"].includes(key)) needed.add("assistants");
    else needed.add("settings");
  }
  return [...needed];
}
export function permitted(access: Access, method: string, path: string, fields?: Permission[]): boolean {
  if (access.role === "admin") return true;
  if (["GET", "HEAD"].includes(method)) return !/^\/api\/(?:diagnostics|integrations)(?:\/|$)/.test(path);
  if (/^\/api\/agents(?:\/[^/]+)?$/.test(path)) {
    const required = method === "POST" ? ["assistants", ...(fields ?? ["settings", "prompts"])] as Permission[] : fields ?? ["assistants", "settings", "prompts"] as Permission[];
    return required.length ? required.every(p => can(access, p)) : (["assistants", "settings", "prompts"] as Permission[]).some(p => can(access, p));
  }
  if (/^\/api\/tools(?:\/[^/]+)?$/.test(path)) return can(access, "tools");
  if (/^\/api\/api-keys(?:\/[^/]+)?$/.test(path)) return can(access, "apiKeys");
  if (path === "/api/voices/preview") return can(access, "settings");
  return false;
}
export function organizationPermissions(loadAgent: (id: string) => unknown | Promise<unknown>): RequestHandler {
  return async (req, res, next) => {
    try {
      const access = res.locals.user?.organization;
      if (!access) { res.status(403).json({ error: "Organization membership is required." }); return; }
      let fields: Permission[] | undefined;
      if (req.path === "/api/agents" && req.method === "POST") fields = assistantPermissions(newAssistantInput(), agentInputSchema.parse(req.body));
      const match = /^\/api\/agents\/([^/]+)$/.exec(req.path);
      if (match && req.method === "PUT") {
        const previous = agentInputSchema.parse(await loadAgent(match[1]));
        fields = assistantPermissions(previous, agentInputSchema.parse(req.body));
      }
      if (!permitted(access, req.method, req.path, fields)) { res.status(403).json({ error: "Your organization role does not allow this action. Ask an administrator for access." }); return; }
      next();
    } catch (e) { next(e); }
  };
}
