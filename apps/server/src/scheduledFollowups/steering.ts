import { isDeepStrictEqual } from "node:util";
import type { ProviderSession, ScheduledSteerTarget, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";

/** A timer can join this exact live root, never adopt or resume a replacement.
 * An explicit override that would change the running model/effort must wait
 * for a standalone turn. Child activity cannot keep a completed root eligible. */
export function matchesScheduledSteer(
  session: ProviderSession | undefined,
  threadId: ThreadId,
  target: ScheduledSteerTarget,
) {
  return (
    session?.threadId === threadId &&
    session.provider === target.provider &&
    session.providerInstanceId === target.providerInstanceId &&
    session.subagentRuntimeId === target.subagentRuntimeId &&
    session.runtimeMode === target.runtimeMode &&
    session.status === "running" &&
    session.activeTurnId === target.turnId &&
    !session.scheduledSteerBlocked &&
    session.codexRootTurnCompletion === undefined &&
    session.codexRootTurnFailure === undefined &&
    (target.modelOverride === null ||
      isDeepStrictEqual(session.modelSelection, target.modelOverride))
  );
}

/** Inventory is a cheap veto ahead of durable admission. The provider service
 * performs the same check under the session lock just before native I/O. */
export function canSteerScheduledTurn(
  service: ProviderServiceShape,
  threadId: ThreadId,
  target: ScheduledSteerTarget,
) {
  // A draining daemon may predate scheduled steering and strip these fields
  // from a manual steer RPC. Let its existing work finish in place.
  if (service.isSessionDraining?.(threadId)) return Effect.succeed(false);
  const read = service.getSession
    ? service.getSession(threadId).pipe(Effect.map(Option.getOrUndefined))
    : service
        .listSessions()
        .pipe(Effect.map((items) => items.find((item) => item.threadId === threadId)));
  return read.pipe(
    Effect.map((live) => matchesScheduledSteer(live, threadId, target)),
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => false),
  );
}
