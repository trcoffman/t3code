import { ProjectId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { nextVoiceAgentThreadUpdates, type VoiceAgentThread } from "./threadUpdates.ts";

const id = ThreadId.make("thread-1");
const run1 = RunId.make("run-1");
const run2 = RunId.make("run-2");

const thread = (patch: Partial<VoiceAgentThread> = {}): VoiceAgentThread => ({
  id,
  projectId: ProjectId.make("project-1"),
  title: "Fix the build",
  status: "completed",
  latestRunId: run1,
  activeRunId: null,
  pendingRuntimeRequest: null,
  lastError: null,
  ...patch,
});

function replay(steps: ReadonlyArray<VoiceAgentThread>, followed = new Set([id])) {
  let memory = new Map() as Parameters<typeof nextVoiceAgentThreadUpdates>[0];
  return steps.map((step) => {
    const next = nextVoiceAgentThreadUpdates(memory, [step], followed);
    memory = next.memory;
    return next.updates.map((update) => update.kind);
  });
}

describe("nextVoiceAgentThreadUpdates", () => {
  it("reports each run's ending once, after a silent first sighting", () => {
    expect(
      replay([
        thread(),
        thread({ status: "running", latestRunId: run2, activeRunId: run2 }),
        thread({ status: "completed", latestRunId: run2 }),
        thread({ status: "completed", latestRunId: run2 }),
      ]),
    ).toEqual([[], [], ["done"], []]);
  });

  it("reports the end of a run that started before the thread was followed", () => {
    const unfollowed = new Set<ThreadId>();
    let memory = nextVoiceAgentThreadUpdates(new Map(), [thread()], unfollowed).memory;
    memory = nextVoiceAgentThreadUpdates(
      memory,
      [thread({ status: "running", latestRunId: run2, activeRunId: run2 })],
      unfollowed,
    ).memory;
    const ended = nextVoiceAgentThreadUpdates(
      memory,
      [thread({ status: "failed", latestRunId: run2 })],
      new Set([id]),
    );
    expect(ended.updates.map((update) => update.kind)).toEqual(["failed"]);
  });

  it("stays quiet for unfollowed threads, dropped queued runs, and background wakes", () => {
    expect(replay([thread(), thread({ latestRunId: run2 })], new Set())).toEqual([[], []]);
    expect(
      replay([
        thread({ status: "running", activeRunId: run1 }),
        thread({ status: "cancelled", latestRunId: run2, activeRunId: run1 }),
      ]),
    ).toEqual([[], []]);
    expect(
      replay([thread(), thread({ latestRunId: run2, latestRunBackgroundWake: true })]),
    ).toEqual([[], []]);
  });

  it("reports a new approval or question once, but not a sign-in refresh", () => {
    const request = (kind: "command" | "user_input" | "auth_refresh", requestId = "request-1") => ({
      id: RuntimeRequestId.make(requestId),
      kind,
      createdAt: DateTime.makeUnsafe(0),
    });
    const waiting = { status: "waiting" as const, activeRunId: run1 };
    expect(
      replay([
        thread(waiting),
        thread({ ...waiting, pendingRuntimeRequest: request("command") }),
        thread({ ...waiting, pendingRuntimeRequest: request("command") }),
        thread({ ...waiting, pendingRuntimeRequest: request("user_input", "request-2") }),
        thread({ ...waiting, pendingRuntimeRequest: request("auth_refresh", "request-3") }),
      ]),
    ).toEqual([[], ["approval"], [], ["question"], []]);
  });
});
