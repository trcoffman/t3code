import * as Schema from "effect/Schema";

/** The OpenAI GPT-Live model the server opens voice-control sessions with. */
export const VOICE_AGENT_MODEL = "gpt-live-1";

/** A client's WebRTC offer; the server answers it with OpenAI so no key or token reaches the client. */
export const VoiceAgentSessionRequest = Schema.Struct({
  sdp: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64_000)),
});
export type VoiceAgentSessionRequest = typeof VoiceAgentSessionRequest.Type;

export const VoiceAgentSessionResult = Schema.Struct({ sdp: Schema.String });
export type VoiceAgentSessionResult = typeof VoiceAgentSessionResult.Type;

/** A tool call from the client that holds the session: sending speech to a thread, or reading one. */
export const VoiceAgentToolCallRequest = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  arguments: Schema.String.check(Schema.isMaxLength(256_000)),
});
export type VoiceAgentToolCallRequest = typeof VoiceAgentToolCallRequest.Type;

/** `output` goes back to the model verbatim as the call's `function_call_output`. */
export const VoiceAgentToolCallResult = Schema.Struct({
  ok: Schema.Boolean,
  output: Schema.String,
});
export type VoiceAgentToolCallResult = typeof VoiceAgentToolCallResult.Type;

export class VoiceAgentError extends Schema.TaggedError<VoiceAgentError>()(
  "VoiceAgentError",
  {
    reason: Schema.Literals([
      "missing-key",
      "unreadable-key",
      "rejected-key",
      "rate-limit",
      "unavailable",
    ]),
  },
  { httpApiStatus: 422 },
) {
  override get message() {
    switch (this.reason) {
      case "missing-key":
        return "Add your OpenAI API key in Settings → Voice to use voice control.";
      case "unreadable-key":
        return "Couldn’t read the OpenAI API key. Unlock the vault on this environment or update the key in Settings → Voice.";
      case "rejected-key":
        return "OpenAI rejected this API key. Check its permissions and billing in Settings → Voice.";
      case "rate-limit":
        return "OpenAI reached a usage limit. Check the account's quota or try again later.";
      case "unavailable":
        return "Couldn’t start a voice session with OpenAI. Try again later.";
    }
  }
}
