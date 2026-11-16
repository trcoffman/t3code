// @effect-diagnostics globalTimers:off - The controller runs in web and native clients, outside an Effect runtime.
import {
  ThreadId,
  isVoiceAgentLiveModel,
  type VoiceAgentSessionResult,
  type VoiceAgentToolCallResult,
} from "@t3tools/contracts";

import {
  nextVoiceAgentThreadUpdates,
  type VoiceAgentThread,
  type VoiceAgentThreadMemory,
  type VoiceAgentThreadUpdate,
} from "./threadUpdates.ts";

export type VoiceAgentStatus =
  | "idle"
  | "connecting"
  | "listening"
  | "user-speaking"
  | "thinking"
  | "assistant-speaking"
  | "error";

export type VoiceAgentTranscriptEntry = {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly final: boolean;
  /** The user talked over this reply, so the model stopped it partway. */
  readonly interrupted: boolean;
};

export type VoiceAgentAction = {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly detail: string | null;
  /** `unknown`: the session ended before the result came back, so it may have run anyway. */
  readonly status: "running" | "done" | "failed" | "unknown";
};

export type VoiceAgentState = {
  readonly status: VoiceAgentStatus;
  readonly transcript: ReadonlyArray<VoiceAgentTranscriptEntry>;
  readonly actions: ReadonlyArray<VoiceAgentAction>;
  readonly muted: boolean;
  readonly error: string | null;
};

export const INITIAL_VOICE_AGENT_STATE: VoiceAgentState = {
  status: "idle",
  transcript: [],
  actions: [],
  muted: false,
  error: null,
};

export const VOICE_AGENT_MICROPHONE_ERROR =
  "Voice control needs the microphone. Allow access in your browser or system settings and try again.";

const MAX_ENTRIES = 60;
const DATA_CHANNEL = "oai-events";
/** Tools that hand a thread work, so its result is worth saying when it lands. */
const FOLLOW_TOOLS = new Set(["t3_thread_send", "t3_thread_launch", "t3_approval"]);

/*
 * The slice of the W3C WebRTC API the controller uses. Browsers and react-native-webrtc both
 * provide it, so each platform passes its own implementation and nothing else differs.
 */
type Listener = (event: {
  readonly data?: unknown;
  readonly streams?: ReadonlyArray<unknown>;
}) => void;
export interface VoiceAgentDataChannel {
  readonly readyState: string;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "close" | "message", listener: Listener): void;
}
export interface VoiceAgentTrack {
  enabled: boolean;
  stop(): void;
}
export interface VoiceAgentStream {
  getTracks(): ReadonlyArray<VoiceAgentTrack>;
  getAudioTracks(): ReadonlyArray<VoiceAgentTrack>;
}
export interface VoiceAgentPeerConnection {
  readonly connectionState: string;
  createDataChannel(label: string): VoiceAgentDataChannel;
  addTrack(track: VoiceAgentTrack, stream: VoiceAgentStream): unknown;
  createOffer(): Promise<{ readonly sdp?: string | null | undefined }>;
  setLocalDescription(description: { readonly sdp?: string | null | undefined }): Promise<void>;
  setRemoteDescription(description: {
    readonly type: "answer";
    readonly sdp: string;
  }): Promise<void>;
  addEventListener(type: "track" | "connectionstatechange", listener: Listener): void;
  close(): void;
}
export interface VoiceAgentMedia {
  readonly createPeerConnection: () => VoiceAgentPeerConnection;
  /** Must request echo cancellation, or the model hears itself and interrupts its own replies. */
  readonly getMicrophone: () => Promise<VoiceAgentStream>;
  /** Plays the model's audio and returns a cleanup. Omit where remote tracks play by themselves. */
  readonly playRemote?: (stream: unknown) => () => void;
}

