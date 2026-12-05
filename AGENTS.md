# Agent guide: ai-twin

This guide describes the source tree reviewed at commit `38582f7` (whose application tree is identical to `004630b`). It is a navigation and implementation guide, not evidence of the current state of any deployed AWS resources. Recheck the referenced source before changing behavior. No credentials belong in this file.

## 1. Project purpose and working rules

This is a multi-user voice-agent application. Users configure assistants, model/transcriber/voice settings, tools, telephone numbers, call handling, server-event delivery, meetings, and account security in a Next.js dashboard. A separate Node.js backend runs telephone conversations and meeting agents, queues outbound calls, persists transcripts and diagnostics, processes recordings, and calculates usage/cost breakdowns.

The important boundary is the workspace: the authenticated user's UUID selects a separately namespaced worker, database, Redis keys, local directory, and object-storage prefix. A workspace ID is an identifier, never a substitute for authentication.

Rules for work in this repository:

- Preserve backend authorization and workspace isolation. Never repair missing ownership by automatically assigning legacy data to a new user.
- Keep frontend and backend separately deployable. Do not import backend secrets or server runtime modules into client components.
- Keep the frontend lightweight and follow existing reusable components. Do not add a large dependency for a small UI change.
- Preserve existing call, recording, transfer, meeting, and billing behavior when changing shared infrastructure.
- Use provider-independent product terminology; do not introduce competitor branding into code, API responses, database names, or UI.
- Do not add unnecessary README files, comments, documentation, or unrelated refactors.
- Never print credentials, bearer tokens, signed media capabilities, reset links, or raw environment files in logs or test output.
- A successful build or mocked test does not prove a real phone call or meeting works. Report what was actually verified.
- Follow the requested scope. A documentation-only task must not change application code or deploy a new backend.

## 2. Technology stack

`package.json` is shared by frontend and backend; this is not a package-workspace monorepo.

| Area | Implementation |
| --- | --- |
| Runtime/language | Node.js >=24, TypeScript, ES modules through the build/tooling |
| Frontend | Next.js 15 App Router, React 19, Tailwind CSS 4, small local UI primitives |
| Frontend authentication | NextAuth 4 Credentials provider and JWT session cookie; this is not the Auth.js v5 API |
| Backend | Express 4, `ws`, `tsx` development runner, esbuild production bundles |
| Validation | Zod for configuration/API schemas; AJV for function-tool argument schemas |
| Database | MongoDB native driver, direct collections and indexes; no ORM |
| Coordination | ioredis, custom Lua-backed call admission/leases, BullMQ artifact jobs |
| Storage/email | AWS SDK v3 S3 clients/presigning and SESv2; S3-compatible storage supported |
| Telephony/speech | Twilio, Deepgram, OpenAI-compatible model endpoints, ElevenLabs |
| Meetings | Recall managed bots, LiveAvatar LITE/LiveKit, browser media bridge; optional Playwright fallback |
| Audio | PCM/µ-law conversion, FFmpeg and FFprobe recording processing |
| Tests | Node test runner through `tsx`; Playwright browser tests |
| Deployment | Docker, GitHub Actions OIDC, ECR/ECS and deployment drain scripts |

Check the lockfile for exact versions. The old `aws` npm package is present, but the storage/email integrations use the explicit AWS SDK packages; do not infer architecture from that dependency name.

## 3. Repository map

### Root and frontend

| Path | Responsibility |
| --- | --- |
| `package.json`, `package-lock.json` | All scripts and dependencies; backend image also installs this package |
| `tsconfig.json` | Shared TypeScript configuration |
| `next.config.mjs`, `postcss.config.mjs`, `components.json` | Frontend/tooling configuration |
| `middleware.ts` | Security headers/CSP; not the main authentication boundary |
| `compose.yaml`, `infra/minio/Dockerfile` | Local MongoDB, Redis, and object-storage infrastructure |
| `app/layout.tsx`, `app/globals.css`, `app/error.tsx` | Application shell, styles, error boundary |
| `app/(auth)/` | Login/signup routes and layout |
| `app/(security)/` | Verification, resend, password reset, and email-change confirmation pages |
| `app/dashboard/page.tsx` | Server-side authenticated dashboard entry |
| `app/dashboard/dashboard.tsx` | Dashboard navigation and shared client state |
| `app/api/auth/[...nextauth]/route.ts` | NextAuth route handler |
| `app/api/signup/route.ts` | Signup proxy |
| `app/api/account-auth/[action]/route.ts` | Public account-recovery/verification actions |
| `app/api/account/[[...path]]/route.ts` | Authenticated account-management proxy |
| `app/api/backend/[...path]/route.ts` | Authenticated dashboard-to-backend proxy |
| `app/create-call/route.ts` | Session-authenticated convenience call proxy |
| `app/components/api.ts` | Dashboard API client helpers |
| `app/components/assistants/` | Assistant workspace, draft hook, editor, drawers, voice settings/library, summary cards, styles |
| `app/components/phone-numbers/` | Number management and purchase UI |
| `app/components/meetings-panel.tsx` | Meeting submission, state, avatar selection, logs |
| `app/components/calls-panel.tsx`, `call-log.tsx`, `use-call-trace.ts` | Call list/detail and paginated traces |
| `app/components/call-recordings.tsx`, `call-server-events.tsx` | Recording and webhook delivery views/actions |
| `app/components/billing-panel.tsx`, `diagnostics-panel.tsx` | Usage/pricing and operational diagnostics |
| `app/components/api-keys-panel.tsx`, `account-settings.tsx` | API key lifecycle and account security |
| `app/components/tool-editor.tsx`, `twilio-connection.tsx` | Tool configuration and private Twilio connection |
| `components/ui/` | Small shared button/input/card primitives |
| `types/` | Shared type augmentations |

An older `app/components/assistant-editor.tsx` coexists with the modular assistant editor. Follow imports from the active dashboard before editing an apparently similar component.

### Shared library

