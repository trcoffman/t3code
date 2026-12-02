import { useGT } from "gt-react-native";
import type { ServerSettingsPatch } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SettingsSection } from "./SettingsSection";

type Field = "worktreeAddCommand" | "worktreeRemoveCommand";

/** Commands that replace how worktrees are made and removed, such as a copy-on-write jj tool. */
export function WorktreeCommandsSettings(props: {
  /** Null when the selected targets differ. */
  add: string | null;
  remove: string | null;
  disabled: Readonly<Record<"add" | "remove", boolean>>;
  onChange: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  // Save on exit too: Android Back hides the keyboard without ending editing.
  const drafts = useRef<Partial<Record<Field, { text: string; over: string | null }>>>({});
  const savedValue = (field: Field) => (field === "worktreeAddCommand" ? props.add : props.remove);
  const edit = (field: Field, text: string) => {
    drafts.current[field] = { text, over: savedValue(field) };
  };
  // Drop a draft typed over an older saved value: the updated value has already remounted its input.
  const take = (field: Field): ServerSettingsPatch => {
    const draft = drafts.current[field];
    delete drafts.current[field];
    const saved = savedValue(field);
    if (draft === undefined || draft.over !== saved) return {};
    const value = draft.text.trim();
    return saved === null || value !== saved ? { [field]: value } : {};
  };
  const send = (patch: ServerSettingsPatch) => {
    if (Object.keys(patch).length > 0) props.onChange(patch);
  };
  // One patch, because the screen drops writes while another is in flight.
  const saveDrafts = useEffectEvent(() =>
    send({ ...take("worktreeAddCommand"), ...take("worktreeRemoveCommand") }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves unsent worktree command drafts to server settings when the section unmounts
  useEffect(() => () => saveDrafts(), []);

  const field = (input: {
    readonly field: Field;
    readonly value: string | null;
    readonly label: string;
    readonly description: string;
    readonly disabled: boolean;
  }) => (
    <View className="gap-2 px-4 py-3">
      <Text className="text-sm text-foreground-muted">{input.description}</Text>
      <AppTextInput
        key={input.value}
        accessibilityLabel={input.label}
        onChangeText={(text) => edit(input.field, text)}
        defaultValue={input.value ?? ""}
        placeholder={
          input.value === null
            ? gt("Mixed")
            : gt("Built-in", { $context: "worktree command setting left empty" })
        }
        editable={!input.disabled}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        className="min-h-10 rounded-xl px-3 py-2 font-mono text-base text-foreground"
        onEndEditing={() => send(take(input.field))}
      />
    </View>
  );

  return (
    <SettingsSection title={gt("Worktree commands")}>
      {field({
        field: "worktreeAddCommand",
        value: props.add,
        label: gt("Worktree add command"),
        description: gt(
          "Runs in the project folder instead of git worktree add, or jj workspace add in a jj repository. $T3_WORKTREE_PATH, $T3_WORKTREE_NAME and $T3_WORKTREE_REF say where and what to check out. Print the folder as the last line if the command chooses its own.",
        ),
        disabled: props.disabled.add,
      })}
      {field({
        field: "worktreeRemoveCommand",
        value: props.remove,
        label: gt("Worktree remove command"),
        description: gt(
          "Runs in the project folder to remove a worktree at $T3_WORKTREE_PATH, named $T3_WORKTREE_NAME. $T3_WORKTREE_FORCE is 1 when local changes may be discarded.",
        ),
        disabled: props.disabled.remove,
      })}
    </SettingsSection>
  );
}
