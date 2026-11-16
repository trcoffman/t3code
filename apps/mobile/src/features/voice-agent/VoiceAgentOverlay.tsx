/* oxlint-disable t3code/no-untranslated-copy -- Fork-only voice control; English only, not translated. */
import { useAtomValue } from "@effect/atom-react";
import type { VoiceAgentAction, VoiceAgentStatus } from "@t3tools/client-runtime/voice-agent";
import { useEffect } from "react";
import { Platform, Pressable, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import {
  setVoiceAgentMuted,
  stopVoiceAgent,
  toggleVoiceAgent,
  voiceAgentAtom,
  voiceAgentOverlayInset,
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
  idle: "bg-icon-muted",
  connecting: "bg-icon-muted",
  listening: "bg-adaptive-emerald-500",
  "user-speaking": "bg-adaptive-sky-600",
  thinking: "bg-warning",
  "assistant-speaking": "bg-adaptive-violet-500",
  error: "bg-danger-foreground",
};

/** Enough of the conversation to follow along without covering the thread. */
const VISIBLE_ENTRIES = 3;
const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(140).reduceMotion(ReduceMotion.System);

function ActionIcon({ status }: { readonly status: VoiceAgentAction["status"] }) {
  if (status === "running")
    return <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />;
  return (
    <SymbolView
      name={
        status === "done"
          ? "checkmark"
          : status === "failed"
            ? "exclamationmark.circle"
            : "circle.dashed"
      }
      size={12}
      tintColorClassName={status === "failed" ? "accent-danger-foreground" : "accent-icon-muted"}
      type="monochrome"
    />
  );
}

function HeaderButton(props: {
  readonly label: string;
  readonly icon: "mic" | "mic.slash" | "xmark";
  readonly selected?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={props.selected === undefined ? undefined : { selected: props.selected }}
      className="size-[32px] items-center justify-center active:opacity-70"
      hitSlop={6}
      onPress={props.onPress}
    >
      <SymbolView
        name={props.icon}
        size={15}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    </Pressable>
  );
}

/** The running voice session: what it hears and says, and what it last did. Hidden while idle. */
export function VoiceAgentOverlay() {
  const { status } = useAtomValue(voiceAgentAtom).state;
  return status === "idle" ? null : <VoiceAgentCard />;
}

function VoiceAgentCard() {
  const { environmentId, state } = useAtomValue(voiceAgentAtom);
  const insets = useSafeAreaInsets();
  const bottom = Math.max(insets.bottom, 12) + 8;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread feed reads this shared value outside React; the card's end must clear it
  useEffect(() => () => voiceAgentOverlayInset.set(0), []);
  const live = state.status !== "error";
  const spoken = state.transcript
    .filter((entry) => entry.text.trim() !== "")
    .slice(-VISIBLE_ENTRIES);
  const action = state.actions.at(-1);

  const card = (
    <View pointerEvents="box-none" className="absolute inset-0">
      <Animated.View
        accessibilityLabel="Voice control"
        entering={ENTERING}
        exiting={EXITING}
        className="absolute rounded-2xl border border-border bg-card px-3 py-2 shadow-md shadow-black/10"
        style={{ left: insets.left + 12, right: insets.right + 12, bottom }}
        onLayout={(event) => voiceAgentOverlayInset.set(event.nativeEvent.layout.height + bottom)}
      >
        <View className="flex-row items-center gap-2">
          <View className={cn("size-2 rounded-full", STATUS_DOT[state.status])} />
          <Text
            accessibilityLiveRegion="polite"
            className="min-w-0 flex-1 font-t3-medium text-sm text-foreground"
            numberOfLines={1}
          >
            {state.muted && live ? "Muted" : STATUS_LABELS[state.status]}
          </Text>
          {live ? (
            <HeaderButton
              label={state.muted ? "Unmute microphone" : "Mute microphone"}
              icon={state.muted ? "mic.slash" : "mic"}
              selected={state.muted}
              onPress={() => setVoiceAgentMuted(!state.muted)}
            />
          ) : null}
          <HeaderButton label="End voice control" icon="xmark" onPress={stopVoiceAgent} />
        </View>
        {spoken.length === 0 && live ? (
          <Text className="pb-1 text-sm text-foreground-muted">
            {state.status === "connecting"
              ? "Starting a voice session…"
              : "Ask what I'm working on, or tell me what to do next."}
          </Text>
        ) : null}
        {spoken.map((entry) => (
          <Text
            key={entry.id}
            className={cn(
              "py-0.5 text-sm",
              entry.role === "user" ? "text-foreground-muted" : "text-foreground",
            )}
            numberOfLines={3}
          >
            {entry.text}
          </Text>
        ))}
        {action ? (
          <View className="flex-row items-center gap-1.5 pt-1">
            <ActionIcon status={action.status} />
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {action.detail ? `${action.label}: ${action.detail}` : action.label}
            </Text>
          </View>
        ) : null}
        {state.error ? (
          <Text className="pt-1 text-sm text-danger-foreground">{state.error}</Text>
        ) : null}
        {!live && environmentId !== null ? (
          <Pressable
            accessibilityRole="button"
            className="mt-2 items-center rounded-full border border-border py-1.5 active:opacity-70"
            onPress={() => toggleVoiceAgent(environmentId)}
          >
            <Text className="font-t3-medium text-sm text-foreground">Start again</Text>
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
  );
  return Platform.OS === "ios" ? <FullWindowOverlay>{card}</FullWindowOverlay> : card;
}