- `lib/types.ts`, `lib/config.ts`: internal types, assistant/tool configuration and validation.
- `lib/env.ts`: backend environment parsing/defaults, calling-readiness checks; evaluated on import.
- `lib/backend.ts`: server-only backend requests, origin validation, shared-secret auth and origin checks.
- `lib/auth-options.ts`, `lib/session.ts`, `lib/auth.ts`: NextAuth configuration, backend session validation and authentication helpers.
- `lib/request-body.ts`, `lib/json.ts`: bounded parsing utilities.
- `lib/token.ts`, `lib/twilio.ts`: signed context and telephony contracts.
- `lib/voice.ts`, `lib/meetings.ts`, `lib/meeting-links.ts`, `lib/phone-numbers.ts`: shared provider/UI contracts and validation.
- `lib/call-outcomes.ts`, `lib/call-trace.ts`, `lib/assistant-server.ts`: canonical outcome labels, trace contracts and server-event settings.

### Backend module map

| Path | Responsibility |
| --- | --- |
| `server/index.ts` | Gateway startup, root authentication infrastructure, recovery and shutdown |
| `server/worker.ts` | Per-workspace dependency assembly and process lifecycle |
| `server/workspaces/identity.ts` | Deterministic namespace and worker environment derivation |
| `server/workspaces/pool.ts` | Worker process startup, IPC, idle eviction, failure backoff |
| `server/workspaces/gateway.ts` | Authenticated HTTP routing and workspace media/webhook forwarding |
| `server/auth/` | Password hashing, encrypted data, sessions/MFA, account routes, email outbox |
| `server/api/v1/` | Public API schemas, mappers, services, repositories, API keys and routes |
| `server/http/routes.ts`, `server/http/media.ts` | Dashboard APIs, provider callbacks and media WebSockets |
| `server/core/` | Runtime ports/interfaces, schemas and errors |
| `server/calls/` | Durable dispatcher, launcher, recovery, variable injection, call detection, beep/ringback detection |
| `server/engine/` | Conversation state, turn policy, prompting, memory, standard/realtime session implementations |
| `server/providers/` | Twilio/numbers/settings, Deepgram, ElevenLabs, model routing/OpenAI and networking |
| `server/speech/` | Audio conversion, segmentation, playback timing/gating, preview, opening preparation/cache, TTS capacity |
| `server/dtmf/` | Keypad execution, handoff/resume and diagnostics |
| `server/tools/` | Tool registry/definitions and validated function execution |
| `server/transfers/` | Cold/warm transfers, consultation, acceptance, TwiML and callback coordination |
| `server/store/` | Runtime-facing assistants, calls, contexts and credential stores |
| `server/storage/` | Mongo persistence, Redis coordination, S3 objects, artifact jobs, transfers and recording derivatives |
| `server/phone-numbers/` | Number ownership/configuration, purchase journal and routing orchestration |
| `server/recordings/` | Provider recording requests, recovery, downloads and derivative processing |
| `server/webhooks/` | End-of-call payload builder, durable outbox, secure HTTP delivery |
| `server/billing/` | Usage meters, provider reconciliation, pricing snapshots, cost calculation and report routes |
| `server/observability/` | Persisted call trace, diagnostics and metrics |
| `server/runtime/` | Resource monitor, readiness/liveness and deployment drain state |
| `server/meetings/` | Join orchestration, stores/journal, managed provider, avatar catalog/session and routes |
| `server/meetings/browser/` | Browser-side media and avatar playback bridge |
| `server/Dockerfile` | Production Node image with FFmpeg, non-root user and backend bundles |
| `scripts/` | Storage initialization/migration, API-key issuing and legacy interactive meeting login |
| `tests/`, `tests/browser/` | Unit/integration and browser suites |
| `.github/workflows/deploy.yml` | Validation, image build and ECS deployment |
| `.github/scripts/` | Task definition preparation and drain/resume deployment gate |
| `docs/`, `README.md` | Supplementary material; source is authoritative when these disagree |

## 4. Runtime architecture and boundaries

### Frontend to backend

The browser talks to same-origin Next.js routes. Next.js validates its session and forwards the backend session credential to the separate backend. `BACKEND_API_URL` is a server-only origin, not a browser environment variable and not an origin with `/api` appended. Production backend origins require HTTPS except allowed localhost development cases.

NextAuth's encrypted JWT cookie contains the backend token and expiry. The public session exposes the user identity/expiry, not the backend token. `lib/session.ts` validates against the backend rather than trusting a cookie's user ID indefinitely. Logout revokes the backend session.

`app/api/backend/[...path]/route.ts` rejects unsafe path segments, requires same-origin checks for mutations, bounds request bodies, and applies route-dependent timeouts. It reads JSON responses before forwarding rather than leaving a timed-out upstream body attached to a response stream. Large artifacts and time-sensitive provider operations require careful handling; do not simply increase every timeout.

### Gateway and workspace workers

`server/index.ts` listens on public port 8080 and admin port 8081 by default. The root process owns authentication and a `WorkspacePool`; it forks `server/worker.ts` per user. Workers listen on dynamically selected loopback ports and report readiness/activity over IPC.

`identity.ts` derives namespaces from the root database name and validated user UUID. Workspace databases use a legacy `workspace_...` or compact `ws_...` format. Redis, `.data/workspaces/<userId>/`, and `workspaces/<userId>/` object prefixes isolate tenant state. Worker stream/encryption keys are derived from root secrets. Worker dotenv loading is disabled; configuration is passed explicitly.

Worker environments remove inherited Twilio credentials, `TOOL_*`, Google browser-state paths, default voice/avatar identifiers where specified in `identity.ts`. User Twilio credentials come from encrypted workspace storage. Do not assume a gateway environment variable automatically reaches a worker.

The gateway authenticates dashboard sessions or public API keys before selecting the workspace. Public workspace callback URLs still require their own Twilio/signature/media checks. The worker repeats authorization for admin routes. Cross-user resource IDs must fail at the backend even if the UI never presents them.

Each worker assembles Mongo repositories, Redis coordination, object storage, telephony/speech providers, call dispatch, recordings, billing, event delivery, transfers and meetings. Startup checks include object-store bucket access. Root recovery periodically discovers workspaces with unfinished durable work and starts workers to reconcile it.

