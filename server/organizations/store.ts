import { randomUUID } from "node:crypto";
import { type Collection, type Db } from "mongodb";
import type { AuthUser } from "../../lib/auth";
import { type Access, type OrganizationContext, type Permission, can, viewOnly } from "../../lib/organizations";
import { digest, opaqueToken } from "../auth/crypto";
import { AuthError } from "../auth/store";
interface Member extends Access { userId: string; email: string; name: string }
interface Organization { _id: string; name: string; ownerId: string; billing: { email: string }; members: Member[]; createdAt: Date }
interface Invite extends Access { _id: string; organizationIds: string[]; organizationId: string; email: string; hash: string; expiresAt: Date; createdBy: string; acceptedAt?: Date; revokedAt?: Date }
export class OrganizationStore {
  private orgs: Collection<Organization>;
  private invites: Collection<Invite>;
  constructor(private db: Db) { this.orgs = db.collection("organizations"); this.invites = db.collection("organization_invites"); }
  async initialize() {
    await Promise.all([this.orgs.createIndex({ "members.userId": 1 }), this.orgs.createIndex({ ownerId: 1 }), this.invites.createIndex({ hash: 1 }, { unique: true }), this.invites.createIndex({ organizationId: 1 }), this.db.collection("organization_activity").createIndex({ organizationId: 1, createdAt: -1, _id: -1 })]);
  }
  async ensureDefault(user: AuthUser) {
    await this.orgs.updateOne({ _id: user.id }, { $setOnInsert: { name: `${user.name}'s organization`, ownerId: user.id, billing: { email: user.email }, members: [{ ...viewOnly(), role: "admin", userId: user.id, name: user.name, email: user.email }], createdAt: new Date() } }, { upsert: true });
  }
  async list(userId: string) { return (await this.orgs.find({ "members.userId": userId }).toArray()).map(o => ({ id: o._id, ownerId: o.ownerId, billingEmail: o.billing.email, ...o.members.find(m => m.userId === userId)!, name: o.name })); }
  async context(userId: string, id: string): Promise<OrganizationContext> {
    const org = await this.orgs.findOne({ _id: id, "members.userId": userId });
    if (!org) throw new AuthError(403, "You no longer have access to this organization.");
    const m = org.members.find(m => m.userId === userId)!;
    return { id, name: org.name, ownerId: org.ownerId, role: m.role, permissions: m.permissions };
  }
  async require(userId: string, id: string, permission?: Permission) { const access = await this.context(userId, id); if (permission ? !can(access, permission) : access.role !== "admin") throw new AuthError(403, "Your organization role does not allow this action."); return access; }
  async create(user: AuthUser, input: { name: string; billingEmail: string }) {
    const id = randomUUID();
    await this.orgs.insertOne({ _id: id, name: input.name, ownerId: user.id, billing: { email: input.billingEmail }, members: [{ ...viewOnly(), role: "admin", userId: user.id, name: user.name, email: user.email }], createdAt: new Date() });
    await this.audit(id, user, "organization.created", id); return { id };
  }
  async audit(organizationId: string, actor: Pick<AuthUser, "id" | "name">, action: string, item: string) { await this.db.collection("organization_activity").insertOne({ organizationId, userId: actor.id, userName: actor.name, action, item: item.slice(0, 200), createdAt: new Date() }); }
  async activity(id: string, filter: { userId?: string; action?: string; page: number }) {
    const query = { organizationId: id, ...(filter.userId ? { userId: filter.userId } : {}), ...(filter.action ? { action: filter.action } : {}) };
    const rows = await this.db.collection("organization_activity").find(query).sort({ createdAt: -1, _id: -1 }).skip((filter.page - 1) * 50).limit(51).toArray();
    return { entries: rows.slice(0, 50).map(({ _id, ...row }) => ({ id: String(_id), ...row })), hasMore: rows.length > 50 };
  }
  async team(id: string) {
    const org = await this.orgs.findOne({ _id: id });
    const invitations = await this.invites.find({ organizationId: id, acceptedAt: { $exists: false }, revokedAt: { $exists: false } }, { projection: { hash: 0 } }).toArray();
    return { members: org?.members ?? [], ownerId: org?.ownerId, invitations: invitations.map(({ _id, hash: _hash, ...i }) => ({ id: _id, ...i })) };
  }
  async updateMember(id: string, actor: AuthUser, userId: string, access?: Access) {
    await this.require(actor.id, id);
    const filter = { _id: id, ownerId: { $ne: userId }, "members.userId": userId };
    const result = access ? await this.orgs.updateOne(filter, { $set: { "members.$.role": access.role, "members.$.permissions": access.permissions } }) : await this.orgs.updateOne(filter, { $pull: { members: { userId } } });
    if (!result.matchedCount) throw new AuthError(409, "The owner cannot be removed or demoted, or the member no longer exists.");
    await this.audit(id, actor, access ? "member.updated" : "member.removed", userId);
  }
  async invite(id: string, actor: AuthUser, input: Access & { email: string; allOwned: boolean }) {
    const access = await this.require(actor.id, id, "invite");
    if (access.role !== "admin" && (input.role !== "user" || Object.values(input.permissions).some(Boolean) || input.allOwned)) throw new AuthError(403, "Members can invite view-only users only.");
    const organizationIds = input.allOwned ? (await this.orgs.find({ ownerId: actor.id }).project<{ _id: string }>({ _id: 1 }).toArray()).map(o => o._id) : [id];
    if (!organizationIds.includes(id)) throw new AuthError(403, "Only an owner can grant access to all owned organizations.");
    const token = opaqueToken(), inviteId = randomUUID();
    await this.invites.insertOne({ _id: inviteId, organizationId: id, organizationIds, email: input.email, role: input.role, permissions: input.permissions, hash: digest(token), expiresAt: new Date(Date.now() + 7 * 86400000), createdBy: actor.id });
    await this.audit(id, actor, "invitation.created", inviteId); return { id: inviteId, token, email: input.email };
  }
  async renew(id: string, actor: AuthUser, inviteId: string, revoke = false) {
    await this.require(actor.id, id); const token = opaqueToken();
    const invite = await this.invites.findOneAndUpdate({ _id: inviteId, organizationId: id, acceptedAt: { $exists: false }, revokedAt: { $exists: false } }, { $set: revoke ? { revokedAt: new Date() } : { hash: digest(token), expiresAt: new Date(Date.now() + 7 * 86400000) } }, { returnDocument: "after" });
    if (!invite) throw new AuthError(404, "Invitation not found.");
    await this.audit(id, actor, revoke ? "invitation.revoked" : "invitation.resent", inviteId); return { token, email: invite.email };
  }
  async accept(actor: AuthUser, token: string) {
    const invite = await this.invites.findOne({ hash: digest(token), email: actor.email, revokedAt: { $exists: false }, expiresAt: { $gt: new Date() } });
    if (!invite) throw new AuthError(400, "Invitation is expired, revoked, or belongs to a different email address.");
    if (!await this.db.collection<{ _id: string; disabledAt?: Date; emailVerifiedAt?: Date }>("users").findOne({ _id: invite.createdBy, disabledAt: { $exists: false }, emailVerifiedAt: { $type: "date" } })) throw new AuthError(403, "The inviter no longer has an active account.");
    // Keep grants retryable after partial failure; never overwrite existing membership.
    for (const id of invite.organizationIds) {
      const creator = await this.context(invite.createdBy, id);
      if (!can(creator, "invite") || (invite.role === "admin" || Object.values(invite.permissions).some(Boolean)) && creator.role !== "admin") throw new AuthError(403, "The inviter no longer has permission to grant this access.");
      if (invite.acceptedAt) continue;
      const added = await this.orgs.updateOne({ _id: id, "members.userId": { $ne: actor.id } }, { $push: { members: { role: invite.role, permissions: invite.permissions, userId: actor.id, name: actor.name, email: actor.email } } });
      if (added.modifiedCount) await this.audit(id, actor, "invitation.accepted", invite._id);
    }
    await this.invites.updateOne({ _id: invite._id }, { $set: { acceptedAt: new Date() } });
    return { organizationId: invite.organizationId };
  }
}
