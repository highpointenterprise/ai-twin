# Classic and Live voice modes

This note describes Classic and Live-only telephone runtimes. It is not evidence of production validation.

## Contract and configuration

Existing assistants default to `voiceMode: classic`. `liveConfig` is independently persisted so switching modes preserves Classic model, transcriber, voice and call-handling settings. Live prompt overrides, reasoning effort and startup fallback are stored in liveConfig. `scripts/migrate-live-voice.ts up|down <workspace-database>` performs an explicit per-workspace migration with field backups. Rollback restores the prior mode/config fields; it does not revert unrelated assistant edits. Do not run it against all databases implicitly.

`server/voice/runtime.ts` defines the runtime contract. `classic.ts` wraps the existing engine. `session.ts` adapts the asynchronous runtime startup to the telephone media interface with a bounded input buffer. Warm consultations follow the selected mode; meetings currently require Classic. Startup failure falls back only when explicitly enabled; mid-session failure ends the affected call and preserves diagnostics rather than silently repeating actions.

## Verified provider API

Sources reviewed against the official generated SDK and guides:

- https://developers.openai.com/api/docs/guides/live
- https://developers.openai.com/api/docs/guides/voice-websockets?api=live
- https://developers.openai.com/api/docs/guides/live-delegation
- https://developers.openai.com/api/docs/guides/live-prompting
- https://developers.openai.com/api/docs/pricing#live-session-duration
- https://github.com/openai/openai-node/blob/master/src/resources/live/live.ts

A backend WebSocket connects to `wss://api.openai.com/v1/live/sessions` with the server OpenAI credential. Send `session.start`, including model, PCMU 8 kHz format, voice, client delegation and storage preference, and wait for `session.started`. Audio uses `session.input_audio.append` and `session.output_audio.delta`. Client delegations identify work but do not contain a task prompt; the existing conversation history supplies the backend context. Commentary is speakable, thinking is contextual, and neither guarantees exact wording. Each command is capped conservatively below the documented 500-token limit.

The registry in `server/voice/settings.ts` exposes verified model/voice choices through authenticated `/api/live/settings`. It advertises no unsupported voice preview or realtime VAD controls. Model access still depends on the provider account. The configured backend model uses the existing model routing and metering.

## Live-only call handling

LiveRuntime owns the telephone session independently of StandardSession. It forwards PCMU audio to Live, records provider input/output transcripts, and supplies the existing system prompt to both speaker and reasoner unless their separate overrides are set. Per-call variables and context are included. Personality text is subordinate to the call-handling instructions. Backend validation still restricts tool attachment, destination permissions, selection limits and workspace access.

Enabled screening and voicemail settings contribute instructions to both models. The delegated reasoner reports observed call state with set_call_state and invokes attached function, keypad and transfer tools through the existing executor. Tools retain their configured names. Voicemail speech, openings and transfer speech use Live commentary, never Classic synthesis. The backend enforces maximum duration, state-aware inactivity limits and termination after voicemail. Live uses its own audio interpretation; Classic beep/ringback classifiers and advanced speech thresholds do not run.

Classic fallback defaults off and is permitted only when startup fails and the saved toggle is enabled. A mid-call Live failure ends the call with diagnostics. Old deterministicSpeechSource values remain parseable for saved configuration compatibility but no longer select a hybrid runtime. Warm consultations use the selected runtime and their own consultation prompt. Meetings currently reject Live assistants explicitly rather than silently running Classic.

## Differences and verification limits

Live has no precise output-audio-complete or truncation event. Fixed speech completion checks matching generated text, a one-second audio quiet period and telephone playback marks, with a bounded timeout. This is a best-effort completion check, not proof a remote mailbox recorded the message. Unconfirmed voicemail delivery is reported explicitly. Detection of voicemail, screening and emotions remains probabilistic.

The assistant editor provides separate speaker/reasoner prompts, speaker model, voice, opening mode/text, reasoner model/effort and startup fallback. Empty prompt overrides inherit the saved system prompt. The authenticated /api/live/reasoner-models endpoint lists account-visible GPT model IDs; availability and accepted reasoning efforts depend on the selected provider model.

Mocked transport/state tests do not prove paid model access, actual phone timing, carrier DTMF recognition or real-world detection accuracy. An isolated provider smoke call is still required before production enablement. Call history labels the requested mode; effective fallback is recorded in diagnostics.

## Costs and reports

Live requests are stored in the existing per-producer usage segments with cumulative provider seconds, active/paused breakdowns and a final-usage flag. Updates do not add cumulative totals repeatedly. Each restarted session has its own request ID. Final reports arriving after call teardown update the durable storage revision for reconciliation; missing final usage leaves an incomplete known subtotal. Actual USD charges, when supplied, supersede the duration calculation.

`server/billing/pricing.ts` holds configurable Live active/paused minute rates; calculations use provider seconds divided by 60 without rounding to a full minute. The existing pricing-policy version and per-call snapshot preserve historical rates. Delegated backend tokens, telephony and estimated infrastructure remain separate lines. Classic provider costs occur only for a startup fallback call. An acknowledged voicemail playback adds an informational zero-dollar line, avoiding a second synthesis/telephony charge.

`server/billing/call-filters.ts` supplies shared assistant, requested mode, status, cost status and UTC date filters. `/api/call-cost-summary` totals the complete matching selection inside the authenticated workspace database. CSV export follows all matching pages (maximum 50,000 calls per export), escapes spreadsheet formulas and leaves unknown costs blank. It is an observation during export, not a locked accounting snapshot. Recurring account charges and taxes still require the existing configured allocations.

## Local verification

Use `npm ci`, `npm run typecheck`, `npm run lint`, `npm run build:api` and `npm run build`. New tests are `tests/live-config.test.ts`, `live-migration.test.ts`, `voice-runtime.test.ts`, `live-settings.test.ts`, `live-client.test.ts`, `live-runtime.test.ts`, `live-cost.test.ts`, and `live-report.test.ts`. Personality invariance is covered in `tests/personality.test.ts`. The assistant and billing browser suites cover persisted mode switching and filtered cost CSV export.

Database tests require a disposable `TEST_MONGODB_URI`; browser suites require a built frontend and installed Playwright Chromium. Redis, object-store and full-worker integration suites have separate fixture requirements. Never point test fixtures at production databases or buckets. No real provider call has been made as part of this implementation.