### Runtime engine selection

The production worker constructs the standard STT → LLM → TTS conversation pipeline (with a separate consultation path for warm transfers). `realtime-session.ts` and `openai-realtime.ts` exist, but their presence does not mean the deployed worker selects realtime sessions. Verify the session factory before promising new engine support.

## 5. Core workflows

### Signup, login and account management

1. The frontend account route forwards a bounded request using the backend shared secret.
2. `server/auth/routes.ts` validates input and rate limits sensitive actions.
3. `store.ts` persists the user and hashed, expiring verification/reset challenges; `mail.ts` queues encrypted email content for SES delivery.
4. Verification enables normal login. Login verifies the password and, when enabled, TOTP/recovery code, then creates an opaque backend session.
5. NextAuth stores the backend credential in its protected cookie. Dashboard and API routes validate it server-side.
6. Password, email, MFA and session changes enforce their own checks and invalidate sessions/auth versions as implemented.

Signup and email recovery depend on configured email delivery. There is no intended production bypass that marks users verified merely to make local login convenient.

### Assistant configuration and variables

The modular editor saves validated internal assistant configuration. Public API schemas/mappers translate the public contract into that representation. Assistant settings include model, transcriber, voice, prompt/opening, call-handling behavior, tools and server-event configuration; do not confuse an internal agent with its external API shape.

`server/calls/variables.ts` performs per-call replacement of `{{key}}` placeholders using safe own-property lookup and bounded scalar values. Name aliases and custom fields are normalized by call services. Required unresolved/null values are rejected; nested variable interpolation is not an unrestricted template engine. The rendered call configuration is a snapshot, not a mutation of the saved assistant. Prompt, opening, voicemail and screening-related text must be considered together.

### Connect Twilio, import/purchase, assign

The user saves Twilio credentials through the authenticated integration endpoint. Credentials are encrypted and never returned as a plaintext token. Number operations use that user's account. Sync/import and purchase store owner-linked number details; purchases have a durable journal because a provider timeout does not prove purchase failure.

Assignment validates assistant ownership and updates Twilio's voice webhook to the workspace inbound endpoint. Conflicting application/trunk routing is cleared where required by the provider update. Changing a callback domain requires updating provider routing, not just editing frontend configuration.

### Outbound calls and queue

1. A session or API key identifies the workspace; schemas validate phone numbers, assistant, overrides, schedule and idempotency.
2. `server/api/v1/services/calls.ts` persists a `call_requests` record before dispatch.
3. `server/calls/dispatcher.ts` uses Redis admission/leases to enforce per-workspace/global capacity, start-rate limits, scheduling and drain state.
4. `launcher.ts` prepares signed call context and opening audio, creates the Twilio call, then binds the provider SID to the internal call UUID.
5. Twilio fetches TwiML and connects its media stream to the public workspace WebSocket.
6. The session runs recognition, model/tool decisions and synthesized playback. Status/media callbacks update lifecycle state.
7. Finalization persists usage, trace and outcome, releases capacity and schedules artifacts, recording processing, billing and end-of-call event delivery.

`recovery.ts` reconciles stale/ambiguous work after failures. Never blindly redial when an external create-call response was lost: the provider may already have accepted the call. Do not replace durable dispatch with an in-memory loop or `Promise.all` over uploaded contacts.

### Inbound calls and conversation handling

Inbound Twilio callbacks resolve an owned configured number and its assistant. Signed media context binds the stream to its call. Phone audio is 8 kHz µ-law; meeting audio uses different PCM rates. `standard-session.ts` coordinates recognition turns, interruption, speculative work, audio playback marks, voicemail/beep/ringback/screening state and timeout behavior.

A detection event is evidence with confidence/state, not proof that the remote party received a message or accepted a keypress. Do not equate hearing synthesized keypad audio with successful provider-side DTMF.

### Tools, DTMF and transfers

Tools include function, DTMF and transfer-call types. Function arguments are AJV-validated against the tool schema. The executor controls destinations, timeout, response size and secret headers. Function responses use tool-call IDs to correlate results.

DTMF tool navigation settings take precedence over assistant fallback settings. `server/dtmf/service.ts` coordinates provider handoff, signed resume context/checkpoints and diagnostic events. Audible tone fallback and actual provider digit delivery are distinct operations. Preserve the resume conversation/history path when modifying telephony control.

Warm transfers have durable consultation, acceptance and bridge state across `server/transfers/` and `server/storage/transfers.ts`. A normal call session and a consultation session are not interchangeable. Transfer failures/retries must not orphan the original caller or incorrectly bill duplicate legs.

### Recording and server-event finalization

`server/recordings/service.ts` requests/reconciles provider recordings, uses the matching account credentials, downloads audio and checks it with FFprobe. FFmpeg produces stereo, combined mono, customer and assistant derivatives where source channels permit. `RECORDING_CUSTOMER_CHANNEL` controls channel interpretation. Missing source audio must remain missing, not become a fabricated successful artifact.

Files are private in S3-compatible storage; Mongo stores scoped pointers and metadata. Artifact endpoints authorize access and issue short-lived download URLs. Recording readiness is asynchronous and can lag call completion.

`server/webhooks/end-of-call-report.ts` builds the end-of-call event. `outbox.ts` persists a unique delivery and leases/retries it. `service.ts` can wait for recording availability up to a configured bound before delivery. Delivery is at least once; receivers must deduplicate. Failed delivery must not destroy the call record. Only the end-of-call server event is implemented, despite an architecture that can support more events later.

### Meetings and interactive avatars

The user selects an assistant, meeting URL/context and optional avatar. `MeetingService.joinAsync` returns an accepted record while joining proceeds asynchronously. Managed transport is the default and supports recognized Google Meet, Zoom and Teams URLs through Recall. It avoids a user-provided Google session, but host admission and meeting restrictions still apply.

