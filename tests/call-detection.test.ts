import { test } from "node:test";
import assert from "node:assert/strict";
import { CallHandling, classifyAnswer } from "../server/calls/detection";
import { BeepDetector } from "../server/calls/beep";
import { encodeMulaw, dtmfAudio } from "../server/speech/audio";
import { agent, harness, tick, until } from "./helpers";
import { toolSchema } from "../lib/config";
import { CallTrace } from "../server/observability/trace";
import { callOutcome } from "../lib/call-outcomes";
import { allowsOutboundTransfer } from "../server/engine/turn-policy";

test("recorded callback instructions take precedence over a greeting or a request for caller identity", () => {
  for (const prompt of [
    "Hi. You've reached my voice mail. Please leave a message, and I'll call you back.",
    "I'm with a client. Please leave your name, phone number, and the reason for your message, and I will return your call.",
  ]) {
    const h = new CallHandling(configured(), trace, true, true, 0);
    assert.equal(h.observe(prompt, true, 1100).action, "wait");
    assert.equal(h.state, "voicemail");
    assert.equal(h.observe("Thanks.", true, 1420).action, "wait");
    assert.equal(h.beep(1900).action, "leave-message");
  }
  assert.equal(classifyAnswer("Please record your name and reason for calling. I'll see if this person is available.").kind, "screening");
  assert.equal(classifyAnswer("Hey there, sorry I missed your call. I'm calling you back. Can we talk now?").kind, "human");
  const uncertain = new CallHandling(configured(), trace, true, true, 0);
  uncertain.observe("Please leave a message.", true, 100);
  assert.equal(uncertain.observe("Thanks.", true, 500).action, "wait");
  assert.equal(uncertain.beep(900).action, "leave-message");
});

test("indirect callback language needs corroboration and preserves a live conversation", () => {
  for (const phrase of [
    "Hey there. Sorry I missed your call. You can shoot me a text. I'll give you a callback as soon as I can.",
    "We're unavailable until the workshop opens. We'll get back to you later.",
    "I'm away from the phone at rehearsal. I'll return your call when we finish.",
  ]) {
    const pending = new CallHandling(configured(), trace, true, true, 0);
    assert.equal(pending.observe(phrase, true, 100).action, "wait");
    assert.equal(pending.state, "unknown");
    assert.equal(pending.observe("Thanks.", true, 200).action, "wait");
    assert.equal(pending.beep(600).action, "leave-message");

    const live = new CallHandling(configured(), trace, true, true, 0);
    live.observe("Hello, how can I help?", true, 100);
    assert.equal(live.observe(phrase, true, 200).action, "conversation");
    assert.equal(live.state, "human");
    assert.equal(live.beep(300).action, "none");
  }
});

test("outbound transfer needs a request, an accepted offer, or an established conversation", () => {
  assert.equal(allowsOutboundTransfer("Hi, this is Jamie.", "", false), false);
  assert.equal(allowsOutboundTransfer("Yes.", "Is this Jamie?", false), false);
  assert.equal(allowsOutboundTransfer("Yes.", "Would you like me to connect you?", false), true);
  assert.equal(allowsOutboundTransfer("Could you put me through to sales?", "", false), true);
  assert.equal(allowsOutboundTransfer("May I speak with the loan officer?", "", false), true);
  for (const destination of ["ward seven", "dispatch", "the costume department", "the night baker"]) {
    assert.equal(allowsOutboundTransfer(`Please transfer to ${destination}.`, "", false), true);
    assert.equal(allowsOutboundTransfer(`I already talk to ${destination} every week.`, "", false), false);
  }
  assert.equal(allowsOutboundTransfer("No thanks.", "Should I connect you?", true), false);
  assert.equal(allowsOutboundTransfer("Don't transfer me.", "", true), false);
});

const configured = () =>
  agent({
    voicemailDetection: {
      enabled: true,
      action: "leave-message",
      message: "Please call Acme back.",
      beepWaitSeconds: 3,
    },
    callScreening: {
      enabled: true,
      response: "Alex from Acme about your appointment.",
    },
    callHandling: { menuSilenceMs: 200, ivrWaitSeconds: 5 },
  });
const trace = { log: () => {} };
const tone = (hz: number, ms: number) =>
  Buffer.from(
    Array.from({ length: ms * 8 }, (_, i) =>
      encodeMulaw(Math.round(7000 * Math.sin((2 * Math.PI * hz * i) / 8000))),
    ),
  );
const beepAudio = () =>
  Buffer.concat([tone(1000, 300), Buffer.alloc(800, 255)]);

