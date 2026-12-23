import { ServerProviderDeviceLoginEvent } from "@cafecode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { makeMuseLogin, museLoginFailureMessage } from "./login.ts";
import { type MuseRequest, MuseTransportError } from "./transport.ts";

const isDeviceEvent = Schema.is(ServerProviderDeviceLoginEvent);
const accountGeneration = "98b35b04-8242-4db6-82d7-627934f927f0";
const login = { accountGeneration, museAction: "login" } as const;
const logout = { accountGeneration, museAction: "sign-out" } as const;
const instructions = {
  verificationUrl: "https://auth.meta.com/oauth/device/?code=ABCD-1234",
  userCode: "ABCD-1234",
};
const signedOut = { credentialRequired: true, state: "loggedOut" };
const signedIn = { credentialRequired: true, state: "accountLogin", label: "private label" };

const fixture = Effect.fn("museLogin.fixture")(function* (shared = false) {
  const issued = yield* Deferred.make<void>();
  const received = yield* Deferred.make<void>();
  const calls: string[] = [];
  const events: ServerProviderDeviceLoginEvent[] = [];
  let notify: ((method: string, params: unknown) => void) | undefined;
  const state: {
    account: unknown;
    response: unknown;
    active: boolean;
    busy: boolean;
    cancelled: boolean;
    holdStart: boolean;
    logout: unknown;
    onRefresh?: () => void;
  } = {
    account: signedOut,
    response: instructions,
    active: true,
    busy: false,
    cancelled: true,
    holdStart: false,
    logout: signedOut,
  };
  const request: MuseRequest = (method, params) =>
    Effect.gen(function* () {
      calls.push(method);
      if (method === "account/loginStart") {
        expect(params).toEqual({ type: "deviceCode" });
        yield* Deferred.succeed(issued, undefined);
        return state.holdStart ? yield* Effect.never : state.response;
      }
      expect(params).toEqual({});
      switch (method) {
        case "account/read":
          return state.account;
        case "account/loginCancel":
          return { cancelled: state.cancelled };
        case "account/logout":
          if (!state.logout) return yield* new MuseTransportError({ reason: "timeout" });
          state.account = state.logout;
          notify?.("account/changed", state.account);
          return state.account;
        case "usage/refresh":
          return { subscriptionActive: state.active };
        default:
          return yield* new MuseTransportError({ reason: "invalid" });
      }
    });
  const control = yield* makeMuseLogin({
    shared,
    accountGeneration,
    hasLocalSessions: () => state.busy,
    openHost: (callbacks) =>
      Effect.gen(function* () {
        calls.push("open");
        notify = callbacks.onNotification;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            callbacks.onClose?.();
            calls.push("close");
          }),
        );
        return { version: "fixture", home: "test-owned", closed: false, request };
      }),
    refresh: Effect.sync(() => {
      calls.push("refresh");
      state.onRefresh?.();
      return state.account === signedIn
        ? { status: "authenticated" as const, type: "accountLogin", label: signedIn.label }
        : { status: "unauthenticated" as const };
    }),
  });
  const run = (
    options: Parameters<typeof control.loginDeviceCode>[1] = login,
    inventory: Effect.Effect<boolean, string> = Effect.succeed(false),
  ) =>
    control.loginDeviceCode(inventory, options).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          events.push(event);
          if (event.type === "device-code") yield* Deferred.succeed(received, undefined);
        }),
      ),
    );
  const complete = (outcome: string) =>
    notify?.("account/loginCompleted", { outcome, message: "private fixture payload" });
  const grant = (account = signedIn) => {
    state.account = account;
    complete("granted");
    notify?.("account/changed", signedIn);
  };
  return {
    control,
    state,
    events,
    calls,
    run,
    complete,
    grant,
    issued,
    received,
    changed: () => notify?.("account/changed", signedIn),
  };
});

