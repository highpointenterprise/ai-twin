import type { WhatsAppSetupDiagnostics } from "../../lib/whatsapp";

export function setupDiagnostics(config: Record<string, string | undefined> = process.env): WhatsAppSetupDiagnostics {
  const present = (key: string) => !!config[key];
  const check = (name: string, scope: "connection" | "voice", ok: boolean, message: string) => ({
    name, scope, ok, message: ok ? "Loaded by the running backend." : message,
  });
  return {
    checkedAt: new Date().toISOString(),
    checks: [
      ...["META_APP_ID", "META_APP_SECRET", "META_WHATSAPP_CONFIG_ID"].map(name =>
        check(name, "connection", present(name), "Missing from the running backend. Configure it and redeploy.")),
      check("META_WEBHOOK_VERIFY_TOKEN", "connection", (config.META_WEBHOOK_VERIFY_TOKEN?.length ?? 0) >= 32,
        "Missing or shorter than 32 characters. Use the same token in the backend and Meta webhook settings."),
      check("WHATSAPP_TURN_URL", "voice", /^turns?:/.test(config.WHATSAPP_TURN_URL ?? ""),
        "Missing or invalid: expected a turn: or turns: address. This does not block Meta connection."),
      ...["WHATSAPP_TURN_USERNAME", "WHATSAPP_TURN_CREDENTIAL"].map(name =>
        check(name, "voice", present(name), "Missing from the running backend. This does not block Meta connection.")),
    ],
  };
}
