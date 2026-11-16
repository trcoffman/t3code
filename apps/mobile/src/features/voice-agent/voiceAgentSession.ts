import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  INITIAL_VOICE_AGENT_STATE,
  VoiceAgentController,
  callVoiceAgentTool,
  createVoiceAgentSession,
  type VoiceAgentMedia,
  type VoiceAgentPeerConnection,
  type VoiceAgentState,
  type VoiceAgentStream,
} from "@t3tools/client-runtime/voice-agent";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { makeMutable } from "react-native-reanimated";
import { requireOptionalNativeModule } from "expo";
import { requestRecordingPermissionsAsync } from "expo-audio";
import { mediaDevices, RTCPeerConnection } from "react-native-webrtc";

import { acquireAudioSession, releaseAudioSession } from "../../lib/audioSession";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { runSpeech } from "../voice-input/voiceDestination";

type VoiceAgentSnapshot = {
  readonly environmentId: EnvironmentId | null;
  readonly state: VoiceAgentState;
};

export const voiceAgentAtom = Atom.make<VoiceAgentSnapshot>({
  environmentId: null,
  state: INITIAL_VOICE_AGENT_STATE,
}).pipe(Atom.keepAlive);

/** How far up from the window's bottom edge the floating card covers; lists pad their end by it. */
export const voiceAgentOverlayInset = makeMutable(0);

export const voiceAgentRunningAtom = Atom.make((get) => {
  const { status } = get(voiceAgentAtom).state;
  return status !== "idle" && status !== "error";
});

const native = requireOptionalNativeModule<{
  setVoiceCallSpeaker?: (enabled: boolean) => void;
}>("T3VoiceTranscription");

const media: VoiceAgentMedia = {
  createPeerConnection: () => new RTCPeerConnection() as unknown as VoiceAgentPeerConnection,
  getMicrophone: async () => {
    const permission = await requestRecordingPermissionsAsync();
    if (!permission.granted)
      throw Object.assign(new Error("Microphone access was denied."), { name: "NotAllowedError" });
    // WebRTC puts iOS in voice chat mode, which turns on the system's echo cancellation.
    return (await mediaDevices.getUserMedia({ audio: true })) as unknown as VoiceAgentStream;
  },
  // react-native-webrtc plays remote audio tracks by itself.
};

function connectionFor(environmentId: EnvironmentId) {
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  if (prepared === null)
    throw new Error("This environment isn’t connected. Reconnect and try again.");
  return prepared;
}

// One session for the whole app: two would both hear the microphone and talk over each other.
let controller: VoiceAgentController | null = null;
let focus: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null = null;
let live: { readonly environmentId: EnvironmentId; readonly end: () => void } | null = null;

function controllerFor(environmentId: EnvironmentId): VoiceAgentController {
  if (controller !== null && appAtomRegistry.get(voiceAgentAtom).environmentId === environmentId)
    return controller;
  controller?.stop();
  const next = new VoiceAgentController({
    media,
    createSession: (sdp) => runSpeech(createVoiceAgentSession(connectionFor(environmentId), sdp)),
    callTool: (name, args) =>
      runSpeech(callVoiceAgentTool(connectionFor(environmentId), { name, arguments: args })),
    onStateChange: (state) => {
      appAtomRegistry.set(voiceAgentAtom, { environmentId, state });
      syncLiveSession(environmentId, state);
    },
  });
  controller = next;
  appAtomRegistry.set(voiceAgentAtom, { environmentId, state: next.getState() });
  return next;
}

/**
 * While a session runs it owns the app's audio session, so other playback yields to it, routes
 * to the speaker, and hears about every thread change so it can speak results unprompted.
 */
function syncLiveSession(environmentId: EnvironmentId, state: VoiceAgentState) {
  const running = state.status !== "idle" && state.status !== "error";
  if (running && live?.environmentId === environmentId) return;
  live?.end();
  live = null;
  if (!running) return;
  const audio = acquireAudioSession("recording", () => controller?.stop());
  native?.setVoiceCallSpeaker?.(true);
  const unsubscribe = appAtomRegistry.subscribe(
    environmentThreadShells.environmentThreadsAtom(environmentId),
    (threads) => controller?.observeThreads(threads),
    { immediate: true },
  );
  controller?.setFocus(focus?.environmentId === environmentId ? focus.threadId : null);
  live = {
    environmentId,
    end: () => {
      unsubscribe();
      native?.setVoiceCallSpeaker?.(false);
      void releaseAudioSession(audio).catch(() => {});
    },
  };
}

/** Starts voice control on `environmentId`, or stops the running session. */
export function toggleVoiceAgent(environmentId: EnvironmentId): void {
  if (controller?.active) {
    controller.stop();
    return;
  }
  void controllerFor(environmentId).start();
}

export function stopVoiceAgent(): void {
  controller?.stop();
}

export function setVoiceAgentMuted(muted: boolean): void {
  controller?.setMuted(muted);
}

/**
 * Marks the thread on screen; what the user says goes to its agent. Returns the cleanup for
 * when that screen loses focus, which leaves a newer screen's focus alone.
 */
export function focusVoiceAgentThread(environmentId: EnvironmentId, threadId: ThreadId) {
  const mine = { environmentId, threadId };
  focus = mine;
  if (live?.environmentId === environmentId) controller?.setFocus(threadId);
  return () => {
    if (focus !== mine) return;
    focus = null;
    if (live?.environmentId === environmentId) controller?.setFocus(null);
  };
}