The managed bot loads a custom output-media camera webpage for both voice-only and avatar operation. The page obtains a scoped media capability from its fragment, removes it from browser history and connects to the backend bridge. Recall callbacks are verified before metadata selects a workspace. Meeting sessions reserve shared capacity and enforce a separate meeting limit.

Meeting input is 16 kHz PCM; synthesized output is 24 kHz PCM. The meeting engine exposes function tools, not the full telephone DTMF/transfer surface. Do not assume phone recording, billing or end-of-call delivery automatically applies to meetings.

LiveAvatar LITE receives PCM speech over its session channel; LiveKit delivers the animated face/audio. `server/meetings/liveavatar.ts` waits for connected state and correlates utterance acknowledgements using `source_event_id`, not the provider's unrelated `event_id`. Browser playback waits for speech-start/end and drain acknowledgements. Sending original TTS audio alongside avatar-rendered audio can create duplication; preserve the intended gating.

Avatar choices come from `avatar-catalog.ts`, with a short cache. `journal.ts` persists meeting state/events/transcripts. Restarted unfinished meetings are marked failed rather than silently pretending to resume. The browser transport is an optional guest-browser fallback, not a guarantee of admission or a requirement to supply Google credentials.

## 6. Database and durable state

MongoDB is accessed directly. There are no SQL tables or ORM migrations. Index creation and document contracts live in the repository/store constructors and initialization methods. IDs are generally strings/UUIDs; do not blanket-convert them to Mongo ObjectIds. Preserve BSON Date versus ISO-string versus epoch representations used by each contract.

### Root authentication database

| Collection | Role |
| --- | --- |
| `users` | UUID identity, normalized unique email, password hash, verification/security state, auth version, encrypted MFA data and hashed challenges |
| `user_sessions` | Hashed opaque sessions, expiry/activity/security metadata |
| `auth_attempts` | Authentication rate-limit state |
| `security_events` | Account security audit events with retention indexes |
| `auth_mail_outbox` | Durable encrypted pending email content/delivery state |
| `workspaces` | User-to-workspace metadata and recovery discovery |
| `api_key_directory` | Key lookup to select a workspace before tenant-level key validation |

Source: `server/auth/store.ts`, `server/auth/mail.ts`, `server/workspaces/`, `server/api/v1/auth/key-directory.ts`.

### Per-workspace database

| Collections | Role and dependencies |
| --- | --- |
| `assistants`, `tools` | Configuration; assistant tool references validated within the owner workspace |
| `phone_numbers`, `phone_number_purchases` | Owned number records, assistant assignment and provider purchase recovery |
| `providerCredentials`, `provider_credential_accounts` | Encrypted current/historical provider account credentials |
| `api_keys` | Hashed API keys, metadata, revocation state; linked to root directory |
| `call_requests` | Durable outbound queue, schedules, launch attempts and idempotency |
| `calls` | Call identity, provider linkage, lifecycle/outcome, assistant/phone references and artifact state |
| `call_events`, `call_transcripts` | Append/persisted detailed trace with pagination |
| `call_usage`, `call_usage_segments` | Aggregated and producer-specific usage measurements |
| `call_costs`, `call_cost_history`, `call_billing_locks` | Reconciled current costs, historical revisions and coordination |
| `billing_pricing`, `billing_pricing_history`, `call_pricing_snapshots` | Configurable/versioned rates and per-call frozen pricing |
| `recording_requests` | Provider recording and processing recovery |
| `server_event_deliveries` | Webhook outbox, retry state, leases and deduplication |
| `transfers` | Durable transfer/consultation lifecycle |
| `meeting_sessions`, `meeting_events`, `meeting_transcripts` | Meeting lifecycle and persistent detailed logs |

Operation-specific lock/index details remain in the repositories; inspect those before changing uniqueness or cleanup rules. Legacy collection references in cleanup/migration code do not necessarily identify the current write path.

Ownership is enforced through namespace isolation and resource `orgId` checks where applicable. Mongo does not supply relational foreign keys: services must validate relationships. Never allow a supplied `clientId`, assistant ID, call ID or number ID to select another user's data.

Redis stores shared admission/rate/lease state, worker context and job coordination. Global and tenant prefixes have different purposes. Configure Redis without eviction for queue/lease correctness; the local Compose service enables persistence. S3-compatible storage holds durable artifacts under workspace prefixes. Local `.data` is working storage, not a replacement for durable artifacts.

## 7. API contracts and navigation

Three API surfaces must not be confused:

1. Next.js routes such as `/api/backend/*` authenticate browser sessions and proxy requests.
2. Backend dashboard routes generally use `/api/*` and backend sessions.
3. Public developer routes are mounted at `/call`, `/assistant`, `/tool`, `/phone-number`, etc. The source directory name `server/api/v1` does **not** mean the public URL is `/api/v1/call`.

### Public create-call API

`POST /call` requires `Authorization: Bearer <workspace-api-key>`. Optional `Idempotency-Key` is validated as 8–128 permitted characters. The authoritative request contract is `server/api/v1/schemas/call.ts`.

```json
{
  "assistantId": "<assistant-uuid>",
  "phoneNumberId": "<phone-number-uuid>",
  "customer": { "number": "+12025550123", "name": "Example Customer" }
}
```

Supported alternatives/options include an inline `assistant` instead of `assistantId`, `customers` (1–1000) instead of `customer`, `assistantOverrides`, name, Twilio voice transport, and `schedulePlan` with `earliestAt`/optional `latestAt`. Exactly one assistant representation and one customer representation are required. Customer fields include number, name, email, externalId and per-customer overrides. Disabling E.164 validation is not supported. Unknown fields are rejected where schemas are strict.

A successful single request returns HTTP 201 and the mapped call resource. A batch response contains `results`, `errors` and `subscriptionLimits`. Queued acceptance is not evidence of connection. Resource statuses include scheduled, queued, ringing, in-progress, forwarding and ended; see `server/api/v1/mappers/call.ts` for exact nullable/conditional fields.

Internal call UUIDs, public phone-number UUIDs, Twilio call SIDs and Twilio number SIDs are different identifiers. Public `/call/:id` uses the public resource identifier; dashboard `/api/calls/:sid` handlers look up the runtime call by SID. Never substitute one because it looks like a call/number reference.

