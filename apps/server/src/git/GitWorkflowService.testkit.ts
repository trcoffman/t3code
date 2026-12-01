import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";

/** The workflow over a Git checkout at any `cwd`, making only the given manager and driver calls. */
export const layerOverCheckout = (options: {
  readonly gitManager: Partial<GitManager.GitManager["Service"]>;
  readonly gitDriver?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}) =>
  GitWorkflowService.layer.pipe(
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        resolve: ({ cwd }) =>
          Effect.succeed({
            kind: "git",
            repository: { rootPath: cwd },
          } as VcsDriverRegistry.VcsDriverHandle),
      }),
    ),
    Layer.provide(Layer.mock(GitManager.GitManager)(options.gitManager)),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)(options.gitDriver ?? {})),
  );
