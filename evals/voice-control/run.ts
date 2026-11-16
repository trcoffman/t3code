// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off - A one-off script, outside any Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { ProjectId, ThreadId, VOICE_AGENT_MODEL } from "@t3tools/contracts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../../apps/server/src/mcp/toolkits/project/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import {
  DEFAULT_LIVE_BACKEND_MODEL,
  liveSessionRequest,
} from "../../apps/server/src/voiceAgent/live.ts";
import { REALTIME_INSTRUCTIONS, voiceTools } from "../../apps/server/src/voiceAgent/VoiceAgent.ts";
import { voiceAgentFocusContext } from "../../packages/client-runtime/src/voice-agent/controller.ts";
import { cases } from "./cases.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    target: { type: "string", default: "realtime,live" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const key = process.env.OPENAI_API_KEY;
const samples = Number(values.samples);
const targets = (values.target ?? "").split(",");
const fixtures = cases.filter(
  (fixture) => !values.case || values.case.split(",").includes(fixture.id),
);
if (
  !values.out ||
  !key ||
  !fixtures.length ||
  !Number.isSafeInteger(samples) ||
  samples < 1 ||
  !targets.every((target) => target === "realtime" || target === "live")
) {
  throw new Error(
    "Set OPENAI_API_KEY and use --out <directory> [--target realtime,live] [--case <ids>] [--samples <count>].",
  );
}

const { tools, liveTools } = voiceTools(
  [OrchestratorToolkit, ThreadToolkit, ProjectToolkit].flatMap((toolkit) =>
    Object.values(toolkit.tools).map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: advertisedJsonSchema(tool),
    })),
  ),
);
const WORK_TOOLS = new Set(["t3_thread_send", "t3_thread_launch"]);
const MAX_ROUNDS = 4;

// Lookups get a small fake workspace; a work call ends the sample, since that is what we grade.
const fakeResult = (name: string) => {
  switch (name) {
    case "t3_project_list":
      return {
        projects: [{ projectId: "project-app", title: "acme/app", root: "/home/user/app" }],
      };
    case "t3_thread_list":
    case "t3_thread_search":
      return {
        threads: [
          { threadId: "thread-mobile", projectId: "project-app", title: "Mobile app polish" },
        ],
      };
    case "t3_thread_read":
      return { title: "Mobile app polish", status: "idle", messages: [] };
    default:
      return { items: [] };
  }
};

type Call = { readonly name: string; readonly callId: string; readonly arguments: string };
type Outcome = { readonly calls: ReadonlyArray<Call>; readonly text: string };

const contextFor = (fixture: (typeof cases)[number]) =>
  voiceAgentFocusContext(
    fixture.focus && {
      id: ThreadId.make(fixture.focus.id),
      projectId: ProjectId.make(fixture.focus.projectId),
      title: fixture.focus.title,
    },
  );

