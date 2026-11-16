import { useFocusEffect } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useCallback } from "react";

import { focusVoiceAgentThread } from "./voiceAgentSession";

/** While this screen has focus, its thread is the one voice requests go to by default. */
export function useVoiceAgentThreadFocus(environmentId: string | null, threadId: string | null) {
  useFocusEffect(
    useCallback(() => {
      if (environmentId === null || threadId === null) return;
      return focusVoiceAgentThread(EnvironmentId.make(environmentId), ThreadId.make(threadId));
    }, [environmentId, threadId]),
  );
}
