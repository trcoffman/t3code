# Voice control

[Voice control](../../apps/server/src/voiceAgent/VoiceAgent.ts) is a speech-to-speech
session between the client and OpenAI over WebRTC; the server never carries audio. It only
answers the client's offer with the environment's key, and runs the model's function calls
as the signed-in user, so a remote or relay client gets the same tools and permissions it
would have in the app.

- **Realtime** (default): OpenAI's multipart form of `/v1/realtime/calls` answers a full
  session config with a 500, so the server mints a 60-second client secret with the config
  first and posts the offer with that. Neither request reaches the client.
- **GPT-Live** (opt-in through `T3CODE_VOICE_AGENT_MODEL`): there are no client secrets, so
  the offer goes to `/v1/live/sessions` with the stored key. The voice model can't call tools;
  it hands requests to a backend Responses model, which does. That backend sees only the
  context the voice model passes it, so it cannot be held to the rule that approvals are
  answered only after the user says yes aloud. In this mode `t3_approval` is list-only and the
  server refuses respond calls.

Approvals go through a voice-only tool rather than the agents' MCP surface on purpose: an
agent must never answer its own permission requests, while voice control acts for the user.

Proactive updates ("your work finished") are client-side. The
[controller](../../packages/client-runtime/src/voice-agent/controller.ts) already receives
every thread shell, so it diffs them in
[threadUpdates](../../packages/client-runtime/src/voice-agent/threadUpdates.ts) and only
speaks for threads the session sent work to or that the user is looking at. A server push
would need its own per-session subscription for the same information. Realtime gets the
update as a system message plus `response.create` once nobody is speaking; GPT-Live gets it
as commentary and chooses its own moment.
