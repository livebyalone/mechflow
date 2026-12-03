import type { ModelWatchEvent } from "../types.js";

/** One model subscription; a successful (re)connect requires a disk refresh. */
export function subscribeModelWatch(
  onOpen: () => void,
  onEvent: (event: ModelWatchEvent) => void,
): () => void {
  let disposeSocket: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 250;
  let disposed = false;

  const connect = (): void => {
    retry = undefined;
    if (disposed) return;
    const socket = new WebSocket("/ws");
    const opened = (): void => { delay = 250; onOpen(); };
    const message = (event: MessageEvent): void => {
      let value: Partial<ModelWatchEvent> | null;
      try { value = JSON.parse(event.data) as typeof value; }
      catch { return; }
      if (!value || typeof value.path !== "string" || !value.path) return;
      if (value.type === "model-removed") onEvent({ type: value.type, path: value.path });
      if (value.type === "model-changed" && typeof value.hash === "string") {
        onEvent({ type: value.type, path: value.path, hash: value.hash });
      }
    };
    const detach = (): void => {
      socket.removeEventListener("open", opened);
      socket.removeEventListener("message", message);
      socket.removeEventListener("close", closed);
    };
    const closed = (): void => {
      detach();
      disposeSocket = undefined;
      if (disposed) return;
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 4_000);
    };
    socket.addEventListener("open", opened);
    socket.addEventListener("message", message);
    socket.addEventListener("close", closed);
    disposeSocket = () => { detach(); socket.close(); };
  };

  connect();
  return () => {
    disposed = true;
    clearTimeout(retry);
    disposeSocket?.();
  };
}
