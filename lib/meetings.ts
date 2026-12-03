import { z } from "zod";
import { meetingLink } from "./meeting-links";

export const meetingInputSchema = z.object({
  agentId: z.string().uuid(),
  meetingUrl: z.string().max(4096).transform((value, ctx) => {
    try { return meetingLink(value).url; }
    catch { ctx.addIssue({ code: "custom", message: "Use a Google Meet, Zoom, or Microsoft Teams invitation link." }); return z.NEVER; }
  }),
  displayName: z.string().trim().min(1).max(80).optional(),
  avatarEnabled: z.boolean().default(false),
  avatarId: z.string().trim().max(200).default(""),
  context: z.string().trim().max(10000).default(""),
  joinTimeoutSeconds: z.number().int().min(30).max(600).default(180),
  maxDurationSeconds: z.number().int().min(60).max(7200).default(1800),
  idleTimeoutSeconds: z.number().int().min(30).max(1800).default(300),
});
export type MeetingInput = z.infer<typeof meetingInputSchema>;
export type MeetingPhase =
  | "joining"
  | "waiting"
  | "starting-avatar"
  | "active"
  | "leaving"
  | "ended"
  | "failed"
  | "needs-login";
export interface MeetingRecord extends MeetingInput {
  id: string;
  displayName: string;
  phase: MeetingPhase;
  reason?: string;
  createdAt: number;
  updatedAt: number;
}
export interface MeetingReadiness {
  transport?: "managed" | "browser";
  missing: string[];
  avatarMissing: string[];
  defaultAvatarId: string;
  maxConcurrentMeetings: number;
}

export interface MeetingAvatar {
  id: string;
  name: string;
  previewUrl: string | null;
}
