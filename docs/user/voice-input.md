# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Voice control

Voice control lets you talk to the agent in a thread out loud: what you say goes to that thread's agent as you said it, and you hear the agent's reply when it finishes, fails, or needs you.

- **Start it**: The sidebar's **Voice control** button, **Start voice control** in the command palette, or `mod+alt+v` on web and desktop; the waveform button at the top of a thread on mobile. What you say goes to the thread on screen, or to the last thread you talked to if none is open. To start other work, ask the agent; it can launch threads itself.
- **Key and billing**: Runs on the connected environment with its OpenAI API key from **Settings → Voice**, billed to that OpenAI account. A server operator can instead set `T3CODE_OPENAI_API_KEY` at startup; a key saved in Settings takes precedence, and agents never see the variable.
- **Model**: Uses OpenAI's full-duplex `gpt-live-1`. It tells you when an agent needs an approval or an answer, but you give it in the app.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