test("voicemail recording invitations take precedence over optional mailbox keys", () => {
  for (const text of [
    "At the tone, please record your message. When you've finished recording, you may hang up, or press one for more options.",
    "At the tone please record your message when you have finished recording you may hang up or press one for more options",
    "Please leave your message after the beep. To leave a callback number, press five.",
  ]) assert.equal(classifyAnswer(text).kind, "voicemail", text);
  for (const text of [
    "Press one to leave a message after the tone, or press two for sales.",
    "To leave a message after the tone, press one.",
    "For support press two, for voicemail press three.",
    "To leave a callback number, press five.",
  ]) assert.equal(classifyAnswer(text).kind, "ivr", text);
});

test("the reported voicemail sequence cannot select the callback-number menu", () => {
  const events: string[] = [];
  const h = new CallHandling(configured(), { log: event => { events.push(event); } }, true, true, 0);
  h.observe("At the tone, please record your message", false, 100);
  h.observe("At the tone, please record your message. When you've finished recording, you may hang up, or press one for more options.", true, 700);
  h.speechStart(800);
  h.observe("To leave a callback number, press five.", false, 900);
  h.observe("To leave a callback number, press five.", true, 1100);
  assert.equal(h.state, "voicemail");
  assert.equal(h.tick(1800).action, "none");
  assert.match(h.beginDtmf(1800)!, /complete/);
  assert.equal(h.beep(2000).action, "leave-message");
  assert.equal(h.observe("Press one for more options", true, 2100).action, "none");
  assert.equal(h.state, "voicemail-speaking");
  assert.ok(events.includes("voicemail.optional_menu_ignored"));
});

test("voicemail without a detected beep follows the configured fallback instead of waiting in IVR", () => {
  const a = configured();
  a.voicemailDetection.beepTimeoutAction = "leave-message";
  const h = new CallHandling(a, trace, true, true, 0);
  h.observe("At the tone please record your message. Press one for more options.", true, 100);
  h.observe("To leave a callback number press five", true, 1000);
  assert.equal(h.tick(3100).action, "leave-message");
  const hangup = configured();
  hangup.voicemailDetection.action = "hangup";
  const stop = new CallHandling(hangup, trace, true, true, 0);
  assert.equal(stop.observe("At the tone please record your message. Press one for more options.", true, 100).reason, "voicemail");
});

test("a mailbox yields to explicit keypad routes regardless of the department name", () => {
  for (const menu of [
    "For costume fittings, press two.",
    "Press three for fleet maintenance.",
    "For more options press one, or for the pastry kitchen press four.",
  ]) {
    const h = new CallHandling(configured(), trace, true, true, 0);
    h.observe("You've reached our voicemail.", true, 100);
    assert.equal(h.state, "voicemail");
    h.observe(menu, false, 150);
    assert.equal(h.state, "voicemail");
    h.observe(menu, true, 200);
    assert.equal(h.state, "ivr");
    assert.equal(h.tick(450).action, "menu");
  }
  for (const menu of ["For more options, press four.", "Press two for a callback number.", "To send a fax, press three."]) {
    const h = new CallHandling(configured(), trace, true, true, 0);
    h.observe("You've reached our voicemail.", true, 100);
    h.observe(menu, true, 200);
    assert.equal(h.state, "voicemail");
  }
});

test("a session leaves its voicemail message instead of invoking keypad or repeating its opening", async t => {
  let keypadCalls = 0;
  const h = harness({ direction: "outbound", agent: configured(), tools: [{
    ...toolSchema.parse({ type: "dtmf", name: "dial_keypad", description: "Find sales" }), id: "keypad",
  }] }, { executeTool: async () => { keypadCalls++; return { result: {} }; } });
  t.after(() => h.session.close());
  await tick();
  h.events.onPartial("At the tone, please record your message");
  h.events.onEnd("At the tone, please record your message. When you've finished recording, you may hang up, or press one for more options.");
  h.events.onEnd("To leave a callback number, press five.");
  h.session.pushAudio(beepAudio().toString("base64"));
  await until(() => h.ended.includes("voicemail"));
  assert.equal(keypadCalls, 0);
  assert.deepEqual(h.spoken, ["Please call Acme back."]);
});

test("answer evidence distinguishes human, mailbox, screening and single-option IVR", () => {
  for (const [text, kind] of [
    ["Hello?", "human"],
    ["Who is calling?", "human"],
    ["This is Sam speaking", "human"],
    ["I heard your voicemail. Can you explain?", "human"],
    ["Can you leave me a message later?", "human"],
    ["I'm unavailable. Please leave a message after the beep.", "voicemail"],
    ["Your call has been forwarded to voicemail.", "voicemail"],
    ["Please state your name and why you're calling.", "screening"],
    [
      "If you tell me your name and reason for calling I will see if this person is available.",
      "screening",
    ],
    ["Please say your name after the tone.", "screening"],
    ["Press 1 to leave a message", "ivr"],
    ["For support press two", "ivr"],
    ["Thank you for calling Acme", "unknown"],
  ] as const)
    assert.equal(classifyAnswer(text).kind, kind, text);
});

