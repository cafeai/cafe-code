import type {
  EnvironmentId,
  OrchestrationShellSnapshot,
  OrchestrationShellStreamEvent,
  ServerConfig,
  ServerConfigClientSettingsUpdatedPayload,
  ServerConfigKeybindingsUpdatedPayload,
  ServerConfigProviderStatusesPayload,
  ServerConfigSettingsUpdatedPayload,
  ServerConfigWorkspaceStateUpdatedPayload,
  ServerLifecycleWelcomePayload,
} from "@cafecode/contracts";
import type { KnownEnvironment } from "@cafecode/client-runtime";

import type { WsRpcClient } from "~/rpc/wsRpcClient";

export interface EnvironmentConnection {
  readonly kind: "primary" | "saved";
  readonly environmentId: EnvironmentId;
  readonly knownEnvironment: KnownEnvironment;
  readonly client: WsRpcClient;
  readonly ensureBootstrapped: () => Promise<void>;
  readonly reconnect: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface OrchestrationHandlers {
  readonly applyShellEvent: (
    event: OrchestrationShellStreamEvent,
    environmentId: EnvironmentId,
  ) => void;
  readonly syncShellSnapshot: (
    snapshot: OrchestrationShellSnapshot,
    environmentId: EnvironmentId,
  ) => void;
}

interface EnvironmentConnectionInput extends OrchestrationHandlers {
  readonly kind: "primary" | "saved";
  readonly knownEnvironment: KnownEnvironment;
  readonly client: WsRpcClient;
  readonly refreshMetadata?: () => Promise<void>;
  readonly onResubscribe?: () => void;
  readonly onConfigSnapshot?: (config: ServerConfig) => void;
  readonly onProviderStatuses?: (payload: ServerConfigProviderStatusesPayload) => void;
  readonly onSettingsUpdated?: (payload: ServerConfigSettingsUpdatedPayload) => void;
  readonly onClientSettingsUpdated?: (payload: ServerConfigClientSettingsUpdatedPayload) => void;
  readonly onKeybindingsUpdated?: (payload: ServerConfigKeybindingsUpdatedPayload) => void;
  readonly onWorkspaceStateUpdated?: (payload: ServerConfigWorkspaceStateUpdatedPayload) => void;
  readonly onWelcome?: (payload: ServerLifecycleWelcomePayload) => void;
}

const NOOP: () => void = () => undefined;
const WS_TRANSPORT_TERMINAL_LISTENER_ERROR = Symbol.for(
  "cafecode.wsTransport.terminalListenerError",
);

class EnvironmentIdentityChangedError extends Error {
  readonly [WS_TRANSPORT_TERMINAL_LISTENER_ERROR] = true;

