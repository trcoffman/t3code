// oxlint-disable effecttsgo/global-timers -- The controller runs in web and native clients, outside an Effect runtime.
/* oxlint-disable t3code/no-untranslated-copy -- Fork-only voice control; English only, not translated. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  VoiceAgentSessionResult,
  VoiceAgentToolCallResult,
} from "@t3tools/contracts/voiceAgent";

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
};

export type VoiceAgentAction = {
  readonly id: string;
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
/** GPT-Live marks no turn ends, so speech goes to the agent after this quiet... */
const SEND_AFTER_QUIET_MS = 2_000;
/** ...or after this shorter quiet once the model delegates, which means it heard a finished request. */
const SEND_AFTER_DELEGATION_MS = 600;
/** GPT-Live sends no speech start or stop events, so activity reads as over after this quiet. */
const ACTIVITY_SETTLE_MS = 1_200;
/** GPT-Live caps each injected note at 500 tokens. */
const MAX_NOTE_CHARS = 1_600;
/** A running thread's messages are read once its updates pause this long. */
const PROGRESS_SETTLE_MS = 1_000;
/** How many of the model's latest lines an utterance is checked against for echo. */
const RECENT_ASSISTANT_ENTRIES = 3;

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

/** What the model is told when the thread the user is looking at changes. */
const focusContext = (thread: Pick<VoiceAgentThread, "title"> | undefined) =>
  thread === undefined
    ? "Context: the user isn't on a thread now, so what they say reaches no agent until they open one."
    : `Context: the user is on "${thread.title}". What they say goes to the agent there.`;

const note = (
  type: "session.instructions.append" | "session.commentary.append",
  text: string,
  delegationId: string | null = null,
) => ({
  type,
  delegation_id: delegationId,
  content: text.length <= MAX_NOTE_CHARS ? text : `${text.slice(0, MAX_NOTE_CHARS)}… (truncated)`,
});

function closedMessage(reason: unknown): string {
  switch (reason) {
    case "expired":
      return "The voice session reached its time limit. Start again to keep talking.";
    case "content":
      return "OpenAI ended the voice session for its content policy.";
    default:
      return "The voice session ended. Start again to keep talking.";
  }
}

const normalizeSpeech = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

type ServerEvent = { readonly type?: unknown; readonly [key: string]: unknown };
type ReadItem = {
  readonly position?: unknown;
  readonly itemId?: unknown;
  readonly runId?: unknown;
  readonly type?: unknown;
  readonly status?: unknown;
  readonly text?: unknown;
};

function readItems(output: string): ReadonlyArray<ReadItem> {
  try {
    const items = (JSON.parse(output) as { readonly items?: unknown }).items;
    return Array.isArray(items) ? (items as ReadonlyArray<ReadItem>) : [];
  } catch {
    return [];
  }
}

const stringField = (event: ServerEvent, key: string) =>
  typeof event[key] === "string" ? (event[key] as string) : null;

