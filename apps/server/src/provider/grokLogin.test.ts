// Expected paths must use the host drive and separator, independent of the provider.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as TestClock from "effect/testing/TestClock";
import * as Sink from "effect/Sink";
import type { ServerProviderDeviceLoginEvent } from "@cafecode/contracts";

import {
  GROK_LOGIN_ERRORS,
  grokLoginFailureMessage,
  makeGrokLogin,
  parseGrokDeviceLoginInstructions,
} from "./grokLogin.ts";

describe("parseGrokDeviceLoginInstructions", () => {
  it("extracts a validated xAI device-code URL and matching user code", () => {
    const sample = [
      "To sign in, open this URL in your browser:",
      "",
      "  https://accounts.x.ai/oauth2/device?user_code=AKRB-SC86",
      "",
      "Confirm this code in your browser:",
      "",
      "  AKRB-SC86",
      "",
      "Waiting for authorization...",
    ].join("\n");

    expect(parseGrokDeviceLoginInstructions(sample, { requireTerminator: true })).toEqual({
      type: "device-code",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=AKRB-SC86",
      userCode: "AKRB-SC86",
    });
  });

  it("rejects untrusted origins, control characters, and mismatched codes", () => {
    expect(
      parseGrokDeviceLoginInstructions(
        "https://evil.example/oauth2/device?user_code=ABCD-1234\nABCD-1234\n",
      ),
    ).toBeNull();
    expect(
      parseGrokDeviceLoginInstructions(
        "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\nWXYZ-9999\n",
      ),
    ).toBeNull();
    expect(parseGrokDeviceLoginInstructions("https://accounts.x.ai/oauth2/device\n")).toBeNull();
  });
});

const loginSpawner = (exitCode: Effect.Effect<number>, showCode: boolean) =>
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(42_001),
        exitCode: exitCode.pipe(Effect.map(ChildProcessSpawner.ExitCode)),
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: showCode
          ? Stream.make(
              "To sign in:\n  https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\n  ABCD-1234\n",
            ).pipe(Stream.encodeText)
          : Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

const ready = { status: "ready", auth: { status: "authenticated" } } as const;
describe("makeGrokLogin", () => {
  for (const [snapshot, failure] of [
    [ready, undefined],
    [{ status: "error", auth: { status: "unknown" } }, GROK_LOGIN_ERRORS.unverified],
    [{ status: "warning", auth: { status: "unauthenticated" } }, GROK_LOGIN_ERRORS.signedOut],
    [{ status: "error", auth: { status: "authenticated" } }, GROK_LOGIN_ERRORS.unverified],
  ] as const) {
    it.effect(
      `requires a ready account after approval (${snapshot.status}, ${snapshot.auth.status})`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            let refreshed = 0;
            const allowExit = yield* Deferred.make<number>();
            const login = yield* makeGrokLogin({
              binaryPath: "grok",
              homePath: "/tmp/grok-private",
              environment: {},
              spawner: loginSpawner(Deferred.await(allowExit), true),
              hasSessions: Effect.succeed(false),
              refresh: Effect.sync(() => {
                refreshed += 1;
                return snapshot;
              }),
            });
            const events: Array<ServerProviderDeviceLoginEvent> = [];
            const run = login.loginDeviceCode(Effect.succeed(false)).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  events.push(event);
                  if (event.type === "device-code") {
                    expect(refreshed).toBe(0);
                    yield* Deferred.succeed(allowExit, 0);
                  }
                }),
              ),
            );
            if (failure) {
              expect(grokLoginFailureMessage(yield* Effect.flip(run))).toBe(failure);
            } else {
              yield* run;
            }
            expect(events).toEqual([
              {
                type: "device-code",
                verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234",
                userCode: "ABCD-1234",
              },
              { type: "checking-account" },
              ...(failure ? [] : [{ type: "authenticated" as const }]),
            ] satisfies ReadonlyArray<ServerProviderDeviceLoginEvent>);
            expect(refreshed).toBe(1);
          }),
        ),
    );
  }

  it.effect("checks a promptless exit without racing the original code deadline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const login = yield* makeGrokLogin({
          binaryPath: "grok",
          environment: {},
          spawner: loginSpawner(Effect.succeed(0), false),
          hasSessions: Effect.succeed(false),
          refresh: Effect.sleep("40 seconds").pipe(Effect.as(ready)),
        });
        const events: string[] = [];
        const fiber = yield* login.loginDeviceCode(Effect.succeed(false)).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              events.push(event.type);
              if (event.type === "checking-account") yield* Deferred.succeed(checking, undefined);
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(checking);
        yield* TestClock.adjust("31 seconds");
        expect(events).toEqual(["checking-account"]);
        yield* TestClock.adjust("9 seconds");
        yield* Fiber.join(fiber);
        expect(events).toEqual(["checking-account", "authenticated"]);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("refuses login when the Grok account has active sessions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawner = ChildProcessSpawner.make(() => Effect.die("should not spawn"));
        const login = yield* makeGrokLogin({
          binaryPath: "grok",
          environment: {},
          spawner,
          hasSessions: Effect.succeed(true),
          refresh: Effect.die("should not refresh"),
        });
        const error = yield* login
          .loginDeviceCode(Effect.succeed(false))
          .pipe(Stream.runCollect, Effect.flip);
        expect(grokLoginFailureMessage(error)).toBe(GROK_LOGIN_ERRORS.busy);
      }),
    ),
  );

  it.effect("expands ~/... homePath and account GROK_HOME in the login child environment", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // os.homedir reads USERPROFILE on Windows, even when HOME is present.
        const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
        const previousHome = process.env[homeKey];
        const tempHome = NodePath.resolve("/tmp/cafe-grok-login-home");
        process.env[homeKey] = tempHome;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousHome === undefined) {
              delete process.env[homeKey];
            } else {
              process.env[homeKey] = previousHome;
            }
          }),
        );

        const spawned: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly env: Record<string, string | undefined> | undefined;
        }> = [];
        const capturingSpawner = ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") {
            spawned.push({
              command: command.command,
              args: command.args,
              env: command.options.env,
            });
          }
          return loginSpawner(Effect.succeed(0), false).spawn(command);
        });

        const loginFromConfig = yield* makeGrokLogin({
          binaryPath: "grok",
          homePath: "~/grok-login",
          environment: { GROK_HOME: "~/grok-env" },
          spawner: capturingSpawner,
          hasSessions: Effect.succeed(false),
          refresh: Effect.succeed(ready),
        });
        yield* Stream.runDrain(loginFromConfig.loginDeviceCode(Effect.succeed(false)));

        const loginFromEnv = yield* makeGrokLogin({
          binaryPath: "grok",
          homePath: "",
          environment: { GROK_HOME: "~/grok-env" },
          spawner: capturingSpawner,
          hasSessions: Effect.succeed(false),
          refresh: Effect.succeed(ready),
        });
        yield* Stream.runDrain(loginFromEnv.loginDeviceCode(Effect.succeed(false)));

        expect(spawned).toHaveLength(2);
        expect(spawned[0]?.command).toBe("grok");
        expect(spawned[0]?.args).toEqual(["--no-auto-update", "login", "--device-auth"]);
        expect(spawned[0]?.env?.GROK_HOME).toBe(NodePath.join(tempHome, "grok-login"));
        expect(spawned[1]?.args).toEqual(["--no-auto-update", "login", "--device-auth"]);
        expect(spawned[1]?.env?.GROK_HOME).toBe(NodePath.join(tempHome, "grok-env"));
      }),
    ),
  );
});
