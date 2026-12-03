import { meetingProviderError } from "./provider-error";
import { env } from "../../lib/env";
import type { MeetingRecord } from "../../lib/meetings";
import { meetingLink } from "../../lib/meeting-links";

export class ManagedMeetingApi {
  constructor(private readonly request: typeof fetch = fetch) {}
  private async api(path: string, body?: unknown): Promise<unknown> {
    const response = await this.request(`https://${env.RECALL_REGION}.recall.ai/api/v1/bot/${path}`, {
      method: "POST",
      headers: { Authorization: `Token ${env.RECALL_API_KEY}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(path ? 8000 : 20000),
      redirect: "error",
    });
    if (path.endsWith("/leave_call/") && [404, 409].includes(response.status)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      const detail = await meetingProviderError(response);
      throw new Error(`Meeting provider request failed (${response.status}): ${detail || "Check account access, balance, and meeting permissions."}`);
    }
    return response.status === 204 ? null : response.json();
  }
  async create(meeting: MeetingRecord, pageUrl: string): Promise<string> {
    const platform = meetingLink(meeting.meetingUrl).platform;
    const response = await this.api("", {
      meeting_url: meeting.meetingUrl,
      bot_name: meeting.displayName,
      variant: { [platform]: "web_4_core" },
      output_media: { camera: { kind: "webpage", config: { url: pageUrl } } },
      automatic_leave: {
        waiting_room_timeout: meeting.joinTimeoutSeconds,
        noone_joined_timeout: meeting.joinTimeoutSeconds,
        everyone_left_timeout: { timeout: 15, activate_after: 1 },
        in_call_not_recording_timeout: 120,
        in_call_recording_timeout: meeting.maxDurationSeconds,
        recording_permission_denied_timeout: 30,
        silence_detection: { timeout: meeting.idleTimeoutSeconds, activate_after: 1 },
      },
      metadata: { workspaceUserId: env.WORKSPACE_USER_ID, meetingId: meeting.id },
    }) as { id?: string };
    if (!response?.id || !/^[a-f0-9-]{36}$/i.test(response.id)) throw new Error("Meeting provider returned an invalid bot ID.");
    return response.id;
  }
  async leave(id: string): Promise<void> { await this.api(`${id}/leave_call/`); }
}
