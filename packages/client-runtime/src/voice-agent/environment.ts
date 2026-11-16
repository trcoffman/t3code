import { VoiceAgentError } from "@t3tools/contracts/voiceAgent";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { request } from "../voice-input/environment.ts";

const isVoiceAgentError = Schema.is(VoiceAgentError);

export const createVoiceAgentSession = (prepared: PreparedConnection, sdp: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.agentSession(),
    run: ({ client, headers }) => client.agentSession({ headers, payload: { sdp } }),
  }).pipe(
    // The server's reason is the message to show; the transport wrapper only adds the URL.
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isVoiceAgentError(error.cause)
        ? error.cause
        : error,
    ),
  );

/** Tools can wait on git or a provider, so allow them longer than the default request. */
export const callVoiceAgentTool = (
  prepared: PreparedConnection,
  call: { readonly name: string; readonly arguments: string },
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    timeoutMs: 120_000,
    path: (urls) => urls.agentTool(),
    run: ({ client, headers }) => client.agentTool({ headers, payload: call }),
  });
