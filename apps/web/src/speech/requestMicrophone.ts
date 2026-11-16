export async function requestMicrophone(
  microphoneId: string,
  signal?: AbortSignal,
  trackConstraints: MediaTrackConstraints = {},
): Promise<MediaStream> {
  // Older desktop builds lack the method; their microphone behaves as before.
  if ((await window.desktopBridge?.requestMicrophoneAccess?.()) === false)
    throw new DOMException("macOS denied microphone access to T3 Code.", "NotAllowedError");
  const anyMicrophone = {
    audio: Object.keys(trackConstraints).length === 0 ? true : trackConstraints,
  };
  const constraints = microphoneId
    ? { audio: { ...trackConstraints, deviceId: { exact: microphoneId } } }
    : anyMicrophone;
  const open = async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
      const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
      if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError"))
        throw error;
      signal?.throwIfAborted();
      stream = await navigator.mediaDevices.getUserMedia(anyMicrophone);
    }
    if (signal?.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      signal.throwIfAborted();
    }
    return stream;
  };
  try {
    return await open();
  } catch (error) {
    const desktop = window.desktopBridge;
    if (
      signal?.aborted ||
      !(error instanceof DOMException) ||
      (error.name !== "NotFoundError" && error.name !== "NotReadableError") ||
      desktop?.getClientPlatform() !== "linux" ||
      !(await desktop.restartAudioService?.().catch(() => false))
    )
      throw error;
    signal?.throwIfAborted();
    return open();
  }
}