`POST /create-call` accepts `clientId`, `agentId`, optional `fromNumber`, `toNumber`, contactId, email, full_name, `customData` and bounded scalar custom fields. `clientId` must match the authenticated workspace. Reserved routing/prototype keys cannot be overwritten. It returns `{ "success": true, "callId": "...", "call": ... }` on successful creation. This is not an anonymous paid-call endpoint; the Next.js route also requires a session.

### Public resources

- `/call` and `/call/:id`: list/read/create and supported update/delete operations. PATCH updates supported metadata; DELETE is not a generic live-call hangup command.
- `/assistant`, `/assistant/:id`: assistant resource operations through schema/mappers.
- `/tool`, `/tool/:id`: supported tool operations.
- `/phone-number`, `/phone-number/:id`, `/v2/phone-number`: supported number resource/list variants. Importing an owned number is distinct from dashboard purchasing.
- Call artifact routes are defined in `server/api/v1/routes/calls.ts`; unsupported video/packet-capture resources return unavailable/not-found rather than fabricated artifacts.

Public errors are normalized by `server/api/v1/http/errors.ts` into status/error/message fields. Dashboard APIs often use `{ "error": "..." }`. Preserve intentional contract differences. Read schemas and mappers together before extending parameters or response fields.

### Backend dashboard endpoint families

The following are backend paths; frontend requests usually prepend `/api/backend` while removing the backend `/api` prefix.

| Backend path/family | Purpose/source |
| --- | --- |
| `GET /api/health`, `/api/diagnostics` | Worker readiness/configuration and operational diagnostics; `server/http/routes.ts` |
| `PUT /api/integrations/twilio` | Save private Twilio connection |
| `GET/POST /api/agents`, `PUT /api/agents/:id` | Internal assistant listing/create/update |
| `/api/tools` and `/:id` | Internal tool CRUD |
| `/api/voices`, `/api/voices/preview` | Voice catalog/preview |
| `/api/numbers`, `/available`, `/purchase`, `/:sid`, `/:sid/assign` | Sync/list, search, purchase, update/assignment; inspect method registrations |
| `GET /api/call-queue` | Queue/admission state |
| `GET/POST /api/calls`, `GET /api/calls/:sid` | Call list, queued creation and details |
| `/api/calls/:sid/end`, `/trace`, `/server-events` and retry routes | End call, paginated trace and webhook delivery diagnostics/actions |
| Call storage/recording/artifact/transfer subroutes | Recovery, authorized artifacts and transfer management; `server/http/routes.ts` and `server/transfers/routes.ts` |
| `/api/api-keys` and `/:id` | Generate/list/manage/revoke keys; `server/api/v1/routes/key-management.ts` |
| `/api/billing/pricing`, `/summary`, `/calls/:id` | Rate configuration and usage reports; `server/billing/routes.ts` |
| `/api/meetings/config`, `/avatars` | Meeting readiness and selectable avatars |
| `GET/POST /api/meetings`, `GET /api/meetings/:id` | List/read and async join (POST returns 202) |
| `GET /api/meetings/:id/trace`, `POST /api/meetings/:id/end` | Persistent paginated meeting logs and stop |

Auth routes are mounted under `/api/v1/auth` at the gateway. Read `server/auth/routes.ts` for signup/login/verification/recovery, session, profile/password/email/MFA and session-revocation contracts. They are separate from the public resource API key middleware.

### Provider callbacks and server events

Twilio uses workspace-scoped public routes for inbound/outbound TwiML, status, stream-status, recording-status and transfer/consultation callbacks. Media uses `/workspaces/<userId>/media`. Recall's global callback is `/meetings/events`; managed meeting media is routed to the correct workspace and meeting capability.

End-of-call webhooks POST JSON using an envelope shaped as `{ "message": { "type": "end-of-call-report", ... } }`. The builder defines timestamp, endedReason, call, artifact, transcript/messages/recording-related fields and other conditional report fields. `analysis` is not evidence of a separately implemented analysis model. Do not rename/simplify fields or add invented outcomes; use `lib/call-outcomes.ts` and the report builder. Exact omission/null behavior matters for external consumers.

## 8. Integrations and external trust

- **Twilio:** account-specific SDK/API calls, signature-verified callbacks, signed media contexts, recording callbacks and number routing. Validate ownership before every account/number operation.
- **Deepgram:** transcription lifecycle and request identifiers feed turn handling and billing reconciliation. Recognition packet logs are not themselves billed-duration evidence.
- **OpenAI-compatible models:** `model-routing.ts` selects configured providers and options; prompt/tool streaming is in `openai.ts`. Model capabilities differ; do not blindly send every option to every provider.
- **ElevenLabs:** voice catalog/preview, streamed synthesis, capacity control and provider usage reconciliation. Voice settings must reach the actual synthesis request, not just the UI.
- **Recall:** region-specific REST operations and signed callbacks; metadata routing occurs only after verification.
- **LiveAvatar/LiveKit:** LITE session startup, speech commands, correlation and browser audiovisual playback. A visible avatar does not prove audible speech.
- **S3-compatible services:** bucket checks, private object upload/download, workspace prefix validation and presigned access. R2/MinIO settings differ from AWS S3 defaults.
- **SES:** verified sender/region and AWS credentials/role permissions must support outbound mail. Email queueing does not guarantee delivery or production SES access.
- **Custom function servers:** AJV validation, host allowlist, request timeout/response bounds. Inspect `server/tools/executor.ts` before changing headers or destination validation.
- **Assistant webhook servers:** `server/webhooks/transport.ts` validates public HTTPS destinations/DNS, pins the resolved connection and disallows redirects. This is not automatically the same policy as function-tool transport.

## 9. Authentication and security invariants

Passwords use scrypt with a random salt and bounded work concurrency; current parameters and legacy upgrades are in `server/auth/password.ts`. Password validation currently requires 12–128 characters. The store hashes opaque backend session tokens instead of persisting usable plaintext tokens. Sessions have absolute/idle expiry and auth-version checks; disabled or unverified accounts cannot use ordinary sessions.

