import { z } from "zod";
import type { MeetingAvatar } from "../../lib/meetings";
import { HttpError } from "../core/errors";

const responseSchema = z.object({
  data: z.object({
    next: z.string().nullable().optional(),
    results: z.array(z.object({
      id: z.string().uuid(),
      name: z.string(),
      status: z.string(),
      is_expired: z.boolean().optional(),
      preview_url: z.string().nullable().optional(),
    })),
  }),
});

export class AvatarCatalog {
  private cached?: { until: number; items: MeetingAvatar[] };
  private loading?: Promise<MeetingAvatar[]>;
  constructor(private readonly request: typeof fetch = fetch) {}

  async list(): Promise<MeetingAvatar[]> {
    if (this.cached && this.cached.until > Date.now())
      return structuredClone(this.cached.items);
    this.loading ??= this.load().finally(() => { this.loading = undefined; });
    return structuredClone(await this.loading);
  }

  private async load(): Promise<MeetingAvatar[]> {
    const items = new Map<string, MeetingAvatar>();
    const signal = AbortSignal.timeout(15000);
    try {
      for (let page = 1; page <= 20; page++) {
        const response = await this.request(
          `https://api.liveavatar.com/v1/avatars/public?page=${page}&page_size=100`,
          { headers: { Accept: "application/json" }, signal, redirect: "error" },
        );
        if (!response.ok) throw new Error("Catalog unavailable");
        const { data } = responseSchema.parse(await response.json());
        for (const avatar of data.results) {
          if (avatar.status !== "ACTIVE" || avatar.is_expired) continue;
          const preview = avatar.preview_url;
          items.set(avatar.id, {
            id: avatar.id,
            name: avatar.name,
            previewUrl: preview && URL.canParse(preview) && new URL(preview).protocol === "https:"
              ? preview : null,
          });
        }
        if (!data.next) {
          const result = [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
          this.cached = { until: Date.now() + 300000, items: result };
          return result;
        }
      }
      throw new Error("Catalog pagination limit exceeded");
    } catch {
      throw new HttpError(502, "Could not load the avatar catalog. Please retry shortly.");
    }
  }
}
