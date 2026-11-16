import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  VOICE_AGENT_MICROPHONE_ERROR,
  VoiceAgentController,
  type VoiceAgentDataChannel,
  type VoiceAgentPeerConnection,
  type VoiceAgentState,
  type VoiceAgentStream,
} from "./controller.ts";
import type { VoiceAgentThread } from "./threadUpdates.ts";

type Listener = (event: { readonly data?: unknown }) => void;

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const shell = (patch: Partial<VoiceAgentThread> = {}): VoiceAgentThread => ({
  id: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  title: "Fix the build",
  status: "completed",
  latestRunId: RunId.make("run-1"),
  activeRunId: null,
  latestRunBackgroundWake: false,
  pendingRuntimeRequest: null,
  lastError: null,
  ...patch,
});

function setup(options: { readonly microphoneError?: unknown } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  const wake = () => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  const channelListeners = new Map<string, Array<Listener>>();
  const channel: VoiceAgentDataChannel & { readyState: string } = {
    readyState: "connecting",
    send: (data) => {
      sent.push(JSON.parse(data) as Record<string, unknown>);
      wake();
    },
    close: vi.fn(),
    addEventListener: (type, listener) =>
      channelListeners.set(type, [...(channelListeners.get(type) ?? []), listener]),
  };
  const track = { enabled: true, stop: vi.fn() };
  const microphone: VoiceAgentStream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const remoteDescriptions: Array<unknown> = [];
  const peer: VoiceAgentPeerConnection = {
    connectionState: "new",
    createDataChannel: () => channel,
    addTrack: vi.fn(),
    createOffer: async () => ({ sdp: "offer-sdp" }),
    setLocalDescription: async () => {},
    setRemoteDescription: async (description) => {
      remoteDescriptions.push(description);
    },
    addEventListener: () => {},
    close: vi.fn(),
  };
  const toolResults = new Map<
    string,
    ReturnType<typeof deferred<{ ok: boolean; output: string }>>
  >();
  const callTool = vi.fn((name: string, _args: string) => {
    const result = deferred<{ ok: boolean; output: string }>();
    toolResults.set(name, result);
    return result.promise;
  });
  const controller = new VoiceAgentController({
    media: {
      createPeerConnection: () => peer,
      getMicrophone: async () => {
        if (options.microphoneError !== undefined) throw options.microphoneError;
        return microphone;
      },
    },
    createSession: async (offer) => ({ sdp: `answer-for-${offer}` }),
    callTool,
    onStateChange: wake,
  });
  const emit = (event: Record<string, unknown>) => {
    for (const listener of channelListeners.get("message") ?? [])
      listener({ data: JSON.stringify(event) });
  };
  /** Opens the channel and GPT-Live's session, then forgets what was sent on the way. */
  const begin = async () => {
    await controller.start();
    channel.readyState = "open";
    emit({ type: "session.started", session: { id: "live_1" } });
  };
  /** Resolves once `ready` holds, re-checking on every send and state change; never polls. */
  const until = async (
    ready: (sent: ReadonlyArray<Record<string, unknown>>, state: VoiceAgentState) => boolean,
  ) => {
    while (!ready(sent, controller.getState()))
      await new Promise<void>((done) => waiters.push(done));
  };
  const send = (name: string, ok = true) =>
    toolResults.get(name)!.resolve({ ok, output: '{"threadId":"thread-1"}' });
  return {
    controller,
    sent,
    emit,
    begin,
    until,
    send,
    callTool,
    toolResults,
    track,
    remoteDescriptions,
  };
}

const agentMessage = (itemId: string, runId: string, text: string, position: number) => ({
  position,
  itemId,
  runId,
  type: "assistant_message",
  status: "completed",
  text,
});
const readOutput = (...items: ReadonlyArray<object>) => JSON.stringify({ items });
const readCall = [
  "t3_thread_read",
  JSON.stringify({ threadId: "thread-1", limit: 3, maxCharsPerItem: 1200 }),
];

const sendCall = (message: string, threadId = "thread-1") => [
  "t3_thread_send",
  JSON.stringify({ threadId, message, mode: "auto" }),
];

