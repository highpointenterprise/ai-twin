import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { meetingLink } from "../lib/meeting-links";
import { verifyMeetingWebhook } from "../server/meetings/managed-auth";
import { AvatarCatalog } from "../server/meetings/avatar-catalog";
import { ManagedMeetingApi } from "../server/meetings/managed-api";
import { ManagedMeetingDriver } from "../server/meetings/managed-driver";
import { meetingInputSchema, type MeetingRecord } from "../lib/meetings";
import { env } from "../lib/env";

const id = "00000000-0000-4000-8000-000000000001";
const meeting: MeetingRecord = { ...meetingInputSchema.parse({ agentId: id, meetingUrl: "https://meet.google.com/abc-defg-hij" }), id, displayName: "Assistant (AI)", phase: "joining", createdAt: 0, updatedAt: 0 };

test("meeting links allow supported invitations without accepting lookalike hosts or arbitrary URLs", () => {
  assert.equal(meetingLink("https://us02web.zoom.us/j/12345678901?pwd=abc&tracking=discard").url, "https://us02web.zoom.us/j/12345678901?pwd=abc");
  assert.equal(meetingLink("https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=abc").platform, "microsoft_teams");
  assert.equal(meetingLink("https://teams.live.com/meet/123456789?p=xyz").platform, "microsoft_teams");
  for (const url of ["http://meet.google.com/abc-defg-hij", "https://zoom.us.evil.com/j/123456789", "https://evil.zoom.us@localhost/j/123456789", "https://zoom.us:8443/j/123456789", "https://teams.microsoft.com/redirect?url=http://127.0.0.1", "https://meet.google.com/lookup/private"]) assert.throws(() => meetingLink(url));
});

test("meeting callbacks require a valid signature over exact body and recent timestamp", () => {
  const secret = `whsec_${Buffer.from("test-secret-long-enough").toString("base64")}`, timestamp = String(Math.floor(Date.now() / 1000));
  const body = Buffer.from('{"event":"bot.done"}');
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`msg_id.${timestamp}.`).update(body).digest("base64");
  const headers = { "webhook-id": "msg_id", "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` };
  assert.equal(verifyMeetingWebhook(secret, headers, body), true);
  assert.equal(verifyMeetingWebhook(secret, headers, Buffer.from("{}")), false);
  assert.equal(verifyMeetingWebhook(secret, headers, body, Date.now() + 600000), false);
  assert.equal(verifyMeetingWebhook("", headers, body), false);
  assert.equal(verifyMeetingWebhook(secret, { ...headers, "webhook-signature": "v1,bad" }, body), false);
});

test("public avatar catalog paginates without following external next URLs and excludes expired/private data", async () => {
  const urls: string[] = [];
  const catalog = new AvatarCatalog(async input => {
    urls.push(String(input));
    return Response.json({ data: { next: urls.length === 1 ? "https://evil.example/next" : null, results: urls.length === 1 ? [{ id, name: "Public avatar", status: "ACTIVE", preview_url: "https://cdn.example/preview" }, { id: "00000000-0000-4000-8000-000000000002", name: "Expired", status: "ACTIVE", is_expired: true }] : [] } });
  });
  const first = await catalog.list(); first[0].name = "mutated";
  assert.equal((await catalog.list())[0].name, "Public avatar");
  assert.equal(urls.length, 2);
  assert.ok(urls.every(url => url.startsWith("https://api.liveavatar.com/v1/avatars/public?")));
});

test("managed bot uses custom webpage media, bounded duration, and no Google authentication", async t => {
  const before = env.RECALL_API_KEY; env.RECALL_API_KEY = "test-provider-key";
  t.after(() => { env.RECALL_API_KEY = before; });
  let payload: any;
  const api = new ManagedMeetingApi(async (_url, options) => { payload = JSON.parse(String(options?.body)); return Response.json({ id }); });
  await api.create(meeting, "https://api.example/meetings/agent/id#temporary-token");
  assert.equal(payload.output_media.camera.kind, "webpage");
  assert.equal(payload.output_media.audio, undefined);
  assert.equal(payload.automatic_leave.everyone_left_timeout.activate_after, 1);
  assert.equal(payload.automatic_leave.silence_detection.activate_after, 1);
  assert.equal(payload.variant.google_meet, "web_4_core");
  assert.equal(payload.google_meet, undefined);
  assert.equal(payload.automatic_leave.in_call_recording_timeout, meeting.maxDurationSeconds);
  await api.create({ ...meeting, avatarEnabled: true }, "https://api.example/agent#token");
  assert.equal(payload.output_media.camera.kind, "webpage");
  assert.equal(payload.output_media.audio, undefined);
});