test("voicemail requires transcript evidence before a beep can trigger a message", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  assert.equal(h.beep(100).action, "none");
  assert.equal(h.state, "unknown");
  assert.equal(
    h.observe("Please leave a message after the beep", false, 2000).action,
    "wait",
  );
  assert.equal(h.state, "voicemail");
  assert.equal(h.beep(2500).action, "leave-message");
  assert.equal(h.beep(2600).action, "none");
  assert.equal(
    h.observe("Hello? This is Sam speaking", true, 2700).action,
    "conversation",
  );
  assert.equal(h.state, "human");
});

test("beep detector rejects DTMF, short tones, ringback and silence", () => {
  assert.equal(new BeepDetector().push(beepAudio()), true);
  assert.equal(new BeepDetector().push(Buffer.alloc(8000, 255)), false);
  assert.equal(
    new BeepDetector().push(
      Buffer.concat([tone(1000, 40), Buffer.alloc(800, 255)]),
    ),
    false,
  );
  assert.equal(new BeepDetector().push(dtmfAudio("123#", 200, 100)), false);
  const ring = Buffer.from(
    Array.from({ length: 16000 }, (_, i) =>
      encodeMulaw(
        Math.round(
          4000 *
            (Math.sin((2 * Math.PI * 440 * i) / 8000) +
              Math.sin((2 * Math.PI * 480 * i) / 8000)),
        ),
      ),
    ),
  );
  assert.equal(
    new BeepDetector().push(Buffer.concat([ring, Buffer.alloc(4000, 255)])),
    false,
  );
  const detector = new BeepDetector();
  const audio = beepAudio();
  let found = false;
  for (let i = 0; i < audio.length; i += 73)
    found = detector.push(audio.subarray(i, i + 73)) || found;
  assert.equal(found, true);
  const reset = new BeepDetector();
  reset.push(tone(1000, 300));
  reset.reset();
  assert.equal(reset.push(Buffer.alloc(800, 255)), false);
});

test("screening responds only after final transcript, holds, then yields to a human", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  assert.equal(
    h.observe("Please state your name and reason for calling", false, 10)
      .action,
    "wait",
  );
  assert.equal(
    h.observe("Please state your name and reason for calling", true, 100)
      .action,
    "screen",
  );
  assert.equal(
    h.observe("Please hold while I connect you", true, 200).action,
    "wait",
  );
  assert.equal(
    h.observe("Hello, how can I help?", true, 250).action,
    "conversation",
  );
  assert.equal(h.screeningEncountered, true);
});

test("multi-menu navigation waits for final and quiet audio, bounds retries and transitions to voicemail", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  h.speechStart(0);
  h.observe("Press 1 for sales", false, 100);
  assert.equal(h.tick(500).action, "none");
  assert.match(h.beginDtmf(600)!, /complete/);
  h.observe("Press 1 for sales, press 2 for support", true, 700);
  h.audio(true, 800);
  assert.equal(h.tick(999).action, "none");
  assert.equal(h.tick(1000).action, "menu");
  assert.equal(h.beginDtmf(1000), undefined);
  assert.match(h.beginDtmf(1100)!, /already in progress/);
  h.dtmfCompleted(1150);
  h.observe("Press 3 for appointments", true, 1200);
  assert.equal(h.tick(1400).action, "menu");
  assert.equal(h.beginDtmf(1400), undefined);
  h.observe("Please leave a message after the tone", true, 1600);
  assert.equal(h.state, "voicemail");
  assert.equal(h.tick(4600).reason, "voicemail-beep-timeout");
});

test("confidence settings and uncertain fallback cannot report unknown as voicemail", () => {
  const a = configured();
  a.voicemailDetection.confidenceThreshold = 0.99;
  const h = new CallHandling(a, trace, true, true, 0);
  assert.notEqual(
    h.observe("Please leave a message after the beep", true, 100).action,
    "hangup",
  );
  const u = new CallHandling(
    agent({
      voicemailDetection: {
        enabled: true,
        unknownAction: "hangup",
        detectionTimeoutSeconds: 3,
      },
    }),
    trace,
    true,
    false,
    0,
  );
  assert.equal(
    u.observe("Thank you for calling our office", true, 100).action,
    "wait",
  );
  assert.equal(u.tick(3000).reason, "answer-detection-ended");
});

test("session detects voicemail from partials, waits for beep and playback acknowledgement", async (t) => {
  const h = harness({ direction: "outbound", agent: configured() });
  t.after(() => h.session.close());
  h.setAutoMark(false);
  await tick();
  h.events.onPartial("Please leave a message after the beep");
  await tick();
  assert.equal(h.spoken.length, 0);
  h.session.pushAudio(beepAudio().toString("base64"));
  await until(() => h.sent.some((m: any) => m.event === "mark"));
  assert.deepEqual(h.spoken, ["Please call Acme back."]);
  assert.equal(h.ended.length, 0);
  const mark = h.sent.find((m: any) => m.event === "mark") as any;
  h.session.handleMark(mark.mark.name);
  await until(() => h.ended.includes("voicemail"));
});

