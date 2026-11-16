# Voice control

Checks whether voice control sends work to a thread instead of refusing it. It uses the shipped prompts and tools, with text in place of audio:

- `realtime`: the gpt-realtime session's instructions and tools, in a text-only Realtime session.
- `live`: GPT-Live's backend Responses model with its delegation config. The GPT-Live voice model decides whether to delegate from audio, so text can't drive it. This target checks only what the backend does with a request.

Each case sets the thread the user is looking at, using the client's own context text, and says one request. Lookups such as `t3_project_list` get a small fake workspace. A sample passes when `t3_thread_send` or `t3_thread_launch` is called, or for a control case, when neither is.

Run from `evals/` with `OPENAI_API_KEY` in the repo root `.env`:

```sh
pnpm voice-control --out runs/voice-control
pnpm voice-control --out runs/voice-control --target realtime --case build-android --samples 1
```

`T3CODE_VOICE_AGENT_BACKEND_MODEL` picks the `live` backend model, as on the server. By default the four cases run three times per target: 24 short calls, a few cents in all. Add a case to `cases.ts` when voice control mishandles a real request.
