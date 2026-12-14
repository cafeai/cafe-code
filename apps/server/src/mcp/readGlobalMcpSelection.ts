import type { GlobalMcpSessionSelection, ProviderSession, ThreadId } from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";

/**
 * Read display evidence for exactly one provider opening. An empty list is a
 * positive observation. Legacy omissions, an unavailable daemon, and multiple
 * possible owners are unknown. None of these results confer tool authority.
 */
export function readGlobalMcpSelection(
  service: Pick<ProviderServiceShape, "getSession" | "listSessions">,
  target: { readonly threadId: ThreadId; readonly runtimeId: string; readonly instanceId: string },
): Effect.Effect<GlobalMcpSessionSelection | undefined> {
  // The direct path avoids renewing unrelated runtime inventory from a picker read.
  const lookup: Effect.Effect<ReadonlyArray<ProviderSession>> = Effect.suspend(() =>
    service.getSession
      ? service
          .getSession(target.threadId)
          .pipe(Effect.map((row) => (Option.isSome(row) ? [row.value] : [])))
      : service.listSessions(),
  );
  return lookup.pipe(
    Effect.timeout("2 seconds"),
    // A remote inventory outage may be reported as a defect. Preserve caller
    // cancellation, and keep this fallback strictly outside saved-list/auth IO.
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed([] as const),
    ),
    Effect.map((sessions) => {
      const exact = sessions.filter(
        (session) =>
          session.threadId === target.threadId &&
          session.subagentRuntimeId === target.runtimeId &&
          session.providerInstanceId === target.instanceId &&
          (session.status === "running" || session.status === "ready"),
      );
      return exact.length === 1 ? exact[0]?.globalMcpSelection : undefined;
    }),
  );
}
