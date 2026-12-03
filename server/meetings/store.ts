import { env } from "../../lib/env";
import type { MeetingRecord, MeetingPhase } from "../../lib/meetings";
import { JsonFile } from "../store/persistence";
import { HttpError } from "../core/errors";
export const terminalMeeting = (phase: MeetingPhase): boolean =>
  ["ended", "failed", "needs-login"].includes(phase);
export class MeetingStore {
  private records: MeetingRecord[];
  private file: JsonFile<MeetingRecord[]>;
  constructor(path?: string, private readonly persist?: (record: MeetingRecord) => void, initial?: MeetingRecord[]) {
    this.file = new JsonFile(path);
    this.records = (initial ?? this.file.load([]))
      .map((r) =>
        terminalMeeting(r.phase)
          ? r
          : {
              ...r,
              phase: "failed",
              reason: "Server restarted; start a new meeting session.",
              updatedAt: Date.now(),
            },
      );
    const interrupted = new Set(initial?.filter(record => !terminalMeeting(record.phase)).map(record => record.id));
    for (const record of this.records) {
      if (!initial || interrupted.has(record.id)) this.persist?.(record);
    }
  }
  list(): MeetingRecord[] {
    return this.records.map((r) => ({ ...r }));
  }
  get(id: string): MeetingRecord {
    const r = this.records.find((r) => r.id === id);
    if (!r) throw new HttpError(404, "Meeting session not found.");
    return { ...r };
  }
  create(record: MeetingRecord): void {
    this.records.unshift({ ...record, ...(env.WORKSPACE_USER_ID ? { userId: env.WORKSPACE_USER_ID } : {}) });
    this.persist?.(this.records[0]);
    this.save();
  }
  update(id: string, phase: MeetingPhase, reason?: string): void {
    const r = this.records.find((r) => r.id === id);
    if (!r) return;
    Object.assign(r, { phase, reason, updatedAt: Date.now() });
    this.persist?.({ ...r });
    this.save();
  }
  private save(): void {
    if (this.persist) return;
    let finished = 0;
    this.records = this.records.filter(
      (r) => !terminalMeeting(r.phase) || ++finished <= 100,
    );
    this.file.save(this.records);
  }
}
