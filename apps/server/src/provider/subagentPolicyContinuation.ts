import type { ProviderPolicyContinuationSession, ProviderSession } from "@cafecode/contracts";

/**
 * Numeric configuration alone cannot qualify an unknown CLI to apply a new
 * policy. This predicate only recognizes the exact still-open Codex process
 * in which the identical policy is already materialized. Callers additionally
 * require the Cafe owner's continuation-fence guarantee and prohibit recovery;
 * native send/steer admission repeats this comparison under its lifecycle lock.
 */
export function matchesSubagentPolicySession(
  session: ProviderSession | undefined,
  expected: ProviderPolicyContinuationSession,
): boolean {
  if (
    session?.provider !== "codex" ||
    session.threadId !== expected.threadId ||
    session.providerInstanceId !== expected.providerInstanceId ||
    session.subagentRuntimeId !== expected.subagentRuntimeId
  ) {
    return false;
  }
  const readyOrRunning = session.status === "ready" || session.status === "running";
  if ("codexContextWindowOverride" in expected) {
    // A failed turn can leave its native owner open with the very same
    // materialized configuration. Closed, in-flight, and unavailable owners
    // still face the ordinary native send admission checks.
    return (
      (readyOrRunning || session.status === "error") &&
      session.codexContextWindowOverride === expected.codexContextWindowOverride &&
      session.codexAutoCompactTokenLimit === expected.codexAutoCompactTokenLimit
    );
  }
  return readyOrRunning && session.maxConcurrentSubagents === expected.maxConcurrentSubagents;
}
