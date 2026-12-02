import { SourceControlProviderKind, type VcsStatusResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { sourceControlClients } from "../sourceControlClients.ts";
import {
  buildMenuItems,
  checkoutRefLabel,
  getGitActionDisabledReason,
  resolveDefaultBranchActionDialogCopy,
  resolveQuickAction,
} from "./gitActions.ts";

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

const gitLab = {
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("gitlab"),
    name: "GitLab",
    baseUrl: "https://gitlab.com",
  },
};

const openPr = {
  number: 7,
  title: "Feature",
  url: "https://example.com/pr/7",
  baseRef: "main",
  headRef: "feature/test",
  state: "open" as const,
};

describe("git action copy", () => {
  it("says PR for a GitHub ref", () => {
    expect(resolveQuickAction(status({ aheadCount: 1 }), false).label).toBe("Push & create PR");
    expect(resolveQuickAction(status({ pr: openPr }), false).label).toBe("View PR");
    const [, , prItem] = buildMenuItems(status(), false);
    expect(prItem?.label).toBe("Create PR");
    expect(
      getGitActionDisabledReason({
        item: prItem!,
        gitStatus: status(),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("No local commits to include in a PR.");
  });

  it("says MR for a GitLab ref", () => {
    expect(resolveQuickAction(status({ ...gitLab, aheadCount: 1 }), false).label).toBe(
      "Push & create MR",
    );
    expect(
      resolveQuickAction(status({ ...gitLab, hasWorkingTreeChanges: true }), false).label,
    ).toBe("Commit, push & MR");
    expect(resolveQuickAction(status({ ...gitLab, pr: openPr }), false).label).toBe("View MR");
    const [, , prItem] = buildMenuItems(status(gitLab), false);
    expect(prItem?.label).toBe("Create MR");
    expect(
      getGitActionDisabledReason({
        item: prItem!,
        gitStatus: status(gitLab),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe("No local commits to include in an MR.");
  });

  it("offers creating a PR after the feature branch has been fully pushed", () => {
    const pushed = status({ aheadCount: 0, behindCount: 0, aheadOfDefaultCount: 1 });
    expect(resolveQuickAction(pushed, false)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    });
    expect(resolveQuickAction({ ...pushed, isDefaultRef: true }, false, true).disabled).toBe(true);
  });

  it.each([
    { tracking: "with an upstream", hasUpstream: true },
    { tracking: "without an upstream", hasUpstream: false },
  ])("pushes existing commits from a clean default branch $tracking", ({ hasUpstream }) => {
    const cleanDefaultBranch = status({
      refName: "main",
      isDefaultRef: true,
      hasUpstream,
      aheadCount: 1,
    });
    expect(resolveQuickAction(cleanDefaultBranch, false, true)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "push",
    });
  });

  it("names the host's change request in the default-branch dialog", () => {
    const input = { action: "commit_push_pr", branchName: "main", includesCommit: true } as const;
    expect(
      resolveDefaultBranchActionDialogCopy({
        ...input,
        terminology: sourceControlClients.get("github").changeRequest,
      }).title,
    ).toBe("Commit, push & create PR from default branch?");
    expect(
      resolveDefaultBranchActionDialogCopy({
        ...input,
        terminology: sourceControlClients.get("gitlab").changeRequest,
      }).continueLabel,
    ).toBe("Commit, push & create MR");
  });
});

describe("colocated jj checkouts", () => {
  const jj = (overrides: Partial<VcsStatusResult> = {}) =>
    status({
      refName: null,
      vcs: { kind: "jj", changeId: "pnmtsoxx", bookmarks: ["jj-support"] },
      hasWorkingTreeChanges: true,
      aheadCount: 1,
      ...overrides,
    });

  it("names the checkout by bookmark and change instead of a detached HEAD", () => {
    expect(checkoutRefLabel(jj())).toBe("jj-support (pnmtsoxx)");
    expect(checkoutRefLabel(jj({ vcs: { kind: "jj", changeId: "pnmtsoxx", bookmarks: [] } }))).toBe(
      "pnmtsoxx",
    );
    expect(checkoutRefLabel(jj({ vcs: { kind: "jj", changeId: null, bookmarks: [] } }))).toBeNull();
    expect(checkoutRefLabel(status({ refName: null }))).toBeNull();
    expect(checkoutRefLabel(status())).toBe("feature/test");
    // A thread's revset names its work better than the megamerge the working copy sits on.
    expect(checkoutRefLabel(jj(), "trunk()..mine")).toBe("trunk()..mine");
    expect(checkoutRefLabel(status(), "trunk()..mine")).toBe("feature/test");
  });

  it("pushes the bookmark and opens its PR, leaving nothing to commit", () => {
    const hint = "Jujutsu records your work as you go, so there is nothing to commit.";
    expect(resolveQuickAction(jj({ hasWorkingTreeChanges: true }), false)).toMatchObject({
      label: "Push & create PR",
      kind: "run_action",
      action: "create_pr",
    });
    const pushed = jj({
      vcs: { kind: "jj", changeId: "pnmtsoxx", bookmarks: ["x"], pushed: true },
    });
    expect(resolveQuickAction(pushed, false)).toMatchObject({
      label: "Create PR",
      action: "create_pr",
    });
    expect(resolveQuickAction(jj({ pr: openPr }), false)).toMatchObject({ action: "push" });

    // Even on an attached branch: Git commits there still race jj's own view of the change.
    const items = buildMenuItems(jj({ refName: "feature/test" }), false);
    expect(items.map((item) => item.disabled)).toEqual([true, false, false]);
    expect(
      getGitActionDisabledReason({
        item: items[0]!,
        gitStatus: jj(),
        isBusy: false,
        hasOriginRemote: true,
      }),
    ).toBe(hint);
  });

  it("asks for a bookmark before it can push", () => {
    const noBookmark = jj({ vcs: { kind: "jj", changeId: "pnmtsoxx", bookmarks: [] } });
    expect(resolveQuickAction(noBookmark, false)).toMatchObject({
      disabled: true,
      hint: "Create a jj bookmark to push.",
    });
    const [, push, pr] = buildMenuItems(noBookmark, false);
    for (const item of [push!, pr!]) {
      expect(item.disabled).toBe(true);
      expect(
        getGitActionDisabledReason({
          item,
          gitStatus: noBookmark,
          isBusy: false,
          hasOriginRemote: true,
        }),
      ).toBe("Create a jj bookmark to push.");
    }
  });
});