test("session rejects hallucinated DTMF during human conversation", async (t) => {
  let executed = 0;
  const tool = {
    ...toolSchema.parse({
      type: "dtmf",
      name: "keypad",
      description: "Navigate menus",
    }),
    id: "dtmf",
  };
  const h = harness(
    { direction: "outbound", agent: configured(), tools: [tool] },
    {
      model: {
        async *stream() {
          yield {
            type: "tool-call",
            call: { id: "keys", name: "keypad", arguments: '{"keys":"1"}' },
          };
        },
        complete: async () => "",
      },
      executeTool: async () => {
        executed++;
        return { result: {}, waitForUser: true };
      },
    },
  );
  t.after(() => h.session.close());
  await tick();
  h.events.onEnd("Hello, this is Sam speaking");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(executed, 0);
});

test("human pickup interrupts voicemail even with a one-word hello", async (t) => {
  const h = harness({ direction: "outbound", agent: configured() });
  t.after(() => h.session.close());
  h.setAutoMark(false);
  await tick();
  h.events.onEnd("Please leave a message after the beep");
  h.session.pushAudio(beepAudio().toString("base64"));
  await until(() => h.sent.some((m: any) => m.event === "mark"));
  const mark = (h.sent.find((m: any) => m.event === "mark") as any).mark.name;
  h.events.onEnd("Hello?");
  h.session.handleMark(mark);
  await until(() => h.spoken.length === 2);
  assert.equal(h.ended.length, 0);
  assert.ok(h.sent.some((m: any) => m.event === "clear"));
});

test("fragmented menus preserve earlier options until a quiet final turn", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  h.observe("Press one for sales", true, 100);
  h.speechStart(150);
  assert.equal(h.tick(600).action, "none");
  h.observe("press two for support", true, 700);
  const menu = h.tick(900);
  assert.equal(menu.action, "menu");
  assert.match(menu.text!, /one for sales.*two for support/);
});

test("repeated menus and missing DTMF tools terminate without arbitrary selections", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  for (let i = 0; i < 2; i++) {
    h.observe("Press 1 for sales", true, i * 1000);
    h.tick(i * 1000 + 200);
    assert.equal(h.beginDtmf(i * 1000 + 200), undefined);
    h.dtmfCompleted(i * 1000 + 400);
  }
  h.observe("Press 1 for sales", true, 3000);
  h.tick(3200);
  assert.match(h.beginDtmf(3200)!, /limit/);
  const noTool = new CallHandling(configured(), trace, true, false, 0);
  noTool.observe("Press one for sales", true, 100);
  assert.equal(noTool.tick(400).action, "none");
  assert.equal(noTool.tick(5200).reason, "ivr-timeout");
});

test("late greeting transcripts cannot interrupt a voicemail message already playing", async (t) => {
  const h = harness({ direction: "outbound", agent: configured() });
  t.after(() => h.session.close());
  h.setAutoMark(false);
  await tick();
  h.events.onPartial("Please leave a message after the beep");
  h.session.pushAudio(beepAudio().toString("base64"));
  await until(() => h.sent.some((m: any) => m.event === "mark"));
  h.events.onPartial("Please leave a message after the beep");
  h.events.onEnd("Please leave a message after the beep");
  h.events.onEnd("Thank you for calling");
  assert.equal(
    h.sent.some((m: any) => m.event === "clear"),
    false,
  );
  h.session.handleMark(
    (h.sent.find((m: any) => m.event === "mark") as any).mark.name,
  );
  await until(() => h.ended.includes("voicemail"));
});

test("long menu gets a fresh decision budget and empty partials do not cancel it", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  h.observe("Press one for sales", false, 0);
  h.observe("Press one for sales, press zero for the operator", true, 4900);
  assert.equal(h.tick(5100).action, "menu");
  assert.equal(h.observe("", false, 5101).action, "none");
  assert.equal(h.tick(5200).action, "none");
  assert.equal(h.tick(10100).reason, "ivr-timeout");
});

