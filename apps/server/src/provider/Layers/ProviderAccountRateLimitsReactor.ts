/**
 * ProviderAccountRateLimitsReactor — keeps provider usage snapshots current.
 *
 * Claude Code emits `rate_limit_event` (5h / weekly window reset + utilization) on its
 * normal session stream; the Claude adapter re-emits it as the `account.rate-limits.updated`
 * runtime event. Unlike Codex (whose limits come from the periodic probe), Claude has no
 * probe-time source — the probe never sends a prompt — so we consume the event here and
 * merge each window into the instance's `accountRateLimits` via the registry. Codex emits
 * sparse `account/rateLimits/updated` snapshots during active sessions; those updates are
 * merged into the latest full probe so a transient probe failure cannot leave a live quota
 * update invisible. From there both providers reach the UI through the existing snapshot
 * change pipeline. Codex, Gemini and Grok also support bounded, redacted
 * usage-only refreshes. Trigger those refreshes after
 * a canonical terminal turn event, when the just-finished prompt has actually affected the
 * allowance, instead of when the prompt is submitted. The provider drivers own all credential
 * access; this reactor sees only the redacted resulting snapshot.
 *
 * Codex sessions usually live in the separate provider daemon, whose driver instance
 * observes native sign-in refusals. Settings reads the backend's instance instead, so a
 * fresh definitive refusal (structured `unauthorized`, or a permanent refresh-token
 * failure) is forwarded here to the backend instance, which re-binds it to the
 * credentials currently on disk. Replayed or delayed events beyond a short freshness
 * window are ignored so they cannot sign out credentials written by a later login.
 *
 * This is a self-starting daemon layer: building it forks a scoped consumer of
 * `ProviderService.streamEvents` (a fresh PubSub subscription, independent of the other
 * consumers) for the lifetime of the runtime.
 *
 * @module ProviderAccountRateLimitsReactor
 */
import { ProviderDriverKind, type ProviderRuntimeEvent } from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { parseClaudeRateLimitUpdate } from "../claudeRateLimits.ts";
import { codexRuntimeEventAuthenticationObservation } from "../codexAuthentication.ts";
import { parseCodexRateLimitUpdate } from "../codexRateLimits.ts";
import { ProviderRegistry } from "../Services/ProviderRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";

const AXIOM_DRIVER = ProviderDriverKind.make("axiom");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const GEMINI_DRIVER = ProviderDriverKind.make("gemini");
const GROK_DRIVER = ProviderDriverKind.make("grok");
const MUSE_DRIVER = ProviderDriverKind.make("muse");
const isMuseRefresh = Schema.is(Schema.Struct({ refresh: Schema.Literal(true) }));
const TERMINAL_ACCOUNT_USAGE_REFRESH_THROTTLE_MS = 60_000;
/** Daemon and backend share one host clock; replay overlap is older than this. */
export const AUTHENTICATION_REFUSAL_FRESHNESS_MS = 60_000;

export function providerAuthenticationRefusalInstanceFromEvent(
  event: ProviderRuntimeEvent,
  nowMs: number,
) {
  if (event.provider !== CODEX_DRIVER || event.providerInstanceId === undefined) return null;
  const createdAtMs = Date.parse(event.createdAt);
  if (
    !Number.isFinite(createdAtMs) ||
    Math.abs(nowMs - createdAtMs) > AUTHENTICATION_REFUSAL_FRESHNESS_MS
  )
    return null;
  return codexRuntimeEventAuthenticationObservation(event) === false
    ? event.providerInstanceId
    : null;
}

export function providerAccountRateLimitUpdateFromEvent(event: ProviderRuntimeEvent) {
  if (event.type !== "account.rate-limits.updated") return null;
  if (event.providerInstanceId === undefined) return null;

  if (event.provider === CODEX_DRIVER) {
    const update = parseCodexRateLimitUpdate(event.payload.rateLimits);
    return update === null
      ? null
      : {
          kind: "snapshot" as const,
          instanceId: event.providerInstanceId,
          limitId: update.limitId,
          snapshot: update.snapshot,
        };
  }
  if (event.provider !== CLAUDE_DRIVER) return null;

  const update = parseClaudeRateLimitUpdate(event.payload.rateLimits);
  return update === null
    ? null
    : {
        kind: "window" as const,
        instanceId: event.providerInstanceId,
        slot: update.slot,
        window: update.window,
      };
}

