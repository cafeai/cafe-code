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
  readonly getConnectionKind: (connectionId: string) => Effect.Effect<ClientPresenceKind | null>;
  readonly streamDesktopResumed: Stream.Stream<DesktopResumedEvent>;
}

export class ClientPresenceRegistry extends Context.Service<
  ClientPresenceRegistry,
  ClientPresenceRegistryShape
>()("cafecode/notifications/ClientPresenceRegistry") {}

interface PresenceStoreState {
  readonly connections: ReadonlyMap<string, ConnectionPresence>;
  readonly lastDesktopActiveAtMs: number;
  readonly lastPersistedDesktopActiveAtMs: number;
}

function isConnectionFreshAndActive(entry: ConnectionPresence, nowMs: number): boolean {
  return entry.focused && entry.userActive && nowMs - entry.updatedAtMs <= CLIENT_PRESENCE_STALE_MS;
}

function hasAnyActiveDesktop(
  connections: ReadonlyMap<string, ConnectionPresence>,
  nowMs: number,
): boolean {
  for (const entry of connections.values()) {
    if (entry.clientKind === "desktop" && isConnectionFreshAndActive(entry, nowMs)) {
      return true;
    }
  }
  return false;
}

export const makeClientPresenceRegistry = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const desktopResumedPubSub = yield* PubSub.unbounded<DesktopResumedEvent>();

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
        const nextLastDesktopActive = isDesktopNowActive
          ? Math.max(state.lastDesktopActiveAtMs, nowMs)
          : state.lastDesktopActiveAtMs;
        const shouldPersist =
          isDesktopNowActive &&
          (desktopBecameActive ||
            nextLastDesktopActive - state.lastPersistedDesktopActiveAtMs >=
              DESKTOP_ACTIVE_PERSIST_THROTTLE_MS);
        const nextState: PresenceStoreState = {
          connections: nextConnections,
          lastDesktopActiveAtMs: nextLastDesktopActive,
          lastPersistedDesktopActiveAtMs: shouldPersist
            ? nextLastDesktopActive
            : state.lastPersistedDesktopActiveAtMs,
        };
        return [
          {
            desktopBecameActive,
            persistTimestampMs: shouldPersist ? nextLastDesktopActive : null,
          },
          nextState,
        ] as const;
      });

      if (outcome.persistTimestampMs !== null) {
        yield* persistLastDesktopActive(outcome.persistTimestampMs);
      }
      if (outcome.desktopBecameActive) {
        yield* PubSub.publish(desktopResumedPubSub, { resumedAtMs: nowMs });
      }
    });

  const disconnect: ClientPresenceRegistryShape["disconnect"] = (connectionId) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const persistTimestampMs = yield* Ref.modify(stateRef, (state) => {
        const removed = state.connections.get(connectionId);
        if (!removed) return [null, state] as const;
        const wasDesktopActive = hasAnyActiveDesktop(state.connections, nowMs);
        const nextConnections = new Map(state.connections);
        nextConnections.delete(connectionId);
        const isDesktopNowActive = hasAnyActiveDesktop(nextConnections, nowMs);
        // When the last active desktop disconnects, anchor the inactivity clock
        // to the disconnect instant so the 15-minute grace window starts cleanly.
        const nextLastDesktopActive =
          wasDesktopActive && !isDesktopNowActive
            ? Math.max(state.lastDesktopActiveAtMs, nowMs)
            : state.lastDesktopActiveAtMs;
        const shouldPersist = nextLastDesktopActive !== state.lastPersistedDesktopActiveAtMs;
        return [
          shouldPersist ? nextLastDesktopActive : null,
          {
            connections: nextConnections,
            lastDesktopActiveAtMs: nextLastDesktopActive,
            lastPersistedDesktopActiveAtMs: shouldPersist
              ? nextLastDesktopActive
              : state.lastPersistedDesktopActiveAtMs,
          },
        ] as const;
      });

      if (persistTimestampMs !== null) {
        yield* persistLastDesktopActive(persistTimestampMs);
      }
    });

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

  const getConnectionKind: ClientPresenceRegistryShape["getConnectionKind"] = (connectionId) =>
    Ref.get(stateRef).pipe(
      Effect.map((state) => state.connections.get(connectionId)?.clientKind ?? null),
    );

  return ClientPresenceRegistry.of({
    reportPresence,
    disconnect,
    isThreadActivelyViewed,
    isThreadActivelyViewedByConnection,
    isAnyDesktopActive,
    getLastDesktopActiveAtMs,
    getDesktopInactiveMs,
    getConnectionKind,
    streamDesktopResumed: Stream.fromPubSub(desktopResumedPubSub),
  });
});

export const ClientPresenceRegistryLive = Layer.effect(
  ClientPresenceRegistry,
  makeClientPresenceRegistry,
);
