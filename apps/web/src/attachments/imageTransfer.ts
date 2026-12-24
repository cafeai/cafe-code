/** Admit a fixed number of saved-media transfers at a time. Waiting and active
 * requests are cancelled on unmount; bytes never enter persisted renderer state. */
function createTransferLane(limit: number) {
  let active = 0;
  const waiting = new Set<() => void>();
  function pump() {
    for (let slots = limit - active; slots > 0 && waiting.size; slots--)
      waiting.values().next().value?.();
  }
  return (signal: AbortSignal): Promise<() => void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("cancelled"));
        return;
      }
      const abort = () => {
        waiting.delete(ready);
        reject(new Error("cancelled"));
      };
      const ready = () => {
        waiting.delete(ready);
        signal.removeEventListener("abort", abort);
        active++;
        resolve(() => {
          active--;
          pump();
        });
      };
      waiting.add(ready);
      signal.addEventListener("abort", abort, { once: true });
      pump();
    });
}

export const admitImageTransfer = createTransferLane(2);
/** Separate from images, so one long video never holds up screenshots. */
export const admitVideoTransfer = createTransferLane(2);
// Drawer downloads may be large. They must not compete with inline media.
export const admitChatFileTransfer = createTransferLane(2);
