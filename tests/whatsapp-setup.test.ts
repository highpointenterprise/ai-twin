import { test } from "node:test";
import assert from "node:assert/strict";
import { setupDiagnostics } from "../server/whatsapp/setup-diagnostics";

test("WhatsApp setup reports connection blockers separately from voice warnings without values", () => {
  const missing = setupDiagnostics({});
  assert.equal(missing.checks.filter(c => c.scope === "connection" && !c.ok).length, 4);
  const config = { META_APP_ID: "private-app-id", META_APP_SECRET: "private-app-secret",
    META_WHATSAPP_CONFIG_ID: "private-config-id", META_WEBHOOK_VERIFY_TOKEN: "private-verification-token".repeat(2),
    WHATSAPP_TURN_URL: "https://not-a-relay.example", WHATSAPP_TURN_USERNAME: "private-username", WHATSAPP_TURN_CREDENTIAL: "private-password" };
  const result = setupDiagnostics(config);
  assert.ok(result.checks.filter(c => c.scope === "connection").every(c => c.ok));
  assert.equal(result.checks.find(c => c.name === "WHATSAPP_TURN_URL")?.ok, false);
  assert.ok(Number.isFinite(Date.parse(result.checkedAt)));
  for (const value of Object.values(config)) assert.equal(JSON.stringify(result).includes(value), false);
  assert.equal(setupDiagnostics({ ...config, META_WEBHOOK_VERIFY_TOKEN: "short" }).checks.find(c => c.name === "META_WEBHOOK_VERIFY_TOKEN")?.ok, false);
  assert.ok(setupDiagnostics({ ...config, WHATSAPP_TURN_URL: "turn:relay.example:3478" }).checks.every(c => c.ok));
});
