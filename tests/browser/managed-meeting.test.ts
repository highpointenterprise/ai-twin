import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { chromiumExecutable } from "../../server/meetings/browser-driver";
import { chromium } from "playwright";
import { env } from "../../lib/env";
import { ManagedMeetingTransport } from "../../server/meetings/managed-transport";
import { ManagedMeetingDriver } from "../../server/meetings/managed-driver";
import type { ManagedMeetingApi } from "../../server/meetings/managed-api";
import { meetingInputSchema, type MeetingRecord } from "../../lib/meetings";

const until = async (check: () => boolean, timeout = 10000) => {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() > deadline) throw new Error("Condition timed out"); await new Promise(resolve => setTimeout(resolve, 25)); }
};

test("managed meeting page sends microphone audio and acknowledges speech after playback; interruption cancels old marks", async t => {
  let pageUrl = "", leaveCount = 0;
  const api = { create: async (_: unknown, url: string) => { pageUrl = url; return "00000000-0000-4000-8000-000000000002"; }, leave: async () => { leaveCount++; } } as unknown as ManagedMeetingApi;
  const transport = new ManagedMeetingTransport(() => new ManagedMeetingDriver(api));
  const app = express().use(transport.router());
  const server = createServer(app), wss = transport.attach(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const original = env.PUBLIC_BASE_URL;
  env.PUBLIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => { env.PUBLIC_BASE_URL = original; wss.close(); server.close(); });
  const browser = await chromium.launch({ executablePath: chromiumExecutable(), headless: true, chromiumSandbox: false, args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
  t.after(() => browser.close());
  const driver = transport.create(); t.after(() => driver.close());
  const record: MeetingRecord = { ...meetingInputSchema.parse({ agentId: "00000000-0000-4000-8000-000000000001", meetingUrl: "https://meet.google.com/abc-defg-hij" }), id: "00000000-0000-4000-8000-000000000001", displayName: "Test AI", phase: "joining", createdAt: 0, updatedAt: 0 };
  const marks: string[] = [], errors: Error[] = []; let incoming = 0;
  const joining = driver.join(record, { onWaiting: () => {}, onAudio: () => { incoming++; }, onMark: name => marks.push(name), onError: error => errors.push(error), onEnded: () => {} }, new AbortController().signal);
  void joining.catch(() => {});
  await until(() => !!pageUrl);
  const page = await browser.newPage();
  await page.goto(pageUrl);
  await joining;
  await until(() => incoming > 2);
  assert.equal(new URL(page.url()).hash, "", "session token is removed from browser history");
  const pcm = Buffer.alloc(24000 * 2 / 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i * Math.PI * 2 * 440 / 24000) * 12000), i * 2);
  const start = Date.now(); driver.output.audio(pcm.toString("base64")); driver.output.mark("first");
  await until(() => marks.length > 0);
  assert.ok(Date.now() - start >= 450, "playback is acknowledged after audio, not receipt");
  driver.output.audio(pcm.toString("base64")); driver.output.mark("cancelled"); driver.output.clear();
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.deepEqual(marks, ["first"]);
  assert.deepEqual(errors, []);
  await driver.close(); assert.equal(leaveCount, 1);
});
