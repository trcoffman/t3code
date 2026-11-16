# Voice control

[Voice control](../../apps/server/src/voiceAgent/VoiceAgent.ts) is a speech-to-speech GPT-Live
session between the client and OpenAI over WebRTC; the server never carries audio. It only
answers the client's offer with the environment's key (GPT-Live has no short-lived client
secrets) and runs the client's tool calls as the signed-in user, so a remote or relay client
gets the same permissions it would have in the app.

The session uses client delegation, and the voice model has no tools. What the user says
reaches the thread's agent word for word, sent by the
[controller](../../packages/client-runtime/src/voice-agent/controller.ts) rather than by a
model's choice: a voice model choosing whether to pass requests on judged them against its own
abilities, doubted work the agent could do, and answered questions from general knowledge.
GPT-Live marks no turn ends, so its delegations only hurry a send that a pause triggers anyway.
Its input transcript can contain the model's own words, which the controller doesn't send. While
a thread waits on an approval or question, speech isn't sent either, since a message can't
answer it; the user answers in the app.

Proactive updates ("your work finished") are client-side. The controller already receives
every thread shell, so it diffs them in
[threadUpdates](../../packages/client-runtime/src/voice-agent/threadUpdates.ts) and only
speaks for threads the session sent speech to or that the user is looking at. A server push
would need its own per-session subscription for the same information. Updates reach the model
as commentary, and it chooses its own moment to speak them.
