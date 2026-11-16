import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
  CloudSpeechError,
  type EnvironmentSessionPrincipalShape,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as InProcessMcpTools from "../mcp/InProcessMcpTools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as VoiceAgent from "./VoiceAgent.ts";

const principal = (...scopes: AuthEnvironmentScope[]): EnvironmentSessionPrincipalShape => ({
  sessionId: AuthSessionId.make("session-1"),
  subject: "user",
  method: "bearer-access-token",
  scopes: new Set(scopes),
});
const operator = principal(AuthOrchestrationReadScope, AuthOrchestrationOperateScope);
const reader = principal(AuthOrchestrationReadScope);
const threadId = ThreadId.make("thread-1");
const requestId = RuntimeRequestId.make("request-1");

const setup = (
  options: {
    readonly key?: Effect.Effect<Redacted.Redacted<string>, CloudSpeechError>;
  } = {},
) => {
  const mcpCall = vi.fn(
    (_input: Parameters<InProcessMcpTools.InProcessMcpTools["Service"]["call"]>[0]) =>
      Effect.succeed({ isError: false, text: '{"ok":true}' }),
  );
  const dispatch = vi.fn((_command: unknown) => Effect.succeed({ sequence: 7 }));
  const environment: NodeJS.ProcessEnv = {};
  const layer = VoiceAgent.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
    Layer.provide(
      Layer.mock(CloudSpeech.CloudSpeech)({
        readKey: () => options.key ?? Effect.succeed(Redacted.make("sk-fixture")),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        InProcessMcpTools.InProcessMcpTools,
        InProcessMcpTools.InProcessMcpTools.of({
          tools: [
            { name: "t3_thread_send", description: "Send.", inputSchema: { type: "object" } },
            { name: "request_secret", description: "Agent only.", inputSchema: { type: "object" } },
          ],
          call: mcpCall,
        }),
      ),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            archivedThreads: [],
            threads: [
              {
                id: threadId,
                title: "Fix the build",
                pendingRuntimeRequest: { id: requestId, kind: "command" },
              },
              { id: ThreadId.make("thread-2"), title: "Idle", pendingRuntimeRequest: null },
            ],
          } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runtimeRequests: [
              {
                id: requestId,
                kind: "command",
                status: "pending",
                responseCapability: { type: "live" },
              },
            ],
            turnItems: [{ type: "approval_request", requestId, prompt: "rm -rf dist" }],
          } as never),
        dispatch: dispatch as never,
      }),
    ),
  );
  return { layer, mcpCall, dispatch, environment };
};

it.effect("calls only the voice tools, as a client with the principal's access", () =>
  Effect.gen(function* () {
    const { layer, mcpCall } = setup();
    const agent = yield* VoiceAgent.VoiceAgent.pipe(Effect.provide(layer));

    const sent = yield* agent.callTool({
      name: "t3_thread_send",
      arguments: '{"threadId":"thread-1","message":"Run the tests"}',
      principal: operator,
    });
    expect(sent).toEqual({ ok: true, output: '{"ok":true}' });
    expect(mcpCall).toHaveBeenLastCalledWith({
      name: "t3_thread_send",
      arguments: { threadId: "thread-1", message: "Run the tests" },
      client: { sessionId: "voice:session-1", label: "Voice control", access: "full-access" },
    });

    yield* agent.callTool({ name: "t3_thread_send", arguments: "", principal: reader });
    expect(mcpCall.mock.lastCall?.[0].client.access).toBe("read-only");

    const refused = yield* agent.callTool({
      name: "request_secret",
      arguments: "{}",
      principal: operator,
    });
    expect(refused.ok).toBe(false);
    expect(
      (yield* agent.callTool({ name: "t3_thread_send", arguments: "[1]", principal: operator })).ok,
    ).toBe(false);
    expect(mcpCall).toHaveBeenCalledTimes(2);
  }),
);

it.effect("lists approvals with what the agent asked, and only operators answer them", () =>
  Effect.gen(function* () {
    const { layer, dispatch } = setup();
    const agent = yield* VoiceAgent.VoiceAgent.pipe(Effect.provide(layer));

    const listed = yield* agent.callTool({
      name: VoiceAgent.APPROVAL_TOOL,
      arguments: '{"action":"list"}',
      principal: reader,
    });
    expect(JSON.parse(listed.output)).toEqual({
      approvals: [
        {
          threadId: "thread-1",
          threadTitle: "Fix the build",
          requestId: "request-1",
          kind: "command",
          prompt: "rm -rf dist",
        },
      ],
    });

    const respond =
      '{"action":"respond","threadId":"thread-1","requestId":"request-1","decision":"accept"}';
    expect(
      (yield* agent.callTool({
        name: VoiceAgent.APPROVAL_TOOL,
        arguments: respond,
        principal: reader,
      })).ok,
    ).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();

    const answered = yield* agent.callTool({
      name: VoiceAgent.APPROVAL_TOOL,
      arguments: respond,
      principal: operator,
    });
    expect(answered.ok).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: "thread-1",
        requestId: "request-1",
        decision: "accept",
      }),
    );
  }),
);

