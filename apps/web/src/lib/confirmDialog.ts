export interface PendingConfirmRequest {
  readonly id: number;
  readonly message: string;
  readonly resolve: (confirmed: boolean) => void;
}

let nextRequestId = 1;
let mountedHosts = 0;
let queue: readonly PendingConfirmRequest[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function registerConfirmDialogHost(): () => void {
  mountedHosts += 1;
  return () => {
    mountedHosts = Math.max(0, mountedHosts - 1);
    if (mountedHosts === 0 && queue.length > 0) {
      const pending = queue;
      queue = [];
      notify();
      for (const request of pending) {
        request.resolve(false);
      }
    }
  };
}

export function subscribeConfirmDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveConfirmRequest(): PendingConfirmRequest | null {
  return queue[0] ?? null;
}

export function resolveConfirmRequest(id: number, confirmed: boolean): void {
  const index = queue.findIndex((entry) => entry.id === id);
  if (index === -1) return;
  const [target] = queue.slice(index, index + 1);
  queue = [...queue.slice(0, index), ...queue.slice(index + 1)];
  notify();
  target?.resolve(confirmed);
}

/**
 * Prompts the user through the mounted in-app confirmation dialog so actions
 * remain functional inside sandboxed viewers (such as Cafe Relay) without
 * requiring `allow-modals`. Falls back to `window.confirm` only when no React
 * host is mounted (for example in headless unit tests).
 */
export function requestInAppConfirm(message: string): Promise<boolean> {
  if (mountedHosts === 0) {
    return Promise.resolve(
      typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(message)
        : false,
    );
  }
  return new Promise<boolean>((resolve) => {
    queue = [...queue, { id: nextRequestId++, message, resolve }];
    notify();
  });
}

export function resetConfirmDialogForTests(): void {
  const pending = queue;
  queue = [];
  mountedHosts = 0;
  notify();
  for (const request of pending) {
    request.resolve(false);
  }
}
