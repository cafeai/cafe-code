import type {
  AuthSessionId,
  ClientPresenceKind,
  ClientReportPresenceInput,
  ThreadId,
} from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Connections whose heartbeat is older than this window are not treated as actively focused. */
export const CLIENT_PRESENCE_STALE_MS = 90_000;
const DESKTOP_ACTIVE_PERSIST_THROTTLE_MS = 15_000;

export interface ConnectionPresence {
  readonly connectionId: string;
  readonly sessionId: AuthSessionId;
  readonly clientKind: ClientPresenceKind;
  readonly focused: boolean;
  readonly userActive: boolean;
  readonly visibleThreadIds: ReadonlySet<ThreadId>;
  readonly updatedAtMs: number;
}

export interface DesktopResumedEvent {
  readonly resumedAtMs: number;
}

export interface DesktopBecameInactiveEvent {
  readonly becameInactiveAtMs: number;
  readonly lastDesktopActiveAtMs: number;
}

export type DesktopTransitionEvent =
  | {
      readonly type: "resumed";
      readonly resumedAtMs: number;
    }
  | {
      readonly type: "inactive";
      readonly becameInactiveAtMs: number;
      readonly lastDesktopActiveAtMs: number;
    };

export interface DesktopActivitySnapshot {
  readonly isAnyDesktopActive: boolean;
  /**
   * Recorded last Desktop active timestamp (not bumped to `nowMs` while active)
   * so catch-up scheduling computes the exact earliest inactivity deadline if
   * Desktop stops sending heartbeats.
   */
  readonly lastDesktopActiveAtMs: number;
  readonly inactiveMs: number;
  /**
   * Epoch ms at which the freshest active Desktop connection becomes stale if no
   * further presence heartbeat arrives (`max(updatedAtMs) + CLIENT_PRESENCE_STALE_MS`),
   * or `null` when no Desktop connection is currently active.
   */
  readonly activeUntilMs: number | null;
}

export interface ClientPresenceRegistryShape {
  readonly reportPresence: (input: {
    readonly connectionId: string;
    readonly sessionId: AuthSessionId;
    readonly presence: ClientReportPresenceInput;
  }) => Effect.Effect<void>;
  readonly disconnect: (connectionId: string) => Effect.Effect<void>;
  readonly isThreadActivelyViewed: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly isThreadActivelyViewedByConnection: (
    connectionId: string,
    threadId: ThreadId,
  ) => Effect.Effect<boolean>;
  readonly isAnyDesktopActive: Effect.Effect<boolean>;
  readonly getLastDesktopActiveAtMs: Effect.Effect<number>;
  readonly getDesktopInactiveMs: Effect.Effect<number>;
  readonly getDesktopActivitySnapshot: Effect.Effect<DesktopActivitySnapshot>;
  readonly getConnectionKind: (connectionId: string) => Effect.Effect<ClientPresenceKind | null>;
  readonly streamDesktopResumed: Stream.Stream<DesktopResumedEvent>;
  readonly streamDesktopBecameInactive: Stream.Stream<DesktopBecameInactiveEvent>;
  readonly streamDesktopTransitions: Stream.Stream<DesktopTransitionEvent>;
}

export class ClientPresenceRegistry extends Context.Service<
  ClientPresenceRegistry,
  ClientPresenceRegistryShape
>()("cafecode/notifications/ClientPresenceRegistry") {}

interface PresenceStoreState {
  readonly connections: ReadonlyMap<string, ConnectionPresence>;
  readonly lastDesktopActiveAtMs: number;
  readonly lastPersistedDesktopActiveAtMs: number;
  readonly lastObservedDesktopActive: boolean;
}

function isConnectionFreshAndActive(entry: ConnectionPresence, nowMs: number): boolean {
  return entry.focused && entry.userActive && nowMs - entry.updatedAtMs <= CLIENT_PRESENCE_STALE_MS;
}

