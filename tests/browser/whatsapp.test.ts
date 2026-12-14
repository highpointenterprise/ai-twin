import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { Router } from "express";
import { chromium } from "playwright";
import { authFixture } from "../auth-fixture";
import { finishSignup } from "./auth-helpers";
import { agent, harness } from "../helpers";
import { AgentStore } from "../../server/store/agents";
import { WhatsAppService } from "../../server/whatsapp/service";
import { whatsappAdmin } from "../../server/whatsapp/routes";

test("WhatsApp setup guide persists, reopens and supports responsive disconnected workflows", { skip: !process.env.TEST_MONGODB_URI, timeout: 120000 }, async t => {
  const model = harness(); model.session.close();
  const agents = new AgentStore(agent());
  const fixture = await authFixture(async db => {
    const router = Router();
    router.use((req, res, next) => whatsappAdmin(new WhatsAppService(db, db, res.locals.user.id, agents, model.deps))(req, res, next));
    return { store: agents, whatsappRouter: router };
  });
  t.after(fixture.close);
  const portReservation = createServer().listen(0, "127.0.0.1"); await new Promise<void>(r => portReservation.once("listening", r));
  const port = (portReservation.address() as { port: number }).port; await new Promise<void>(r => portReservation.close(() => r()));
  const base = `http://127.0.0.1:${port}`, errors: string[] = []; let logs = "";
  const web = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], { env: { ...process.env, NODE_ENV: "production", NEXTAUTH_URL: base, NEXTAUTH_SECRET: randomBytes(32).toString("hex"), AUTH_API_SECRET: fixture.clientSecret, BACKEND_API_URL: fixture.url }, stdio: ["ignore", "pipe", "pipe"] });
  web.stdout.on("data", data => { logs += String(data); }); web.stderr.on("data", data => { logs += String(data); });
  t.after(async () => { if (web.exitCode === null) { const closed = new Promise<void>(r => web.once("exit", () => r())); web.kill("SIGTERM"); await closed; } });
  let ready = false;
  for (let i = 0; i < 100; i++) { if (web.exitCode !== null) throw new Error(logs); try { if ((await fetch(`${base}/login`)).ok) { ready = true; break; } } catch {} await new Promise(r => setTimeout(r, 100)); }
  assert.ok(ready, logs);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined), headless: true, args: ["--no-sandbox"] }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } }); page.setDefaultTimeout(15000); page.on("pageerror", e => errors.push(e.message));
  await page.goto(`${base}/signup`);
  await page.getByLabel("Full name").fill("WhatsApp owner"); await page.getByLabel("Email address").fill("whatsapp@example.com");
  await page.getByLabel("Password", { exact: true }).fill("WhatsApp test password!"); await page.getByLabel("Confirm password").fill("WhatsApp test password!");
  await page.getByRole("checkbox", { name: /terms of service/i }).check(); await page.getByRole("button", { name: "Create account", exact: true }).click();
  await finishSignup(page, base, fixture, "WhatsApp test password!");
  await page.getByRole("link", { name: "WhatsApp Agent", exact: true }).click();
  await page.getByRole("region", { name: "WhatsApp setup guide" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Connect with Meta", exact: true }).isDisabled(), true);
  for (let i = 0; i < 5; i++) { await page.getByRole("button", { name: "Continue", exact: true }).click(); await page.getByText(`STEP ${i + 2} OF 6`, { exact: true }).waitFor(); }
  await page.getByRole("button", { name: "Finish guide" }).click(); await page.getByRole("region", { name: "WhatsApp setup guide" }).waitFor({ state: "hidden" });
  await page.reload(); await page.getByRole("heading", { name: "Your number. Your customers." }).waitFor(); assert.equal(await page.getByRole("region", { name: "WhatsApp setup guide" }).count(), 0);
  await page.getByRole("button", { name: "Show setup guide" }).click(); await page.getByRole("heading", { name: "Prepare your business" }).waitFor();
  await page.screenshot({ path: "/tmp/whatsapp-dashboard-desktop.png", fullPage: true });
  await page.getByRole("button", { name: "Dismiss for now" }).click();
  await page.getByRole("tab", { name: "Inbox", exact: true }).click(); await page.getByRole("heading", { name: "Send a message", exact: true }).waitFor();
  await page.getByLabel("Message type", { exact: true }).selectOption("template"); assert.match(await page.getByLabel("Message content (Meta JSON format)").inputValue(), /approved_template_name/);
  await page.getByRole("tab", { name: "Features & eligibility" }).click(); await page.getByText("Outgoing calling and permissions", { exact: true }).click(); await page.getByText(/Meta excludes business-initiated calls from US business numbers/).waitFor();
  await page.getByRole("tab", { name: "Activity", exact: true }).click(); await page.getByRole("heading", { name: "WhatsApp calls", exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Show setup guide" }).click();
  await page.screenshot({ path: "/tmp/whatsapp-dashboard-mobile.png", fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.deepEqual(errors, []);
});