export interface VoiceAgentControllerDependencies {
  readonly media: VoiceAgentMedia;
  /** Exchanges the offer through the environment, which holds the OpenAI key, for an answer. */
  readonly createSession: (offerSdp: string) => Promise<VoiceAgentSessionResult>;
  readonly callTool: (name: string, args: string) => Promise<VoiceAgentToolCallResult>;
  readonly onStateChange: (state: VoiceAgentState) => void;
}

const ACTION_LABELS: Record<string, string> = {
  t3_project_list: "Listed projects",
  t3_thread_list: "Listed threads",
  t3_thread_read: "Read a thread",
  t3_thread_search: "Searched threads",
  t3_thread_launch: "Started a thread",
  t3_thread_send: "Sent a message",
  t3_thread_interrupt: "Interrupted a thread",
  t3_pending_request: "Checked agent questions",
};

function parseArguments(args: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(args);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function followedThreadId(name: string, args: string, output: string): ThreadId | null {
  if (!FOLLOW_TOOLS.has(name)) return null;
  const id = parseArguments(output).threadId ?? parseArguments(args).threadId;
  return typeof id === "string" && id !== "" ? ThreadId.make(id) : null;
}

type DescribedThread = Pick<VoiceAgentThread, "id" | "projectId" | "title">;

const describeThread = (thread: DescribedThread) =>
  `"${thread.title}" (threadId ${thread.id}, projectId ${thread.projectId})`;

/** What the session is told when the thread the user is looking at changes. */
export const voiceAgentFocusContext = (thread: DescribedThread | undefined) =>
  thread === undefined
    ? "Context: the user isn't looking at a thread now."
    : `Context: the user is looking at ${describeThread(thread)}. Unless they name other work, they mean this thread.`;

/** GPT-Live caps each injected note at 500 tokens. */
const MAX_LIVE_NOTE_CHARS = 1_600;
/** GPT-Live sends no speech start or stop events, so activity reads as over after this quiet. */
const LIVE_ACTIVITY_SETTLE_MS = 1_200;
const LIVE_RESPONSE_ENDS = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
]);

const liveNote = (
  type: "session.instructions.append" | "session.commentary.append",
  text: string,
) => ({
  type,
  delegation_id: null,
  content:
    text.length <= MAX_LIVE_NOTE_CHARS
      ? text
      : `${text.slice(0, MAX_LIVE_NOTE_CHARS)}… (truncated)`,
});

function liveClosedMessage(reason: unknown): string {
  switch (reason) {
    case "expired":
      return "The voice session reached its time limit. Start again to keep talking.";
    case "content":
      return "OpenAI ended the voice session for its content policy.";
    default:
      return "The voice session ended. Start again to keep talking.";
  }
}

const systemMessage = (text: string) => ({
  type: "conversation.item.create",
  item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
});

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 160) : null;

/** What the action log shows for a call: a past-tense label and the one argument a person cares about. */
function describeVoiceAgentAction(
  name: string,
  args: string,
): { readonly label: string; readonly detail: string | null } {
  const parsed = parseArguments(args);
  if (name === "t3_approval") {
    return parsed.action === "respond"
      ? { label: "Answered an approval", detail: text(parsed.decision) }
      : { label: "Checked approvals", detail: null };
  }
  const detail =
    name === "t3_thread_send"
      ? text(parsed.message)
      : name === "t3_thread_launch"
        ? text(parsed.title)
        : name === "t3_thread_search"
          ? text(parsed.query)
          : null;
  return { label: ACTION_LABELS[name] ?? name, detail };
}

type ServerEvent = { readonly type?: unknown; readonly [key: string]: unknown };
type FunctionCallItem = {
  readonly type: "function_call";
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
};

const isFunctionCall = (item: unknown): item is FunctionCallItem =>
  typeof item === "object" &&
  item !== null &&
  (item as { type?: unknown }).type === "function_call" &&
  typeof (item as { call_id?: unknown }).call_id === "string" &&
  typeof (item as { name?: unknown }).name === "string";

const stringField = (event: ServerEvent, key: string) =>
  typeof event[key] === "string" ? (event[key] as string) : null;