Email verification/reset/change challenges are hashed, expiring and consumed atomically. Verification is represented by `emailVerifiedAt` as a BSON Date. Password reset also verifies the email in the existing implementation; preserve or deliberately test changes to that behavior. MFA secrets are encrypted, TOTP steps have replay protection, and recovery codes are hashed/single-use.

API keys have a one-time plaintext creation response and hashed storage, with revocation and a root lookup directory. Possession of an arbitrary user UUID is not authentication. Shared `AUTH_API_SECRET` authenticates trusted frontend auth requests; do not expose it to browsers or confuse it with a developer API key.

Mutating browser proxies enforce origin checks. Backend schemas and ownership checks remain mandatory. CSP/security headers in middleware do not replace route authorization. Trust proxy hops only for the actual network topology; client-supplied forwarding headers must not become a rate-limit bypass.

Credential encryption keys must remain stable for existing ciphertext. Changing them without migration can make stored provider credentials/MFA data unreadable. Never turn failed decryption into a fallback to another user's/global credentials.

## 10. Environment configuration

Read `lib/env.ts`, `server/storage/config.ts`, `server/workspaces/identity.ts`, `lib/backend.ts` and `server/.env.example` together. Not every variable is parsed in one place. Defaults are development or conservative admission defaults, not verified production capacity.

### Frontend (`.env.local` locally; server environment on the frontend host)

| Variable | Purpose |
| --- | --- |
| `NEXTAUTH_URL` | Canonical frontend origin for auth/origin behavior |
| `NEXTAUTH_SECRET` | Strong random secret protecting NextAuth cookies |
| `BACKEND_API_URL` | Backend origin reachable from Next.js; local admin listener usually `http://127.0.0.1:8081` |
| `AUTH_API_SECRET` | Same trusted frontend/backend auth secret as backend |

No `NEXT_PUBLIC_` variant should expose these secrets. Vercel forwarding behavior is handled in backend helpers; inspect it before changing IP handling.

### Backend core (`server/.env` locally; injected variables/secrets in production)

| Variables | Purpose |
| --- | --- |
| `PORT`, `ADMIN_PORT`, `ADMIN_HOST` | Public/admin listeners; defaults 8080/8081 and loopback admin host |
| `PUBLIC_BASE_URL` | Public HTTPS origin, e.g. `https://api.zynaptai.com`; workspace suffix is generated internally |
| `AUTH_API_SECRET` | Trusted auth boundary; at least 32 characters |
| `CREDENTIAL_ENCRYPTION_KEY` | Stable 32-byte encryption key in accepted hex/base64 representation |
| `STREAM_SECRET` | Signed stream context secret; workers derive isolated values |
| `MONGODB_URI`, `MONGODB_DATABASE` | Root database connection/name; worker databases are derived |
| `REDIS_URL`, `REDIS_PREFIX`, `GLOBAL_REDIS_PREFIX` | Redis connection and tenant/global coordination namespaces |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET` | S3-compatible object storage target |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` | Object-store credentials/addressing |
| `DATA_DIR` | Local transient/workspace files |
| `AUTH_EMAIL_FROM`, `AUTH_EMAIL_REGION` | SES sender and region |
| `NEXTAUTH_URL`, `AUTH_APP_URL` | Backend email-link frontend origin; code prefers configured NEXTAUTH_URL then fallback |
| `TRUST_PROXY_HOPS` | Explicit trusted proxy topology |
| `DEPLOYMENT_API_SECRET` | Internal drain/status/resume authentication |

A public callback origin differs from the frontend origin. Locally, a public tunnel must reach backend port 8080 for external callbacks; Next.js can reach admin port 8081 directly. Production reverse-proxy routing must support both intended surfaces without bypassing authentication.

### Provider configuration

- `DEEPGRAM_API_KEY`, optional `DEEPGRAM_PROJECT_ID` for provider usage lookup.
- `OPENAI_API_KEY`, model/reasoning defaults; optional `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `TOGETHER_API_KEY`, `CUSTOM_LLM_BASE_URL`, `CUSTOM_LLM_API_KEY`.
- `OPENAI_REALTIME_MODEL` and `OPENAI_SUMMARY_MODEL` are defined settings, not proof their corresponding features are active in the worker path.
- `ELEVENLABS_API_KEY`; voice selection normally comes from assistant settings. `ELEVENLABS_VOICE_ID` is not a cross-user replacement for that selection.
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` exist for legacy/direct contexts; workspace workers use saved user integrations and strip inherited Twilio variables.
- `FUNCTION_ALLOWED_HOSTS` controls allowed function destinations. Check worker filtering before expecting `TOOL_*` secret variables to be inherited.
- `MEETING_TRANSPORT` defaults to `managed`; `RECALL_API_KEY`, `RECALL_REGION` (default `us-west-2`), `RECALL_WEBHOOK_SECRET` enable managed meeting operations.
- `LIVEAVATAR_API_KEY`, optional `LIVEAVATAR_AVATAR_ID` support avatar sessions; user selection and worker environment filtering still apply.
- `CHROMIUM_EXECUTABLE_PATH`, `MEET_CHROMIUM_NO_SANDBOX` apply to browser fallback. Legacy `MEET_GOOGLE_STORAGE_STATE_PATH`/`meet:login` are not required for managed meetings.

### Capacity, recordings and cost estimates