describe("VoiceAgentController", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers through the environment and takes commands once GPT-Live's session starts", async () => {
    const voice = setup();
    await voice.controller.start();
    expect(voice.remoteDescriptions).toEqual([{ type: "answer", sdp: "answer-for-offer-sdp" }]);
    voice.controller.observeThreads([shell()]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    expect(voice.controller.getState().status).toBe("connecting");
    expect(voice.sent).toEqual([]);

    await voice.begin();
    expect(voice.controller.getState().status).toBe("listening");
    expect(voice.sent).toEqual([
      expect.objectContaining({ type: "session.instructions.append", delegation_id: null }),
    ]);
    expect(String(voice.sent[0]?.content)).toContain('"Fix the build"');
  });

  it("sends what the user said to the thread, word for word, whether or not the model delegates", async () => {
    const voice = setup();
    await voice.begin();
    voice.controller.observeThreads([shell()]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    voice.sent.length = 0;

    voice.emit({ type: "session.input_transcript.delta", delta: "Build the " });
    voice.emit({ type: "session.input_transcript.delta", delta: "Android app." });
    voice.emit({ type: "session.output_transcript.delta", delta: "Hold on, let me check." });
    expect(voice.controller.getState().transcript.map(({ role, text }) => [role, text])).toEqual([
      ["user", "Build the Android app."],
      ["assistant", "Hold on, let me check."],
    ]);

    // Delegating means the model heard a finished request; the client sends it and answers.
    voice.emit({ type: "session.delegation.created", delegation: { id: "dlg_1" } });
    vi.advanceTimersByTime(600);
    expect(voice.callTool).toHaveBeenLastCalledWith(...sendCall("Build the Android app."));
    voice.send("t3_thread_send");
    await voice.until((sent) => sent.length > 0);
    expect(voice.sent).toEqual([
      expect.objectContaining({ type: "session.commentary.append", delegation_id: "dlg_1" }),
    ]);
    expect(voice.controller.getState().actions).toEqual([
      expect.objectContaining({ label: "Told the agent", detail: "Build the Android app." }),
    ]);
    voice.sent.length = 0;

    // Without a delegation, it goes once the user pauses.
    voice.emit({ type: "session.input_transcript.delta", delta: "Then run the tests." });
    vi.advanceTimersByTime(1_999);
    expect(voice.callTool).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(voice.callTool).toHaveBeenLastCalledWith(...sendCall("Then run the tests."));
  });

  it("doesn't send the model's own words when the transcript hears them back", async () => {
    const voice = setup();
    await voice.begin();
    voice.controller.observeThreads([shell()]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    voice.sent.length = 0;

    voice.emit({ type: "session.output_transcript.delta", delta: "Got it." });
    voice.emit({ type: "session.input_transcript.delta", delta: "Got it" });
    voice.emit({ type: "session.delegation.created", delegation: { id: "dlg_1" } });
    vi.advanceTimersByTime(600);
    await voice.until((sent) => sent.length > 0);
    expect(voice.sent).toHaveLength(1);
    expect(voice.callTool).not.toHaveBeenCalled();
    expect(String(voice.sent[0]?.content)).toContain("Nothing new");
  });

  it("tells the model when speech reached no agent", async () => {
    const voice = setup();
    await voice.begin();
    voice.sent.length = 0;
    voice.emit({ type: "session.input_transcript.delta", delta: "Run the tests." });
    voice.emit({ type: "session.delegation.created", delegation: { id: "dlg_1" } });
    vi.advanceTimersByTime(600);
    await voice.until((sent) => sent.length > 0);
    expect(voice.sent).toHaveLength(1);
    expect(String(voice.sent[0]?.content)).toContain("isn't on a thread");

    // "Yes" for an approval can't go in as a message; the agent would never see it.
    voice.controller.observeThreads([
      shell({
        status: "running",
        activeRunId: RunId.make("run-1"),
        pendingRuntimeRequest: { id: "request-1", kind: "command" },
      } as Partial<VoiceAgentThread>),
    ]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    voice.sent.length = 0;
    voice.emit({ type: "session.input_transcript.delta", delta: "Yes, go ahead." });
    voice.emit({ type: "session.delegation.created", delegation: { id: "dlg_2" } });
    vi.advanceTimersByTime(600);
    await voice.until((sent) => sent.length > 0);
    expect(voice.sent).toHaveLength(1);
    expect(voice.callTool).not.toHaveBeenCalled();
    expect(String(voice.sent[0]?.content)).toContain("T3 Code app");
  });

  it("keeps following a thread it sent to after the user leaves it, and speaks its results", async () => {
    const voice = setup();
    await voice.begin();
    voice.controller.observeThreads([shell()]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    voice.emit({ type: "session.input_transcript.delta", delta: "Fix the build." });
    vi.advanceTimersByTime(2_000);
    voice.send("t3_thread_send");
    await voice.until((_, state) => state.actions[0]?.status === "done");
    voice.controller.setFocus(null);
    voice.sent.length = 0;

    voice.controller.observeThreads([shell({ latestRunId: RunId.make("run-2") })]);
    expect(voice.callTool).toHaveBeenLastCalledWith(...readCall);
    voice.toolResults.get("t3_thread_read")!.resolve({
      ok: true,
      output: readOutput(agentMessage("item-1", "run-2", "I fixed the build.", 4)),
    });
    await voice.until((sent) => sent.length > 0);
    expect(voice.sent).toEqual([
      expect.objectContaining({ type: "session.commentary.append", delegation_id: null }),
    ]);
    expect(JSON.stringify(voice.sent)).toContain("I fixed the build.");
    voice.sent.length = 0;

    voice.controller.observeThreads([
      shell({ status: "failed", latestRunId: RunId.make("run-3"), lastError: "Tests failed" }),
    ]);
    await voice.until((sent) => sent.length > 0);
    expect(voice.sent).toHaveLength(1);
    expect(String(voice.sent[0]?.content)).toContain("Tests failed");

    voice.emit({ type: "session.closed", reason: "expired" });
    expect(voice.controller.getState()).toMatchObject({ status: "error" });
  });

  it("speaks the agent's messages while it works, and doesn't repeat them when it finishes", async () => {
    const voice = setup();
    await voice.begin();
    const running = (patch: Partial<VoiceAgentThread> = {}) =>
      shell({
        status: "running",
        latestRunId: RunId.make("run-2"),
        activeRunId: RunId.make("run-2"),
        ...patch,
      });
    voice.controller.observeThreads([running()]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    voice.sent.length = 0;

    // Each change restarts the wait, so a burst of activity reads the thread once.
    voice.controller.observeThreads([running({ title: "Fix the build " })]);
    vi.advanceTimersByTime(500);
    voice.controller.observeThreads([running()]);
    vi.advanceTimersByTime(999);
    expect(voice.callTool).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(voice.callTool).toHaveBeenLastCalledWith(...readCall);
    voice.toolResults.get("t3_thread_read")!.resolve({
      ok: true,
      output: readOutput(
        agentMessage("old", "run-1", "Last turn's answer.", 1),
        {
          position: 2,
          itemId: "user",
          runId: "run-2",
          type: "user_message",
          status: "completed",
          text: "Fix it.",
        },
        agentMessage("item-1", "run-2", "The build fails on a missing env var.", 3),
      ),
    });
    await voice.until((sent) => sent.length > 0);
    expect(String(voice.sent[0]?.content)).toContain("Progress");
    expect(String(voice.sent[0]?.content)).toContain("missing env var");
    expect(String(voice.sent[0]?.content)).not.toContain("Last turn's answer");
    voice.sent.length = 0;

    voice.controller.observeThreads([running({ status: "completed", activeRunId: null })]);
    voice.toolResults.get("t3_thread_read")!.resolve({
      ok: true,
      output: readOutput(
        agentMessage("item-1", "run-2", "The build fails on a missing env var.", 3),
      ),
    });
    await voice.until((sent) => sent.length > 0);
    expect(String(voice.sent[0]?.content)).toContain("already told the user");
    expect(String(voice.sent[0]?.content)).not.toContain("missing env var");
  });

  it("drops a send that finishes after the session stopped", async () => {
    const voice = setup();
    await voice.begin();
    voice.controller.observeThreads([shell()]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    voice.emit({ type: "session.input_transcript.delta", delta: "Fix the build." });
    voice.emit({ type: "session.delegation.created", delegation: { id: "dlg_1" } });
    vi.advanceTimersByTime(600);
    voice.controller.stop();
    expect(voice.track.stop).toHaveBeenCalled();
    voice.sent.length = 0;
    voice.send("t3_thread_send");
    await voice.toolResults.get("t3_thread_send")!.promise;
    expect(voice.controller.getState()).toMatchObject({ status: "idle", actions: [] });
    expect(voice.sent).toEqual([]);
  });

  it("explains a denied microphone instead of the browser's error", async () => {
    const voice = setup({
      microphoneError: Object.assign(new Error("denied"), { name: "NotAllowedError" }),
    });
    await voice.controller.start();
    expect(voice.controller.getState()).toMatchObject({
      status: "error",
      error: VOICE_AGENT_MICROPHONE_ERROR,
    });
  });
});
