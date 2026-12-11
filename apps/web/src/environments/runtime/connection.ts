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

function createBootstrapGate() {
  let resolve: (() => void) | null = null;
  let reject: ((error: unknown) => void) | null = null;
  let promise = new Promise<void>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return {
    wait: () => promise,
    resolve: () => {
      resolve?.();
      resolve = null;
      reject = null;
    },
    reject: (error: unknown) => {
      reject?.(error);
      resolve = null;
      reject = null;
    },
    reset: () => {
      promise = new Promise<void>((nextResolve, nextReject) => {
        resolve = nextResolve;
        reject = nextReject;
      });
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
  const bootstrapGate = createBootstrapGate();
  const shouldObserveLifecycle = input.kind === "saved" || input.onWelcome !== undefined;
  const shouldObserveConfig = input.kind === "saved" || input.onConfigSnapshot !== undefined;

  const observeEnvironmentIdentity = (nextEnvironmentId: EnvironmentId, source: string) => {
    if (environmentId !== nextEnvironmentId) {
      throw new Error(
        `Environment connection ${environmentId} changed identity to ${nextEnvironmentId} via ${source}.`,
      );
    }
  };

  const unsubLifecycle = shouldObserveLifecycle
    ? input.client.server.subscribeLifecycle(
        (event: Parameters<Parameters<WsRpcClient["server"]["subscribeLifecycle"]>[0]>[0]) => {
          if (event.type !== "welcome") {
            return;
          }
          observeEnvironmentIdentity(
            event.payload.environment.environmentId,
            "server lifecycle welcome",
          );
          input.onWelcome?.(event.payload);
        },
      )
    : () => undefined;

  const unsubConfig = shouldObserveConfig
    ? input.client.server.subscribeConfig(
        (event: Parameters<Parameters<WsRpcClient["server"]["subscribeConfig"]>[0]>[0]) => {
          if (disposed) return;
          if (
            event.type === "providerStatuses" &&
            input.kind === "saved" &&
            observedConfigSnapshot
          ) {
            input.onProviderStatuses?.(event.payload);
            return;
          }
          if (
            event.type === "settingsUpdated" &&
            input.kind === "saved" &&
            observedConfigSnapshot
          ) {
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
      )
    : () => undefined;

  const unsubShell = input.client.orchestration.subscribeShell(
    (item: Parameters<Parameters<WsRpcClient["orchestration"]["subscribeShell"]>[0]>[0]) => {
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

  const cleanup = () => {
    disposed = true;
    unsubShell();
    unsubLifecycle();
    unsubConfig();
  };

  return {
    kind: input.kind,
    environmentId,
    knownEnvironment: input.knownEnvironment,
    client: input.client,
    ensureBootstrapped: () => bootstrapGate.wait(),
    reconnect: async () => {
      bootstrapGate.reset();
      try {
        await input.client.reconnect();
        await input.refreshMetadata?.();
        await bootstrapGate.wait();
      } catch (error) {
        bootstrapGate.reject(error);
        throw error;
      }
    },
    dispose: async () => {
      cleanup();
      await input.client.dispose();
    },
  };
}
