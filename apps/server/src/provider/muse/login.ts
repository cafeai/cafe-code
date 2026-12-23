import {
  MuseDeviceLoginInstructions,
  type ServerProviderAuth,
  type ServerProviderDeviceLoginEvent,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ProviderAdapterValidationError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { makeMuseAccount } from "./account.ts";
import type { MuseHost, MuseHostOptions, MuseTransportError } from "./transport.ts";

const messages = {
  pending: "A Muse account change is already in progress.",
  busy: "Close this account's Cafe chats before changing its Muse sign-in.",
  account: "Could not verify the selected Muse account. Refresh this provider and try again.",
  start: "Could not start Muse sign-in. Check the selected Muse installation.",
  failed: "Muse sign-in did not complete. Start again to get a new code.",
  denied: "Muse sign-in was denied. Start again to approve a new code.",
  expired: "Muse sign-in expired. Start again to get a new code.",
  inactive: "This Muse account has no active subscription.",
  subscription: "Muse could not verify an active subscription. Check your plan and refresh.",
  logout: "Muse could not confirm sign-out. Refresh this account before trying again.",
};
const invalid = (reason: keyof typeof messages) =>
  new ProviderAdapterValidationError({
    provider: "muse",
    operation: "login",
    issue: messages[reason],
  });

export function museLoginFailureMessage(error: unknown): string {
  // Only relay fixed server copy, even when an RPC or validation error contains device data.
  // @effect-diagnostics-next-line instanceOfSchema:off
  return error instanceof ProviderAdapterValidationError &&
    error.provider === "muse" &&
    error.operation === "login" &&
    Object.values(messages).includes(error.issue)
    ? error.issue
    : messages.account;
}

const isDeviceCode = Schema.is(MuseDeviceLoginInstructions);
const isResponse = Schema.is(
  Schema.Struct({ verificationUrl: Schema.String, userCode: Schema.String }),
);
const isCompletion = Schema.is(
  Schema.Struct({
    outcome: Schema.Literals(["granted", "denied", "expired", "cancelled", "failed"]),
  }),
);
const isCancelled = Schema.is(Schema.Struct({ cancelled: Schema.Literal(true) }));
const isAccount = Schema.is(
  Schema.Struct({
    credentialRequired: Schema.Literal(true),
    state: Schema.Literals(["accountLogin", "loggedOut"]),
    label: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256))),
  }),
);

