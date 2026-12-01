// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as JjProcess from "./JjProcess.ts";
import { makeJjPush } from "./jjPush.ts";
import * as VcsProcess from "./VcsProcess.ts";

const jjAvailable = NodeChildProcess.spawnSync("jj", ["--version"]).status === 0;

function jj(cwd: string, args: ReadonlyArray<string>) {
  const result = NodeChildProcess.spawnSync("jj", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, JJ_USER: "t", JJ_EMAIL: "t@t" },
  });
  if (result.status !== 0) throw new Error(`jj ${args.join(" ")}: ${result.stderr}`);
}

const layer = JjProcess.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-jj-push-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

/** main ← feature ← (megamerge-like) wip ← @, like a stack worked on below a megamerge. */
const stackedRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jj-push-" });
  jj(cwd, ["git", "init", "--colocate"]);
  yield* fs.writeFileString(`${cwd}/a.txt`, "a\n");
  jj(cwd, ["commit", "-m", "base"]);
  jj(cwd, ["bookmark", "create", "main", "-r", "@-"]);
  yield* fs.writeFileString(`${cwd}/b.txt`, "b\n");
  jj(cwd, ["commit", "-m", "feature"]);
  jj(cwd, ["bookmark", "create", "feature", "-r", "@-"]);
  jj(cwd, ["commit", "-m", "wip"]);
  jj(cwd, ["bookmark", "create", "wip", "-r", "@-"]);
  return cwd;
});

describe.skipIf(!jjAvailable)("JjPush.resolveBookmark", () => {
  it.layer(layer)((it) => {
    it.effect("takes the nearest bookmark below the working copy", () =>
      Effect.gen(function* () {
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;
        expect(yield* push.resolveBookmark(cwd, null)).toBe("wip");
      }).pipe(Effect.scoped),
    );

    it.effect("takes the bookmark at the head of the thread's revset over the nearest one", () =>
      Effect.gen(function* () {
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;
        expect(yield* push.resolveBookmark(cwd, "main..feature")).toBe("feature");
      }).pipe(Effect.scoped),
    );

    it.effect("names the bookmarks when it cannot tell which one to push", () =>
      Effect.gen(function* () {
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;
        jj(cwd, ["bookmark", "create", "also-wip", "-r", "wip"]);

        const error = yield* push.resolveBookmark(cwd, null).pipe(Effect.flip);

        expect(error.detail).toContain("also-wip, wip");
      }).pipe(Effect.scoped),
    );
  });
});

describe.skipIf(!jjAvailable)("JjPush.resolveBase", () => {
  it.layer(layer)((it) => {
    it.effect("takes the bookmark just below a stacked revset", () =>
      Effect.gen(function* () {
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;

        expect(yield* push.resolveBase(cwd, "feature..wip", "origin", "wip")).toEqual({
          bookmark: "feature",
          ref: "refs/heads/feature",
        });
        // A revset of the bookmark alone still has its parent's bookmark below it.
        expect(yield* push.resolveBase(cwd, "main..feature", "origin", "feature")).toEqual({
          bookmark: "main",
          ref: "refs/heads/main",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("reads the remote's copy of a base that is on the remote", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jj-push-remote-" });
        NodeChildProcess.execFileSync("git", ["init", "--bare", "--quiet", remote]);
        jj(cwd, ["git", "remote", "add", "origin", remote]);
        jj(cwd, ["git", "push", "--remote", "origin", "--bookmark", "main"]);
        // The local bookmark moves on; the pull request still merges into what the remote has.
        jj(cwd, ["bookmark", "set", "main", "-r", "feature", "--allow-backwards"]);

        expect(yield* push.resolveBase(cwd, "main@origin..wip", "origin", "wip")).toEqual({
          bookmark: "main",
          ref: "refs/remotes/origin/main",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("leaves the base to Git when no bookmark, or more than one, is below", () =>
      Effect.gen(function* () {
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;
        expect(yield* push.resolveBase(cwd, "::main", "origin", "main")).toBeNull();

        jj(cwd, ["bookmark", "create", "also-feature", "-r", "feature"]);
        expect(yield* push.resolveBase(cwd, "feature..wip", "origin", "wip")).toBeNull();
      }).pipe(Effect.scoped),
    );
  });
});

function jjOut(cwd: string, args: ReadonlyArray<string>) {
  return NodeChildProcess.execFileSync("jj", args, { cwd, encoding: "utf8" }).trim();
}

describe.skipIf(!jjAvailable)("JjPush branch switching", () => {
  it.layer(layer)((it) => {
    it.effect("starts a new change on a bookmark instead of checking it out with Git", () =>
      Effect.gen(function* () {
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;

        expect(yield* push.switchTo(cwd, "feature")).toBe("feature");

        expect(jjOut(cwd, ["log", "--no-graph", "-r", "@-", "-T", "bookmarks"])).toBe("feature");
        // jj keeps Git's HEAD detached; Git never had a branch checked out.
        expect(
          NodeChildProcess.spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd }).status,
        ).not.toBe(0);
      }).pipe(Effect.scoped),
    );

    it.effect("tracks a remote branch as a local bookmark first", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jj-switch-remote-" });
        NodeChildProcess.execFileSync("git", ["init", "--bare", "--quiet", remote]);
        jj(cwd, ["git", "remote", "add", "origin", remote]);
        jj(cwd, ["bookmark", "create", "team/fix", "-r", "main"]);
        jj(cwd, ["git", "push", "--remote", "origin", "--bookmark", "team/fix"]);
        jj(cwd, ["bookmark", "delete", "team/fix"]);
        jj(cwd, ["bookmark", "untrack", "team/fix@origin"]);

        expect(yield* push.switchTo(cwd, "origin/team/fix")).toBe("team/fix");

        expect(jjOut(cwd, ["log", "--no-graph", "-r", "@-", "-T", "local_bookmarks"])).toContain(
          "team/fix",
        );
      }).pipe(Effect.scoped),
    );

    it.effect("creates a bookmark on the working-copy change", () =>
      Effect.gen(function* () {
        const push = yield* makeJjPush;
        const cwd = yield* stackedRepository;

        expect(yield* push.createBookmark(cwd, "t3/new")).toBe("t3/new");

        expect(jjOut(cwd, ["log", "--no-graph", "-r", "@", "-T", "bookmarks"])).toBe("t3/new");
      }).pipe(Effect.scoped),
    );
  });
});
