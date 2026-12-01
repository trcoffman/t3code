import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import * as JjProcess from "./JjProcess.ts";
import { isJjWorkspaceFolder, makeJjColocationProbe } from "./jjColocation.ts";
import { jjStringLiteral } from "./jjPush.ts";
import * as VcsProcess from "./VcsProcess.ts";

// Workspace creation can run a full checkout and the command's own setup hooks.
const COMMAND_TIMEOUT_MS = 10 * 60_000;
const JJ_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_DETAIL_CHARS = 400;
// 0.46 added colocated workspaces; 0.47 fixed races in them that could lose Git index changes and
// import half-fetched refs.
const JJ_WORKSPACE_MIN_VERSION = [0, 47] as const;

export interface WorktreeCommandSettings {
  /** Empty uses the built-in way: a jj workspace in a colocated jj repository, else Git. */
  readonly worktreeAddCommand: string;
  readonly worktreeRemoveCommand: string;
}

/** The last stdout line, where a command that places a worktree itself reports its folder. */
function reportedWorktreePath(stdout: string): string | null {
  const last = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .findLast((line) => line.length > 0);
  return last === undefined ? null : last;
}

function commandDetail(label: string, stderr: string, stdout: string): string {
  const output = (stderr.trim() || stdout.trim()).slice(-MAX_DETAIL_CHARS);
  return output === "" ? `${label} failed.` : `${label} failed: ${output}`;
}

/**
 * Worktrees as jj workspaces, or through commands a person configured. A colocated jj workspace is
 * also a Git worktree, so everything else T3 does with worktrees keeps working in it.
 */