function getActiveDesktopExpiryMs(
  connections: ReadonlyMap<string, ConnectionPresence>,
  nowMs: number,
): number | null {
  let maxUpdatedAtMs: number | null = null;
  for (const entry of connections.values()) {
    if (entry.clientKind === "desktop" && isConnectionFreshAndActive(entry, nowMs)) {
      if (maxUpdatedAtMs === null || entry.updatedAtMs > maxUpdatedAtMs) {
        maxUpdatedAtMs = entry.updatedAtMs;
      }
    }
  }
  return maxUpdatedAtMs === null ? null : maxUpdatedAtMs + CLIENT_PRESENCE_STALE_MS;
}

function hasAnyActiveDesktop(
  connections: ReadonlyMap<string, ConnectionPresence>,
  nowMs: number,
): boolean {
  return getActiveDesktopExpiryMs(connections, nowMs) !== null;
}

export const makeClientPresenceRegistry = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const desktopTransitionPubSub = yield* PubSub.unbounded<DesktopTransitionEvent>();
  const mutationLock = yield* Semaphore.make(1);

  const persistedRows = yield* sql<{ readonly lastDesktopActiveAtMs: number }>`
    SELECT last_desktop_active_at_ms AS "lastDesktopActiveAtMs"
    FROM notification_presence_meta
    WHERE singleton = 1
    LIMIT 1
  `.pipe(Effect.catch(() => Effect.succeed([] as const)));

  const initialLastDesktopActiveAtMs = Math.max(
    0,
    Math.trunc(persistedRows[0]?.lastDesktopActiveAtMs ?? 0),
  );

  const stateRef = yield* Ref.make<PresenceStoreState>({
    connections: new Map(),
    lastDesktopActiveAtMs: initialLastDesktopActiveAtMs,
    lastPersistedDesktopActiveAtMs: initialLastDesktopActiveAtMs,
    lastObservedDesktopActive: false,
  });

  const persistLastDesktopActive = (timestampMs: number) =>
    sql`
      INSERT INTO notification_presence_meta (singleton, last_desktop_active_at_ms)
      VALUES (1, ${Math.max(0, Math.trunc(timestampMs))})
      ON CONFLICT (singleton) DO UPDATE SET
        last_desktop_active_at_ms = MAX(
          notification_presence_meta.last_desktop_active_at_ms,
          excluded.last_desktop_active_at_ms
        )
    `.pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const reportPresence: ClientPresenceRegistryShape["reportPresence"] = ({
    connectionId,
    sessionId,
    presence,
  }) =>
    mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const outcome = yield* Ref.modify(stateRef, (state) => {
          const wasDesktopActive = hasAnyActiveDesktop(state.connections, nowMs);
          const nextConnections = new Map(state.connections);
          nextConnections.set(connectionId, {
            connectionId,
            sessionId,
            clientKind: presence.clientKind,
            focused: presence.focused,
            userActive: presence.userActive,
            visibleThreadIds: new Set(presence.visibleThreadIds),
            updatedAtMs: nowMs,
          });
          const isDesktopNowActive = hasAnyActiveDesktop(nextConnections, nowMs);
          const desktopBecameActive = !wasDesktopActive && isDesktopNowActive;
          const desktopBecameInactive =
            !isDesktopNowActive && (wasDesktopActive || state.lastObservedDesktopActive);
          // When the last active desktop explicitly reports unfocused/idle, anchor
          // the inactivity clock to that instant just like disconnect does. If it
          // had already gone stale before this report, preserve the earlier active
          // timestamp rather than extending it into the stale window.
          const nextLastDesktopActive =
            isDesktopNowActive || wasDesktopActive
              ? Math.max(state.lastDesktopActiveAtMs, nowMs)
              : state.lastDesktopActiveAtMs;
          const shouldPersist =
            (isDesktopNowActive &&
              (desktopBecameActive ||
                nextLastDesktopActive - state.lastPersistedDesktopActiveAtMs >=
                  DESKTOP_ACTIVE_PERSIST_THROTTLE_MS)) ||
            (desktopBecameInactive &&
              nextLastDesktopActive !== state.lastPersistedDesktopActiveAtMs);
          const nextState: PresenceStoreState = {
            connections: nextConnections,
            lastDesktopActiveAtMs: nextLastDesktopActive,
            lastPersistedDesktopActiveAtMs: shouldPersist
              ? nextLastDesktopActive
              : state.lastPersistedDesktopActiveAtMs,
            lastObservedDesktopActive: isDesktopNowActive,
          };
          return [
            {
              desktopBecameActive,
              desktopBecameInactive,
              lastDesktopActiveAtMs: nextLastDesktopActive,
              persistTimestampMs: shouldPersist ? nextLastDesktopActive : null,
            },
            nextState,
          ] as const;
        });

        if (outcome.persistTimestampMs !== null) {
          yield* persistLastDesktopActive(outcome.persistTimestampMs);
        }
        if (outcome.desktopBecameActive) {
          yield* PubSub.publish(desktopTransitionPubSub, {
            type: "resumed",
            resumedAtMs: nowMs,
          });
        }
        if (outcome.desktopBecameInactive) {
          yield* PubSub.publish(desktopTransitionPubSub, {
            type: "inactive",
            becameInactiveAtMs: nowMs,
            lastDesktopActiveAtMs: outcome.lastDesktopActiveAtMs,
          });
        }
      }),
    );

  const disconnect: ClientPresenceRegistryShape["disconnect"] = (connectionId) =>
    mutationLock.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const outcome = yield* Ref.modify(stateRef, (state) => {
          const removed = state.connections.get(connectionId);
          if (!removed) {
            return [
              {
                desktopBecameInactive: false,
                lastDesktopActiveAtMs: state.lastDesktopActiveAtMs,
                persistTimestampMs: null,
              },
              state,
            ] as const;
          }
          const wasDesktopActive = hasAnyActiveDesktop(state.connections, nowMs);
          const nextConnections = new Map(state.connections);
          nextConnections.delete(connectionId);
          const isDesktopNowActive = hasAnyActiveDesktop(nextConnections, nowMs);
          const desktopBecameInactive =
            !isDesktopNowActive && (wasDesktopActive || state.lastObservedDesktopActive);
          // When the last active desktop disconnects, anchor the inactivity clock
          // to the disconnect instant so the 15-minute grace window starts cleanly.
          const nextLastDesktopActive =
            wasDesktopActive && !isDesktopNowActive
              ? Math.max(state.lastDesktopActiveAtMs, nowMs)
              : state.lastDesktopActiveAtMs;
          const shouldPersist =
            nextLastDesktopActive !== state.lastPersistedDesktopActiveAtMs &&
            (wasDesktopActive || desktopBecameInactive);
          return [
            {
              desktopBecameInactive,
              lastDesktopActiveAtMs: nextLastDesktopActive,
              persistTimestampMs: shouldPersist ? nextLastDesktopActive : null,
            },
            {
              connections: nextConnections,
              lastDesktopActiveAtMs: nextLastDesktopActive,
              lastPersistedDesktopActiveAtMs: shouldPersist
                ? nextLastDesktopActive
                : state.lastPersistedDesktopActiveAtMs,
              lastObservedDesktopActive: isDesktopNowActive,
            },
          ] as const;
        });

        if (outcome.persistTimestampMs !== null) {
          yield* persistLastDesktopActive(outcome.persistTimestampMs);
        }
        if (outcome.desktopBecameInactive) {
          yield* PubSub.publish(desktopTransitionPubSub, {
            type: "inactive",
            becameInactiveAtMs: nowMs,
            lastDesktopActiveAtMs: outcome.lastDesktopActiveAtMs,
          });
        }
      }),
    );

  const isThreadActivelyViewed: ClientPresenceRegistryShape["isThreadActivelyViewed"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const state = yield* Ref.get(stateRef);
      for (const entry of state.connections.values()) {
        if (isConnectionFreshAndActive(entry, nowMs) && entry.visibleThreadIds.has(threadId)) {
          return true;
        }
      }
      return false;
    });

  const isThreadActivelyViewedByConnection: ClientPresenceRegistryShape["isThreadActivelyViewedByConnection"] =
    (connectionId, threadId) =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const state = yield* Ref.get(stateRef);
        const entry = state.connections.get(connectionId);
        return (
          entry !== undefined &&
          isConnectionFreshAndActive(entry, nowMs) &&
          entry.visibleThreadIds.has(threadId)
        );
      });

  const isAnyDesktopActive: ClientPresenceRegistryShape["isAnyDesktopActive"] = Effect.gen(
    function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const state = yield* Ref.get(stateRef);
      return hasAnyActiveDesktop(state.connections, nowMs);
    },
  );

  const getLastDesktopActiveAtMs: ClientPresenceRegistryShape["getLastDesktopActiveAtMs"] =
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const state = yield* Ref.get(stateRef);
      return hasAnyActiveDesktop(state.connections, nowMs)
        ? Math.max(state.lastDesktopActiveAtMs, nowMs)
        : state.lastDesktopActiveAtMs;
    });

  const getDesktopInactiveMs: ClientPresenceRegistryShape["getDesktopInactiveMs"] = Effect.gen(
    function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const state = yield* Ref.get(stateRef);
      if (hasAnyActiveDesktop(state.connections, nowMs)) {
        return 0;
      }
      if (state.lastDesktopActiveAtMs <= 0) {
        return Number.POSITIVE_INFINITY;
      }
      return Math.max(0, nowMs - state.lastDesktopActiveAtMs);
    },
  );

  const getDesktopActivitySnapshot: ClientPresenceRegistryShape["getDesktopActivitySnapshot"] =
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const state = yield* Ref.get(stateRef);
      const activeUntilMs = getActiveDesktopExpiryMs(state.connections, nowMs);
      if (activeUntilMs !== null) {
        return {
          isAnyDesktopActive: true,
          lastDesktopActiveAtMs: state.lastDesktopActiveAtMs,
          inactiveMs: 0,
          activeUntilMs,
        };
      }
      return {
        isAnyDesktopActive: false,
        lastDesktopActiveAtMs: state.lastDesktopActiveAtMs,
        inactiveMs:
          state.lastDesktopActiveAtMs <= 0
            ? Number.POSITIVE_INFINITY
            : Math.max(0, nowMs - state.lastDesktopActiveAtMs),
        activeUntilMs: null,
      };
    });

  const getConnectionKind: ClientPresenceRegistryShape["getConnectionKind"] = (connectionId) =>
    Ref.get(stateRef).pipe(
      Effect.map((state) => state.connections.get(connectionId)?.clientKind ?? null),
    );

  const streamDesktopTransitions = Stream.fromPubSub(desktopTransitionPubSub);

  return ClientPresenceRegistry.of({
    reportPresence,
    disconnect,
    isThreadActivelyViewed,
    isThreadActivelyViewedByConnection,
    isAnyDesktopActive,
    getLastDesktopActiveAtMs,
    getDesktopInactiveMs,
    getDesktopActivitySnapshot,
    getConnectionKind,
    streamDesktopResumed: streamDesktopTransitions.pipe(
      Stream.filter(
        (event): event is Extract<DesktopTransitionEvent, { readonly type: "resumed" }> =>
          event.type === "resumed",
      ),
      Stream.map((event) => ({ resumedAtMs: event.resumedAtMs })),
    ),
    streamDesktopBecameInactive: streamDesktopTransitions.pipe(
      Stream.filter(
        (event): event is Extract<DesktopTransitionEvent, { readonly type: "inactive" }> =>
          event.type === "inactive",
      ),
      Stream.map((event) => ({
        becameInactiveAtMs: event.becameInactiveAtMs,
        lastDesktopActiveAtMs: event.lastDesktopActiveAtMs,
      })),
    ),
    streamDesktopTransitions,
  });
});

export const ClientPresenceRegistryLive = Layer.effect(
  ClientPresenceRegistry,
  makeClientPresenceRegistry,
);