// MSP 1.5.1 has no login ID. Only this one ephemeral host can complete or
// cancel its one request. A grant precedes account/changed and proves neither
// the active credential lane nor the subscription on its own.
function observeAccount() {
  const granted = Deferred.makeUnsafe<void, ProviderAdapterValidationError>();
  const changed = Deferred.makeUnsafe<void, ProviderAdapterValidationError>();
  let phase: "idle" | "pending" | "granted" | "completed" | "logout" = "idle";
  let valid = true;
  let needsRefresh = false;
  let grantedLabel: string | undefined;
  let account: ReturnType<typeof makeMuseAccount> | undefined;
  const invalidate = () => {
    valid = false;
    account?.invalidate();
    Deferred.doneUnsafe(granted, Effect.fail(invalid("failed")));
    Deferred.doneUnsafe(changed, Effect.fail(invalid("account")));
  };
  function onNotification(method: string, params: unknown) {
    if (!valid) return;
    if (method === "account/loginCompleted") {
      if (phase !== "pending" || !isCompletion(params)) return invalidate();
      if (params.outcome === "granted") {
        needsRefresh = true;
        phase = "granted";
        Deferred.doneUnsafe(granted, Effect.void);
      } else {
        phase = "completed";
        const reason =
          params.outcome === "denied" || params.outcome === "expired" ? params.outcome : "failed";
        Deferred.doneUnsafe(granted, Effect.fail(invalid(reason)));
      }
    } else if (method === "account/changed") {
      needsRefresh = true;
      if (!isAccount(params)) return invalidate();
      if (phase === "logout" && params.state === "loggedOut") return;
      if (phase !== "granted" || params.state !== "accountLogin") return invalidate();
      grantedLabel = params.label;
      phase = "completed";
      Deferred.doneUnsafe(changed, Effect.void);
    }
  }

  return {
    callbacks: { onNotification, onClose: invalidate },
    current: () => valid,
    waiting: () => phase === "pending",
    needsRefresh: () => needsRefresh,
    beginRefresh: () => {
      needsRefresh = false;
    },
    beginLogout: () => {
      needsRefresh = true;
      phase = "logout";
    },
    beginLogin: () => {
      phase = "pending";
    },
    cancel: (host: MuseHost) =>
      Effect.gen(function* () {
        if (phase !== "pending") return;
        const response = host.closed
          ? undefined
          : yield* host.request("account/loginCancel", {}).pipe(
              Effect.timeout("2 seconds"),
              Effect.orElseSucceed(() => undefined),
            );
        // A missing cancellation receipt can race a native credential commit.
        if (!isCancelled(response)) needsRefresh = true;
      }),
    awaitGrant: Deferred.await(granted).pipe(
      Effect.timeoutOrElse({
        duration: "10 minutes",
        orElse: () => Effect.fail(invalid("expired")),
      }),
    ),
    awaitChange: Deferred.await(changed).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(invalid("account")),
      }),
    ),
    verify: (host: MuseHost) => {
      needsRefresh = true;
      account = makeMuseAccount(host);
      return account.verify.pipe(
        Effect.mapError((error) =>
          invalid(error.reason === "inactive" ? "inactive" : "subscription"),
        ),
        Effect.flatMap(({ label }) =>
          grantedLabel !== undefined && grantedLabel !== label
            ? Effect.fail(invalid("account"))
            : Effect.succeed(label),
        ),
      );
    },
  };
}

type DeviceLogin = NonNullable<
  ProviderAdapterShape<ProviderAdapterValidationError>["loginDeviceCode"]
>;
interface MuseLoginOptions {
  readonly accountGeneration: string | undefined;
  readonly shared: boolean;
  readonly hasLocalSessions: () => boolean;
  readonly refresh: Effect.Effect<ServerProviderAuth>;
  readonly openHost: (
    callbacks: Pick<MuseHostOptions, "onNotification" | "onClose">,
  ) => Effect.Effect<MuseHost, MuseTransportError, Scope.Scope>;
}

