import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  INITIAL_VOICE_AGENT_STATE,
  VoiceAgentController,
  callVoiceAgentTool,
  createVoiceAgentSession,
  type VoiceAgentMedia,
  type VoiceAgentPeerConnection,
  type VoiceAgentState,
} from "@t3tools/client-runtime/voice-agent";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { create } from "zustand";

import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import { requestMicrophone } from "../speech/requestMicrophone";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { readPrimaryEnvironmentId } from "../state/environments";
import { readPreparedConnection } from "../state/session";
import { environmentThreadShells } from "../state/threads";
import { resolveThreadRouteTarget } from "../threadRoutes";

interface VoiceAgentStore {
  readonly environmentId: EnvironmentId | null;
  readonly state: VoiceAgentState;
}

export const useVoiceAgentStore = create<VoiceAgentStore>(() => ({
  environmentId: null,
  state: INITIAL_VOICE_AGENT_STATE,
}));

const browserMedia: VoiceAgentMedia = {
  createPeerConnection: () => new RTCPeerConnection() as unknown as VoiceAgentPeerConnection,
  getMicrophone: async () =>
    requestMicrophone(await chooseRecordingMicrophone(), undefined, {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    }),
  playRemote: (stream) => {
    const audio = new Audio();
    audio.autoplay = true;
    audio.srcObject = stream as MediaStream;
    // Autoplay can refuse without a gesture; every start comes from a click or a shortcut.
    void audio.play().catch(() => {});
    return () => {
      audio.pause();
      audio.srcObject = null;
    };
  },
};

function connectionFor(environmentId: EnvironmentId) {
  const prepared = readPreparedConnection(environmentId);
  if (prepared === null)
    throw new Error("This environment isn’t connected. Reconnect and try again.");
  return prepared;
}

// One session for the whole app: two would both hear the microphone and talk over each other.
let controller: VoiceAgentController | null = null;

function controllerFor(environmentId: EnvironmentId): VoiceAgentController {
  if (controller !== null && useVoiceAgentStore.getState().environmentId === environmentId)
    return controller;
  controller?.stop();
  controller = new VoiceAgentController({
    media: browserMedia,
    createSession: (sdp) =>
      runEnvironmentSpeech(createVoiceAgentSession(connectionFor(environmentId), sdp)),
    callTool: (name, args) =>
      runEnvironmentSpeech(
        callVoiceAgentTool(connectionFor(environmentId), { name, arguments: args }),
      ),
    onStateChange: (state) => useVoiceAgentStore.setState({ state }),
  });
  useVoiceAgentStore.setState({ environmentId, state: controller.getState() });
  return controller;
}

/** Starts voice control on `environmentId`, or the primary environment, or stops a running session. */
export function toggleVoiceAgent(environmentId?: EnvironmentId | null): void {
  if (controller?.active) {
    controller.stop();
    return;
  }
  const target = environmentId ?? readPrimaryEnvironmentId();
  if (target === null) return;
  void controllerFor(target).start();
}

export function stopVoiceAgent(): void {
  controller?.stop();
}

export function setVoiceAgentMuted(muted: boolean): void {
  controller?.setMuted(muted);
}

/**
 * While a session runs, tells it which thread is on screen and every thread change, so it can
 * speak results without being asked.
 */
export function startVoiceAgentThreadFeed(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  let attached: { readonly environmentId: EnvironmentId; readonly detach: () => void } | null =
    null;
  const attach = (environmentId: EnvironmentId) => {
    const threads = environmentThreadShells.environmentThreadsAtom(environmentId);
    const focus = () => {
      const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
      controller?.setFocus(
        target?.kind === "server" && target.threadRef.environmentId === environmentId
          ? target.threadRef.threadId
          : null,
      );
    };
    const unsubscribes = [
      registry.subscribe(threads, (next) => controller?.observeThreads(next), {
        immediate: true,
      }),
      router.subscribe("onResolved", focus),
    ];
    focus();
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  };
  const sync = ({ environmentId, state }: VoiceAgentStore) => {
    const live = state.status !== "idle" && state.status !== "error" ? environmentId : null;
    if (attached?.environmentId === live) return;
    attached?.detach();
    attached = live === null ? null : { environmentId: live, detach: attach(live) };
  };
  const unsubscribe = useVoiceAgentStore.subscribe(sync);
  sync(useVoiceAgentStore.getState());
  return () => {
    unsubscribe();
    attached?.detach();
  };
}
