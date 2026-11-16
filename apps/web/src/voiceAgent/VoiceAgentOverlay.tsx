import type { VoiceAgentAction, VoiceAgentStatus } from "@t3tools/client-runtime/voice-agent";
import {
  AlertCircleIcon,
  CheckIcon,
  CircleHelpIcon,
  MicIcon,
  MicOffIcon,
  XIcon,
} from "lucide-react";

import { cn } from "../lib/utils";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import {
  setVoiceAgentMuted,
  stopVoiceAgent,
  toggleVoiceAgent,
  useVoiceAgentStore,
} from "./voiceAgentSession";

const STATUS_LABELS: Record<VoiceAgentStatus, string> = {
  idle: "Voice control",
  connecting: "Connecting…",
  listening: "Listening",
  "user-speaking": "Hearing you",
  thinking: "Thinking",
  "assistant-speaking": "Speaking",
  error: "Voice control stopped",
};

const STATUS_DOT: Record<VoiceAgentStatus, string> = {
  idle: "bg-muted-foreground",
  connecting: "bg-muted-foreground",
  listening: "bg-emerald-500",
  "user-speaking": "bg-sky-500",
  thinking: "bg-amber-500",
  "assistant-speaking": "bg-violet-500",
  error: "bg-destructive",
};

function ActionIcon({ status }: { status: VoiceAgentAction["status"] }) {
  if (status === "running") return <Spinner size="sm" />;
  if (status === "done") return <CheckIcon className="size-3.5 text-success" />;
  if (status === "failed") return <AlertCircleIcon className="size-3.5 text-destructive" />;
  return <CircleHelpIcon className="size-3.5 text-muted-foreground" />;
}

/** The running voice session: what it hears and says, and what it did. Hidden while idle. */
export function VoiceAgentOverlay() {
  const environmentId = useVoiceAgentStore((store) => store.environmentId);
  const { status, transcript, actions, muted, error } = useVoiceAgentStore((store) => store.state);
  if (status === "idle") return null;
  const spoken = transcript.filter((entry) => entry.text.trim() !== "");
  const live = status !== "error";

  return (
    <section
      aria-label="Voice control"
      className="fixed right-4 bottom-4 z-50 flex max-h-[min(32rem,70vh)] w-[min(24rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-lg"
    >
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <span className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[status])} aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium text-sm" role="status">
          {muted && live ? "Muted" : STATUS_LABELS[status]}
        </span>
        {live ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={muted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={muted}
            onClick={() => setVoiceAgentMuted(!muted)}
          >
            {muted ? <MicOffIcon /> : <MicIcon />}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="End voice control"
          onClick={stopVoiceAgent}
        >
          <XIcon />
        </Button>
      </header>
      {/* Reversed so new lines stay in view without scrolling code. */}
      <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto px-3 py-2">
        <div className="flex flex-col gap-2">
          {spoken.length === 0 && actions.length === 0 && live ? (
            <p className="text-muted-foreground text-sm">
              {status === "connecting"
                ? "Starting a voice session…"
                : "Ask what your agents are doing, start a thread, or answer an approval."}
            </p>
          ) : null}
          {spoken.map((entry) => (
            <p
              key={entry.id}
              className={cn(
                "max-w-[85%] rounded-lg px-2.5 py-1.5 text-sm",
                entry.role === "user"
                  ? "self-end bg-secondary text-secondary-foreground"
                  : "self-start bg-muted",
                !entry.final && "opacity-80",
              )}
            >
              {entry.text}
              {entry.interrupted ? <span className="text-muted-foreground">…</span> : null}
            </p>
          ))}
          {error ? (
            <div className="flex items-start gap-2 rounded-lg bg-destructive/8 px-2.5 py-1.5 text-destructive text-sm">
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{error}</span>
            </div>
          ) : null}
          {!live ? (
            <Button variant="outline" size="sm" onClick={() => toggleVoiceAgent(environmentId)}>
              Start again
            </Button>
          ) : null}
        </div>
      </div>
      {actions.length > 0 ? (
        <footer className="max-h-32 overflow-y-auto border-t px-3 py-2">
          <h2 className="mb-1 font-medium text-muted-foreground text-xs">Actions</h2>
          <ul className="flex flex-col gap-1">
            {actions.map((action) => (
              <li key={action.id} className="flex items-center gap-2 text-xs">
                <ActionIcon status={action.status} />
                <span className="shrink-0">{action.label}</span>
                {action.detail ? (
                  <span className="min-w-0 truncate text-muted-foreground">{action.detail}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </footer>
      ) : null}
    </section>
  );
}
