import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

// Real Git under a workflow whose manager refuses every call, naming the call it refused.
const layerGitOnly = GitWorkflowService.layerGitOnly.pipe(
  Layer.provide(VcsDriverRegistry.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-workflow-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeJjCheckout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-checkout-" });
  for (const args of [
    ["init", "-b", "main"],
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
  ]) {
    yield* driver.execute({ operation: "test.setupRepo", cwd, args });
  }
  yield* fileSystem.makeDirectory(`${cwd}/.jj/repo`, { recursive: true });
  return cwd;
});

const refusedCall = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "nothing refused";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(layerGitOnly)),
  );

  it.effect("hands a colocated jj checkout's Git actions to jj, never to Git", () =>
    Effect.gen(function* () {
      const cwd = yield* makeJjCheckout;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const exit = yield* Effect.exit(
        workflow.runStackedAction({ actionId: "a", cwd, action: "push" }),
      );
      assert.include(refusedCall(exit), "runJjStackedAction");
    }).pipe(Effect.scoped, Effect.provide(layerGitOnly)),
  );

  it.effect("switches and creates branches in a colocated jj checkout with jj, never Git", () =>
    Effect.gen(function* () {
      const cwd = yield* makeJjCheckout;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({
        operation: "test.setupRepo",
        cwd,
        args: ["branch", "voice-control"],
      });

      const switched = yield* Effect.exit(workflow.switchRef({ cwd, refName: "voice-control" }));
      const created = yield* Effect.exit(
        workflow.createRef({ cwd, refName: "t3/new", switchRef: true }),
      );
      const head = yield* driver.execute({
        operation: "test.readHead",
        cwd,
        args: ["branch", "--show-current"],
      });
      const branches = yield* driver.execute({
        operation: "test.listBranches",
        cwd,
        args: ["branch", "--list", "t3/new"],
      });

      assert.include(refusedCall(switched), "switchJjRef");
      assert.include(refusedCall(created), "createJjRef");
      assert.strictEqual(head.stdout.trim(), "main");
      assert.strictEqual(branches.stdout.trim(), "");
    }).pipe(Effect.scoped, Effect.provide(layerGitOnly)),
  );
});
