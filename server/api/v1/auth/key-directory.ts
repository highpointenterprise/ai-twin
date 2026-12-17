import { OrganizationStore } from "../../../organizations/store";
import type { Access } from "../../../../lib/organizations";
import { createHash } from "node:crypto";
import type { Db } from "mongodb";
export const apiKeyDigest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export const validApiKey = (token: string) =>
  /^twk_[A-Za-z0-9_-]{43}$/.test(token);
export class ApiKeyDirectory {
  constructor(private readonly db: Db) {}
  private get keys() {
    return this.db.collection<{ _id: string; userId: string; keyId: string; authVersion?: number; issuedBy?: string }>(
      "api_key_directory",
    );
  }
  async register(hash: string, userId: string, keyId: string, authVersion = 0, issuedBy?: string) {
    await this.keys.updateOne(
      { _id: hash, userId },
      { $setOnInsert: { userId, keyId, authVersion, ...(issuedBy ? { issuedBy } : {}) } },
      { upsert: true },
    );
  }
  async remove(hash: string, userId: string) {
    await this.keys.deleteOne({ _id: hash, userId });
  }
  async version(userId: string) {
    const user = await this.db.collection<{ _id: string; authVersion?: number; issuedBy?: string }>("users").findOne({ _id: userId });
    return user?.authVersion || 0;
  }
  async owner(token: string): Promise<string | undefined> {
    if (!validApiKey(token)) return;
    const record = await this.keys.findOne({ _id: apiKeyDigest(token) });
    if (!record) return;
    const issuer = record.issuedBy || record.userId;
    const user = await this.db.collection<{ _id: string; authVersion?: number; emailVerifiedAt?: Date; disabledAt?: Date }>("users").findOne({ _id: issuer, emailVerifiedAt: { $type: "date" }, disabledAt: { $exists: false } });
    if (!user || (user.authVersion || 0) !== (record.authVersion || 0)) return;
    if (record.issuedBy) { try { const access = await new OrganizationStore(this.db).context(issuer, record.userId); if (access.role !== "admin" && !access.permissions.apiKeys) return; } catch { return; } }
    return record.userId;
  }
  async access(token: string): Promise<{ actorId: string; access: Access } | undefined> {
    const owner = await this.owner(token); if (!owner) return;
    const record = await this.keys.findOne({ _id: apiKeyDigest(token) }); if (!record) return;
    try {
      const organizations = new OrganizationStore(this.db);
      if (!record.issuedBy) {
        const legacy = await this.db.collection<{ _id: string; name: string; email: string }>("users").findOne({ _id: owner });
        if (!legacy) return;
        await organizations.ensureDefault({ id: legacy._id, name: legacy.name, email: legacy.email, emailVerified: true, mfaEnabled: false });
      }
      return { actorId: record.issuedBy || owner, access: await organizations.context(record.issuedBy || owner, owner) };
    }
    catch { return; }
  }
  async audit(orgId: string, actorId: string, action: string, item: string) { const user = await this.db.collection<{ _id: string; name: string }>("users").findOne({ _id: actorId }); await new OrganizationStore(this.db).audit(orgId, { id: actorId, name: user?.name || "API key" }, action, item); }
}