| Variable | Schema default / meaning |
| --- | --- |
| `MAX_CONCURRENT_CALLS`, `GLOBAL_CALL_LIMIT` | 4 each; per-workspace versus global admission |
| `CALLS_PER_MINUTE` | 12; start pacing |
| `DIAL_PARALLELISM` | 1; concurrent launch operations |
| `CALL_START_MAX_ATTEMPTS` | 3; bounded launch retry policy |
| `MAX_QUEUED_CALLS` | 100000; queue admission bound |
| `DISPATCH_POLL_MS` | 1000; dispatch polling |
| `MAX_WORKSPACE_WORKERS` | 32; process count, not active-call count |
| `TTS_CONCURRENCY_LIMIT` | 5; shared provider synthesis capacity |
| `ARTIFACT_CONCURRENCY` | 1; background artifact processing |
| `MAX_CONCURRENT_MEETINGS` | 2; meeting admission bound |
| `API_RATE_LIMIT_PER_MINUTE` | 600; API request limiting |
| `RECORDING_ENABLED` | true; recording policy still needs valid provider/storage setup |
| `WEBHOOK_RECORDING_WAIT_SECONDS` | 600; bounded wait for report recording readiness |
| `FFMPEG_PATH`, `FFPROBE_PATH` | Executable paths; defaults on PATH |
| `RECORDING_CUSTOMER_CHANNEL` | 0; alternate value 1 |
| `HOSTING_MONTHLY_USD`, `HOSTING_EXPECTED_MINUTES_PER_MONTH`, `HOSTING_EGRESS_USD_PER_GB` | Configurable infrastructure allocation inputs, not actual invoice measurements |

Deployment also supplies task CPU/memory and revision metadata (`TASK_CPU_VCPU`, `TASK_MEMORY_MB`, `APP_REVISION`) for monitoring. `WORKSPACE_USER_ID`, `AUTH_DATABASE`, `OBJECT_PREFIX`, `WORKSPACE_DATABASE_FORMAT` are internal namespace/runtime settings; do not set them arbitrarily in a normal frontend environment. Restart processes after environment changes.

## 11. Development and verification

Use Node >=24 and install FFmpeg/FFprobe for recording workflows. From the repository root:

```sh
npm ci
cp server/.env.example server/.env
```

Edit `server/.env` and create frontend `.env.local` using the variable guidance above, without committing either. For local infrastructure, inspect `compose.yaml`, set its required local storage credentials, then:

```sh
docker compose --env-file server/.env up -d
npm run storage:init
```

`storage:init` creates/checks the configured object bucket; inspect its target before running against a non-local environment. Compose starts infrastructure, not the Next.js/backend application. Run these in separate terminals:

```sh
npm run dev:api
npm run dev
```

Configure email delivery for signup/verification and a public HTTPS callback origin for real phone calls or managed meetings. A frontend running locally does not make backend callbacks publicly reachable. Reassign/update telephone number webhooks after changing callback origins.

Verification commands:

```sh
npm run typecheck
npm test
npm run build:api
npm run build
```

Browser suites require Playwright Chromium and the suite's services/fixtures:

```sh
npx playwright install --with-deps chromium
npm run test:browser
```

Tests use service-specific fixtures; inspect `tests/helpers.ts`, auth/admin fixtures and the test being run. Mongo/Redis integration tests may require `TEST_MONGODB_URI` and `TEST_REDIS_URL`; object-store integration tests use their `S3_TEST_*` configuration. Do not point destructive/reset fixtures at production data. Some storage queries require modern MongoDB features; the repository uses Mongo 7 in CI and Mongo 8 in local Compose. Tests skipped for unavailable infrastructure must be reported as skipped, not passed.

Choose tests by the changed boundary: workspace isolation/auth tests for security changes, call-pipeline/recovery/media tests for lifecycle work, DTMF/warm-transfer tests for telephony control, recordings/storage tests for artifacts, billing-ledger tests for costs, managed-meetings/meeting-logs/browser suites for meeting changes. Documentation-only changes do not require paid provider calls or rebuilding the application.

`npm run build:api` bundles gateway and worker separately into `server/dist`. `npm run start:api` starts the backend; `npm run build`/`npm start` build/start Next.js. The Docker image installs FFmpeg and runs non-root, but does not install Chromium for the optional local browser meeting transport.

## 12. Critical business logic and operations

### Admission, health and recovery

Concurrency is bounded by both configured limits and resource monitoring, not by an assumed universal calls-per-CPU ratio. `server/runtime/resources.ts` considers CPU, memory, event-loop pressure and disk. Dispatch pauses under resource pressure; readiness and liveness serve different purposes. A live HTTP process is not proof that Mongo, Redis, object storage, auth or new-call admission is healthy.

Inspect `server/runtime/health.ts`, `server/runtime/deployment.ts` and gateway route registration when changing probes. `/live` is process liveness; `/health` and relevant `/api/health` handlers have readiness/configuration responsibilities depending on the listener. Do not replace dependency-aware checks with unconditional 200 responses.

Call requests, recordings, artifacts, transfers and webhook deliveries each have recovery state. Keep their idempotency/lease semantics intact. Callback retries are normal. A terminal call may still have pending recordings, billing reconciliation or webhook work.

### Trace and diagnostic retention

`TraceStore` keeps only a bounded in-memory tail (600 events) while persisting detailed events/transcripts to Mongo. The UI must fetch all pages, with independent event/transcript cursors; a page limit is not a retention limit. `lib/call-trace.ts` and `use-call-trace.ts` define this loading contract. Meeting journals have a parallel persistent trace path.

Global diagnostics are a bounded operational stream, not the authoritative full per-call journal. Log state transitions, timing, correlation IDs, provider failures and retries, but redact secrets and avoid emitting raw signed URLs. Missing transcripts can indicate no speech/recognition, persistence failure or early disconnection; use lifecycle evidence to distinguish them.

### Usage and cost accounting

`server/billing/meter.ts`, `tracker.ts` and `merge-usage.ts` track producer/revision-aware cumulative usage so resumed sessions and retries do not double count increments. Costs are separate from raw usage and can be reconciled later.

Provider observations include model input/output/cached tokens, transcription audio/request usage, synthesis characters/credits, Twilio call legs and applicable recording/stream/other charges. `provider-usage.ts` attempts actual account/request usage where supported. Missing metrics must remain unknown or explicitly estimated; do not invent credits from an unrelated metric.

`pricing.ts`/`policy.ts` define configurable rates. Pricing is snapshotted per call, and ledger revisions preserve historical calculations. Actual USD provider charges take precedence when available; non-USD or unavailable charges require explicit estimation/unpriced treatment. Infrastructure allocation combines configured usage/time with monthly budget, compute/storage/egress inputs; it is not a measured AWS invoice.

