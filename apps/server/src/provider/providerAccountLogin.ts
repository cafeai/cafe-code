import type {
  ProviderInstanceId,
  ProviderSession,
  ServerProviderLoginMethod,
  ServerProviderLoginResult,
  ServerProviderDeviceLoginEvent,
  ServerProviderDeviceLoginInput,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ProviderInstance } from "./ProviderDriver.ts";
import { ProviderAdapterValidationError } from "./Errors.ts";

const ownerChanged = () =>
  new ProviderAdapterValidationError({
    provider: "account",
    operation: "login",
    issue: "The selected provider account changed. Refresh this provider before signing in.",
  });

/** Login owns no chat: run its temporary native connection in the backend
 * instance whose snapshot is streamed to Settings. A daemon's independent
 * snapshot refresh cannot update that stream. Keep the daemon's actual session
 * inventory as the account-change fence, not the backend's unused chat adapter.
 * The exact captured instance owns completion, refresh and scope cleanup; a
 * replacement never inherits this action or its pending native connection.
 */
export const loginBoundProviderAccount = Effect.fn("loginBoundProviderAccount")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly loginMethod?: ServerProviderLoginMethod;
  readonly getInstance: () => Effect.Effect<ProviderInstance | undefined>;
  readonly listSessions: Effect.Effect<ReadonlyArray<ProviderSession>>;
}) {
  const instance = yield* input.getInstance();
  if (!instance?.enabled || instance.instanceId !== input.instanceId || !instance.adapter.login)
    return yield* ownerChanged();
  const hasOwnedSessions = Effect.gen(function* () {
    if ((yield* input.getInstance()) !== instance) return yield* ownerChanged();
    const sessions = yield* input.listSessions;
    // Inventory can await a remote owner. Recheck the exact backend instance
    // after that wait and before allowing a native account-changing call.
    if ((yield* input.getInstance()) !== instance) return yield* ownerChanged();
    return sessions.some(
      (session) =>
        session.providerInstanceId === input.instanceId ||
        (session.providerInstanceId === undefined && session.provider === instance.driverKind),
    );
  });
  const outcome = yield* instance.adapter.login(
    hasOwnedSessions,
    input.loginMethod ? { loginMethod: input.loginMethod } : undefined,
  );
  if ((yield* input.getInstance()) !== instance) return yield* ownerChanged();
  return {
    instanceId: input.instanceId,
    provider: instance.driverKind,
    command:
      instance.driverKind === "codex"
        ? "codex login"
        : instance.driverKind === "claudeAgent"
          ? "claude auth login"
          : "axiomcli native sign-in",
    outcome,
    message:
      outcome === "authenticated"
        ? "Already signed in. Provider status has been refreshed."
        : "Opened native sign-in in your browser.",
  } satisfies ServerProviderLoginResult;
});

/** A one-shot subscriber owns the temporary login, never the daemon ledger. */
export const loginBoundProviderDeviceAccount = <SessionError>(
  input: ServerProviderDeviceLoginInput & {
    readonly getInstance: () => Effect.Effect<ProviderInstance | undefined>;
    readonly listSessions: Effect.Effect<ReadonlyArray<ProviderSession>, SessionError>;
  },
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const instance = yield* input.getInstance();
      if (
        !instance?.enabled ||
        instance.instanceId !== input.instanceId ||
        (instance.driverKind === "muse") !== (input.museAction !== undefined) ||
        (instance.driverKind !== "codex" &&
          instance.driverKind !== "muse" &&
          instance.driverKind !== "gemini" &&
          instance.driverKind !== "grok" &&
          instance.driverKind !== "claudeAgent") ||
        !instance.adapter.loginDeviceCode
      )
        return yield* ownerChanged();
      const current = Effect.gen(function* () {
        if ((yield* input.getInstance()) !== instance) return yield* ownerChanged();
      });
      const hasOwnedSessions = Effect.gen(function* () {
        yield* current;
        const sessions = yield* input.listSessions;
        yield* current;
        return sessions.some(
          (session) =>
            session.providerInstanceId === input.instanceId ||
            (session.providerInstanceId === undefined && session.provider === instance.driverKind),
        );
      });
      const loginOptions = {
        ...(input.museAction ? { museAction: input.museAction } : {}),
        ...(input.accountGeneration ? { accountGeneration: input.accountGeneration } : {}),
        ...(input.confirmSharedMuseAccount ? { confirmSharedMuseAccount: true as const } : {}),
        ...(input.forceLogin ? { forceLogin: true } : {}),
        ...(input.loginMethod ? { loginMethod: input.loginMethod } : {}),
      };
      return instance.adapter
        .loginDeviceCode(
          hasOwnedSessions,
          Object.keys(loginOptions).length > 0 ? loginOptions : undefined,
        )
        .pipe(
          Stream.mapEffect((event: ServerProviderDeviceLoginEvent) =>
            current.pipe(Effect.as(event)),
          ),
        );
    }),
  );

export const submitBoundProviderLoginCode = Effect.fn("submitBoundProviderLoginCode")(
  function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly loginId: string;
    readonly code: string;
    readonly getInstance: () => Effect.Effect<ProviderInstance | undefined>;
  }) {
    const instance = yield* input.getInstance();
    if (
      !instance?.enabled ||
      instance.instanceId !== input.instanceId ||
      (instance.driverKind !== "gemini" && instance.driverKind !== "claudeAgent") ||
      !instance.adapter.submitLoginCode
    )
      return yield* ownerChanged();
    yield* instance.adapter.submitLoginCode({
      loginId: input.loginId,
      code: input.code,
    });
  },
);
