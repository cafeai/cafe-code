import {
  CafeMcpError,
  type ComputerUseOperation,
  type ComputerUseResult,
  type OrchestrationThreadShell,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProviderServiceShape } from "./Services/ProviderService.ts";

const matches = (thread: OrchestrationThreadShell, input: ComputerUseOperation) =>
  thread.id === input.threadId &&
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  thread.modelSelection.instanceId === input.instanceId &&
  thread.session?.threadId === input.threadId &&
  thread.session.providerName === "codex" &&
  thread.session.providerInstanceId === input.instanceId &&
  thread.session.subagentRuntimeId === input.runtimeId &&
  thread.session.runtimeMode === "full-access" &&
  thread.session.status !== "stopped";

export const computerUseDenied = () =>
  new CafeMcpError({
    code: "not_authorized",
    message: "Computer Use requires a secure owner connection.",
  });

const unavailable = () =>
  new CafeMcpError({ code: "unavailable", message: "Computer Use status is unavailable." });

// Disabling registration affects future sessions. An owner can still release
// an already-open session. Neither operation starts, resumes or discovers one.
export function controlComputerUse(
  input: ComputerUseOperation,
  dependencies: {
    readonly owner: Effect.Effect<void, CafeMcpError>;
    readonly getThread: ProjectionSnapshotQueryShape["getThreadShellById"];
    readonly run: ProviderServiceShape["computerUse"];
  },
): Effect.Effect<ComputerUseResult, CafeMcpError> {
  const current = Effect.suspend(() => dependencies.getThread(input.threadId)).pipe(
    Effect.map((shell) => Option.isSome(shell) && matches(shell.value, input)),
    Effect.mapError(unavailable),
  );
  return Effect.gen(function* () {
    yield* dependencies.owner;
    if (!dependencies.run || !(yield* current)) return { report: null };
    const result = yield* dependencies.run(input).pipe(Effect.mapError(unavailable));
    yield* dependencies.owner;
    return result.report && (yield* current) ? result : { report: null };
  });
}