test("IVR decision survives audio packets during menu selection and uses the attached tool name", async (t) => {
  let requested = false,
    executed = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const tool = {
    ...toolSchema.parse({
      type: "dtmf",
      name: "dial_keypad",
      description: "Reach the operator",
      navigation: { menuSilenceMs: 200 },
    }),
    id: "keypad",
  };
  const h = harness(
    {
      direction: "outbound",
      agent: agent({
        stopSpeakingPlan: { voiceSeconds: 0.1, numWords: 0 },
        callHandling: { menuSilenceMs: 3000 },
      }),
      tools: [tool],
    },
    {
      model: {
        async *stream(request, signal) {
          requested = true;
          assert.equal(request.toolChoice, "dial_keypad");
          assert.deepEqual(
            request.tools?.map((t) => t.name),
            ["dial_keypad"],
          );
          await gate;
          signal.throwIfAborted();
          yield {
            type: "tool-call" as const,
            call: {
              id: "press",
              name: "dial_keypad",
              arguments: '{"keys":"0"}',
            },
          };
        },
        complete: async () => "",
      },
      executeTool: async () => {
        executed++;
        return { result: { status: "tones-played" }, waitForUser: true };
      },
    },
  );
  t.after(() => {
    release();
    h.session.close();
  });
  await tick();
  h.events.onEnd("Press one for dispatch, press zero for the operator.");
  await until(() => requested);
  h.session.pushAudio(Buffer.alloc(160, 255).toString("base64"));
  h.session.pushAudio(tone(700, 200).toString("base64"));
  h.events.onPartial("");
  await new Promise((r) => setTimeout(r, 250));
  release();
  await until(() => executed === 1);
  assert.equal(h.spoken.length, 0);
});

test("confirmed resumed speech cancels a pending menu decision before digits are sent", async (t) => {
  let pending = false,
    executed = 0,
    cancelled = false;
  const tool = {
    ...toolSchema.parse({
      type: "dtmf",
      name: "keypad",
      description: "Operator",
    }),
    id: "keypad",
  };
  const h = harness(
    { direction: "outbound", agent: configured(), tools: [tool] },
    {
      model: {
        async *stream(_request, signal) {
          pending = true;
          await new Promise<void>((resolve) =>
            signal.addEventListener(
              "abort",
              () => {
                cancelled = true;
                resolve();
              },
              { once: true },
            ),
          );
          signal.throwIfAborted();
          yield {
            type: "tool-call" as const,
            call: { id: "digit", name: "keypad", arguments: '{"keys":"0"}' },
          };
        },
        complete: async () => "",
      },
      executeTool: async () => {
        executed++;
        return { result: {} };
      },
    },
  );
  t.after(() => h.session.close());
  await tick();
  h.events.onEnd("Press zero for the operator");
  await until(() => pending);
  h.events.onSpeechStart();
  await until(() => cancelled);
  assert.equal(executed, 0);
});

test("DTMF playback is not cleared by a new STT partial or resume event", async (t) => {
  let sending = false,
    finished = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const tool = {
    ...toolSchema.parse({
      type: "dtmf",
      name: "keypad",
      description: "Operator",
    }),
    id: "keypad",
  };
  const h = harness(
    { direction: "outbound", agent: configured(), tools: [tool] },
    {
      model: {
        async *stream() {
          yield {
            type: "tool-call" as const,
            call: { id: "digit", name: "keypad", arguments: '{"keys":"0"}' },
          };
        },
        complete: async () => "",
      },
      executeTool: async (_tool, _call, context) => {
        sending = true;
        await gate;
        context.signal.throwIfAborted();
        finished = true;
        return { result: {}, waitForUser: true };
      },
    },
  );
  t.after(() => {
    release();
    h.session.close();
  });
  await tick();
  h.events.onEnd("Press zero for the operator");
  await until(() => sending);
  h.events.onSpeechStart();
  h.events.onPartial("Thank you for calling");
  h.events.onResume();
  release();
  await until(() => finished);
});

test("reported truncated voicemail forwarding uses the configured fallback exactly once", () => {
  const a = configured(); a.voicemailDetection.beepWaitSeconds = 20;
  a.voicemailDetection.beepTimeoutAction = "leave-message";
  const h = new CallHandling(a, trace, true, false, 0);
  h.observe("Your call has been forwarded to voice", false, 1400);
  assert.equal(h.observe("Your call has been forwarded to voice --", true, 3400).action, "wait");
  assert.equal(h.state, "voicemail");
  assert.equal(h.tick(23399).action, "none");
  assert.equal(h.tick(23400).action, "leave-message");
  assert.equal(h.tick(24000).action, "none");
});

test("screening acknowledgement stays automated until a human or voicemail responds", () => {
  const h = new CallHandling(configured(), trace, true, false, 0);
  assert.equal(h.observe("If you record your name and reason for calling, I'll see if this person is available.", true, 100).action, "screen");
  assert.equal(h.observe("Thanks, Jamie.", true, 1000).action, "wait");
  assert.equal(h.state, "screening-wait");
  assert.equal(h.observe("Please stay on the line.", true, 2000).action, "wait");
  assert.equal(h.observe("I'm sorry. This person is not available.", true, 3000).action, "wait");
  h.observe("If you would like to leave an additional message, please reply after the tone.", true, 4000);
  assert.equal(h.state, "voicemail");
  assert.equal(h.beep(4500).action, "leave-message");
});