/**
 * One full-duplex GPT-Live session: microphone and speaker on a WebRTC peer connection to OpenAI.
 * What the user says goes to the thread's agent word for word, and the agent's results come back
 * for the model to speak. Holds no platform code; web and mobile supply `media`.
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
  /** GPT-Live takes no commands before session.started. */
  private started = false;
  /** Updates waiting for the session to start. */
  private announcements: string[] = [];
  private readonly followed = new Set<ThreadId>();
  private focus: ThreadId | null = null;
  /** The focus the model last heard about. */
  private toldFocus: ThreadId | null = null;
  private threads: ReadonlyArray<VoiceAgentThread> = [];
  private threadMemory: VoiceAgentThreadMemory = new Map();
  /** The agent's messages already spoken, by item id, so none is said twice. */
  private readonly spokenItems = new Set<string>();
  private readonly progressTimers = new Map<ThreadId, ReturnType<typeof setTimeout>>();
  private readonly openEntries: Record<VoiceAgentTranscriptEntry["role"], string | null> = {
    user: null,
    assistant: null,
  };
  private entryCount = 0;
  private activitySettle: ReturnType<typeof setTimeout> | null = null;
  /** Where speech went last; it keeps going there while no thread is on screen. */
  private lastTarget: ThreadId | null = null;
  private sendCount = 0;
  /** What the user said since the last send. */
  private utterance = "";
  private utteranceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Delegations, each answered once the speech that prompted it is sent. */
  private delegations: string[] = [];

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
        if (typeof parsed === "object" && parsed !== null) this.handleEvent(parsed as ServerEvent);
      });
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      if (!offer.sdp) throw new Error("Couldn’t prepare the microphone connection.");
      const session = await this.dependencies.createSession(offer.sdp);
      if (!current()) return;
      await peer.setRemoteDescription({ type: "answer", sdp: session.sdp });
    } catch (error) {
      if (current())
        this.fail(
          error instanceof Error && error.message ? error.message : "Couldn’t start voice control.",
        );
    }
  }

  stop(): void {
    if (this.ready()) this.send({ type: "session.close" });
    this.generation++;
    this.release();
    this.update(INITIAL_VOICE_AGENT_STATE);
  }

  /** The thread on screen: what the user says goes to its agent, and its results are spoken. */
  setFocus(threadId: ThreadId | null): void {
    this.focus = threadId;
    this.tellFocus();
  }

  /** Feed every thread shell of the environment on each change; followed threads' news is spoken. */
  observeThreads(threads: ReadonlyArray<VoiceAgentThread>): void {
    if (!this.active) return;
    const previous = new Map(this.threads.map((thread) => [thread.id, thread]));
    this.threads = threads;
    const followed = this.focus === null ? this.followed : new Set([...this.followed, this.focus]);
    const next = nextVoiceAgentThreadUpdates(this.threadMemory, threads, followed);
    this.threadMemory = next.memory;
    for (const update of next.updates) void this.announceUpdate(update);
    for (const thread of threads) {
      const before = previous.get(thread.id);
      if (followed.has(thread.id) && thread.activeRunId !== null && before && before !== thread)
        this.scheduleProgress(thread.id);
    }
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
    this.forgetSession();
  }

  private forgetSession(): void {
    if (this.activitySettle !== null) clearTimeout(this.activitySettle);
    this.activitySettle = null;
    if (this.utteranceTimer !== null) clearTimeout(this.utteranceTimer);
    this.utteranceTimer = null;
    this.utterance = "";
    this.delegations = [];
    this.lastTarget = null;
    this.started = false;
    this.openEntries.user = null;
    this.openEntries.assistant = null;
    this.announcements = [];
    this.followed.clear();
    this.toldFocus = null;
    this.threads = [];
    this.threadMemory = new Map();
    for (const timer of this.progressTimers.values()) clearTimeout(timer);
    this.progressTimers.clear();
    this.spokenItems.clear();
  }

  private ready(): boolean {
    return this.started && this.channel?.readyState === "open";
  }

  private tellFocus(): void {
    if (!this.ready() || this.focus === this.toldFocus) return;
    const thread = this.threads.find((candidate) => candidate.id === this.focus);
    // Wait for the thread's shell rather than describe it without a title.
    if (this.focus !== null && thread === undefined) return;
    this.toldFocus = this.focus;
    this.send(note("session.instructions.append", focusContext(thread)));
  }

  /** News about followed work becomes commentary, which the model paraphrases when it chooses. */
  private async announceUpdate({ thread, kind }: VoiceAgentThreadUpdate): Promise<void> {
    const generation = this.generation;
    const text = await this.updateNote(thread, kind);
    if (generation !== this.generation) return;
    this.announcements.push(text);
    this.flushAnnouncements();
  }

  private async updateNote(
    thread: VoiceAgentThread,
    kind: VoiceAgentThreadUpdate["kind"],
  ): Promise<string> {
    const title = `"${thread.title}"`;
    switch (kind) {
      case "approval":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
        return `Update: your work on ${title} is waiting for the user's approval, which they give in the T3 Code app.`;
      case "question":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
        return `Update: your work on ${title} needs the user's answer to a question, which they give in the T3 Code app.`;
      case "failed":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
        return `Update: your work on ${title} failed${thread.lastError ? `: ${thread.lastError}` : "."}`;
      case "stopped":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
        return `Update: your work on ${title} stopped before it finished.`;
      case "done": {
        const timer = this.progressTimers.get(thread.id);
        if (timer !== undefined) clearTimeout(timer);
        this.progressTimers.delete(thread.id);
        const unspoken = await this.unspokenMessages(thread.id, thread.latestRunId);
        if (unspoken === null)
          // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
          return `Update: you finished your work on ${title}.`;
        return unspoken.length === 0
          ? // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
            `Update: you finished your work on ${title}, and already told the user your messages. Say briefly that you're done.`
          : // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
            `Update: you finished your work on ${title}. Say your last message to the user, condensed for speech, keeping what matters:\n${unspoken.join("\n\n")}`;
      }
    }
  }

  private scheduleProgress(threadId: ThreadId): void {
    const pending = this.progressTimers.get(threadId);
    if (pending !== undefined) clearTimeout(pending);
    const generation = this.generation;
    this.progressTimers.set(
      threadId,
      setTimeout(() => {
        this.progressTimers.delete(threadId);
        if (generation === this.generation) void this.announceProgress(threadId);
      }, PROGRESS_SETTLE_MS),
    );
  }

  /** Messages the agent writes while it works are news too, so they're spoken as they land. */
  private async announceProgress(threadId: ThreadId): Promise<void> {
    const thread = this.threads.find((candidate) => candidate.id === threadId);
    if (thread === undefined || thread.activeRunId === null) return;
    const generation = this.generation;
    const unspoken = await this.unspokenMessages(thread.id, thread.activeRunId);
    if (generation !== this.generation || unspoken === null || unspoken.length === 0) return;
    this.announcements.push(
      `Progress: you're still working on "${thread.title}" and just wrote this. Tell the user what's new, briefly, and don't say you're done:\n${unspoken.join("\n\n")}`,
    );
    this.flushAnnouncements();
  }

  /**
   * The agent's finished messages in `runId` that haven't been spoken, oldest first, and marks
   * them spoken. Null when the thread couldn't be read.
   */
  private async unspokenMessages(
    threadId: ThreadId,
    runId: string | null,
  ): Promise<string[] | null> {
    if (runId === null) return null;
    const read = await this.dependencies
      .callTool("t3_thread_read", JSON.stringify({ threadId, limit: 3, maxCharsPerItem: 1200 }))
      .catch(() => null);
    if (!read?.ok) return null;
    const fresh = readItems(read.output)
      .filter(
        (item) =>
          item.type === "assistant_message" &&
          item.status === "completed" &&
          item.runId === runId &&
          typeof item.itemId === "string" &&
          typeof item.text === "string" &&
          !this.spokenItems.has(item.itemId),
      )
      // filter() returns a new array, so sorting it in place is safe.
      .sort((a, b) => Number(a.position) - Number(b.position));
    for (const item of fresh) this.spokenItems.add(item.itemId as string);
    return fresh.map((item) => item.text as string);
  }

  private flushAnnouncements(): void {
    if (!this.ready()) return;
    for (const text of this.announcements.splice(0))
      this.send(note("session.commentary.append", text));
  }

  private send(event: object): void {
    if (this.channel?.readyState === "open") this.channel.send(JSON.stringify(event));
  }

  private handleEvent(event: ServerEvent): void {
    switch (event.type) {
      case "session.started":
        this.started = true;
        if (this.state.status === "connecting") this.update({ status: "listening" });
        this.tellFocus();
        this.flushAnnouncements();
        return;
      case "session.input_transcript.delta": {
        const delta = stringField(event, "delta");
        if (delta !== null) {
          this.appendTranscript("user", delta);
          this.utterance += delta;
          this.scheduleSend(
            this.delegations.length > 0 ? SEND_AFTER_DELEGATION_MS : SEND_AFTER_QUIET_MS,
          );
        }
        this.showActivity("user-speaking");
        return;
      }
      case "session.output_transcript.delta": {
        const delta = stringField(event, "delta");
        if (delta !== null) this.appendTranscript("assistant", delta);
        this.showActivity("assistant-speaking");
        return;
      }
      case "session.delegation.created": {
        const delegation = (event.delegation ?? {}) as { readonly id?: unknown };
        if (typeof delegation.id !== "string") return;
        this.delegations.push(delegation.id);
        if (this.state.status === "listening") this.update({ status: "thinking" });
        this.scheduleSend(SEND_AFTER_DELEGATION_MS);
        return;
      }
      case "session.closed":
        if (event.reason !== "close_requested") this.fail(closedMessage(event.reason));
        return;
      case "error": {
        const error = event.error as { readonly message?: unknown } | undefined;
        this.update({ error: typeof error?.message === "string" ? error.message : null });
        return;
      }
    }
  }

  private scheduleSend(delayMs: number): void {
    if (this.utteranceTimer !== null) clearTimeout(this.utteranceTimer);
    const generation = this.generation;
    this.utteranceTimer = setTimeout(() => {
      this.utteranceTimer = null;
      if (generation === this.generation) void this.sendUtterance();
    }, delayMs);
  }

  /** Sends what the user said since the last send, then answers the delegations waiting on it. */
  private async sendUtterance(): Promise<void> {
    const spoken = this.utterance.trim();
    this.utterance = "";
    const delegations = this.delegations.splice(0);
    const generation = this.generation;
    const result = await this.sendSpeech(spoken);
    if (generation !== this.generation) return;
    for (const delegation of delegations)
      this.send(note("session.commentary.append", result, delegation));
    if (this.state.status === "thinking" && this.delegations.length === 0)
      this.update({ status: "listening" });
  }

  /**
   * Sends the user's words to the agent as they said them; no model decides whether they go.
   * Returns what the model should hear about it.
   */
  private async sendSpeech(spoken: string): Promise<string> {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
    if (spoken === "" || this.isEcho(spoken)) return "Nothing new reached the agent.";
    // Speech goes to the thread on screen, else the one it last went to.
    const threadId = this.focus ?? this.lastTarget;
    if (threadId === null)
      // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
      return "Nothing reached the agent: the user isn't on a thread. Ask them to open the thread they want to talk to.";
    const waiting = this.threads.find((thread) => thread.id === threadId)?.pendingRuntimeRequest;
    // A message can't answer an approval or question, so the agent wouldn't see it.
    if (waiting != null && waiting.kind !== "auth_refresh")
      // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
      return "Nothing reached the agent: it is waiting for the user to answer its request in the T3 Code app.";
    const generation = this.generation;
    const id = `send-${++this.sendCount}`;
    this.update({
      actions: [
        ...this.state.actions,
        { id, label: "Told the agent", detail: spoken.slice(0, 160), status: "running" as const },
      ].slice(-MAX_ENTRIES),
    });
    const result = await this.dependencies
      .callTool("t3_thread_send", JSON.stringify({ threadId, message: spoken, mode: "auto" }))
      .catch(() => ({ ok: false, output: "The message could not reach T3 Code." }));
    if (generation !== this.generation) return "";
    this.update({
      actions: this.state.actions.map((action) =>
        action.id === id ? { ...action, status: result.ok ? "done" : "failed" } : action,
      ),
    });
    // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
    if (!result.ok) return `What the user said didn't reach the agent: ${result.output}`;
    this.lastTarget = threadId;
    this.followed.add(threadId);
    // oxlint-disable-next-line t3code/no-untranslated-copy -- the voice model reads this, not the user
    return "The agent has it and is working on it. Its reply arrives as an update.";
  }

  /**
   * The input transcript can contain the model's own voice, heard back through the microphone
   * or not, and reads it as the user's. Words the model just said aren't sent to the agent.
   */
  private isEcho(spoken: string): boolean {
    const heard = normalizeSpeech(spoken);
    if (heard === "") return true;
    return this.state.transcript
      .filter((entry) => entry.role === "assistant")
      .slice(-RECENT_ASSISTANT_ENTRIES)
      .some((entry) => normalizeSpeech(entry.text).includes(heard));
  }

  /** Transcript activity stands in for speech events, then settles back. */
  private showActivity(status: "user-speaking" | "assistant-speaking"): void {
    if (this.state.status !== status) this.update({ status });
    if (this.activitySettle !== null) clearTimeout(this.activitySettle);
    const generation = this.generation;
    this.activitySettle = setTimeout(() => {
      this.activitySettle = null;
      if (generation !== this.generation || this.state.status !== status) return;
      this.update({ status: this.delegations.length > 0 ? "thinking" : "listening" });
    }, ACTIVITY_SETTLE_MS);
  }

  /** Transcripts carry no turns; a speaker's deltas join their open line until the other speaks twice. */
  private appendTranscript(role: VoiceAgentTranscriptEntry["role"], delta: string): void {
    const open = this.openEntries[role];
    const recent = this.state.transcript.slice(-2).some((entry) => entry.id === open);
    if (open !== null && recent) {
      this.update({
        transcript: this.state.transcript.map((entry) =>
          entry.id === open ? { ...entry, text: entry.text + delta } : entry,
        ),
      });
      return;
    }
    const id = `${role}-${++this.entryCount}`;
    this.openEntries[role] = id;
    this.update({
      transcript: [...this.state.transcript, { id, role, text: delta }].slice(-MAX_ENTRIES),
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
