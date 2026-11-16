import * as Layer from "effect/Layer";

import * as CloudSpeech from "./CloudSpeech.ts";

/** Cloud speech that only hands out a provider key. */
export const layerWithKey = (readKey: CloudSpeech.CloudSpeech["Service"]["readKey"]) =>
  Layer.mock(CloudSpeech.CloudSpeech)({ readKey });