test("managed media requires the unique session token and acknowledges playback before advancing", async () => {
  let pageUrl = "", leaves = 0;
  const api = { create: async (_meeting: MeetingRecord, url: string) => { pageUrl = url; return id; }, leave: async () => { leaves++; } } as unknown as ManagedMeetingApi;
  const driver = new ManagedMeetingDriver(api);
  const marks: string[] = [], audio: string[] = [];
  const joining = driver.join(meeting, { onWaiting: () => {}, onAudio: value => audio.push(value), onMark: name => marks.push(name), onEnded: () => {}, onError: () => {} }, new AbortController().signal);
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: () => {}, close: () => {}, ping: () => {} }) as unknown as WebSocket;
  assert.equal(driver.connect(socket, "wrong-token"), false);
  assert.equal(driver.connect(socket, new URL(pageUrl, "https://api.example").hash.slice(1)), true);
  assert.equal(driver.connect(socket, new URL(pageUrl, "https://api.example").hash.slice(1)), false);
  socket.emit("message", Buffer.from('{"type":"ready"}'));
  await joining;
  driver.output.mark("played");
  assert.deepEqual(marks, []);
  socket.emit("message", Buffer.from('{"type":"mark","name":"played"}'));
  socket.emit("message", Buffer.from('{"type":"mark","name":"played"}'));
  socket.emit("message", Buffer.from('{"type":"audio","audio":"AAAA"}'));
  assert.deepEqual(marks, ["played"]); assert.equal(audio.length, 1);
  await Promise.all([driver.close(), driver.close()]);
  assert.equal(leaves, 1);
  assert.equal(driver.connect(socket, new URL(pageUrl, "https://api.example").hash.slice(1)), false);
});

test("full capacity prevents provider charges and cancellation releases the reservation", async () => {
  let calls = 0, releases = 0;
  const api = { create: async () => { calls++; return id; }, leave: async () => {} } as unknown as ManagedMeetingApi;
  const driver = new ManagedMeetingDriver(api, { reserve: async () => false, release: async () => { releases++; } });
  await assert.rejects(driver.join(meeting, { onWaiting: () => {}, onAudio: () => {}, onMark: () => {}, onEnded: () => {}, onError: () => {} }, new AbortController().signal), /capacity/);
  await driver.close();
  assert.equal(calls, 0); assert.equal(releases, 1);
});

test("cancellation while creating a bot still leaves the bot exactly once", async () => {
  let resolve!: (id: string) => void; let leaves = 0;
  const driver = new ManagedMeetingDriver({ create: () => new Promise<string>(done => { resolve = done; }), leave: async () => { leaves++; } } as unknown as ManagedMeetingApi);
  const controller = new AbortController();
  const joined = driver.join(meeting, { onWaiting: () => {}, onAudio: () => {}, onMark: () => {}, onEnded: () => {}, onError: () => {} }, controller.signal);
  const assertion = assert.rejects(joined);
  controller.abort(); resolve(id);
  await assertion; await driver.close(); assert.equal(leaves, 1);
});

test("signed callbacks route only to the workspace in verified metadata", async t => {
  const { createServer } = await import("node:http");
  const { default: express } = await import("express");
  const { createWorkspaceGateway } = await import("../server/workspaces/gateway");
  const secret = `whsec_${Buffer.from("callback-test-secret").toString("base64")}`;
  const previous = env.RECALL_WEBHOOK_SECRET; env.RECALL_WEBHOOK_SECRET = secret;
  t.after(() => { env.RECALL_WEBHOOK_SECRET = previous; });
  let received = "", resolved = "";
  const upstream = createServer(express().post("/meetings/events", express.raw({ type: "application/json" }), (req, res) => { received = req.body.toString(); res.sendStatus(204); }));
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const gateway = createWorkspaceGateway({} as any, "test-secret-with-at-least-32-characters", { get: async owner => { resolved = owner; return { public: port, admin: port }; } });
  const server = createServer(gateway.publicApp);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/meetings/events`;
  const body = JSON.stringify({ event: "bot.in_waiting_room", data: { bot: { id, metadata: { workspaceUserId: id, meetingId: id } } } });
  assert.equal((await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body })).status, 401);
  assert.equal(resolved, "");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`msg.${timestamp}.${body}`).digest("base64");
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "webhook-id": "msg", "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` }, body });
  assert.equal(response.status, 204); assert.equal(resolved, id); assert.equal(received, body);
});
