import { VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as JjProcess from "./JjProcess.ts";

/** A jj that reports `availability` and refuses to run any command. */
export const layerWithAvailability = (availability: JjProcess.JjAvailability) =>
  Layer.succeed(
    JjProcess.JjProcess,
    JjProcess.JjProcess.of({
      availability: Effect.succeed(availability),
      run: (input) =>
        Effect.fail(
          new VcsUnsupportedOperationError({
            operation: input.operation,
            kind: "jj",
            detail: "jj does not run in tests.",
          }),
        ),
    }),
  );

/** A server without jj: for layers over Git checkouts, where nothing runs it. */
export const layerUnused = layerWithAvailability({ status: "missing" });
