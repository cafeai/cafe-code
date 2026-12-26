import type {
  BehaviorCatalog,
  BehaviorRequest,
  BehaviorResult,
  BehaviorSnapshot,
  EnvironmentId,
} from "@cafecode/contracts";
import { useSyncExternalStore } from "react";
import {
  readEnvironmentConnection,
  subscribeEnvironmentConnections,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useServerConfig } from "../rpc/serverState";
import { getWsConnectionStatus, wsConnectionStatusAtom } from "../rpc/wsConnectionState";
import type { WsRpcClient } from "../rpc/wsRpcClient";

export interface BehaviorView {
  readonly session: symbol;
  readonly live: BehaviorSnapshot | null;
  readonly panels: BehaviorCatalog;
  readonly current: () => boolean;
}

interface Transport {
  readonly read: () => "connected" | "retrying" | "retired";
  readonly subscribe: (listener: () => void) => () => void;
}

// The RPC resubscription callback runs when the next request starts. Close
// the earlier retry window too, without letting another server's outage
// retire the selected server's grant.
function transportFor(environmentId: EnvironmentId, client: WsRpcClient): Transport {
  const kind = readEnvironmentConnection(environmentId)?.kind;
  return {
    read() {
      if (readEnvironmentConnection(environmentId)?.client !== client) return "retired";
      if (kind === "saved") {
        const state = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
        if (state?.authState !== "authenticated" || state.connectionState === "error")
          return "retired";
        if (state.connectionState !== "connected") return "retrying";
      } else if (kind === "primary") {
        const status = getWsConnectionStatus();
        if (status.reconnectPhase === "exhausted") return "retired";
        if (status.phase !== "connected") return "retrying";
      }
      return "connected";
    },
    subscribe(listener) {
      if (kind === "saved") return useSavedEnvironmentRuntimeStore.subscribe(listener);
      if (kind === "primary") return appAtomRegistry.subscribe(wsConnectionStatusAtom, listener);
      return () => {};
    },
  };
}

// One subscription per live connection, even across multiple chat panes.
// Retiring the last listener must also retire callbacks already in flight.
export function createBehaviorStore(
  server: Pick<WsRpcClient["server"], "subscribeBehaviorPlugins">,
  transport?: Transport,
) {
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  let epoch = 0;
  let view: BehaviorView | null = null;
  function publish(next: BehaviorView | null) {
    view = next;
    for (const notify of listeners) notify();
  }
  return {
    read: () => view?.live ?? null,
    readView: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        const current = ++epoch;
        let session = Symbol();
        const status = () => transport?.read() ?? "connected";
        function interrupt(reason: ReturnType<typeof status>) {
          if (current !== epoch || !view || reason === "connected") return;
          if (reason === "retrying" && !view.live) return;
          // Only a proven activation can survive reconnect. Retain its public
          // panel description, never the owner's review or command authority.
          const { generation, entries } = view.panels;
          const retained =
            reason === "retired"
              ? []
              : entries.filter((entry) => entry.enabled && entry.activationId);
          if (!retained.length) {
            session = Symbol();
            publish(null);
            return;
          }
          publish({
            session,
            live: null,
            panels: { generation, entries: retained },
            current: () => false,
          });
        }
        function receive(next: BehaviorSnapshot) {
          if (current !== epoch || status() !== "connected") return;
          if (view?.live && next.catalog.generation < view.panels.generation) return;
          const received: BehaviorView = {
            session,
            // Even if an adapter replays the exact object, an earlier
            // confirmation cannot authorize a different subscription.
            live: { ...next },
            panels: next.catalog,
            current: () => view === received && status() === "connected",
          };
          publish(received);
        }
        const unwatch = transport?.subscribe(() => interrupt(status()));
        const unsubscribe = server.subscribeBehaviorPlugins(receive, {
          onResubscribe: () => interrupt("retrying"),
          retryNonTransportErrors: true,
        });
        stop = () => {
          unwatch?.();
          unsubscribe();
        };
      }
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) {
          ++epoch;
          view = null;
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}

const stores = new WeakMap<WsRpcClient, ReturnType<typeof createBehaviorStore>>();
const empty = { readView: () => null, subscribe: () => () => {} };

function storeFor(environmentId: EnvironmentId, client: WsRpcClient) {
  let store = stores.get(client);
  if (!store) {
    store = createBehaviorStore(client.server, transportFor(environmentId, client));
    stores.set(client, store);
  }
  return store;
}

export function useBehaviorView(environmentId: EnvironmentId | null): BehaviorView | null {
  const config = useServerConfig(environmentId);
  const supported =
    environmentId &&
    config?.behaviorPlugins === 1 &&
    config.environment.environmentId === environmentId;
  const client = useSyncExternalStore(
    supported ? subscribeEnvironmentConnections : empty.subscribe,
    () => (supported ? (readEnvironmentConnection(environmentId)?.client ?? null) : null),
  );
  const store = client && environmentId ? storeFor(environmentId, client) : empty;
  return useSyncExternalStore(store.subscribe, store.readView);
}

export function useBehaviorCatalog(environmentId: EnvironmentId | null): BehaviorSnapshot | null {
  return useBehaviorView(environmentId)?.live ?? null;
}

// Bind a file read or native confirmation to the *observed* session and
// generation. Resolving a fresh client after a modal alone is insufficient.
export async function manageBehaviorPlugins(
  environmentId: EnvironmentId,
  observed: BehaviorSnapshot,
  request: BehaviorRequest,
): Promise<BehaviorResult> {
  const client = readEnvironmentConnection(environmentId)?.client;
  const view = client && stores.get(client)?.readView();
  if (!observed.canManage || !client || view?.live !== observed || !view.current()) {
    return { kind: "error", reason: "changed" };
  }
  try {
    return await client.server.manageBehaviorPlugins(
      observed.runtime === 1 ? { ...request, runtime: 1 } : request,
    );
  } catch {
    return { kind: "error", reason: "unavailable" };
  }
}