/** gpt-realtime over a text-only WebSocket session, with the shipped instructions and tools. */
async function runRealtime(fixture: (typeof cases)[number]): Promise<Outcome> {
  const socket = new WebSocket(`wss://api.openai.com/v1/realtime?model=${VOICE_AGENT_MODEL}`, [
    "realtime",
    `openai-insecure-api-key.${key}`,
  ]);
  const events: Array<Record<string, unknown>> = [];
  let wake: () => void = () => {};
  socket.addEventListener("message", (event) => {
    events.push(JSON.parse(String(event.data)));
    wake();
  });
  const next = async (type: string) => {
    for (;;) {
      const index = events.findIndex((event) => event.type === type || event.type === "error");
      if (index >= 0) {
        const [event] = events.splice(index, 1);
        if (event?.type === "error") throw new Error(JSON.stringify(event.error));
        return event!;
      }
      await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  const send = (event: unknown) => socket.send(JSON.stringify(event));
  const say = (role: "system" | "user", text: string) =>
    send({
      type: "conversation.item.create",
      item: { type: "message", role, content: [{ type: "input_text", text }] },
    });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  try {
    await next("session.created");
    send({
      type: "session.update",
      session: {
        type: "realtime",
        output_modalities: ["text"],
        instructions: REALTIME_INSTRUCTIONS,
        tools,
        tool_choice: "auto",
      },
    });
    await next("session.updated");
    say("system", contextFor(fixture));
    say("user", fixture.request);
    const calls: Array<Call> = [];
    let text = "";
    for (let round = 0; round < MAX_ROUNDS; round++) {
      send({ type: "response.create" });
      const done = (await next("response.done")) as {
        response: { output: Array<Record<string, unknown>> };
      };
      const roundCalls = done.response.output
        .filter((item) => item.type === "function_call")
        .map((item) => ({
          name: String(item.name),
          callId: String(item.call_id),
          arguments: String(item.arguments),
        }));
      text += done.response.output
        .flatMap((item) => (item.content as Array<{ text?: string }> | undefined) ?? [])
        .map((part) => part.text ?? "")
        .join("");
      calls.push(...roundCalls);
      if (!roundCalls.length || roundCalls.some((call) => WORK_TOOLS.has(call.name))) break;
      for (const call of roundCalls) {
        send({
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: call.callId,
            output: JSON.stringify(fakeResult(call.name)),
          },
        });
      }
    }
    return { calls, text };
  } finally {
    socket.close();
  }
}

/**
 * GPT-Live's backend Responses model, with the shipped delegation config. The voice model's own
 * choice to delegate can't be driven by text, so this checks only what the backend does with it.
 */
async function runLiveBackend(fixture: (typeof cases)[number]): Promise<Outcome> {
  const { responses } = liveSessionRequest({
    model: "gpt-live-1",
    backendModel: process.env.T3CODE_VOICE_AGENT_BACKEND_MODEL ?? DEFAULT_LIVE_BACKEND_MODEL,
    tools: liveTools,
    sdp: "",
  }).session.delegation;
  let input: Array<unknown> = [
    { role: "developer", content: contextFor(fixture) },
    { role: "user", content: fixture.request },
  ];
  let previous: string | undefined;
  const calls: Array<Call> = [];
  let text = "";
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ ...responses, input, previous_response_id: previous }),
    });
    const body = (await response.json()) as {
      id: string;
      output?: Array<Record<string, unknown>>;
      error?: unknown;
    };
    if (!response.ok) throw new Error(JSON.stringify(body.error));
    previous = body.id;
    const output = body.output ?? [];
    const roundCalls = output
      .filter((item) => item.type === "function_call")
      .map((item) => ({
        name: String(item.name),
        callId: String(item.call_id),
        arguments: String(item.arguments),
      }));
    text += output
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("");
    calls.push(...roundCalls);
    if (!roundCalls.length || roundCalls.some((call) => WORK_TOOLS.has(call.name))) break;
    input = roundCalls.map((call) => ({
      type: "function_call_output",
      call_id: call.callId,
      output: JSON.stringify(fakeResult(call.name)),
    }));
  }
  return { calls, text };
}

const rows = [];
for (const target of targets) {
  for (const fixture of fixtures) {
    for (let sample = 1; sample <= samples; sample++) {
      const outcome = await (target === "realtime" ? runRealtime : runLiveBackend)(fixture);
      const delegated = outcome.calls.some((call) => WORK_TOOLS.has(call.name));
      const pass = fixture.expect === "delegate" ? delegated : !delegated;
      rows.push({ target, id: fixture.id, sample, pass, ...outcome });
      console.log(
        `${pass ? "pass" : "FAIL"} ${target} ${fixture.id} #${sample}: ${
          outcome.calls.map((call) => call.name).join(" → ") || "no calls"
        }${outcome.text ? ` | ${outcome.text.replaceAll("\n", " ").slice(0, 160)}` : ""}`,
      );
    }
  }
}
const summary = Object.entries(Object.groupBy(rows, (row) => `${row.target} ${row.id}`)).map(
  ([name, group = []]) => {
    const passed = group.filter((row) => row.pass).length;
    return {
      name,
      passed,
      samples: group.length,
      fails: (group.length - passed) * 2 >= group.length,
    };
  },
);
await NodeFSP.mkdir(values.out, { recursive: true });
await NodeFSP.writeFile(NodePath.join(values.out, "results.json"), JSON.stringify(rows, null, 2));
await NodeFSP.writeFile(
  NodePath.join(values.out, "summary.json"),
  JSON.stringify(summary, null, 2),
);
console.table(summary);