export function providerAccountUsageRefreshInstanceFromEvent(event: ProviderRuntimeEvent) {
  if (event.provider === MUSE_DRIVER && event.type === "account.rate-limits.updated") {
    return event.subagentRuntimeId && event.turnId && isMuseRefresh(event.payload.rateLimits)
      ? (event.providerInstanceId ?? null)
      : null;
  }
  if (event.type !== "turn.completed" && event.type !== "turn.aborted") return null;
  if (event.providerInstanceId === undefined) return null;
  if (
    event.provider !== AXIOM_DRIVER &&
    event.provider !== CODEX_DRIVER &&
    event.provider !== GROK_DRIVER &&
    event.provider !== MUSE_DRIVER &&
    event.provider !== GEMINI_DRIVER
  )
    return null;
  return event.providerInstanceId;
}

export const ProviderAccountRateLimitsReactorLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const providerService = yield* ProviderService;
    const registry = yield* ProviderRegistry;
    const terminalUsageRefreshAtRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

    const handleEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        const update = providerAccountRateLimitUpdateFromEvent(event);
        if (update !== null) {
          const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
          if (update.kind === "snapshot") {
            yield* registry.updateProviderAccountRateLimits({
              instanceId: update.instanceId,
              limitId: update.limitId,
              snapshot: update.snapshot,
              checkedAt,
            });
          } else {
            yield* registry.updateProviderAccountRateLimits({
              instanceId: update.instanceId,
              slot: update.slot,
              window: update.window,
              checkedAt,
            });
          }
        }

        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const refusedInstanceId = providerAuthenticationRefusalInstanceFromEvent(event, nowMs);
        if (refusedInstanceId !== null && registry.observeInstanceAuthenticationRefusal) {
          yield* registry.observeInstanceAuthenticationRefusal(refusedInstanceId);
        }

        const refreshInstanceId = providerAccountUsageRefreshInstanceFromEvent(event);
        if (refreshInstanceId === null) return;
        if (event.provider === MUSE_DRIVER) {
          const age = nowMs - Date.parse(event.createdAt);
          if (!Number.isFinite(age) || Math.abs(age) > TERMINAL_ACCOUNT_USAGE_REFRESH_THROTTLE_MS)
            return;
        }

        // ProviderRegistry owns Gemini's single shared 60-second usage budget
        // across visible views and terminal turns; a separate reactor-side
        // stamp would block a valid turn right after that window reopens.
        if (event.provider !== GEMINI_DRIVER) {
          const shouldRefresh = yield* Ref.modify(terminalUsageRefreshAtRef, (previous) => {
            const refreshKey = String(refreshInstanceId);
            const previousRefreshAt = previous.get(refreshKey);
            if (
              previousRefreshAt !== undefined &&
              nowMs - previousRefreshAt < TERMINAL_ACCOUNT_USAGE_REFRESH_THROTTLE_MS
            ) {
              return [false, previous] as const;
            }
            const next = new Map(previous);
            next.set(refreshKey, nowMs);
            return [true, next] as const;
          });
          if (!shouldRefresh) return;
        }

        // This consumer is independent of provider runtime ingestion. A usage
        // endpoint outage must never delay or change the terminal turn state.
        // Muse has no immutable account ID on usage/changed. Re-observe
        // login and subscription together on the backend's current instance.
        // A daemon replay can never publish an old private profile's data.
        const refresh =
          event.provider === MUSE_DRIVER
            ? registry.refreshInstance(refreshInstanceId, MUSE_DRIVER)
            : registry.refreshInstanceAccountUsage(refreshInstanceId);
        yield* refresh.pipe(
          Effect.catchCause(() =>
            Effect.logWarning("provider terminal usage refresh failed", {
              eventType: event.type,
              instanceId: refreshInstanceId,
              provider: event.provider,
            }),
          ),
          Effect.asVoid,
        );
      });

    yield* Effect.forkScoped(
      Stream.runForEach(providerService.streamEvents, (event) =>
        handleEvent(event).pipe(Effect.ignoreCause({ log: true })),
      ),
    );
  }),
);
