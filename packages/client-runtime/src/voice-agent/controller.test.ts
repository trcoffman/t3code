import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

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

function setup(options: { readonly microphoneError?: unknown; readonly model?: string } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const sendWaiters: Array<{
    readonly match: (event: Record<string, unknown>) => boolean;
    readonly done: () => void;
  }> = [];
  const channelListeners = new Map<string, Array<Listener>>();
  const channel: VoiceAgentDataChannel & { readyState: string } = {
    readyState: "connecting",
    send: (data) => {
      const event = JSON.parse(data) as Record<string, unknown>;
      sent.push(event);
      for (const waiter of sendWaiters.splice(0)) {
        if (waiter.match(event)) waiter.done();
        else sendWaiters.push(waiter);
      }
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
  const stateWaiters: Array<{
    readonly match: (state: VoiceAgentState) => boolean;
    readonly done: () => void;
  }> = [];
  const controller = new VoiceAgentController({
    media: {
      createPeerConnection: () => peer,
      getMicrophone: async () => {
        if (options.microphoneError !== undefined) throw options.microphoneError;
        return microphone;
      },
    },
    createSession: async (offer) => ({
      sdp: `answer-for-${offer}`,
      model: options.model ?? "gpt-realtime-2.1",
    }),
    callTool,
    onStateChange: (state) => {
      for (const waiter of stateWaiters.splice(0)) {
        if (waiter.match(state)) waiter.done();
        else stateWaiters.push(waiter);
      }
    },
  });
  const emit = (event: Record<string, unknown>) => {
    for (const listener of channelListeners.get("message") ?? [])
      listener({ data: JSON.stringify(event) });
  };
  const open = () => {
    channel.readyState = "open";
    for (const listener of channelListeners.get("open") ?? []) listener({});
  };
  const untilSent = (match: (event: Record<string, unknown>) => boolean) =>
    sent.some(match)
      ? Promise.resolve()
      : new Promise<void>((done) => sendWaiters.push({ match, done }));
  const untilState = (match: (state: VoiceAgentState) => boolean) =>
    match(controller.getState())
      ? Promise.resolve()
      : new Promise<void>((done) => stateWaiters.push({ match, done }));
  const functionCall = (responseId: string, callId: string, name: string, args: object) =>
    emit({
      type: "response.output_item.done",
      response_id: responseId,
      item: { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) },
    });
  return {
    controller,
    sent,
    emit,
    open,
    untilSent,
    untilState,
    functionCall,
    callTool,
    toolResults,
    track,
    remoteDescriptions,
  };
}

describe("VoiceAgentController", () => {
  it("answers through the environment and listens once the event channel opens", async () => {
    const voice = setup();
    await voice.controller.start();
    expect(voice.remoteDescriptions).toEqual([{ type: "answer", sdp: "answer-for-offer-sdp" }]);
    expect(voice.controller.getState().status).toBe("connecting");
    voice.open();
    expect(voice.controller.getState().status).toBe("listening");
  });

  it("returns each call's output, then asks for a reply once every call of the response settles", async () => {
    const voice = setup();
    await voice.controller.start();
    voice.open();
    voice.functionCall("resp-1", "call-1", "t3_thread_list", { allProjects: true });
    voice.functionCall("resp-1", "call-2", "t3_thread_send", {
      threadId: "t",
      message: "Run the tests",
    });
    voice.emit({ type: "response.done", response: { id: "resp-1", status: "completed" } });
    expect(voice.callTool).toHaveBeenCalledTimes(2);
    expect(
      voice.controller
        .getState()
        .actions.map((action) => [action.label, action.detail, action.status]),
    ).toEqual([
      ["Listed threads", null, "running"],
      ["Sent a message", "Run the tests", "running"],
    ]);

    voice.toolResults.get("t3_thread_list")!.resolve({ ok: true, output: '{"threads":[]}' });
    await voice.untilSent(
      (event) => (event.item as { call_id?: string } | undefined)?.call_id === "call-1",
    );
    expect(voice.sent.some((event) => event.type === "response.create")).toBe(false);

    voice.toolResults.get("t3_thread_send")!.resolve({ ok: false, output: "Thread not found." });
    await voice.untilSent((event) => event.type === "response.create");
    expect(voice.sent).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: "call-1", output: '{"threads":[]}' },
      },
      {
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: "call-2", output: "Thread not found." },
      },
      { type: "response.create" },
    ]);
    expect(voice.controller.getState().actions.map((action) => action.status)).toEqual([
      "done",
      "failed",
    ]);
  });

  it("lets the user's new turn reply after barge-in instead of requesting another response", async () => {
    const voice = setup();
    await voice.controller.start();
    voice.open();
    voice.emit({ type: "input_audio_buffer.speech_started", item_id: "user-1" });
    voice.emit({
      type: "response.output_audio_transcript.delta",
      item_id: "reply-1",
      delta: "Sure, I'll",
    });
    voice.emit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "user-1",
      transcript: "Start a thread",
    });
    voice.functionCall("resp-1", "call-1", "t3_thread_launch", { title: "Fix the build" });
    voice.emit({ type: "input_audio_buffer.speech_started", item_id: "user-2" });
    voice.emit({ type: "response.done", response: { id: "resp-1", status: "cancelled" } });
    voice.emit({
      type: "response.output_audio_transcript.done",
      item_id: "reply-1",
      transcript: "Sure, I'll start it now.",
    });

    expect(
      voice.controller
        .getState()
        .transcript.map((entry) => [entry.role, entry.text, entry.interrupted]),
    ).toEqual([
      ["user", "Start a thread", false],
      ["assistant", "Sure, I'll", true],
      ["user", "", false],
    ]);
    voice.toolResults.get("t3_thread_launch")!.resolve({ ok: true, output: "{}" });
    await voice.untilState((state) => state.actions[0]?.status === "done");
    expect(voice.sent.map((event) => event.type)).toEqual(["conversation.item.create"]);
  });

  it("follows the thread it sent work to and speaks its result once the user's turn ends", async () => {
    const voice = setup();
    await voice.controller.start();
    voice.open();
    const shell = (patch: Partial<VoiceAgentThread>): VoiceAgentThread => ({
      id: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      title: "Fix the build",
      status: "completed",
      latestRunId: RunId.make("run-1"),
      activeRunId: null,
      pendingRuntimeRequest: null,
      lastError: null,
      ...patch,
    });
    voice.controller.observeThreads([shell({})]);

    voice.functionCall("resp-1", "call-1", "t3_thread_send", {
      threadId: "thread-1",
      message: "Fix the build",
    });
    voice.emit({ type: "response.done", response: { id: "resp-1", status: "completed" } });
    voice.toolResults
      .get("t3_thread_send")!
      .resolve({ ok: true, output: '{"threadId":"thread-1"}' });
    await voice.untilSent((event) => event.type === "response.create");
    voice.emit({ type: "response.created" });
    voice.emit({ type: "response.done", response: { id: "resp-2", status: "completed" } });
    voice.sent.length = 0;

    voice.controller.observeThreads([shell({ latestRunId: RunId.make("run-2") })]);
    voice.toolResults.get("t3_thread_read")!.resolve({ ok: true, output: "I fixed the build." });
    await voice.untilSent((event) => event.type === "response.create");
    expect(voice.callTool).toHaveBeenLastCalledWith(
      "t3_thread_read",
      JSON.stringify({ threadId: "thread-1", limit: 1, maxCharsPerItem: 4000 }),
    );
    expect(voice.sent.map((event) => event.type)).toEqual([
      "conversation.item.create",
      "response.create",
    ]);
    expect(JSON.stringify(voice.sent[0])).toContain("I fixed the build.");
    voice.emit({ type: "response.created" });
    voice.emit({ type: "response.done", response: { id: "resp-3", status: "completed" } });
    voice.sent.length = 0;

    // While the user talks, news waits for the end of their turn's reply.
    voice.emit({ type: "input_audio_buffer.speech_started", item_id: "user-1" });
    voice.controller.observeThreads([
      shell({ status: "failed", latestRunId: RunId.make("run-3"), lastError: "Tests failed" }),
    ]);
    voice.emit({ type: "input_audio_buffer.speech_stopped" });
    voice.emit({ type: "response.created" });
    expect(voice.sent).toEqual([]);
    voice.emit({ type: "response.done", response: { id: "resp-4", status: "completed" } });
    expect(voice.sent.map((event) => event.type)).toEqual([
      "conversation.item.create",
      "response.create",
    ]);
    expect(JSON.stringify(voice.sent[0])).toContain("Tests failed");
  });

  it("speaks GPT-Live's protocol when the server opened a GPT-Live session", async () => {
    const voice = setup({ model: "gpt-live-1" });
    await voice.controller.start();
    voice.open();
    // GPT-Live takes no commands until it says the session started.
    expect(voice.controller.getState().status).toBe("connecting");
    const shell = (patch: Partial<VoiceAgentThread> = {}): VoiceAgentThread => ({
      id: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      title: "Fix the build",
      status: "completed",
      latestRunId: RunId.make("run-1"),
      activeRunId: null,
      pendingRuntimeRequest: null,
      lastError: null,
      ...patch,
    });
    voice.controller.observeThreads([shell()]);
    voice.controller.setFocus(ThreadId.make("thread-1"));
    expect(voice.sent).toEqual([]);
    voice.emit({ type: "session.started", session: { id: "live_1" } });
    expect(voice.controller.getState().status).toBe("listening");
    expect(voice.sent).toEqual([
      expect.objectContaining({ type: "session.instructions.append", delegation_id: null }),
    ]);
    voice.sent.length = 0;

    voice.emit({ type: "session.input_transcript.delta", delta: "Run the ", start_ms: 0 });
    voice.emit({ type: "session.input_transcript.delta", delta: "tests", start_ms: 200 });
    voice.emit({ type: "session.output_transcript.delta", delta: "On it.", start_ms: 900 });
    expect(voice.controller.getState().transcript.map(({ role, text }) => [role, text])).toEqual([
      ["user", "Run the tests"],
      ["assistant", "On it."],
    ]);

    // The backend's calls come wrapped; each result returns, then one response.create resumes it.
    voice.emit({
      type: "response.event",
      delegation_id: "item_1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call-1",
          name: "t3_thread_send",
          arguments: '{"threadId":"thread-1","message":"Run the tests"}',
        },
      },
    });
    voice.emit({
      type: "response.event",
      delegation_id: "item_1",
      event: { type: "response.completed", response: { id: "resp_1", output: [] } },
    });
    voice.toolResults
      .get("t3_thread_send")!
      .resolve({ ok: true, output: '{"threadId":"thread-1"}' });
    await voice.untilSent((event) => event.type === "response.create");
    expect(voice.sent).toEqual([
      {
        type: "response.item.create",
        item: {
          type: "function_call_output",
          call_id: "call-1",
          output: '{"threadId":"thread-1"}',
        },
      },
      { type: "response.create" },
    ]);
    voice.sent.length = 0;

    // News about followed work becomes commentary GPT-Live paraphrases, sent right away.
    voice.controller.observeThreads([
      shell({ status: "failed", latestRunId: RunId.make("run-2"), lastError: "Tests failed" }),
    ]);
    await voice.untilSent((event) => event.type === "session.commentary.append");
    expect(voice.sent).toEqual([
      expect.objectContaining({ type: "session.commentary.append", delegation_id: null }),
    ]);
    expect(String(voice.sent[0]?.content)).toContain("Tests failed");

    voice.emit({ type: "session.closed", reason: "expired" });
    expect(voice.controller.getState()).toMatchObject({ status: "error" });
  });

  it("drops a tool result that arrives after the session stopped", async () => {
    const voice = setup();
    await voice.controller.start();
    voice.open();
    voice.functionCall("resp-1", "call-1", "t3_thread_interrupt", {});
    voice.controller.stop();
    expect(voice.track.stop).toHaveBeenCalled();
    voice.toolResults.get("t3_thread_interrupt")!.resolve({ ok: true, output: "{}" });
    await voice.toolResults.get("t3_thread_interrupt")!.promise;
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