test("unavailable mailboxes end without attempting to record a message", () => {
  for (const text of ["The person you are trying to reach has a voice mailbox that has not been set up yet. Please try your call again later. Goodbye.", "This mailbox is full."]) {
    const h = new CallHandling(configured(), trace, true, false, 0);
    assert.deepEqual(h.observe(text, true, 100), { action: "hangup", reason: "voicemail-unavailable" });
    assert.equal(h.beep(200).action, "none");
  }
});

test("voicemail rules preserve human conversation and actual transfers", () => {
  for (const text of ["Your call has been forwarded to a voice specialist.", "Your call is being transferred to sales.", "She said your call has been forwarded to voice.", "I heard the mailbox is full."])
    assert.notEqual(classifyAnswer(text).kind, "voicemail", text);
  const h = new CallHandling(configured(), trace, true, false, 0);
  h.observe("Please state your name and reason for calling.", true, 100);
  assert.equal(h.observe("Hello, this is Jane speaking.", true, 1000).action, "conversation");
});

test("truncated forwarding delivers the configured voicemail before ending the session", async t => {
  const h = harness({ direction: "outbound", agent: configured() });
  t.after(() => h.session.close());
  h.setAutoMark(false);
  await tick();
  h.events.onPartial("Your call has been forwarded to voice");
  h.events.onEnd("Your call has been forwarded to voice --");
  await tick();
  h.session.pushAudio(beepAudio().toString("base64"));
  await until(() => h.sent.some((m: any) => m.event === "mark"));
  assert.deepEqual(h.spoken, ["Please call Acme back."]);
  assert.equal(h.ended.length, 0);
  const mark = h.sent.find((m: any) => m.event === "mark") as any;
  h.session.handleMark(mark.mark.name);
  await until(() => h.ended.includes("voicemail"));
});

test("a complete transfer destination cancels a partial voicemail candidate", () => {
  const h = new CallHandling(configured(), trace, true, false, 0);
  h.observe("Your call has been forwarded to voice", false, 100);
  h.observe("Your call has been forwarded to voice support.", true, 200);
  assert.equal(h.state, "transfer-wait");
  assert.equal(h.beep(300).action, "none");
});

test("recipient unavailable with a recording invitation keeps the line open; a disabled mailbox ends it", () => {
  const h = new CallHandling(configured(), trace, true, false, 0);
  for (const text of [
    "Your call has been forwarded to voicemail.",
    "Your call has been forwarded to voicemail. The person you're trying to reach is not available.",
    "Your call has been forwarded to voicemail. The person you're trying to reach is not available. At the tone please record your message.",
  ]) assert.equal(h.observe(text, true, 100).action, "wait");
  assert.equal(h.beep(300).action, "leave-message");
  const unavailable = new CallHandling(configured(), trace, true, false, 0);
  assert.equal(unavailable.observe("You can't leave a message because the person you called has a voice mailbox that hasn’t been set up yet.", true, 100).reason, "voicemail-unavailable");
});

test("weak invitation plus beep owns playback across the original answer deadline", () => {
  for (const beepFirst of [true, false]) {
    const h = new CallHandling(configured(), trace, true, true, 0);
    const invitation = "Please leave your message for Sam.";
    if (beepFirst) h.beep(9900);
    const decision = h.observe(invitation, true, 10000);
    assert.equal((beepFirst ? decision : h.beep(10100)).action, "leave-message");
    assert.equal(h.observe(invitation, true, 10200).action, "none");
    assert.equal(h.tick(30100).action, "none");
    assert.equal(h.state, "voicemail-speaking");
    assert.equal(h.observe("To send a fax, press four now.", false, 31000).action, "none");
    assert.equal(h.observe("To send a fax, press four now.", true, 31200).action, "none");
    assert.match(h.beginDtmf(32000)!, /complete/);
  }
});

test("personalized callback greetings, screening prompts and live callers take distinct paths", () => {
  for (const text of [
    "Hi. I’m not in the office right now. Please leave me your name and number, and I’ll call you back.",
    "Thanks for calling. Please leave your name, phone, and property address, and I’ll be sure to return the call.",
  ]) {
    const h = new CallHandling(configured(), trace, true, true, 0);
    assert.equal(h.observe(text, true, 100).action, "wait");
    assert.equal(h.observe("Thank you.", true, 200).action, "wait");
    assert.equal(h.beep(300).action, "leave-message");
  }
  assert.equal(classifyAnswer("Could you leave your name and phone number so I can call you back?").kind, "human");
  assert.equal(classifyAnswer("Please record your name and reason for calling.").kind, "screening");
  assert.equal(classifyAnswer("For sales press two or for voicemail press three.").kind, "ivr");
});

test("an expired weak mailbox candidate waits for fresh speech instead of feeding the greeting to the model", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  h.observe("Please leave a message.", true, 1000);
  assert.deepEqual(h.tick(30000), { action: "listen" });
  assert.equal(h.observe("Hello, who is calling?", true, 31000).action, "conversation");
});