/**
 * One full-duplex voice session: microphone and speaker on a WebRTC peer connection to OpenAI,
 * server-side turn detection with barge-in, and the model's function calls relayed to the
 * environment. Holds no platform code; web and mobile supply `media`.
 */
export class VoiceAgentController {
  private state: VoiceAgentState = INITIAL_VOICE_AGENT_STATE;
  private readonly dependencies: VoiceAgentControllerDependencies;
  /** Bumped by start and stop, so late callbacks from an ended session change nothing. */
  private generation = 0;
  private peer: VoiceAgentPeerConnection | null = null;
  private channel: VoiceAgentDataChannel | null = null;
  private microphone: VoiceAgentStream | null = null;
  private stopPlayback: (() => void) | null = null;
  private readonly pendingCalls = new Map<string, Array<Promise<void>>>();
  /** Set from response.created to response.done; a second response.create meanwhile is refused. */
  private responseActive = false;
  private announcements: string[] = [];
  private readonly followed = new Set<ThreadId>();
  private focus: ThreadId | null = null;
  /** The focus the model last heard about. */
  private toldFocus: ThreadId | null = null;
  private threads: ReadonlyArray<VoiceAgentThread> = [];
  private threadMemory: VoiceAgentThreadMemory = new Map();
  /** GPT-Live session: a different event protocol, chosen by the model the server opened. */
  private live = false;
  /** GPT-Live takes no commands before session.started. */
  private liveStarted = false;
  private readonly liveEntries: Record<VoiceAgentTranscriptEntry["role"], string | null> = {
    user: null,
    assistant: null,
  };
  private liveEntryCount = 0;
  private liveSettle: ReturnType<typeof setTimeout> | null = null;

  constructor(dependencies: VoiceAgentControllerDependencies) {
    this.dependencies = dependencies;
  }

  getState(): VoiceAgentState {
    return this.state;
  }

  get active(): boolean {
    return this.state.status !== "idle" && this.state.status !== "error";
  }

  async start(): Promise<void> {
    if (this.active) return;
    const generation = ++this.generation;
    this.forgetSession();
    this.update({ ...INITIAL_VOICE_AGENT_STATE, status: "connecting" });
    const current = () => generation === this.generation;
    try {
      const microphone = await this.dependencies.media.getMicrophone().catch((error: unknown) => {
        throw isPermissionError(error) ? new Error(VOICE_AGENT_MICROPHONE_ERROR) : error;
      });
      if (!current()) {
        stopTracks(microphone);
        return;
      }
      this.microphone = microphone;
      const peer = this.dependencies.media.createPeerConnection();
      this.peer = peer;
      peer.addEventListener("track", (event) => {
        const stream = event.streams?.[0];
        if (!current() || stream === undefined || this.dependencies.media.playRemote === undefined)
          return;
        this.stopPlayback?.();
        this.stopPlayback = this.dependencies.media.playRemote(stream);
      });
      peer.addEventListener("connectionstatechange", () => {
        if (current() && (peer.connectionState === "failed" || peer.connectionState === "closed"))
          this.fail("The voice connection dropped. Start again to reconnect.");
      });
      for (const track of microphone.getAudioTracks()) peer.addTrack(track, microphone);
      const channel = peer.createDataChannel(DATA_CHANNEL);
      this.channel = channel;
      channel.addEventListener("open", () => {
        // GPT-Live is ready at session.started, not when the channel opens.
        if (!current() || this.state.status !== "connecting" || this.live) return;
        this.update({ status: "listening" });
        this.tellFocus();
      });
      channel.addEventListener("close", () => {
        if (current()) this.fail("The voice session ended. Start again to keep talking.");
      });
      channel.addEventListener("message", (event) => {
        if (!current() || typeof event.data !== "string") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        if (typeof parsed !== "object" || parsed === null) return;
        if (this.live) this.handleLiveEvent(parsed as ServerEvent);
        else this.handleEvent(parsed as ServerEvent);
      });
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      if (!offer.sdp) throw new Error("Couldn’t prepare the microphone connection.");
      const session = await this.dependencies.createSession(offer.sdp);
      if (!current()) return;
      this.live = isVoiceAgentLiveModel(session.model);
      await peer.setRemoteDescription({ type: "answer", sdp: session.sdp });
    } catch (error) {
      if (current())
        this.fail(
          error instanceof Error && error.message ? error.message : "Couldn’t start voice control.",
        );
    }
  }

