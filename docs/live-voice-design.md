# Classic and Live voice modes

This note records the implementation on `feature/live-voice-mode`. The design file named in the task was absent from the fetched base (`914e0db`); the verified API findings and agreed hybrid boundary are recorded here. It is not evidence of production validation.

## Contract and configuration

Existing assistants default to `voiceMode: classic`. `liveConfig` is independently persisted so switching modes preserves Classic model, transcriber, voice and call-handling settings. `deterministicSpeechSource` currently accepts only `classic`. `scripts/migrate-live-voice.ts up|down <workspace-database>` performs an explicit per-workspace migration with field backups. Rollback restores the prior mode/config fields; it does not revert unrelated assistant edits. Do not run it against all databases implicitly.

`server/voice/runtime.ts` defines the runtime contract. `classic.ts` wraps the existing engine. `session.ts` adapts the asynchronous runtime startup to the telephone media interface with a bounded input buffer. Warm consultations and meetings retain their existing engine. Startup failure falls back to Classic; mid-session failure ends the affected call and preserves diagnostics rather than silently repeating actions.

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

## Hybrid safety boundary

The existing `StandardSession` owns classification, IVR selection limits, attached tool validation, screening, beep/ringback detection, voicemail playback acknowledgements, duration and silence timers. Live receives human conversation audio only after classification; output is gated by the same state. Automated phases close the Live session and clear its queued audio once. New human conversation can open a new session; late events from older sessions cannot play or invoke tools.

Single attached DTMF/transfer tools are presented to delegated reasoning as `send_dtmf`/`transfer_call`; multiple attached tools retain their configured names. Actual execution still goes through the existing validated tool executor. Outbound transfer intent restrictions remain in force. `end_call` is a backend action. Voicemail is delivered exclusively by the existing state machine's leave-message action, not by an unrestricted Live model tool: the fixed message plays through Classic and hangup waits for its playback acknowledgement. This deliberately prevents personality text from granting voicemail or IVR permissions.

Personality packs remain opt-in. Empty selections and speaker instructions generate no additional Classic prompt text. Styles affect conversational generation; fixed messages and permission checks are enforced outside that prompt.

## Differences and verification limits

Live has no precise output-audio-complete or truncation event. Generated transcripts are not proof of complete remote playback. Classic guarantees for deterministic speech are therefore retained instead of simulated with arbitrary delays. Startup can delay the opening while provider access is checked; the application timeout bounds that delay. Deepgram still runs for call classification and is an additional cost. Live sessions may restart across automated phases and must be counted individually.

Mocked transport/state tests do not prove paid model access, actual phone timing, carrier DTMF recognition or real-world detection accuracy. An isolated provider smoke call is still required before production enablement. Live UI and billing/reporting are separate subsequent steps in the requested commit order.