test("mailbox rejection uses only the offered recording option, once, across a provider reconnect", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  h.observe("Please record your message after the tone.", true, 0);
  h.beep(400);
  h.observe("We didn't get your message because you were not speaking.", true, 1000);
  h.observe("To disconnect, press one. To record your message, press two.", true, 1200);
  assert.equal(h.tick(1399).action, "none");
  assert.deepEqual(h.tick(1400), { action: "retry-recording", digit: "2" });
  assert.match(h.beginDtmf(1400, "1", true)!, /complete/);
  assert.equal(h.beginDtmf(1400, "2", true), undefined);
  assert.equal(h.beep(1500).action, "none");
  const resumed = new CallHandling(configured(), trace, true, true, 0);
  resumed.resume(h.checkpoint(), 1600);
  assert.equal(resumed.observe("To disconnect press one. To record your message press two.", true, 1800).action, "wait");
  assert.equal(resumed.tick(2200).action, "none");
  assert.equal(resumed.beep(2600).action, "leave-message");
  assert.equal(resumed.observe("We didn't get your message.", true, 3000).reason, "voicemail-message-unconfirmed");
  assert.equal(callOutcome({ status: "completed", endedReason: "voicemail-message-unconfirmed" })?.outcome, "voicemail-message-unconfirmed");
});

test("mailbox can reopen recording directly and a post-recording menu cannot confirm delivery", () => {
  const h = new CallHandling(configured(), trace, true, false, 0);
  h.observe("At the tone, please record your message.", true, 100);
  h.observe("The voice messaging service has not detected a message. Please start recording your message after the tone.", true, 500);
  assert.equal(h.beep(800).action, "leave-message");
  assert.equal(h.observe("To replay your message press one. To send this message now press pound or hang up.", true, 900).reason, "voicemail-message-unconfirmed");
});

test("screening handoff retries one empty reply with the human's turn and no repeated introduction to the screener", async t => {
  let attempts = 0;
  const a = configured();
  a.startSpeakingPlan.waitSeconds = 4;
  const callTrace = new CallTrace("CA-screen");
  const h = harness({ direction: "outbound", agent: a, trace: callTrace }, {
    model: { async *stream({ messages }) {
      attempts++;
      assert.equal(messages.filter(m => m.content === "Hello?").length, 1);
      assert.ok(messages.some(m => m.role === "system" && m.content.includes("call screener has connected")));
      if (attempts === 2) yield { type: "text", text: "Hi, this is Alex." };
    }, complete: async () => "" },
  });
  t.after(() => h.session.close());
  await tick();
  h.events.onEnd("Please state your name and reason for calling.");
  await until(() => callTrace.view().events.some(e => e.event === "playback.done"));
  h.events.onEnd("Please stay on the line.");
  h.events.onEnd("Hello?");
  await until(() => attempts === 2);
  assert.equal(callTrace.view().events.filter(e => e.event === "llm.empty_reply_retry").length, 1);
  assert.equal(callTrace.view().events.filter(e => e.event === "turn.failed").length, 0);
});

test("department menus reject an unoffered key without spending a selection and preserve extension entry", () => {
  const h = new CallHandling(configured(), trace, true, true, 0);
  h.observe("For billing press two. For sales press five.", true, 100);
  assert.equal(h.tick(300).action, "menu");
  assert.match(h.beginDtmf(300, "0")!, /not offered/);
  assert.equal(h.checkpoint().selections, 0);
  assert.equal(h.beginDtmf(300, "5"), undefined);
  h.dtmfCompleted(400);
  h.observe("Enter your extension followed by pound.", true, 500);
  assert.equal(h.tick(700).action, "menu");
  assert.equal(h.beginDtmf(700, "123#"), undefined);
});

test("a live IVR gets one correction for an unlisted key before any keypad side effect", async t => {
  for (const corrected of [true, false]) {
    let decisions = 0;
    const sent: string[] = [];
    const callTrace = new CallTrace("CA-menu-correction");
    const h = harness({ agent: configured(), direction: "outbound", trace: callTrace, tools: [{
      ...toolSchema.parse({ type: "dtmf", name: "keypad", description: "Reach billing" }), id: "keypad",
    }] }, {
      model: { async *stream({ messages }) {
        if (decisions) assert.ok(messages.at(-1)?.content.includes("not offered"));
        const keys = ++decisions === 2 && corrected ? "2" : "9";
        yield { type: "tool-call", call: { id: "choice" + decisions, name: "keypad", arguments: JSON.stringify({ keys }) } };
      }, complete: async () => "" },
      executeTool: async (_tool, call) => {
        sent.push(JSON.parse(call.arguments).keys);
        return { result: {}, waitForUser: true };
      },
    });
    t.after(() => h.session.close());
    h.events.onEnd("For sales press one. For billing press two.");
    await until(() => corrected ? sent.length === 1 : callTrace.view().events.filter(e => e.event === "ivr.selection_blocked").length === 2);
    assert.deepEqual(sent, corrected ? ["2"] : []);
    assert.equal(decisions, 2);
    assert.deepEqual(h.spoken, []);
    h.session.close();
  }
});

