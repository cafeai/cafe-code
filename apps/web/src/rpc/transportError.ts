import { behaviorDenialId } from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { isCodexHistoryRecoveryRequiredError } from "@cafecode/shared/codexHistorySafety";
import { isClaudeResponseLimitError } from "@cafecode/shared/claudeResponseLimits";

/**
 * Explicit renderer-owned validation thrown across an awaited preparation.
 * Never wrap received RPC/provider errors in this class: it grants presentation
 * of Cafe-authored feedback only and carries no provider/control authority.
 */
export class LocalChatActionError extends Error {}
const TRANSPORT_ERROR_PATTERNS = [
  /\bSocketCloseError\b/i,
  /\bSocketOpenError\b/i,
  /Unable to connect to the Cafe Code server WebSocket\./i,
  /\bping timeout\b/i,
] as const;

// A dropped WebSocket mid-request interrupts the in-flight dispatch fiber, which
// Effect squashes into an opaque "All fibers interrupted without errors." (and
// similar) message. These surface to the user as send failures, so we recognize
// them to explain the real cause rather than leaking Effect internals.
const CONNECTION_INTERRUPTED_PATTERNS = [
  /all fibers interrupted/i,
  /request was aborted/i,
  /\bAbortError\b/i,
  /\bECONNRESET\b/i,
  /\bwebsocket\b/i,
] as const;

function getCONNECTION_SEND_FAILURE_MESSAGE() {
  return uiText(
    "Couldn't reach the server — the connection dropped. Check your connection and try again.",
  );
}

const RECOVERABLE_PROVIDER_ERROR_PATTERNS = [
  // Claude SDK execution diagnostics can arrive as `lastError` even when the
  // turn continues through normal assistant/tool activity. These are internal
  // execution summaries, not user-actionable failures, and may use stop reasons
  // such as `null` or `tool_use` depending on the Claude Code release.
  /\[ede_diagnostic\](?:\s|$)/i,
  /\bProvider adapter process error \(claudeAgent\)[\s\S]*No message found with message\.uuid\b/i,
  /\bProvider adapter process error \(claudeAgent\)[\s\S]*No conversation found with session ID\b/i,
  /\bProvider adapter request failed \(claudeAgent\)[\s\S]*No conversation found with session ID\b/i,
  /\bClaude Code returned an error result: No message found with message\.uuid\b/i,
  // Codex can emit serverOverloaded for a child or an older turn while the
  // primary thread continues. Keep the durable runtime activity in the work
  // log, but do not let snapshot/replay repeatedly recreate a dismissible
  // thread-level banner from this non-actionable historical diagnostic.
  /\bSelected model is at capacity\b/i,
  // Cafe previously disabled remote_compaction_v2, forcing Codex onto a
  // legacy private ChatGPT compact route. That 404 can remain in a persisted
  // session after a later v2 compaction succeeds. Preserve the provider event
  // for diagnostics, but do not present the recovered legacy failure as the
  // thread's current actionable error on every snapshot replay.
  /\bError running remote compact task:[\s\S]*\b404 Not Found\b[\s\S]*\/backend-api\/codex\/responses\/compact\b/i,
] as const;

export function isTransportConnectionErrorMessage(message: string | null | undefined): boolean {
  if (typeof message !== "string") {
    return false;
  }

  const normalizedMessage = message.trim();
  if (normalizedMessage.length === 0) {
    return false;
  }

  return TRANSPORT_ERROR_PATTERNS.some((pattern) => pattern.test(normalizedMessage));
}

export function isRecoverableProviderErrorMessage(message: string | null | undefined): boolean {
  if (typeof message !== "string") {
    return false;
  }

  const normalizedMessage = message.trim();
  if (normalizedMessage.length === 0) {
    return false;
  }

  return RECOVERABLE_PROVIDER_ERROR_PATTERNS.some((pattern) => pattern.test(normalizedMessage));
}

export function sanitizeThreadErrorMessage(message: string | null | undefined): string | null {
  return isTransportConnectionErrorMessage(message) || isRecoverableProviderErrorMessage(message)
    ? null
    : (message ?? null);
}

function isConnectionInterruptedMessage(message: string): boolean {
  return (
    isTransportConnectionErrorMessage(message) ||
    CONNECTION_INTERRUPTED_PATTERNS.some((pattern) => pattern.test(message))
  );
}

/**
 * Returns true when a request may have reached the server but its response was
 * lost while the WebSocket session was being replaced. Callers must not infer
 * failure from this result. Only operations with a durable idempotency key may
 * retry automatically after this classification.
 */
export function isIndeterminateTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // "websocket" is a valid plugin ID and would otherwise look like a disconnect.
  if (behaviorDenialId(message)) return false;
  const normalized = message.trim();
  return normalized.length > 0 && isConnectionInterruptedMessage(normalized);
}

/**
 * The two public failure classifications that carry their own recovery control
 * in the chat banner (Continue in new chat, Prepare shorter response). Other
 * send failures are reported on the unsent message row alone.
 */
export function sendFailureHasDedicatedControl(message: string): boolean {
  const normalized = message.trim();
  return isCodexHistoryRecoveryRequiredError(normalized) || isClaudeResponseLimitError(normalized);
}

/**
 * Keep operation feedback separate from received private diagnostics. Explicit
 * local validation and exact public recovery classifications retain their
 * controls. Connection loss gets fixed actionable copy; every other opaque
 * RPC/provider body uses the operation's fixed fallback, never native prose.
 */
export function describePolicyDenial(error: unknown, locale?: UiLocale): string | undefined {
  const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const plugin = behaviorDenialId(detail);
  return plugin
    ? uiText("The {plugin} plugin blocked this prompt.", { plugin }, undefined, locale)
    : undefined;
}

export function describeSendFailureMessage(error: unknown, fallback: string): string {
  const refusal = describePolicyDenial(error);
  if (refusal) return refusal;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const normalized = message.trim();
  if (error instanceof LocalChatActionError) return normalized.length > 0 ? normalized : fallback;
  if (isCodexHistoryRecoveryRequiredError(normalized) || isClaudeResponseLimitError(normalized))
    return normalized;
  if (isIndeterminateTransportError(error)) {
    return getCONNECTION_SEND_FAILURE_MESSAGE();
  }
  return fallback;
}