it.effect(
  "answers the offer through a short-lived secret so the stored key never carries audio",
  () =>
    Effect.gen(function* () {
      const { layer } = setup();
      const agent = yield* VoiceAgent.VoiceAgent.pipe(Effect.provide(layer));
      const upstream = vi.fn<typeof fetch>(async (url) =>
        String(url).endsWith("/client_secrets")
          ? Response.json({ value: "ek_fixture", expires_at: 1 })
          : new Response("v=0 answer", { status: 201 }),
      );
      const created = yield* agent
        .createSession({ sdp: "v=0 offer" })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      expect(created).toEqual({ sdp: "v=0 answer", model: "gpt-realtime-2.1" });

      const [mintUrl, mint] = upstream.mock.calls[0]!;
      expect(String(mintUrl)).toBe("https://api.openai.com/v1/realtime/client_secrets");
      expect(new Headers(mint?.headers).get("authorization")).toBe("Bearer sk-fixture");
      const { session } = JSON.parse(String(mint?.body));
      expect(session.audio.input.turn_detection).toMatchObject({ interrupt_response: true });
      expect(session.tools.map((tool: { name: string }) => tool.name)).toEqual([
        "t3_thread_send",
        VoiceAgent.APPROVAL_TOOL,
      ]);

      const [callUrl, call] = upstream.mock.calls[1]!;
      expect(String(callUrl)).toBe("https://api.openai.com/v1/realtime/calls");
      expect(call?.redirect).toBe("error");
      expect(new Headers(call?.headers).get("authorization")).toBe("Bearer ek_fixture");
      expect(new Headers(call?.headers).get("content-type")).toBe("application/sdp");
      expect(String(call?.body)).toBe("v=0 offer");

      for (const [status, reason] of [
        [401, "rejected-key"],
        [429, "rate-limit"],
        [500, "unavailable"],
      ] as const) {
        upstream.mockResolvedValueOnce(new Response("upstream detail", { status }));
        const failed = yield* Effect.flip(
          agent
            .createSession({ sdp: "v=0" })
            .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
        );
        expect(failed.reason).toBe(reason);
      }
    }),
);

it.effect("reports a missing key without calling OpenAI", () =>
  Effect.gen(function* () {
    const { layer } = setup({
      key: Effect.fail(new CloudSpeechError({ provider: "openai", reason: "missing-key" })),
    });
    const agent = yield* VoiceAgent.VoiceAgent.pipe(Effect.provide(layer));
    const upstream = vi.fn<typeof fetch>();
    const failed = yield* Effect.flip(
      agent
        .createSession({ sdp: "v=0" })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failed.reason).toBe("missing-key");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("opens GPT-Live only when opted in, with list-only approvals", () =>
  Effect.gen(function* () {
    const { layer, dispatch, environment } = setup();
    const agent = yield* VoiceAgent.VoiceAgent.pipe(Effect.provide(layer));
    // The desktop app applies login-shell variables after the server starts.
    environment[VoiceAgent.VOICE_AGENT_MODEL_ENV] = "gpt-live-1";
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json(
        { session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } },
        { status: 201 },
      ),
    );
    const created = yield* agent
      .createSession({ sdp: "v=0 offer" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(created).toEqual({ sdp: "v=0 answer", model: "gpt-live-1" });

    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/live/sessions");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-fixture");
    const body = JSON.parse(String(init?.body));
    expect(body.transport).toEqual({ type: "webrtc", sdp: "v=0 offer" });
    expect(body.session.model).toBe("gpt-live-1");
    expect(body.session.instructions).toContain("Generate <|SpawnThinking|>");
    const { responses } = body.session.delegation;
    expect(responses.model).toBe("gpt-6-luna");
    expect(
      responses.tools.map((tool: { name: string; strict: boolean }) => [tool.name, tool.strict]),
    ).toEqual([
      ["t3_thread_send", false],
      [VoiceAgent.APPROVAL_TOOL, false],
    ]);
    expect(responses.tools[1].parameters.properties.action.enum).toEqual(["list"]);

    const respond =
      '{"action":"respond","threadId":"thread-1","requestId":"request-1","decision":"accept"}';
    const answered = yield* agent.callTool({
      name: VoiceAgent.APPROVAL_TOOL,
      arguments: respond,
      principal: operator,
    });
    expect(answered.ok).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    const listed = yield* agent.callTool({
      name: VoiceAgent.APPROVAL_TOOL,
      arguments: '{"action":"list"}',
      principal: operator,
    });
    expect(listed.ok).toBe(true);

    upstream.mockResolvedValueOnce(new Response("upstream detail", { status: 401 }));
    const failed = yield* Effect.flip(
      agent
        .createSession({ sdp: "v=0" })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failed.reason).toBe("rejected-key");
  }),
);
