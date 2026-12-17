import { z } from "zod";
export const whatsappDocs = "https://developers.facebook.com/documentation/business-messaging/whatsapp";
export const whatsappSettingsSchema = z.object({
  voiceEnabled: z.boolean().default(false), textEnabled: z.boolean().default(false),
  voiceAssistantId: z.string().uuid().nullable().default(null), textAssistantId: z.string().uuid().nullable().default(null),
  markRead: z.boolean().default(true), typingIndicator: z.boolean().default(true),
}).strict();
export type WhatsAppSettings = z.infer<typeof whatsappSettingsSchema>;
export interface WhatsAppSetupDiagnostics {
  checkedAt: string;
  checks: { name: string; scope: "connection" | "voice"; ok: boolean; message: string }[];
}
export interface WhatsAppStatus {
  connected: boolean; needsAttention: boolean; phoneNumberId?: string; displayNumber?: string; verifiedName?: string;
  settings: WhatsAppSettings; guideStep: number; guideCompletedAt: string | null;
  platformReady: boolean; callingTransportReady: boolean;
  setupDiagnostics?: WhatsAppSetupDiagnostics;
}
export const whatsappSendSchema = z.object({
  to: z.string().regex(/^\d{6,16}$/),
  type: z.enum(["text", "template", "image", "audio", "video", "document", "sticker", "interactive", "location", "contacts", "reaction"]),
  content: z.union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown())).min(1).max(20)]),
  replyTo: z.string().min(1).max(300).optional(), requestId: z.string().uuid(),
}).strict().superRefine((v, ctx) => {
  if ((v.type === "contacts") !== Array.isArray(v.content)) ctx.addIssue({ code: "custom", message: "Contacts requires an array; other message types require an object." });
  if (v.type === "text" && !z.object({ body: z.string().min(1).max(4096), preview_url: z.boolean().optional() }).strict().safeParse(v.content).success) ctx.addIssue({ code: "custom", message: "Text must contain a body of 1–4096 characters." });
  if (v.type === "template" && !z.object({ name: z.string().min(1).max(512), language: z.object({ code: z.string().min(2).max(20) }) }).safeParse(v.content).success) ctx.addIssue({ code: "custom", message: "Templates require a name and language code." });
  if (["image", "audio", "video", "document", "sticker"].includes(v.type) && !z.object({ id: z.string().regex(/^\d+$/).optional(), link: z.url().refine(v => v.startsWith("https://")).optional() }).refine(v => !!v.id !== !!v.link).safeParse(v.content).success) ctx.addIssue({ code: "custom", message: "Media requires a Meta media ID or public HTTPS link." });
});
export type WhatsAppSend = z.infer<typeof whatsappSendSchema>;
export const whatsappGuide = [
  { title: "Prepare your business", text: "You need a Meta business portfolio, administrator access, your business website and a phone number you can verify by SMS or voice. Meta may require business verification and a payment method.", path: "/embedded-signup/overview" },
  { title: "Choose a number", text: "Use a number you own. This connection supports Cloud API numbers. Existing WhatsApp Business app numbers need an eligible coexistence or migration flow; do not delete an existing account to experiment. App coexistence is not enabled in this integration.", path: "/business-phone-numbers/phone-numbers" },
  { title: "Connect through Meta", text: "Click Connect with Meta, sign in as a business administrator, choose your WhatsApp business account and number, and grant access. The platform must first finish its Meta app setup. Your access token is encrypted on the server and never shown in the dashboard.", path: "/embedded-signup/overview" },
  { title: "Choose your agents", text: "Choose separate assistants for voice and text, then enable either or both. Voice reuses the selected assistant’s Classic or Live mode. Text uses its system prompt and reasoning model. Edit these assistants in the existing assistant builder.", path: "/cloud-api/overview" },
  { title: "Check feature eligibility", text: "Incoming calling requires a calling-enabled Cloud API number and Meta eligibility. Business-initiated calling is unavailable from US business numbers. Permission requests cannot override this restriction. Outside a customer’s 24-hour service window, messages require an approved template and appropriate consent.", path: "/calling" },
  { title: "Test before enabling clients", text: "Test an incoming message, an approved template, delivery receipts, and a real incoming call in each enabled voice mode. Review activity and errors here. Finishing this guide does not connect your number or activate an agent. You can reopen this guide at any time.", path: "/webhooks/overview" },
] as const;
export const whatsappCapabilities = [
  ["Text replies", "Connected account", "Replies inside the 24-hour service window using your text assistant. Human review is recommended before enabling automation."],
  ["Templates", "Meta approval", "Create templates, check approval status, and send approved templates with the right language and parameters. Obtain opt-in for proactive messages."],
  ["Media, contacts and location", "Supported message types", "Send images, audio, video, documents, stickers, locations and contacts. Use a Meta media ID or HTTPS link. Automatic media understanding is not enabled."],
  ["Buttons, lists, replies and reactions", "Message-type limits", "Use interactive messages and approved template components. Meta validates button counts, content and availability."],
  ["Typing and read receipts", "Optional", "Enable typing and mark-read actions independently of voice. Delivery status arrives through signed webhooks; consumer privacy settings can affect read receipts."],
  ["Incoming calling", "Meta eligibility + media transport", "Classic and Live use the same assistant builder. Production calling has Meta account and messaging-limit requirements. A TURN relay is required for this deployment."],
  ["Outgoing calling and permissions", "Unavailable for US business numbers", "Not enabled here. Meta excludes business-initiated calls from US business numbers; a permission grant does not remove that restriction."],
  ["Call hours and visibility", "Calling settings", "Configure supported call icon, hours, holiday and visibility settings through the calling settings editor after Meta enables calling."],
  ["Flows", "Additional Meta setup", "List and create Flow drafts. Validation, assets, publishing, encrypted data-exchange endpoints and production testing must be completed in WhatsApp Manager."],
  ["Catalogs and commerce", "Account and market eligibility", "Set up a catalog in Commerce Manager. Eligible accounts can send supported interactive product messages. Native payments are market-specific and are not enabled here."],
  ["Business profile", "Management permission", "View and update your description, address, contact email and website through the business profile editor."],
  ["Video, screen sharing and telephony tools", "Not enabled", "Do not assume every telephone tool or planned rich-calling feature is available on WhatsApp. Telephone transfer, keypad tools and automatic WhatsApp recordings are not enabled in this integration."],
] as const;