Cost bases distinguish provider charges, measured usage priced at configured rates, estimated usage and infrastructure estimates. Records can be incomplete, estimated or final. A known-cost subtotal is not an all-inclusive total when some items are unpriced. Zero and unknown have different meanings. Do not double-count shared infrastructure allocations or telephone rental.

### Deployment safety

`.github/workflows/deploy.yml` deploys the backend on main pushes through GitHub OIDC, ECR and ECS. The checked-in workflow targets `us-east-2`, cluster `ai-twin`, service/image naming `ai-twin-server`; this is source configuration, not a fresh AWS inventory. Some pricing defaults say `us-east-1`; pricing region labels do not relocate the deployment.

`prepare-task.mjs` derives a task definition and supplies conservative defaults when missing, including smaller worker limits than the environment schema default. `deployment-gate.mjs` drains admission, waits for active work to finish and resumes only after healthy deployment checks. Preserve revision checks and grace periods. Updating a documentation file on main can still trigger the workflow; do not assume docs-only pushes are excluded.

A repository build does not validate OIDC trust, IAM policies, SES status, DNS, load balancer rules or current capacity. This repository is not a complete independently verified infrastructure-as-code definition of the running account.

## 13. Coding conventions and change placement

- Use typed modules and dependency injection through existing ports/services. `worker.ts` is composition, not the place to bury every new feature.
- Validate at external boundaries with Zod and then map into internal types. Public API compatibility belongs in `server/api/v1/schemas` and `mappers`, not scattered conditionals in the UI.
- Keep database access in repositories/stores and preserve indexes, ownership filters, atomic updates and idempotency keys.
- Avoid exposing raw provider responses when a sanitized DTO exists. Keep sensitive credentials write-only from the frontend's perspective.
- Use the existing JSON/error helpers, request limits, event names and trace pagination contracts.
- Separate audio transport, speech synthesis, conversational policy and telephony control. Format/rate changes need both producer and consumer changes/tests.
- Prefer small reusable dashboard components and hooks; follow the existing route/client/server boundaries.
- Test failure/retry/cross-workspace behavior, not only happy-path data. Do not add tautological tests for a trivial reversible change.
- Read a shared type's consumers before renaming fields. Dates, provider IDs, queue states and event correlations are integration contracts.

## 14. Limitations and caution areas

These are source-observed boundaries, not assurances that every runtime condition has been tested:

- Public API schemas intentionally support a subset of possible external provider features. Strict rejection is preferable to silently accepting unsupported options.
- Standard sessions are wired in production; alternative realtime files/configuration alone do not enable realtime calling.
- Only end-of-call server events are implemented. Report analysis is not a full analysis-generation subsystem.
- Meetings are not guaranteed entry into every link: host admission, authentication restrictions and provider behavior still apply.
- Meetings currently expose function tools and their own journal; full telephone billing/recording/reporting parity is not established.
- A visible avatar can still be silent if provider speech correlation, audio gating, browser autoplay/media, or output transport fails. Inspect both server and browser bridge logs.
- Browser meeting fallback needs browser/system dependencies absent from the normal production image.
- Recordings and event delivery are eventually processed; missing provider recordings cannot be repaired by merely returning a URL.
- A bounded memory trace does not imply bounded persistent logs. Persisted trace growth, indexes and retention need operational planning.
- Per-user worker processes consume memory and Mongo connections even without many simultaneous calls. Worker and call concurrency are separate scaling controls.
- Price accuracy depends on provider usage access, configured plan rates and complete reconciliation. Infrastructure remains estimated.
- Legacy migration/default ownership code needs special care; never make unowned historical data visible to new accounts.
- Worker environment filtering can make a secret available in the gateway but unavailable in a tool/meeting worker. Verify effective configuration without printing values.
- Live cloud configuration, negotiated pricing, provider account permissions and real meeting/call success cannot be inferred from this source review.

## 15. Dependency map and high-impact files

| Change area | Read together before editing |
| --- | --- |
| Authentication/session format | `lib/auth-options.ts`, `lib/session.ts`, `lib/backend.ts`, frontend auth/account proxies, `server/auth/store.ts`, `server/auth/routes.ts`, gateway authorization |
| Tenant isolation/encryption | `server/workspaces/identity.ts`, `pool.ts`, `gateway.ts`, `server/worker.ts`, credential stores, API key directory |
| Assistant configuration | `lib/types.ts`, `lib/config.ts`, assistant UI draft/editor, public schema/mappers, session settings/prompt and provider adapters |
| Call creation/idempotency | Public call schemas/services, `call-requests.ts`, `calls/dispatcher.ts`, `launcher.ts`, `recovery.ts`, Redis admission and status callbacks |
| Media/turn latency | `server/http/media.ts`, `standard-session.ts`, turn policy, speech gate/timing/audio, STT/TTS adapters and playback marks |
| DTMF/transfer | DTMF service, Twilio provider/routes, context signatures, session state/checkpoints, transfer coordinator/consultation/storage |
| Recordings/reports | Recording service, storage derivatives/objects, callback handlers, artifact jobs, webhook report/outbox and UI playback |
| Cost ledger | Meter/merge/tracker, provider usage/reconciliation, pricing snapshots, call finalization and transfer legs |
| Meeting/avatar sound | Meeting service/managed driver/transport, liveavatar correlation, browser managed/avatar/media, speech output and journal |
| Deployment/health | Dockerfile, workflow, task preparation/gate, gateway startup/shutdown, resource monitor, dispatch leases and health handlers |

`server/worker.ts`, `server/engine/standard-session.ts`, `server/http/routes.ts`, `lib/types.ts`, `lib/config.ts`, `server/storage/calls.ts` and `server/workspaces/identity.ts` have broad impact. Read relevant consumers and tests before making local-looking changes there. When investigating a bug, follow the real request/session factory through persistence and external callbacks rather than assuming a similarly named file is the active implementation.
