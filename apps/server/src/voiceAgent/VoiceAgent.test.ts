import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as InProcessMcpTools from "../mcp/InProcessMcpTools.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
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

const setup = (options: { readonly openaiKey?: string } = {}) => {
  const mcpCall = vi.fn(
    (_input: Parameters<InProcessMcpTools.InProcessMcpTools["Service"]["call"]>[0]) =>
      Effect.succeed({ isError: false, text: '{"ok":true}' }),
  );
  const layer = VoiceAgent.layer.pipe(
    Layer.provide(
      CloudSpeech.layer.pipe(
        Layer.provide(SecretResolverLayer.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(NodeServices.layer),
        Layer.provide(
          ServerSettings.ServerSettingsService.layerTest({
            cloudSpeechCredentials: { openai: options.openaiKey ?? "sk-fixture" },
          }),
        ),
        // Keep the host's own OpenAI key out of the tests.
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(
        InProcessMcpTools.InProcessMcpTools,
        InProcessMcpTools.InProcessMcpTools.of({ tools: [], call: mcpCall }),
      ),
    ),
  );
  return { layer, mcpCall };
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

    yield* agent.callTool({ name: "t3_thread_read", arguments: "", principal: reader });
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

it.effect("opens a GPT-Live session that delegates to the client, with the stored key", () =>
  Effect.gen(function* () {
    const { layer } = setup();
    const agent = yield* VoiceAgent.VoiceAgent.pipe(Effect.provide(layer));
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json(
        { session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } },
        { status: 201 },
      ),
    );
    const created = yield* agent
      .createSession({ sdp: "v=0 offer" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(created).toEqual({ sdp: "v=0 answer" });

    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/live/sessions");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-fixture");
    const body = JSON.parse(String(init?.body));
    expect(body.transport).toEqual({ type: "webrtc", sdp: "v=0 offer" });
    expect(body.session.model).toBe("gpt-live-1");
    expect(body.session.instructions).toContain("Generate <|SpawnThinking|>");
    expect(body.session.delegation).toEqual({ type: "client" });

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
    const { layer } = setup({ openaiKey: "" });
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