  constructor(environmentId: EnvironmentId, nextEnvironmentId: EnvironmentId, source: string) {
    super(
      `Environment connection ${environmentId} changed identity to ${nextEnvironmentId} via ${source}.`,
    );
    this.name = "EnvironmentIdentityChangedError";
  }
}

function createBootstrapGate() {
  const pending = new Set<{
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }>();
  let hasTerminalError = false;

  const createPendingPromise = () => {
    let entry!: {
      readonly resolve: () => void;
      readonly reject: (error: unknown) => void;
    };
    const nextPromise = new Promise<void>((resolve, reject) => {
      entry = { resolve, reject };
    });
    pending.add(entry);
    // Prevent unhandledRejection when a gate rejects before any caller awaits
    // wait(); the returned promise itself remains rejected for all waiters.
    void nextPromise.catch(() => undefined);
    return nextPromise;
  };

  let promise = createPendingPromise();

  return {
    wait: () => promise,
    resolve: () => {
      if (hasTerminalError) {
        return;
      }
      for (const entry of pending) {
        entry.resolve();
      }
      pending.clear();
    },
    reject: (error: unknown) => {
      if (hasTerminalError) {
        return;
      }
      if (pending.size === 0) {
        promise = Promise.reject(error);
        void promise.catch(() => undefined);
        return;
      }
      for (const entry of pending) {
        entry.reject(error);
      }
      pending.clear();
    },
    rejectPending: (error: unknown) => {
      if (hasTerminalError || pending.size === 0) {
        return;
      }
      for (const entry of pending) {
        entry.reject(error);
      }
      pending.clear();
    },
    failPermanently: (error: unknown) => {
      if (hasTerminalError) {
        return;
      }
      hasTerminalError = true;
      for (const entry of pending) {
        entry.reject(error);
      }
      pending.clear();
      promise = Promise.reject(error);
      void promise.catch(() => undefined);
    },
    reset: () => {
      if (hasTerminalError) {
        return;
      }
      promise = createPendingPromise();
    },
  };
}

export function createEnvironmentConnection(
  input: EnvironmentConnectionInput,
): EnvironmentConnection {
  const environmentId = input.knownEnvironment.environmentId;

  if (!environmentId) {
    throw new Error(
      `Known environment ${input.knownEnvironment.label} is missing its environmentId.`,
    );
  }

  let disposed = false;
  let observedConfigSnapshot = false;
  let retirementError: Error | null = null;
  let disposePromise: Promise<void> | null = null;
  let unsubLifecycle: () => void = NOOP;
  let unsubConfig: () => void = NOOP;
  let unsubShell: () => void = NOOP;
  const bootstrapGate = createBootstrapGate();
  const shouldObserveLifecycle = input.kind === "saved" || input.onWelcome !== undefined;
  const shouldObserveConfig = input.kind === "saved" || input.onConfigSnapshot !== undefined;

  const createDisposedError = () =>
    new Error(`Environment connection ${environmentId} is disposed.`);

  const disposeClient = (): Promise<void> => {
    if (!disposePromise) {
      try {
        disposePromise = Promise.resolve(input.client.dispose());
      } catch (error) {
        disposePromise = Promise.reject(error);
      }
    }
    return disposePromise;
  };

  const cleanup = () => {
    disposed = true;
    observedConfigSnapshot = false;
    const stopShell = unsubShell;
    const stopLifecycle = unsubLifecycle;
    const stopConfig = unsubConfig;
    unsubShell = NOOP;
    unsubLifecycle = NOOP;
    unsubConfig = NOOP;
    stopShell();
    stopLifecycle();
    stopConfig();
  };

  const observeEnvironmentIdentity = (nextEnvironmentId: EnvironmentId, source: string) => {
    if (environmentId !== nextEnvironmentId) {
      const error = new EnvironmentIdentityChangedError(environmentId, nextEnvironmentId, source);
      if (!disposed) {
        retirementError = error;
        cleanup();
        bootstrapGate.failPermanently(error);
        void disposeClient().catch(() => undefined);
      }
      throw error;
    }
  };

  if (shouldObserveLifecycle && !disposed) {
    unsubLifecycle = input.client.server.subscribeLifecycle(
      (event: Parameters<Parameters<WsRpcClient["server"]["subscribeLifecycle"]>[0]>[0]) => {
        if (disposed || event.type !== "welcome") {
          return;
        }
        observeEnvironmentIdentity(
          event.payload.environment.environmentId,
          "server lifecycle welcome",
        );
        input.onWelcome?.(event.payload);
      },
    );
    if (disposed) {
      unsubLifecycle();
      unsubLifecycle = NOOP;
    }
  }

  if (shouldObserveConfig && !disposed) {
    unsubConfig = input.client.server.subscribeConfig(
      (event: Parameters<Parameters<WsRpcClient["server"]["subscribeConfig"]>[0]>[0]) => {
        if (disposed) return;
        if (event.type === "providerStatuses" && input.kind === "saved" && observedConfigSnapshot) {
          input.onProviderStatuses?.(event.payload);
          return;
        }
        if (event.type === "settingsUpdated" && input.kind === "saved" && observedConfigSnapshot) {
          // The owner patches its current selected-server config, not an old
          // connection-local snapshot which could overwrite newer settings.
          input.onSettingsUpdated?.(event.payload);
          return;
        }
        if (
          event.type === "clientSettingsUpdated" &&
          input.kind === "saved" &&
          observedConfigSnapshot
        ) {
          input.onClientSettingsUpdated?.(event.payload);
          return;
        }
        if (
          event.type === "keybindingsUpdated" &&
          input.kind === "saved" &&
          observedConfigSnapshot
        ) {
          input.onKeybindingsUpdated?.(event.payload);
          return;
        }
        if (
          event.type === "workspaceStateUpdated" &&
          input.kind === "saved" &&
          observedConfigSnapshot
        ) {
          input.onWorkspaceStateUpdated?.(event.payload);
          return;
        }
        if (event.type !== "snapshot") {
          return;
        }
        observeEnvironmentIdentity(
          event.config.environment.environmentId,
          "server config snapshot",
        );
        observedConfigSnapshot = true;
        input.onConfigSnapshot?.(event.config);
      },
      {
        onResubscribe: () => {
          if (disposed) {
            return;
          }
          observedConfigSnapshot = false;
        },
      },
    );
    if (disposed) {
      unsubConfig();
      unsubConfig = NOOP;
    }
  }

  if (!disposed) {
    unsubShell = input.client.orchestration.subscribeShell(
      (item: Parameters<Parameters<WsRpcClient["orchestration"]["subscribeShell"]>[0]>[0]) => {
        if (disposed) {
          return;
        }
        if (item.kind === "snapshot") {
          input.syncShellSnapshot(item.snapshot, environmentId);
          bootstrapGate.resolve();
          return;
        }
        input.applyShellEvent(item, environmentId);
      },
      {
        onResubscribe: () => {
          if (disposed) {
            return;
          }
          bootstrapGate.reset();
          input.onResubscribe?.();
        },
        // The shell stream is renderer-critical state. If it dies while the
        // provider keeps running, the UI can show a stale active turn even though
        // the backend projection has already advanced. Keep retrying and require
        // a fresh snapshot before considering reconnect complete.
        retryNonTransportErrors: true,
      },
    );
    if (disposed) {
      unsubShell();
      unsubShell = NOOP;
    }
  }

  return {
    kind: input.kind,
    environmentId,
    knownEnvironment: input.knownEnvironment,
    client: input.client,
    ensureBootstrapped: () => bootstrapGate.wait(),
    reconnect: async () => {
      if (retirementError) {
        throw retirementError;
      }
      if (disposed) {
        throw createDisposedError();
      }
      observedConfigSnapshot = false;
      bootstrapGate.reset();
      try {
        await input.client.reconnect();
        if (retirementError) {
          throw retirementError;
        }
        if (disposed) {
          throw createDisposedError();
        }
        await input.refreshMetadata?.();
        if (retirementError) {
          throw retirementError;
        }
        if (disposed) {
          throw createDisposedError();
        }
        await bootstrapGate.wait();
        if (retirementError) {
          throw retirementError;
        }
        if (disposed) {
          throw createDisposedError();
        }
      } catch (error) {
        const failure = retirementError ?? error;
        if (!retirementError) {
          bootstrapGate.reject(failure);
        }
        throw failure;
      }
    },
    dispose: async () => {
      cleanup();
      if (!retirementError) {
        bootstrapGate.rejectPending(createDisposedError());
      }
      await disposeClient();
    },
  };
}
