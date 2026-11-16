import * as Layer from "effect/Layer";

import * as VoiceAgent from "./VoiceAgent.ts";

/** A voice agent that never runs: for layers that need the service but never call it. */
export const layerUnused = Layer.mock(VoiceAgent.VoiceAgent)({});
