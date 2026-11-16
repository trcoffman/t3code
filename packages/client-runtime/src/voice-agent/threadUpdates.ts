import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

export type VoiceAgentThread = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "status"
  | "latestRunId"
  | "activeRunId"
  | "latestRunBackgroundWake"
  | "pendingRuntimeRequest"
  | "lastError"
>;

export type VoiceAgentThreadUpdate = {
  readonly thread: VoiceAgentThread;
  readonly kind: "done" | "failed" | "stopped" | "approval" | "question";
};

type Memory = { readonly settledRunId: RunId | null; readonly requestId: string | null };
export type VoiceAgentThreadMemory = ReadonlyMap<ThreadId, Memory>;

function outcome(thread: VoiceAgentThread): VoiceAgentThreadUpdate["kind"] | null {
  if (thread.latestRunId === null) return null;
  switch (thread.status) {
    case "idle":
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
      return "stopped";
    default:
      return null;
  }
}

/**
 * What changed for the threads the session follows. Every thread is remembered, so a thread
 * followed after its run already started still reports that run's end; first sightings stay quiet.
 */
export function nextVoiceAgentThreadUpdates(
  previous: VoiceAgentThreadMemory,
  threads: ReadonlyArray<VoiceAgentThread>,
  followed: ReadonlySet<ThreadId>,
): { readonly memory: VoiceAgentThreadMemory; readonly updates: VoiceAgentThreadUpdate[] } {
  const memory = new Map<ThreadId, Memory>();
  const updates: VoiceAgentThreadUpdate[] = [];
  for (const thread of threads) {
    const before = previous.get(thread.id);
    const ended = outcome(thread);
    const request = thread.pendingRuntimeRequest;
    memory.set(thread.id, {
      settledRunId: ended !== null ? thread.latestRunId : (before?.settledRunId ?? null),
      requestId: request?.id ?? null,
    });
    if (before === undefined || !followed.has(thread.id)) continue;
    if (request !== null && request.id !== before.requestId && request.kind !== "auth_refresh") {
      updates.push({ thread, kind: request.kind === "user_input" ? "question" : "approval" });
    }
    // Another run still working means a queued message was dropped, not that the work ended.
    // Background wakes are progress lines from a monitor, not results worth interrupting for.
    const anotherRunWorking =
      thread.activeRunId !== null && thread.activeRunId !== thread.latestRunId;
    if (
      ended !== null &&
      thread.latestRunId !== before.settledRunId &&
      !anotherRunWorking &&
      thread.latestRunBackgroundWake !== true
    ) {
      updates.push({ thread, kind: ended });
    }
  }
  return { memory, updates };
}