describe("Muse MSP device sign-in", () => {
  for (const forceLogin of [false, true]) {
    it.effect(`checks the subscription after an exact grant (reauth=${forceLogin})`, () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        if (forceLogin) f.state.account = signedIn;
        const fiber = yield* Effect.forkChild(f.run({ ...login, forceLogin }));
        yield* Deferred.await(f.received);
        expect(f.events).toEqual([{ type: "device-code", ...instructions }]);
        expect(isDeviceEvent(f.events[0])).toBe(true);
        f.grant();
        yield* Fiber.join(fiber);
        expect(f.events.map(({ type }) => type)).toEqual([
          "device-code",
          "checking-account",
          "authenticated",
        ]);
        expect(f.calls).toEqual([
          "open",
          "account/read",
          "account/loginStart",
          "account/read",
          "usage/refresh",
          "account/read",
          "refresh",
          "close",
        ]);
        expect(f.control.isChangingAccount()).toBe(false);
      }),
    );
  }

  it.effect("accepts a verified existing subscription without starting or clearing it", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.state.account = signedIn;
      yield* f.run();
      expect(f.events).toEqual([{ type: "authenticated" }]);
      expect(f.calls).not.toContain("account/loginStart");
      expect(f.calls).toContain("usage/refresh");
    }),
  );

  it.effect("withholds success if fresh discovery cannot confirm the login or sign-out", () =>
    Effect.gen(function* () {
      for (const request of [login, logout]) {
        const f = yield* fixture();
        f.state.account = signedIn;
        f.state.onRefresh = () => {
          f.state.account = request === login ? signedOut : signedIn;
        };
        yield* Effect.flip(f.run(request));
        expect(f.events).toEqual([]);
        expect(f.calls.filter((method) => method === "refresh")).toHaveLength(1);
      }
    }),
  );

  it.effect("requires the exact Meta URL, the matching code and an allowlisted code shape", () =>
    Effect.gen(function* () {
      for (const raw of [
        { ...instructions, verificationUrl: instructions.verificationUrl + "&other=1" },
        {
          ...instructions,
          verificationUrl: instructions.verificationUrl.replace(
            "auth.meta.com",
            "auth.meta.com.invalid",
          ),
        },
        { ...instructions, userCode: "AAAA-BBBB" },
        { userCode: "aa-bb", verificationUrl: "https://auth.meta.com/oauth/device/?code=aa-bb" },
        {},
      ]) {
        expect(isDeviceEvent({ type: "device-code", ...raw })).toBe(false);
        const f = yield* fixture();
        f.state.response = raw;
        const failure = yield* Effect.flip(f.run());
        expect(museLoginFailureMessage(failure)).not.toContain(instructions.userCode);
        expect(f.events).toEqual([]);
        expect(f.calls.slice(-2)).toEqual(["account/loginCancel", "close"]);
      }
    }),
  );

  it.effect("does not clear or replace keys, gateway profiles or unknown accounts", () =>
    Effect.gen(function* () {
      for (const account of [
        { ...signedIn, state: "apiKey" },
        { ...signedIn, state: "envKey" },
        { ...signedIn, state: "unknown" },
        { ...signedIn, credentialRequired: false },
      ]) {
        const f = yield* fixture();
        f.state.account = account;
        yield* Effect.flip(f.run({ ...login, forceLogin: true }));
        yield* Effect.flip(f.run(logout));
        expect(f.calls).toEqual(["open", "account/read", "close", "open", "account/read", "close"]);
      }
    }),
  );

  it.effect(
    "suppresses native prose and treats unrecognized or negative completions as terminal failures",
    () =>
      Effect.gen(function* () {
        for (const outcome of ["denied", "failed", "expired", "cancelled", "unexpected"]) {
          const f = yield* fixture();
          const fiber = yield* Effect.forkChild(f.run());
          yield* Deferred.await(f.received);
          f.complete(outcome);
          const error = yield* Effect.flip(Fiber.join(fiber));
          expect(error.message).not.toContain("private fixture");
          expect(f.events.map(({ type }) => type)).toEqual(["device-code"]);
          expect(f.calls.at(-1)).toBe("close");
        }
      }),
  );

  it.effect("rejects a changed account, inactive plan or uncorroborated grant", () =>
    Effect.gen(function* () {
      for (const change of ["missing", "inactive", "changed-label", "during-refresh"]) {
        const f = yield* fixture();
        if (change === "inactive") f.state.active = false;
        if (change === "during-refresh") f.state.onRefresh = f.changed;
        const fiber = yield* Effect.forkChild(f.run());
        yield* Deferred.await(f.received);
        if (change === "missing") {
          f.complete("granted");
          yield* TestClock.adjust("11 seconds");
        } else {
          f.grant(change === "changed-label" ? { ...signedIn, label: "different" } : signedIn);
        }
        const result = yield* Effect.result(Fiber.join(fiber));
        expect(result._tag, change).toBe("Failure");
        if (change === "inactive" && result._tag === "Failure")
          expect(result.failure.issue).toContain("no active subscription");
        expect(f.calls.filter((method) => method === "refresh")).toHaveLength(
          change === "during-refresh" ? 2 : 1,
        );
        expect(f.events.some(({ type }) => type === "authenticated")).toBe(false);
      }
    }),
  );

  it.effect(
    "reconciles the original account on a disconnect after grant or uncertain cancellation",
    () =>
      Effect.gen(function* () {
        for (const granted of [true, false]) {
          const f = yield* fixture();
          f.state.cancelled = false;
          const fiber = yield* Effect.forkChild(f.run());
          yield* Deferred.await(f.received);
          if (granted) f.complete("granted");
          yield* Fiber.interrupt(fiber);
          expect(f.calls.filter((method) => method === "refresh")).toHaveLength(1);
          expect(f.calls.includes("account/loginCancel")).toBe(!granted);
          expect(f.events.some(({ type }) => type === "authenticated")).toBe(false);
        }
      }),
  );

  it.effect(
    "joins cancellation before native close on expiry, disconnect or owner replacement",
    () =>
      Effect.gen(function* () {
        for (const outcome of ["expire", "disconnect", "retire", "start-in-flight"]) {
          const scope = yield* Scope.make();
          const f = yield* fixture().pipe(Scope.provide(scope));
          f.state.holdStart = outcome === "start-in-flight";
          const fiber = yield* Effect.forkChild(f.run());
          yield* Deferred.await(f.state.holdStart ? f.issued : f.received);
          expect(f.control.isChangingAccount()).toBe(true);
          const overlap = yield* Effect.flip(f.run(logout));
          expect(overlap.issue).toContain("already in progress");
          if (outcome === "expire") {
            yield* TestClock.adjust("10 minutes");
            expect((yield* Effect.flip(Fiber.join(fiber))).issue).toContain("expired");
          } else if (outcome === "retire") {
            yield* Scope.close(scope, Exit.void);
            yield* Effect.flip(Fiber.join(fiber));
          } else yield* Fiber.interrupt(fiber);
          expect(f.calls).toEqual([
            "open",
            "account/read",
            "account/loginStart",
            "account/loginCancel",
            "close",
          ]);
          expect(f.control.isChangingAccount()).toBe(false);
          yield* Scope.close(scope, Exit.void);
        }
      }),
  );

  it.effect(
    "refuses mismatched generations and requires per-action consent to mutate a shared profile",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(true);
        yield* Effect.flip(f.run(logout));
        yield* Effect.flip(
          f.run({ ...login, confirmSharedMuseAccount: true, accountGeneration: "replaced" }),
        );
        expect(f.calls).toEqual([]);
        f.state.account = signedIn;
        yield* f.run({ ...logout, confirmSharedMuseAccount: true });
        expect(f.calls).toEqual([
          "open",
          "account/read",
          "account/logout",
          "account/read",
          "refresh",
          "close",
        ]);
        expect(f.events).toEqual([{ type: "signed-out" }]);
      }),
  );

  it.effect(
    "withholds sign-out on an uncertain or contradictory native result without replaying it",
    () =>
      Effect.gen(function* () {
        for (const outcome of [undefined, signedIn]) {
          const f = yield* fixture();
          f.state.account = signedIn;
          f.state.logout = outcome;
          yield* Effect.flip(f.run(logout));
          expect(f.calls.filter((method) => method === "account/logout")).toHaveLength(1);
          expect(f.calls.filter((method) => method === "refresh")).toHaveLength(1);
          expect(f.events).toEqual([]);
        }
      }),
  );

  it.effect("checks local and daemon sessions before opening and immediately before mutation", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.state.account = signedIn;
      f.state.busy = true;
      yield* Effect.flip(f.run(logout));
      f.state.busy = false;
      yield* Effect.flip(f.run(login, Effect.fail("private inventory failure")));
      yield* Effect.flip(f.run(logout, Effect.succeed(true)));
      expect(f.calls).toEqual([]);
      yield* Effect.flip(
        f.run(
          logout,
          Effect.sync(() => f.calls.includes("account/read")),
        ),
      );
      expect(f.calls).toEqual(["open", "account/read", "close"]);
    }),
  );
});
