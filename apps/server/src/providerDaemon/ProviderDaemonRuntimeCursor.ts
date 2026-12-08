import type { ProviderRuntimeEvent } from "@cafecode/contracts";

export const PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR = "provider-daemon-runtime-ingestion";
export const PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR = "provider-supervisor-runtime-ingestion";

const PROVIDER_DAEMON_RUNTIME_EVENT_CURSOR_PROPERTY = "__cafecodeProviderDaemonCursor";
const PROVIDER_DAEMON_RUNTIME_EVENT_PROJECTOR_PROPERTY = "__cafecodeProviderDaemonCursorProjector";

type ProviderRuntimeEventWithDaemonCursor = ProviderRuntimeEvent & {
  readonly [PROVIDER_DAEMON_RUNTIME_EVENT_CURSOR_PROPERTY]?: number;
  readonly [PROVIDER_DAEMON_RUNTIME_EVENT_PROJECTOR_PROPERTY]?: string;
};

export function providerDaemonCursorProjector(daemonId?: string): string {
  return daemonId !== undefined && daemonId.length > 0
    ? `${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR}:${daemonId}`
    : PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR;
}

function normalizeCursor(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function rewindProviderDaemonCursorForReplay(cursor: number, overlap: number): number {
  return Math.max(0, normalizeCursor(cursor) - normalizeCursor(overlap));
}

export function attachProviderDaemonRuntimeEventCursor(
  event: ProviderRuntimeEvent,
  cursor: number,
  projector?: string,
): ProviderRuntimeEvent {
  const eventWithCursor = { ...event } as ProviderRuntimeEventWithDaemonCursor;
  Object.defineProperty(eventWithCursor, PROVIDER_DAEMON_RUNTIME_EVENT_CURSOR_PROPERTY, {
    value: normalizeCursor(cursor),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  if (projector !== undefined && projector.length > 0) {
    Object.defineProperty(eventWithCursor, PROVIDER_DAEMON_RUNTIME_EVENT_PROJECTOR_PROPERTY, {
      value: projector,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return eventWithCursor;
}

export function readProviderDaemonRuntimeEventCursor(
  event: ProviderRuntimeEvent,
): number | undefined {
  const cursor = (event as ProviderRuntimeEventWithDaemonCursor)[
    PROVIDER_DAEMON_RUNTIME_EVENT_CURSOR_PROPERTY
  ];
  return typeof cursor === "number" && Number.isFinite(cursor) && cursor >= 0
    ? Math.trunc(cursor)
    : undefined;
}

export function readProviderDaemonRuntimeEventCursorEntry(
  event: ProviderRuntimeEvent,
): { readonly projector: string; readonly cursor: number } | undefined {
  const cursor = readProviderDaemonRuntimeEventCursor(event);
  if (cursor === undefined) return undefined;
  const rawProjector = (event as ProviderRuntimeEventWithDaemonCursor)[
    PROVIDER_DAEMON_RUNTIME_EVENT_PROJECTOR_PROPERTY
  ];
  return {
    projector:
      typeof rawProjector === "string" && rawProjector.length > 0
        ? rawProjector
        : PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
    cursor,
  };
}
