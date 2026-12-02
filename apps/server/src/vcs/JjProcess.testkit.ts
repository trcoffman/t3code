import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as JjProcess from "./JjProcess.ts";

/** A jj that never runs: for layers that need the service but never call it. */
export const layerUnused = Layer.mock(JjProcess.JjProcess)({});

export const layerWithAvailability = (availability: JjProcess.JjAvailability) =>
  Layer.mock(JjProcess.JjProcess)({ availability: Effect.succeed(availability) });
