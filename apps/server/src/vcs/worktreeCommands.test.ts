import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import type * as JjProcess from "./JjProcess.ts";
import * as JjProcessTestkit from "./JjProcess.testkit.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { makeWorktreeCommands } from "./worktreeCommands.ts";

const BUILT_IN = { worktreeAddCommand: "", worktreeRemoveCommand: "" };

// Git only answers which folder is the repository's root.
const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
  Effect.succeed({
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: `${input.cwd}\n`,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  });

const withJj = (availability: JjProcess.JjAvailability) =>
  Layer.mergeAll(JjProcessTestkit.layerWithAvailability(availability), VcsProcess.layer).pipe(
    Layer.provideMerge(NodeServices.layer),
  );

const colocatedRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-worktree-commands-" });
  yield* fs.makeDirectory(path.join(root, ".jj", "repo"), { recursive: true });
  return root;
});

describe("worktree commands in a colocated jj repository", () => {
  it.effect("make a Git worktree when jj predates its workspace race fixes", () =>
    Effect.gen(function* () {
      const commands = yield* makeWorktreeCommands;
      const root = yield* colocatedRepository;

      expect(yield* commands.addWorktree(execute, root, BUILT_IN)).toBeUndefined();
    }).pipe(Effect.provide(withJj({ status: "available", version: "0.46.0" }))),
  );

  it.effect("make a Git worktree when jj is missing", () =>
    Effect.gen(function* () {
      const commands = yield* makeWorktreeCommands;
      const root = yield* colocatedRepository;

      expect(yield* commands.addWorktree(execute, root, BUILT_IN)).toBeUndefined();
    }).pipe(Effect.provide(withJj({ status: "missing" }))),
  );

  it.effect("make jj workspaces from jj 0.47", () =>
    Effect.gen(function* () {
      const commands = yield* makeWorktreeCommands;
      const root = yield* colocatedRepository;

      expect(yield* commands.addWorktree(execute, root, BUILT_IN)).toBeTypeOf("function");
    }).pipe(Effect.provide(withJj({ status: "available", version: "0.47.1" }))),
  );

  it.effect("run a configured add command whatever jj is installed", () =>
    Effect.gen(function* () {
      const commands = yield* makeWorktreeCommands;
      const root = yield* colocatedRepository;

      expect(
        yield* commands.addWorktree(execute, root, {
          ...BUILT_IN,
          worktreeAddCommand: "jjw create x",
        }),
      ).toBeTypeOf("function");
    }).pipe(Effect.provide(withJj({ status: "missing" }))),
  );
});