export const makeMuseLogin = Effect.fn("makeMuseLogin")(function* (options: MuseLoginOptions) {
  const lifetime = yield* Effect.scope;
  const retired = yield* Deferred.make<never, ProviderAdapterValidationError>();
  yield* Effect.addFinalizer(() => Deferred.fail(retired, invalid("account")));
  let pending = false;

  const loginDeviceCode: DeviceLogin = (hasOwnedSessions, request) =>
    Stream.callback<ServerProviderDeviceLoginEvent, ProviderAdapterValidationError>(
      (queue) =>
        Effect.gen(function* () {
          if (
            !request?.museAction ||
            !options.accountGeneration ||
            request.accountGeneration !== options.accountGeneration ||
            options.shared !== (request.confirmSharedMuseAccount === true) ||
            request.loginMethod !== undefined ||
            (request.museAction === "sign-out" && request.forceLogin)
          ) {
            return yield* Queue.fail(queue, invalid("account"));
          }
          const signOut = request.museAction === "sign-out";
          const observation = observeAccount();
          // This is the exact instance's snapshot, even if the requesting
          // subscriber disconnected after Muse committed a credential change.
          // Retiring the instance must never start another probe.
          const refresh = Effect.gen(function* () {
            if (lifetime.state._tag === "Closed") return;
            observation.beginRefresh();
            return yield* options.refresh;
          }).pipe(Effect.uninterruptible);
          const checkIdle = Effect.gen(function* () {
            const busy = yield* hasOwnedSessions.pipe(
              Effect.timeout("15 seconds"),
              Effect.mapError(() => invalid("account")),
            );
            if (busy || options.hasLocalSessions()) return yield* invalid("busy");
            if (!observation.current()) return yield* invalid("account");
          });

          const run = Effect.gen(function* () {
            yield* checkIdle;
            const host = yield* options
              .openHost(observation.callbacks)
              .pipe(
                Effect.mapError((cause) => invalid(cause.reason === "busy" ? "busy" : "start")),
              );
            // Register before any mutation. An interrupted start may already
            // have begun a flow, and never authorizes a second submission.
            yield* Effect.addFinalizer(() => observation.cancel(host));
            const read = host
              .request("account/read", {})
              .pipe(Effect.mapError(() => invalid("account")));
            const before = yield* read;
            // Never replace or clear an API key, an unknown credential or a gateway login.
            if (!isAccount(before)) return yield* invalid("account");
            yield* checkIdle;
            let verifiedLabel: string | undefined;
            if (signOut) {
              if (before.state !== "loggedOut") {
                observation.beginLogout();
                const result = yield* host
                  .request("account/logout", {})
                  .pipe(Effect.mapError(() => invalid("logout")));
                if (!isAccount(result) || result.state !== "loggedOut")
                  return yield* invalid("logout");
                const after = yield* read;
                if (!isAccount(after) || after.state !== "loggedOut")
                  return yield* invalid("logout");
              }
            } else {
              if (before.state === "loggedOut" || request.forceLogin) {
                observation.beginLogin();
                const raw = yield* host
                  .request("account/loginStart", { type: "deviceCode" })
                  .pipe(Effect.mapError(() => invalid("start")));
                if (!isResponse(raw)) return yield* invalid("start");
                const device = {
                  type: "device-code",
                  verificationUrl: raw.verificationUrl,
                  userCode: raw.userCode,
                };
                if (!isDeviceCode(device)) return yield* invalid("start");
                yield* checkIdle;
                if (observation.waiting()) yield* Queue.offer(queue, device);
                yield* observation.awaitGrant;
                yield* Queue.offer(queue, { type: "checking-account" });
                yield* observation.awaitChange;
                yield* checkIdle;
              }
              verifiedLabel = yield* observation.verify(host);
            }
            yield* checkIdle;
            // A grant is process-local. The fresh discovery host must see the
            // requested change before the subscriber receives a success event.
            const saved = yield* refresh;
            yield* checkIdle;
            if (signOut) {
              if (saved?.status !== "unauthenticated") return yield* invalid("logout");
            } else if (
              saved?.status !== "authenticated" ||
              saved.type !== "accountLogin" ||
              (verifiedLabel !== undefined && (saved.email ?? saved.label) !== verifiedLabel)
            )
              return yield* invalid("account");
          }).pipe(
            Effect.scoped,
            // A grant with no subscription and a lost logout acknowledgement
            // can both invalidate old account data. Never replay the mutation.
            Effect.ensuring(
              Effect.suspend(() => (observation.needsRefresh() ? refresh : Effect.void)),
            ),
          );

          // The instance and the non-replaying subscriber both join the exact
          // child. Keep the reservation until loginCancel and native close settle.
          const worker = Effect.acquireUseRelease(
            Effect.suspend(() => {
              if (pending) return Effect.fail(invalid("pending"));
              pending = true;
              return Effect.void;
            }),
            () => run,
            () =>
              Effect.sync(() => {
                pending = false;
              }),
          ).pipe(
            Effect.andThen(
              Queue.offer(queue, signOut ? { type: "signed-out" } : { type: "authenticated" }),
            ),
            Effect.andThen(Queue.end(queue)),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Queue.fail(
                    queue,
                    new ProviderAdapterValidationError({
                      provider: "muse",
                      operation: "login",
                      issue: museLoginFailureMessage(Cause.squash(cause)),
                    }),
                  ),
            ),
          );
          const fiber = yield* Effect.forkIn(worker, lifetime);
          yield* Effect.addFinalizer(() => Fiber.interrupt(fiber));
        }).pipe(Effect.uninterruptible),
      { bufferSize: 3 },
    ).pipe(Stream.interruptWhen(Deferred.await(retired)));

  return { loginDeviceCode, isChangingAccount: () => pending };
});