test("a mailbox re-record option uses the configured keypad transport and waits for the next beep", async t => {
  let modelCalls = 0;
  const keys: string[] = [];
  const callTrace = new CallTrace("CA-mailbox-retry");
  const a = configured();
  a.startSpeakingPlan.waitSeconds = 4;
  const h = harness({ agent: a, direction: "outbound", trace: callTrace, tools: [{
    ...toolSchema.parse({ type: "dtmf", name: "keypad", description: "Navigate the menu" }), id: "keypad",
  }] }, {
    model: { async *stream() { modelCalls++; }, complete: async () => "" },
    executeTool: async (_tool, call) => {
      keys.push(JSON.parse(call.arguments).keys);
      return { result: { status: "tones-played" }, waitForUser: true };
    },
  });
  t.after(() => h.session.close());
  h.setAutoMark(false);
  await tick();
  h.events.onEnd("Please leave your message for Sam.");
  h.session.pushAudio(beepAudio().toString("base64"));
  await until(() => h.sent.some((m: any) => m.event === "mark"));
  const oldMark = (h.sent.find((m: any) => m.event === "mark") as any).mark.name;
  h.events.onEnd("We did not get your message. To disconnect press one. To record your message press two.");
  h.session.handleMark(oldMark);
  await until(() => keys.length === 1);
  assert.deepEqual(keys, ["2"]);
  assert.deepEqual(h.ended, []);
  h.setAutoMark(true);
  h.session.pushAudio(beepAudio().toString("base64"));
  await until(() => h.ended.includes("voicemail"));
  assert.equal(modelCalls, 0);
  assert.equal(callTrace.view().events.filter(e => e.event === "voicemail.playback_acknowledged").length, 1);
});

test("cancelled speculative empty replies cannot retry or speak to a resumed caller", async t => {
  const callTrace = new CallTrace("CA-empty-resumed");
  let requests = 0;
  const h = harness({ agent: configured(), direction: "outbound", trace: callTrace }, {
    model: { async *stream() {
      if (++requests === 1) yield { type: "text", text: "How can I help?" };
    }, complete: async () => "" },
  });
  t.after(() => h.session.close());
  h.events.onEnd("Hello?");
  await until(() => callTrace.view().events.some(e => e.event === "playback.done"));
  h.events.onEagerEnd("I need assistance.");
  await until(() => requests === 2);
  h.events.onResume();
  await tick();
  assert.equal(requests, 2);
  assert.equal(callTrace.view().events.filter(e => e.event === "llm.empty_reply_retry").length, 0);
});

test("human response counts endpointing silence toward the configured wait", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const a = configured();
  a.startSpeakingPlan.waitSeconds = 4;
  const h = harness({ agent: a, direction: "outbound" });
  t.after(() => h.session.close());
  await tick();
  h.events.onSpeechStart();
  h.session.pushAudio(tone(600, 20).toString("base64"));
  now += 4100;
  h.events.onEnd("Hello?");
  await until(() => h.sent.some((m: any) => m.event === "mark"));
});

test("two empty replies to a live greeting use the configured introduction without a tool or a third request", async t => {
  const a = configured();
  a.firstMessage = "Hi, this is Jamie from Acme.";
  let requests = 0;
  const h = harness({ agent: a, direction: "outbound" }, {
    model: { async *stream() { requests++; }, complete: async () => "" },
  });
  t.after(() => h.session.close());
  await tick();
  h.events.onEnd("Hello?");
  await until(() => h.sent.some((m: any) => m.event === "mark"));
  assert.equal(requests, 2);
  assert.deepEqual(h.spoken, [a.firstMessage]);
});

test("a fixed introduction interrupted before first audio is absent from the conversation history", async t => {
  const a = configured();
  a.firstMessageMode = "assistant-speaks-first";
  a.firstMessage = "This is the opening that was never played.";
  a.startSpeakingPlan.waitSeconds = 3;
  let requested = false;
  const callTrace = new CallTrace("CA-interrupted-opening");
  const h = harness({ agent: a, direction: "outbound", trace: callTrace }, {
    model: { async *stream({ messages }) {
      assert.equal(messages.some(m => m.role === "assistant" && m.content.includes(a.firstMessage)), false);
      requested = true;
      yield { type: "text", text: "Hello." };
    }, complete: async () => "" },
  });
  t.after(() => h.session.close());
  await tick();
  h.events.onPartial("Hello there.");
  h.events.onEnd("Hello there.");
  await until(() => requested);
  assert.equal(callTrace.view().transcript.some(row => row.role === "agent" && row.text.includes(a.firstMessage)), false);
});
