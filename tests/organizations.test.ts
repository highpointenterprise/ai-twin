import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import express from "express";
import { AuthStore } from "../server/auth/store";
import { requireUser } from "../server/auth/routes";
import { organizationRoutes } from "../server/organizations/routes";
import { assistantPermissions, permitted } from "../server/organizations/permissions";
import { viewOnly } from "../lib/organizations";
import { ApiKeyDirectory } from "../server/api/v1/auth/key-directory";
import { ApiKeyStore } from "../server/api/v1/auth/api-keys";
import { verifyGoogleIdentity } from "../server/auth/google";

test("permissions fail closed and protect nested Live prompts separately", () => {
  const access = viewOnly();
  assert.equal(permitted(access, "GET", "/api/agents"), true);
  assert.equal(permitted(access, "POST", "/api/create-call"), false);
  assert.equal(permitted(access, "PUT", "/api/integrations/twilio"), false);
  assert.equal(permitted(access, "GET", "/api/diagnostics"), false);
  assert.equal(permitted(access, "POST", "/api/whatsapp/connect"), false);
  assert.deepEqual(assistantPermissions({ liveConfig: { speakerPrompt: "old", voice: "ash" } }, { liveConfig: { speakerPrompt: "new", voice: "ash" } }), ["prompts"]);
  access.permissions.prompts = true;
  assert.equal(permitted(access, "PUT", "/api/agents/id", ["prompts"]), true);
  assert.equal(permitted(access, "PUT", "/api/agents/id", ["prompts", "settings"]), false);
  assert.equal(permitted(access, "POST", "/api/future-endpoint"), false);
  const creator = viewOnly(); creator.permissions.assistants = true;
  assert.equal(permitted(creator, "POST", "/api/agents", []), true);
  assert.equal(permitted(creator, "POST", "/api/agents", ["prompts"]), false);
  assert.equal(permitted(creator, "POST", "/api/agents", ["settings"]), false);
});

