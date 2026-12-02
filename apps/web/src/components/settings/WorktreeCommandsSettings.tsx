import { useGT } from "gt-react";
import { useRef } from "react";

import { Input } from "../ui/input";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

type CommandKey = "worktreeAddCommand" | "worktreeRemoveCommand";

function WorktreeCommandRow({
  settingKey,
  searchId,
  description,
  resetLabel,
}: {
  readonly settingKey: CommandKey;
  readonly searchId: SettingsSearchItemId;
  readonly description: string;
  readonly resetLabel: string;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const mixed = useScopedSettingsMixed([settingKey]);
  const edited = useRef(false);
  const value = settings[settingKey];
  const searchable = searchableSetting(searchId);

  return (
    <SettingsRow
      serverScoped
      settingKeys={[settingKey]}
      {...searchable}
      description={description}
      resetAction={
        mixed || value !== "" ? (
          <SettingResetButton
            ariaLabel={resetLabel}
            onClick={() => updateSettings({ [settingKey]: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Input
          key={`${scopeKey}:${mixed}:${value}`}
          aria-label={searchable.title}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={() => {
            edited.current = true;
          }}
          placeholder={
            mixed
              ? gt("Mixed. Enter a command to apply to all selected targets.")
              : gt("Built-in", { $context: "worktree command setting left empty" })
          }
          defaultValue={mixed ? "" : value}
          onBlur={(event) => {
            const next = event.target.value.trim();
            if (edited.current && (mixed || next !== value)) updateSettings({ [settingKey]: next });
            edited.current = false;
          }}
        />
      </div>
    </SettingsRow>
  );
}

/** Commands that replace how worktrees are made and removed, such as a copy-on-write jj tool. */
export function WorktreeCommandsSettings() {
  const gt = useGT();
  return (
    <>
      <WorktreeCommandRow
        settingKey="worktreeAddCommand"
        searchId="worktree-add-command"
        description={gt(
          "Runs in the project folder instead of git worktree add, or jj workspace add in a jj repository. $T3_WORKTREE_PATH, $T3_WORKTREE_NAME and $T3_WORKTREE_REF say where and what to check out. Print the folder as the last line if the command chooses its own.",
        )}
        resetLabel={gt("Reset worktree add command to default")}
      />
      <WorktreeCommandRow
        settingKey="worktreeRemoveCommand"
        searchId="worktree-remove-command"
        description={gt(
          "Runs in the project folder to remove a worktree at $T3_WORKTREE_PATH, named $T3_WORKTREE_NAME. $T3_WORKTREE_FORCE is 1 when local changes may be discarded.",
        )}
        resetLabel={gt("Reset worktree remove command to default")}
      />
    </>
  );
}