  stop(): void {
    if (this.liveReady()) this.send({ type: "session.close" });
    this.generation++;
    this.release();
    this.update(INITIAL_VOICE_AGENT_STATE);
  }

  /** The thread on screen: requests without another target go there, and its results are spoken. */
  setFocus(threadId: ThreadId | null): void {
    this.focus = threadId;
    this.tellFocus();
  }

  /** Feed every thread shell of the environment on each change; followed threads' news is spoken. */
  observeThreads(threads: ReadonlyArray<VoiceAgentThread>): void {
    if (!this.active) return;
    this.threads = threads;
    const followed = this.focus === null ? this.followed : new Set([...this.followed, this.focus]);
    const next = nextVoiceAgentThreadUpdates(this.threadMemory, threads, followed);
    this.threadMemory = next.memory;
    for (const update of next.updates) void this.announceUpdate(update);
    this.tellFocus();
  }

  setMuted(muted: boolean): void {
    for (const track of this.microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    this.update({ muted });
  }

  private fail(message: string): void {
    this.generation++;
    this.release();
    this.update({
      status: "error",
      error: message,
      actions: this.state.actions.map((action) =>
        action.status === "running" ? { ...action, status: "unknown" as const } : action,
      ),
    });
  }

  private release(): void {
    this.stopPlayback?.();
    this.stopPlayback = null;
    if (this.microphone !== null) stopTracks(this.microphone);
    this.microphone = null;
    this.channel?.close();
    this.channel = null;
    this.peer?.close();
    this.peer = null;
    this.pendingCalls.clear();
    this.forgetSession();
  }

  private forgetSession(): void {
    if (this.liveSettle !== null) clearTimeout(this.liveSettle);
    this.liveSettle = null;
    this.live = false;
    this.liveStarted = false;
    this.liveEntries.user = null;
    this.liveEntries.assistant = null;
    this.responseActive = false;
    this.announcements = [];
    this.followed.clear();
    this.toldFocus = null;
    this.threads = [];
    this.threadMemory = new Map();
  }

  private liveReady(): boolean {
    return this.live && this.liveStarted && this.channel?.readyState === "open";
  }

  private tellFocus(): void {
    if (this.channel?.readyState !== "open" || this.focus === this.toldFocus) return;
    if (this.live && !this.liveStarted) return;
    const thread = this.threads.find((candidate) => candidate.id === this.focus);
    // Wait for the thread's shell rather than describe it without a title.
    if (this.focus !== null && thread === undefined) return;
    this.toldFocus = this.focus;
    const context = voiceAgentFocusContext(thread);
    // Instructions persist through GPT-Live's compaction and reach its backend, which picks threads.
    this.send(
      this.live ? liveNote("session.instructions.append", context) : systemMessage(context),
    );
  }

  private async announceUpdate({ thread, kind }: VoiceAgentThreadUpdate): Promise<void> {
    const generation = this.generation;
    const name = describeThread(thread);
    if (this.live) {
      const note = await this.liveUpdateNote(thread, kind);
      if (generation !== this.generation) return;
      this.announcements.push(note);
      this.flushAnnouncements();
      return;
    }
    let text: string;
    switch (kind) {
      case "approval":
        text = `Update: your work on ${name} is paused for the user's approval. Ask them now; t3_approval list says what you want to do.`;
        break;
      case "question":
        text = `Update: your work on ${name} needs the user's answer. Read the question with t3_pending_request and ask them.`;
        break;
      case "failed":
        text = `Update: your work on ${name} failed${thread.lastError ? `: ${thread.lastError}` : "."} Tell the user briefly.`;
        break;
      case "stopped":
        text = `Update: your work on ${name} stopped before it finished.`;
        break;
      case "done": {
        // Reading here, not through the model, saves a round trip before it can speak.
        const read = await this.dependencies
          .callTool(
            "t3_thread_read",
            JSON.stringify({ threadId: thread.id, limit: 1, maxCharsPerItem: 4000 }),
          )
          .catch(() => null);
        if (generation !== this.generation) return;
        text = `Update: you finished your work on ${name}. Tell the user what you did or found.${
          read?.ok ? `\nThe thread, with your last message:\n${read.output}` : ""
        }`;
        break;
      }
    }
    this.announcements.push(text);
    this.flushAnnouncements();
  }

  /** What GPT-Live should tell the user, as facts it paraphrases; it reads no tool names. */
  private async liveUpdateNote(
    thread: VoiceAgentThread,
    kind: VoiceAgentThreadUpdate["kind"],
  ): Promise<string> {
    const title = `"${thread.title}"`;
    switch (kind) {
      case "approval":
        return `Update: your work on ${title} is waiting for the user's approval, which they give in the T3 Code app.`;
      case "question":
        return `Update: your work on ${title} needs the user's answer to a question.`;
      case "failed":
        return `Update: your work on ${title} failed${thread.lastError ? `: ${thread.lastError}` : "."}`;
      case "stopped":
        return `Update: your work on ${title} stopped before it finished.`;
      case "done": {
        const read = await this.dependencies
          .callTool(
            "t3_thread_read",
            JSON.stringify({ threadId: thread.id, limit: 1, maxCharsPerItem: 1200 }),
          )
          .catch(() => null);
        return `Update: you finished your work on ${title}. Tell the user what you did or found.${
          read?.ok ? `\nThe thread, with your last message:\n${read.output}` : ""
        }`;
      }
    }
  }

  /** Speaks queued updates once nobody is talking and no reply or tool call is under way. */
  private flushAnnouncements(): void {
    if (this.live) {
      // GPT-Live decides when to speak commentary itself, so it needs no quiet moment.
      if (!this.liveReady()) return;
      for (const text of this.announcements.splice(0))
        this.send(liveNote("session.commentary.append", text));
      return;
    }
    if (
      this.announcements.length === 0 ||
      this.responseActive ||
      (this.state.status !== "listening" && this.state.status !== "assistant-speaking")
    )
      return;
    this.requestResponse();
    this.update({ status: "thinking" });
  }

  private requestResponse(): void {
    for (const text of this.announcements.splice(0)) this.send(systemMessage(text));
    this.responseActive = true;
    this.send({ type: "response.create" });
  }

  private send(event: object): void {
    if (this.channel?.readyState === "open") this.channel.send(JSON.stringify(event));
  }

  private handleEvent(event: ServerEvent): void {
    switch (event.type) {
      case "input_audio_buffer.speech_started": {
        // Transcription lands after the reply starts; holding the slot keeps the order spoken.
        const id = stringField(event, "item_id");
        if (id !== null) this.appendTranscript(id, "user", "", false);
        this.update({ status: "user-speaking" });
        return;
      }
      case "input_audio_buffer.speech_stopped":
        this.update({ status: "thinking" });
        return;
      case "conversation.item.input_audio_transcription.delta": {
        const id = stringField(event, "item_id");
        const delta = stringField(event, "delta");
        if (id !== null && delta !== null) this.appendTranscript(id, "user", delta, false);
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const id = stringField(event, "item_id");
        const transcript = stringField(event, "transcript");
        if (id !== null && transcript !== null) this.replaceTranscript(id, "user", transcript);
        return;
      }
      case "response.output_audio_transcript.delta": {
        const id = stringField(event, "item_id");
        const delta = stringField(event, "delta");
        if (id !== null && delta !== null) this.appendTranscript(id, "assistant", delta, false);
        return;
      }
      case "response.output_audio_transcript.done": {
        const id = stringField(event, "item_id");
        const transcript = stringField(event, "transcript");
        if (id !== null && transcript !== null) this.replaceTranscript(id, "assistant", transcript);
        return;
      }
      case "output_audio_buffer.started":
        this.update({ status: "assistant-speaking" });
        return;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        if (this.state.status === "assistant-speaking") this.update({ status: "listening" });
        this.flushAnnouncements();
        return;
      case "response.created":
        this.responseActive = true;
        return;
      case "response.output_item.done": {
        const responseId = stringField(event, "response_id");
        if (responseId !== null && isFunctionCall(event.item)) this.runCall(responseId, event.item);
        return;
      }
      case "response.done":
        this.responseActive = false;
        this.finishResponse(event.response);
        this.flushAnnouncements();
        return;
      case "error": {
        const error = event.error as
          | { readonly message?: unknown; readonly code?: unknown }
          | undefined;
        // An update raced the user's own turn; that reply already sees the update.
        if (error?.code === "conversation_already_has_active_response") return;
        // Most Realtime errors leave the session open; show the latest without ending it.
        this.update({ error: typeof error?.message === "string" ? error.message : null });
        return;
      }
    }
  }

  private handleLiveEvent(event: ServerEvent): void {
    switch (event.type) {
      case "session.started":
        this.liveStarted = true;
        if (this.state.status === "connecting") this.update({ status: "listening" });
        this.tellFocus();
        this.flushAnnouncements();
        return;
      case "session.input_transcript.delta": {
        const delta = stringField(event, "delta");
        if (delta !== null) this.appendLiveTranscript("user", delta);
        this.showLiveActivity("user-speaking");
        return;
      }
      case "session.output_transcript.delta": {
        const delta = stringField(event, "delta");
        if (delta !== null) this.appendLiveTranscript("assistant", delta);
        this.showLiveActivity("assistant-speaking");
        return;
      }
      case "session.delegation.created":
        if (this.state.status === "listening") this.update({ status: "thinking" });
        return;
      case "response.event": {
        // Backend events arrive wrapped; a delegation's calls continue with one response.create.
        const nested = (event.event ?? {}) as ServerEvent;
        const delegation = stringField(event, "delegation_id") ?? "";
        if (nested.type === "response.output_item.done" && isFunctionCall(nested.item))
          this.runCall(delegation, nested.item);
        else if (typeof nested.type === "string" && LIVE_RESPONSE_ENDS.has(nested.type))
          this.finishLiveResponse(delegation);
        return;
      }
      case "session.closed":
        if (event.reason !== "close_requested") this.fail(liveClosedMessage(event.reason));
        return;
      case "error": {
        const error = event.error as { readonly message?: unknown } | undefined;
        this.update({ error: typeof error?.message === "string" ? error.message : null });
        return;
      }
    }
  }

  private finishLiveResponse(delegation: string): void {
    const calls = this.pendingCalls.get(delegation);
    if (calls === undefined) {
      if (this.state.status === "thinking") this.update({ status: "listening" });
      return;
    }
    this.pendingCalls.delete(delegation);
    const generation = this.generation;
    void Promise.all(calls).then(() => {
      if (generation === this.generation) this.send({ type: "response.create" });
    });
  }

  /** GPT-Live has no speech events; transcript activity stands in, then settles back. */
  private showLiveActivity(status: "user-speaking" | "assistant-speaking"): void {
    if (this.state.status !== status) this.update({ status });
    if (this.liveSettle !== null) clearTimeout(this.liveSettle);
    const generation = this.generation;
    this.liveSettle = setTimeout(() => {
      this.liveSettle = null;
      if (generation !== this.generation || this.state.status !== status) return;
      this.update({ status: this.pendingCalls.size > 0 ? "thinking" : "listening" });
    }, LIVE_ACTIVITY_SETTLE_MS);
  }

  /** GPT-Live transcripts carry no turns; a speaker's deltas join their open line until the other speaks twice. */
  private appendLiveTranscript(role: VoiceAgentTranscriptEntry["role"], delta: string): void {
    const open = this.liveEntries[role];
    const recent = this.state.transcript.slice(-2).some((entry) => entry.id === open);
    if (open !== null && recent) {
      this.appendTranscript(open, role, delta, true);
      return;
    }
    const id = `live-${role}-${++this.liveEntryCount}`;
    this.liveEntries[role] = id;
    this.appendTranscript(id, role, delta, true);
  }

  private runCall(responseId: string, item: FunctionCallItem): void {
    const generation = this.generation;
    const { label, detail } = describeVoiceAgentAction(item.name, item.arguments);
    this.update({
      actions: [
        ...this.state.actions,
        { id: item.call_id, name: item.name, label, detail, status: "running" as const },
      ].slice(-MAX_ENTRIES),
    });
    const call = this.dependencies
      .callTool(item.name, item.arguments)
      .catch(() => ({ ok: false, output: "The tool call could not reach T3 Code." }))
      .then((result) => {
        if (generation !== this.generation) return;
        const followed = result.ok
          ? followedThreadId(item.name, item.arguments, result.output)
          : null;
        if (followed !== null) this.followed.add(followed);
        this.update({
          actions: this.state.actions.map((action) =>
            action.id === item.call_id
              ? { ...action, status: result.ok ? ("done" as const) : ("failed" as const) }
              : action,
          ),
        });
        const output = {
          type: "function_call_output",
          call_id: item.call_id,
          output: result.output,
        };
        this.send(
          this.live
            ? { type: "response.item.create", item: output }
            : { type: "conversation.item.create", item: output },
        );
      });
    this.pendingCalls.set(responseId, [...(this.pendingCalls.get(responseId) ?? []), call]);
  }

  private finishResponse(response: unknown): void {
    const { id, status } = (response ?? {}) as { readonly id?: unknown; readonly status?: unknown };
    if (status === "cancelled") {
      this.update({
        transcript: this.state.transcript.map((entry) =>
          entry.role === "assistant" && !entry.final
            ? { ...entry, final: true, interrupted: true }
            : entry,
        ),
      });
    }
    if (this.state.status === "thinking") this.update({ status: "listening" });
    if (typeof id !== "string") return;
    const calls = this.pendingCalls.get(id);
    if (calls === undefined) return;
    this.pendingCalls.delete(id);
    const generation = this.generation;
    this.update({ status: "thinking" });
    void Promise.all(calls).then(() => {
      // A response cut off by the user's speech gets its reply from that new turn instead.
      if (generation === this.generation && status === "completed") this.requestResponse();
    });
  }

  private appendTranscript(
    id: string,
    role: VoiceAgentTranscriptEntry["role"],
    delta: string,
    final: boolean,
  ): void {
    const existing = this.state.transcript.find((entry) => entry.id === id);
    this.update({
      transcript: existing
        ? this.state.transcript.map((entry) =>
            entry.id === id ? { ...entry, text: entry.text + delta, final } : entry,
          )
        : [...this.state.transcript, { id, role, text: delta, final, interrupted: false }].slice(
            -MAX_ENTRIES,
          ),
    });
  }

  private replaceTranscript(
    id: string,
    role: VoiceAgentTranscriptEntry["role"],
    text: string,
  ): void {
    const existing = this.state.transcript.find((entry) => entry.id === id);
    if (existing?.interrupted) return;
    this.update({
      transcript: existing
        ? this.state.transcript.map((entry) =>
            entry.id === id ? { ...entry, text, final: true } : entry,
          )
        : [...this.state.transcript, { id, role, text, final: true, interrupted: false }].slice(
            -MAX_ENTRIES,
          ),
    });
  }

  private update(patch: Partial<VoiceAgentState>): void {
    this.state = { ...this.state, ...patch };
    this.dependencies.onStateChange(this.state);
  }
}

function stopTracks(stream: VoiceAgentStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function isPermissionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "NotAllowedError" || error.name === "SecurityError")
  );
}
