import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import {
  VOICE_AGENT_MODEL,
  VoiceAgentError,
  type VoiceAgentSessionResult,
  type VoiceAgentToolCallResult,
} from "@t3tools/contracts/voiceAgent";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as InProcessMcpTools from "../mcp/InProcessMcpTools.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import { LIVE_SESSIONS_URL, liveSessionRequest } from "./live.ts";

const LiveSession = Schema.Struct({ transport: Schema.Struct({ sdp: Schema.String }) });
const MAX_TOOL_OUTPUT_CHARS = 12_000;

/**
 * The agents' MCP tools voice control may call: the client sends speech to threads and reads
 * replies. Everything else on that server stays agent-only.
 */
const VOICE_MCP_TOOLS: ReadonlySet<string> = new Set(["t3_thread_send", "t3_thread_read"]);

const decodeArguments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit)}… (truncated)`;

const result = (ok: boolean, value: string): VoiceAgentToolCallResult => ({
  ok,
  output: clip(value, MAX_TOOL_OUTPUT_CHARS),
});

const canOperate = (principal: EnvironmentSessionPrincipalShape) =>
  principal.scopes.has(AuthOrchestrationOperateScope);

export class VoiceAgent extends Context.Service<
  VoiceAgent,
  {
    /** Answers the client's WebRTC offer with OpenAI; audio then flows between them directly. */
    readonly createSession: (input: {
      readonly sdp: string;
    }) => Effect.Effect<VoiceAgentSessionResult, VoiceAgentError>;
    /** Runs one tool call for the client's session, as the signed-in user, and never fails. */
    readonly callTool: (input: {
      readonly name: string;
      readonly arguments: string;
      readonly principal: EnvironmentSessionPrincipalShape;
    }) => Effect.Effect<VoiceAgentToolCallResult>;
  }
>()("t3/voiceAgent/VoiceAgent") {}

const make = Effect.gen(function* () {
  const cloud = yield* CloudSpeech.CloudSpeech;
  const mcpTools = yield* InProcessMcpTools.InProcessMcpTools;
  const http = yield* HttpClient.HttpClient;

  const createSession = Effect.fn("VoiceAgent.createSession")(
    function* (input: { readonly sdp: string }) {
      const key = yield* cloud.readKey("openai").pipe(
        Effect.catchTags({
          CloudSpeechError: (error) =>
            Effect.fail(
              new VoiceAgentError({
                reason: error.reason === "missing-key" ? "missing-key" : "unreadable-key",
              }),
            ),
          ServerSettingsError: () => Effect.fail(new VoiceAgentError({ reason: "unavailable" })),
        }),
      );
      const unavailable = () => new VoiceAgentError({ reason: "unavailable" });
      // GPT-Live has no short-lived client secrets, so the offer goes up with the stored key here.
      const response = yield* http
        .execute(
          HttpClientRequest.post(LIVE_SESSIONS_URL).pipe(
            HttpClientRequest.bearerToken(key),
            HttpClientRequest.bodyText(
              encodeJson(liveSessionRequest({ model: VOICE_AGENT_MODEL, sdp: input.sdp })),
              "application/json",
            ),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.mapError(unavailable),
        );
      if (response.status < 200 || response.status >= 300) {
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        yield* Effect.logWarning("OpenAI refused a voice session", {
          status: response.status,
          body: clip(body, 500),
        });
        return yield* new VoiceAgentError({
          reason:
            response.status === 429
              ? "rate-limit"
              : response.status === 401 || response.status === 403
                ? "rejected-key"
                : "unavailable",
        });
      }
      const { transport } = yield* HttpClientResponse.schemaBodyJson(LiveSession)(response).pipe(
        Effect.mapError(unavailable),
      );
      return { sdp: transport.sdp };
    },
    (effect) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: "20 seconds",
          orElse: () => Effect.fail(new VoiceAgentError({ reason: "unavailable" })),
        }),
      ),
  );

  const callTool = Effect.fn("VoiceAgent.callTool")(function* (input: {
    readonly name: string;
    readonly arguments: string;
    readonly principal: EnvironmentSessionPrincipalShape;
  }) {
    yield* Effect.annotateCurrentSpan({ "voice.tool.name": input.name });
    if (!VOICE_MCP_TOOLS.has(input.name)) return result(false, `Unknown tool: ${input.name}.`);
    const args = input.arguments.trim() === "" ? Option.some({}) : decodeArguments(input.arguments);
    if (Option.isNone(args)) return result(false, "Arguments must be a JSON object.");
    const called = yield* mcpTools.call({
      name: input.name,
      arguments: args.value,
      client: {
        sessionId: `voice:${input.principal.sessionId}`,
        label: "Voice control",
        access: canOperate(input.principal) ? "full-access" : "read-only",
      },
    });
    return result(!called.isError, called.text);
  });

  return VoiceAgent.of({ createSession, callTool });
});

export const layer = Layer.effect(VoiceAgent, make);