export const makeWorktreeCommands = Effect.gen(function* () {
  const jj = yield* JjProcess.JjProcess;
  const process = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isJjColocated = yield* makeJjColocationProbe;

  const failure = (operation: string, cwd: string, command: string, detail: string) =>
    new GitCommandError({ operation, command, cwd, detail });

  const isDirectory = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const isJjWorkspace = (folder: string) =>
    isJjWorkspaceFolder(folder).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const runJj = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    jj
      .run({ operation, cwd, args, timeoutMs: JJ_TIMEOUT_MS })
      .pipe(
        Effect.mapError((error) =>
          failure(
            operation,
            cwd,
            `jj ${args[0] ?? ""} ${args[1] ?? ""}`.trim(),
            "detail" in error && typeof error.detail === "string" ? error.detail : error.message,
          ),
        ),
      );

  const runShell = Effect.fn("WorktreeCommands.runShell")(function* (input: {
    readonly operation: string;
    readonly label: string;
    readonly command: string;
    readonly cwd: string;
    readonly env: Record<string, string>;
  }) {
    const shell = (yield* HostProcess.isWindows)
      ? { command: "cmd.exe", args: ["/d", "/s", "/c", input.command] }
      : { command: "/bin/sh", args: ["-c", input.command] };
    const result = yield* process
      .run({
        operation: input.operation,
        command: shell.command,
        args: shell.args,
        cwd: input.cwd,
        env: input.env,
        allowNonZeroExit: true,
        timeoutMs: COMMAND_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.mapError((error) =>
          failure(
            input.operation,
            input.cwd,
            input.label,
            `${input.label} failed: ${error.message}`,
          ),
        ),
      );
    if (result.exitCode !== 0) {
      return yield* failure(
        input.operation,
        input.cwd,
        input.label,
        commandDetail(input.label, result.stderr, result.stdout),
      );
    }
    return result.stdout;
  });

  /** jj names workspaces, and an earlier workspace at this folder may not have been forgotten. */
  const freeWorkspaceName = Effect.fn("WorktreeCommands.freeWorkspaceName")(function* (
    cwd: string,
    preferred: string,
  ) {
    const listed = yield* runJj("WorktreeCommands.listWorkspaces", cwd, [
      "workspace",
      "list",
      "-T",
      'self.name() ++ "\\n"',
    ]);
    const taken = new Set(listed.stdout.split("\n").map((name) => name.trim()));
    let name = preferred;
    for (let suffix = 2; taken.has(name); suffix++) name = `${preferred}-${suffix}`;
    return name;
  });

  /** Git resolves the ref: a Git ref name can read as a jj revset expression. */
  const resolveCommit = (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
    refName: string,
  ) =>
    execute({
      operation: "WorktreeCommands.resolveCommit",
      cwd,
      args: ["rev-parse", "--verify", "--end-of-options", `${refName}^{commit}`],
    }).pipe(Effect.map((result) => result.stdout.trim()));

  // A project can be a package folder inside the repository; `.jj` sits at its root.
  const repositoryRoot = (execute: GitVcsDriver.GitVcsDriver["Service"]["execute"], cwd: string) =>
    execute({
      operation: "WorktreeCommands.repositoryRoot",
      cwd,
      args: ["rev-parse", "--show-toplevel"],
    }).pipe(
      Effect.map((result) => result.stdout.trim() || cwd),
      Effect.orElseSucceed(() => cwd),
    );

  const isLocalBranch = (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
    refName: string,
  ) =>
    execute({
      operation: "WorktreeCommands.isLocalBranch",
      cwd,
      args: ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    );

  /**
   * A worktree's branch moves with its commits; in jj that is a bookmark on the working-copy
   * commit, which follows every rewrite of it.
   */
  const followBranch = Effect.fn("WorktreeCommands.followBranch")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    input: GitVcsDriver.AddWorktreeInput,
    workspacePath: string,
  ) {
    if (!(yield* isJjWorkspace(workspacePath))) return;
    if (!(yield* isLocalBranch(execute, input.cwd, input.refName))) return;
    yield* runJj("WorktreeCommands.followBranch", workspacePath, [
      "bookmark",
      "set",
      "-r",
      "@",
      "--",
      jjStringLiteral(input.refName),
    ]).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not move the worktree's bookmark to its jj working copy", {
          cause,
        }),
      ),
    );
  });

  const addJjWorkspace = Effect.fn("WorktreeCommands.addJjWorkspace")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    input: GitVcsDriver.AddWorktreeInput,
  ) {
    const commit = yield* resolveCommit(execute, input.cwd, input.refName);
    const name = yield* freeWorkspaceName(input.cwd, path.basename(input.path));
    yield* fileSystem
      .makeDirectory(path.dirname(input.path), { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          failure(
            "WorktreeCommands.addJjWorkspace",
            input.cwd,
            "jj workspace add",
            `Could not create ${path.dirname(input.path)}: ${cause.message}`,
          ),
        ),
      );
    yield* runJj("WorktreeCommands.addJjWorkspace", input.cwd, [
      "workspace",
      "add",
      "--colocate",
      "--name",
      name,
      "-r",
      commit,
      "--",
      input.path,
    ]);
    return input.path;
  });

  const addWithCommand = Effect.fn("WorktreeCommands.addWithCommand")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    command: string,
    input: GitVcsDriver.AddWorktreeInput,
  ) {
    const name = path.basename(input.path);
    const stdout = yield* runShell({
      operation: "WorktreeCommands.addWithCommand",
      label: "The worktree add command",
      command,
      cwd: input.cwd,
      env: {
        T3_PROJECT_ROOT: input.cwd,
        T3_WORKTREE_PATH: input.path,
        T3_WORKTREE_NAME: name,
        T3_WORKTREE_REF: input.refName,
      },
    });
    const reported = reportedWorktreePath(stdout);
    if (reported !== null && path.isAbsolute(reported) && (yield* isDirectory(reported))) {
      return reported;
    }
    if (yield* isDirectory(input.path)) return input.path;
    // Workspace tools such as jjw place workspaces themselves, under the name they were given.
    if (yield* isJjColocated(yield* repositoryRoot(execute, input.cwd))) {
      const root = yield* jj
        .run({
          operation: "WorktreeCommands.findWorkspace",
          cwd: input.cwd,
          args: ["workspace", "root", "--name", name],
          ignoreWorkingCopy: true,
        })
        .pipe(
          Effect.map((result) => result.stdout.trim()),
          Effect.orElseSucceed(() => ""),
        );
      if (root !== "" && (yield* isDirectory(root))) return root;
    }
    return yield* failure(
      "WorktreeCommands.addWithCommand",
      input.cwd,
      "The worktree add command",
      `The worktree add command finished without making ${input.path}. Make the worktree at $T3_WORKTREE_PATH, print its folder as the last line of output, or name its jj workspace $T3_WORKTREE_NAME.`,
    );
  });

  /** Replaces `git worktree add` where it should be, or undefined to keep Git's own. */
  const addWorktree = Effect.fn("WorktreeCommands.addWorktree")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
    settings: WorktreeCommandSettings,
  ) {
    const command = settings.worktreeAddCommand.trim();
    if (command === "") {
      if (!(yield* isJjColocated(yield* repositoryRoot(execute, cwd)))) return undefined;
      const available = yield* jj.availability;
      if (
        available.status !== "available" ||
        !JjProcess.isSupportedJjVersion(available.version, JJ_WORKSPACE_MIN_VERSION)
      ) {
        yield* Effect.logInfo(
          "Making a Git worktree: jj workspaces need jj 0.47 or newer on this server",
          { jj: available },
        );
        return undefined;
      }
    }
    return (input: GitVcsDriver.AddWorktreeInput) =>
      (command === ""
        ? addJjWorkspace(execute, input)
        : addWithCommand(execute, command, input)
      ).pipe(Effect.tap((workspacePath) => followBranch(execute, input, workspacePath)));
  });

  /**
   * Renames with jj in a jj checkout. `git branch -m` under jj leaves a conflicted bookmark on the
   * working copy and the new name on its previous commit. Undefined keeps Git's rename.
   */
  const renameRef = Effect.fn("WorktreeCommands.renameRef")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
  ) {
    if (!(yield* isJjColocated(yield* repositoryRoot(execute, cwd)))) return undefined;
    if ((yield* jj.availability).status !== "available") return undefined;
    return (input: {
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) =>
      runJj("WorktreeCommands.renameBookmark", input.cwd, [
        "bookmark",
        "rename",
        "--",
        jjStringLiteral(input.oldBranch),
        jjStringLiteral(input.newBranch),
      ]).pipe(Effect.asVoid);
  });

  const forgetJjWorkspace = Effect.fn("WorktreeCommands.forgetJjWorkspace")(function* (
    target: string,
  ) {
    // Run inside the workspace, jj snapshots its files first, so nothing in them is lost.
    yield* runJj("WorktreeCommands.forgetJjWorkspace", target, ["workspace", "forget"]);
    yield* fileSystem
      .remove(target, { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          failure(
            "WorktreeCommands.forgetJjWorkspace",
            target,
            "jj workspace forget",
            `jj forgot the workspace but could not delete ${target}: ${cause.message}`,
          ),
        ),
      );
  });

  /**
   * Removes the worktree when it is a jj workspace or a command is configured. False leaves it
   * to Git's own removal.
   */
  const removeWorktree = Effect.fn("WorktreeCommands.removeWorktree")(function* (
    input: { readonly cwd: string; readonly path: string; readonly force?: boolean | undefined },
    settings: WorktreeCommandSettings,
  ) {
    const target = path.resolve(input.cwd, input.path);
    const command = settings.worktreeRemoveCommand.trim();
    if (command !== "") {
      // Removing a folder that is already gone succeeds, as Git's removal does.
      if (!(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true)))) return true;
      yield* runShell({
        operation: "WorktreeCommands.removeWithCommand",
        label: "The worktree remove command",
        command,
        cwd: input.cwd,
        env: {
          T3_PROJECT_ROOT: input.cwd,
          T3_WORKTREE_PATH: target,
          T3_WORKTREE_NAME: path.basename(target),
          T3_WORKTREE_FORCE: input.force === true ? "1" : "0",
        },
      });
      return true;
    }
    if (!(yield* isJjWorkspace(target))) return false;
    yield* forgetJjWorkspace(target);
    return true;
  });

  return { addWorktree, removeWorktree, renameRef };
});

export type WorktreeCommands = Effect.Success<typeof makeWorktreeCommands>;