test("unsigned Google tokens never authenticate", async () => {
  const before = process.env.GOOGLE_CLIENT_ID; process.env.GOOGLE_CLIENT_ID = "test-client";
  try { await assert.rejects(verifyGoogleIdentity(`${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.e30.signature`)); }
  finally { if (before === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = before; }
});

test("organization boundaries, invitation permissions, revocation, codes, and legacy namespaces", { skip: !process.env.TEST_MONGODB_URI }, async t => {
  const client = await new MongoClient(process.env.TEST_MONGODB_URI!).connect();
  const db = client.db(`org_test_${randomUUID().replaceAll("-", "")}`), store = new AuthStore(db, randomBytes(32).toString("hex"));
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  await store.initialize();
  async function user(email: string) { const u = await store.signup({ name: email, email, password: "long-enough-test-password" }); const code = await store.issueCode(email); return store.verifyCode(code.challengeId, code.mail!.token); }
  const a = await user("owner@example.com"), b = await user("member@example.com"), c = await user("outsider@example.com");
  assert.equal(a.user.organization!.id, a.user.id);
  const extra = await store.organizations.create(a.user, { name: "Second", billingEmail: a.user.email });
  await assert.rejects(store.organizations.context(b.user.id, extra.id));
  await store.migrateOrganizations(); await store.migrateOrganizations();
  assert.equal(await db.collection("organizations").countDocuments(), 4);
  const invite = await store.organizations.invite(a.user.id, a.user, { email: b.user.email, allOwned: true, ...viewOnly() });
  await assert.rejects(store.organizations.accept(c.user, invite.token));
  await store.organizations.accept(b.user, invite.token);
  assert.equal((await store.organizations.context(b.user.id, extra.id)).role, "user");
  await assert.rejects(store.organizations.updateMember(a.user.id, b.user, a.user.id, viewOnly()));
  await assert.rejects(store.organizations.updateMember(a.user.id, a.user, a.user.id));
  const inviter = viewOnly(); inviter.permissions.invite = true;
  await store.organizations.updateMember(a.user.id, a.user, b.user.id, inviter);
  await assert.rejects(store.organizations.invite(a.user.id, b.user, { email: c.user.email, role: "admin", permissions: viewOnly().permissions, allOwned: false }));
  await assert.rejects(store.organizations.invite(a.user.id, b.user, { email: c.user.email, ...viewOnly(), allOwned: true }));
  const all = viewOnly(); all.permissions.apiKeys = true;
  await store.organizations.updateMember(a.user.id, a.user, b.user.id, all);
  const keys = new ApiKeyStore(db, a.user.id, new ApiKeyDirectory(db)); await keys.initialize();
  const key = await keys.issue("Member key", b.user.id);
  assert.equal((await keys.verify(key.key))!.access!.role, "user");
  await store.organizations.updateMember(a.user.id, a.user, b.user.id);
  assert.equal(await keys.verify(key.key), undefined);
  await store.organizations.accept(b.user, invite.token);
  await assert.rejects(store.organizations.context(b.user.id, a.user.id));
  const app = express().use(requireUser(store)).use("/api/organizations", organizationRoutes(store));
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.equal((await fetch(`${url}/api/organizations/${extra.id}/team`, { headers: { Authorization: `Bearer ${c.token}`, "X-Organization-ID": extra.id } })).status, 403);
  assert.equal((await fetch(`${url}/api/organizations/${extra.id}/activity`, { headers: { Authorization: `Bearer ${b.token}`, "X-Organization-ID": extra.id } })).status, 403);
  await store.switchOrganization(a.user.id, extra.id);
  assert.equal((await store.userForSession(a.token))!.organization!.id, extra.id);
  const pending = await store.signup({ name: "Code", email: "code@example.com", password: "long-enough-test-password" });
  const issued = await store.issueCode(pending.email);
  const record = await db.collection("verification_codes").findOne({ userId: pending.id });
  assert.equal(JSON.stringify(record).includes(issued.mail!.token), false);
  const results = await Promise.allSettled([store.verifyCode(issued.challengeId, issued.mail!.token), store.verifyCode(issued.challengeId, issued.mail!.token)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const locked = await store.signup({ name: "Locked", email: "locked@example.com", password: "long-enough-test-password" });
  const attempt = await store.issueCode(locked.email);
  const wrong = attempt.mail!.token === "000000" ? "000001" : "000000";
  for (let n = 0; n < 5; n++) await assert.rejects(store.verifyCode(attempt.challengeId, wrong));
  await assert.rejects(store.verifyCode(attempt.challengeId, attempt.mail!.token));
  const rows = await store.organizations.activity(a.user.id, { page: 1 });
  assert.ok(rows.entries.length > 0);
  assert.equal(JSON.stringify(rows).includes(invite.token), false);
});

test("Google verifies signature, audience, issuer, verified email, and expiry", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = { ...pair.publicKey.export({ format: "jwk" }), kid: "test-google-key", alg: "RS256" };
  const originalFetch = globalThis.fetch, before = process.env.GOOGLE_CLIENT_ID;
  process.env.GOOGLE_CLIENT_ID = "test-client";
  globalThis.fetch = async () => Response.json({ keys: [key] });
  const payload = { iss: "https://accounts.google.com", aud: "test-client", sub: "google-subject", email: "verified@example.com", email_verified: true, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 };
  function token(body: Record<string, unknown>) { const raw = `${Buffer.from(JSON.stringify({ alg: "RS256", kid: key.kid })).toString("base64url")}.${Buffer.from(JSON.stringify(body)).toString("base64url")}`; return `${raw}.${sign("RSA-SHA256", Buffer.from(raw), pair.privateKey).toString("base64url")}`; }
  try {
    assert.equal((await verifyGoogleIdentity(token(payload))).email, payload.email);
    for (const changes of [{ aud: "another-client" }, { email_verified: false }, { iss: "https://attacker.invalid" }, { exp: 1 }, { iat: Date.now() / 1000 + 120 }]) await assert.rejects(verifyGoogleIdentity(token({ ...payload, ...changes })));
    const valid = token(payload); await assert.rejects(verifyGoogleIdentity(valid.slice(0, -20) + "x".repeat(20)));
  } finally { globalThis.fetch = originalFetch; if (before === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = before; }
});

test("Google accounts get a private organization without preserving an unverified password", { skip: !process.env.TEST_MONGODB_URI }, async t => {
  const client = await new MongoClient(process.env.TEST_MONGODB_URI!).connect();
  const db = client.db(`google_test_${randomUUID().replaceAll("-", "")}`), store = new AuthStore(db, randomBytes(32).toString("hex"));
  t.after(async () => { await db.dropDatabase(); await client.close(); }); await store.initialize();
  const first = await store.googleLogin({ sub: "google-first", email: "google@example.com", name: "Google User" });
  assert.equal(first.user.emailVerified, true); assert.equal(first.user.organization!.id, first.user.id);
  const again = await store.googleLogin({ sub: "google-first", email: "changed-at-google@example.com", name: "Google User" });
  assert.equal(again.user.id, first.user.id);
  const pending = await store.signup({ email: "pending@example.com", name: "Pending", password: "Unverified attacker password" });
  const claimed = await store.googleLogin({ sub: "google-owner", email: pending.email, name: "Verified owner" });
  assert.equal(claimed.user.id, pending.id);
  assert.equal(await store.login(pending.email, "Unverified attacker password"), null);
  await db.collection("users").updateOne({ email: first.user.email }, { $set: { mfaSecret: "MFA is enabled" } });
  await assert.rejects(store.googleLogin({ sub: "google-first", email: first.user.email, name: first.user.name }));
  const ordinary = await store.signup({ name: "Short session", email: "short@example.com", password: "An ordinary test password" });
  const link = await store.issueLink(ordinary.email, "verify"); await store.consumeLink("verify", link!.token);
  const short = await store.login(ordinary.email, "An ordinary test password", undefined, "test-browser", false);
  assert.ok(Date.parse(short!.expiresAt) - Date.now() <= 12 * 3600000);
  assert.ok(Date.parse(short!.expiresAt) - Date.now() > 11 * 3600000);
});
