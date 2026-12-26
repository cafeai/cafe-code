import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ServerProviderDeviceLoginEvent } from "@cafecode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  CLAUDE_LOGIN_ERRORS,
  claudeLoginArgs,
  claudeLoginFailureMessage,
  claudeOAuthAuthorizationUrl,
  makeClaudeLogin,
  normalizeSubmittedClaudeLoginCode,
} from "./claudeLogin.ts";
import { ProviderAdapterValidationError } from "./Errors.ts";

const VALID_CLAUDEAI_URL = "https://claude.ai/oauth/authorize?z-opaqueState12345";
const VALID_CONSOLE_URL = "https://platform.claude.com/oauth/authorize?T-opaqueState12345";
const VALID_SSO_URL = "https://claude.com/cai/oauth/authorize?code=true&state=abc&login_method=sso";

function makeFixtureSpawner(
  native: ChildProcessSpawner.ChildProcessSpawner["Service"],
  script: string,
  extraEnv?: Record<string, string>,
  onLaunch?: (command: ChildProcess.StandardCommand) => void,
) {
  return ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
      return native.spawn(command);
    }
    onLaunch?.(command);
    return native.spawn(
      ChildProcess.make(process.execPath, ["-e", script, ...command.args], {
        ...command.options,
        env: {
          ...command.options.env,
          CAFE_TEST_CLAUDE_URL: VALID_CLAUDEAI_URL,
          CAFE_TEST_CONSOLE_URL: VALID_CONSOLE_URL,
          ...extraEnv,
        },
      }),
    );
  });
}

describe("claude login helpers", () => {
  it("builds exact CLI login arguments for each sign-in method", () => {
    expect(claudeLoginArgs()).toEqual(["auth", "login", "--claudeai"]);
    expect(claudeLoginArgs("claudeai")).toEqual(["auth", "login", "--claudeai"]);
    expect(claudeLoginArgs("console")).toEqual(["auth", "login", "--console"]);
    expect(claudeLoginArgs("sso")).toEqual(["auth", "login", "--sso"]);
  });

  it("validates allowlisted Anthropic OAuth URLs and rejects unsafe or mismatched URLs", () => {
    expect(claudeOAuthAuthorizationUrl(`Visit:\n${VALID_CLAUDEAI_URL}\n`)).toBe(VALID_CLAUDEAI_URL);
    expect(claudeOAuthAuthorizationUrl(VALID_CLAUDEAI_URL, { requireTerminator: true })).toBeNull();
    expect(
      claudeOAuthAuthorizationUrl(`${VALID_CLAUDEAI_URL}\n`, { requireTerminator: true }),
    ).toBe(VALID_CLAUDEAI_URL);
    expect(claudeOAuthAuthorizationUrl(`${VALID_CONSOLE_URL}.`)).toBe(VALID_CONSOLE_URL);
    expect(claudeOAuthAuthorizationUrl(VALID_SSO_URL)).toBe(VALID_SSO_URL);
    expect(
      claudeOAuthAuthorizationUrl("https://console.anthropic.com/oauth/authorize?code=true"),
    ).toBe("https://console.anthropic.com/oauth/authorize?code=true");

    expect(claudeOAuthAuthorizationUrl("https://evil.example/oauth/authorize?x=1")).toBeNull();
    expect(claudeOAuthAuthorizationUrl("https://claude.ai/login?next=1")).toBeNull();
    expect(claudeOAuthAuthorizationUrl("https://claude.ai/oauth/authorize")).toBeNull();
    expect(claudeOAuthAuthorizationUrl(`${VALID_CLAUDEAI_URL}#frag`)).toBeNull();
    expect(claudeOAuthAuthorizationUrl("https://user@claude.ai/oauth/authorize?x=1")).toBeNull();
  });

  it("normalizes submitted authorization codes and refuses control characters or empty input", () => {
    expect(normalizeSubmittedClaudeLoginCode("  code-123#state-456  ")).toBe("code-123#state-456");
    expect(normalizeSubmittedClaudeLoginCode("   ")).toBeNull();
    expect(normalizeSubmittedClaudeLoginCode("abc\ndef")).toBeNull();
    expect(normalizeSubmittedClaudeLoginCode("abc\u0007def")).toBeNull();
    expect(normalizeSubmittedClaudeLoginCode("x".repeat(4097))).toBeNull();
  });

  it("maps only nominal Claude login errors to specific messages", () => {
    expect(
      claudeLoginFailureMessage(
        new ProviderAdapterValidationError({
          provider: "claudeAgent",
          operation: "login",
          issue: CLAUDE_LOGIN_ERRORS.busy,
        }),
      ),
    ).toBe(CLAUDE_LOGIN_ERRORS.busy);
    expect(
      claudeLoginFailureMessage(
        new ProviderAdapterValidationError({
          provider: "claudeAgent",
          operation: "login",
          issue: "arbitrary untrusted message",
        }),
      ),
    ).toBe(CLAUDE_LOGIN_ERRORS.start);
  });
});

describe("makeClaudeLogin", () => {
  it.live(
    "launches local browser login without BROWSER=none, runs callbacks on completion, and handles already-signed-in exits",
    () =>
      Effect.gen(function* () {
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;
        const loginInput = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle["stdin"]>();
        const refreshed = yield* Deferred.make<void>();
        let succeededCalls = 0;
        let refreshCalls = 0;
        const launches: Array<{ args: ReadonlyArray<string>; browser: string | undefined }> = [];

        const script = `
          const mode = process.env.CAFE_TEST_MODE;
          if (mode === "already") {
            process.exit(0);
          }
          if (mode === "fail") {
            process.stderr.write("login refused\\n");
            process.exit(1);
          }
          const url = process.env.CAFE_TEST_CLAUDE_URL;
          process.stdout.write("Opening browser to sign in…\\n" + url + "\\n");
          process.stdin.once("data", () => process.exit(0));
        `;

        const runWithMode = (mode: string) =>
          Effect.gen(function* () {
            const fixture = makeFixtureSpawner(native, script, { CAFE_TEST_MODE: mode }, (cmd) =>
              launches.push({
                args: cmd.args,
                browser: cmd.options.env?.BROWSER,
              }),
            );
            const spawner = ChildProcessSpawner.make((command) =>
              fixture
                .spawn(command)
                .pipe(Effect.tap((child) => Deferred.succeed(loginInput, child.stdin))),
            );
            return yield* makeClaudeLogin({
              binaryPath: process.execPath,
              resolveLoginEnvironment: Effect.succeed({
                HOME: "/tmp/claude-home",
                BROWSER: "none",
              }),
              spawner,
              fs,
              hasSessions: Effect.succeed(false),
              onLoginSucceeded: Effect.sync(() => {
                succeededCalls++;
              }),
              refresh: Effect.gen(function* () {
                refreshCalls++;
                yield* Deferred.succeed(refreshed, undefined);
                return { authenticated: true };
              }),
            });
          });

        const normalLogin = yield* runWithMode("normal");
        const outcome = yield* normalLogin.login(Effect.succeed(false));
        expect(outcome).toBe("started");
        expect(launches[0]?.args).toEqual(["auth", "login", "--claudeai"]);
        expect(launches[0]?.browser).toBeUndefined();

        // Concurrent login while the background process is still alive must fail with pending.
        const concurrentError = yield* normalLogin.login(Effect.succeed(false)).pipe(Effect.flip);
        expect(claudeLoginFailureMessage(concurrentError)).toBe(CLAUDE_LOGIN_ERRORS.pending);

        // Allow the fixture to exit only after checking the pending login.
        yield* Stream.run(
          Stream.encodeText(Stream.make("finish\n")),
          yield* Deferred.await(loginInput),
        );
        yield* Deferred.await(refreshed);
        expect(succeededCalls).toBe(1);
        expect(refreshCalls).toBe(1);

        // Already-authenticated early exit 0 reports authenticated immediately.
        const alreadyLogin = yield* runWithMode("already");
        expect(yield* alreadyLogin.login(Effect.succeed(false))).toBe("authenticated");
        expect(succeededCalls).toBe(2);
        expect(refreshCalls).toBe(2);

        // Active sessions block login with busy.
        expect(
          claudeLoginFailureMessage(
            yield* alreadyLogin.login(Effect.succeed(true)).pipe(Effect.flip),
          ),
        ).toBe(CLAUDE_LOGIN_ERRORS.busy);

        // Non-zero early exit fails with start.
        const failedLogin = yield* runWithMode("fail");
        expect(
          claudeLoginFailureMessage(
            yield* failedLogin.login(Effect.succeed(false)).pipe(Effect.flip),
          ),
        ).toBe(CLAUDE_LOGIN_ERRORS.start);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "suppresses server browser in loginDeviceCode, respects loginMethod flags, submits codes, and allows automatic callback completion",
    () =>
      Effect.gen(function* () {
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;
        let succeededCalls = 0;
        let refreshCalls = 0;
        const launches: Array<{
          args: ReadonlyArray<string>;
          browser: string | undefined;
        }> = [];

        const script = `
          const { createInterface } = require("node:readline");
          const isConsole = process.argv.includes("--console");
          const url = isConsole ? process.env.CAFE_TEST_CONSOLE_URL : process.env.CAFE_TEST_CLAUDE_URL;
          const split = Math.floor(url.length / 2);
          process.stdout.write("Visit:\\n" + url.slice(0, split));
          setTimeout(() => {
            process.stdout.write(url.slice(split) + "\\nPaste code here if prompted > ");
          }, 20);
          if (process.env.CAFE_TEST_AUTO_COMPLETE === "1") {
            setTimeout(() => process.exit(0), 90);
          } else {
            createInterface({ input: process.stdin }).once("line", (line) => {
              if (line.trim() === "valid-auth-code") {
                console.log("Login succeeded");
                process.exit(0);
              }
              console.error("Invalid code");
              process.exit(1);
            });
          }
        `;

        const manualLogin = yield* makeClaudeLogin({
          binaryPath: process.execPath,
          resolveLoginEnvironment: Effect.succeed({ HOME: "/tmp/claude-remote" }),
          spawner: makeFixtureSpawner(native, script, undefined, (cmd) =>
            launches.push({ args: cmd.args, browser: cmd.options.env?.BROWSER }),
          ),
          fs,
          hasSessions: Effect.succeed(false),
          onLoginSucceeded: Effect.sync(() => {
            succeededCalls++;
          }),
          refresh: Effect.sync(() => {
            refreshCalls++;
            return { authenticated: true };
          }),
        });

        const events: ServerProviderDeviceLoginEvent[] = [];
        const gotOAuth = yield* Deferred.make<{ loginId: string; authorizationUrl: string }>();
        const fiber = yield* manualLogin
          .loginDeviceCode(Effect.succeed(false), { loginMethod: "console" })
          .pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                events.push(event);
                if (event.type === "oauth-code") {
                  yield* Deferred.succeed(gotOAuth, {
                    loginId: event.loginId,
                    authorizationUrl: event.authorizationUrl,
                  });
                }
              }),
            ),
            Effect.forkChild,
          );

        const oauth = yield* Deferred.await(gotOAuth);
        expect(oauth.authorizationUrl).toBe(VALID_CONSOLE_URL);
        expect(launches[0]).toEqual({
          args: ["auth", "login", "--console"],
          browser: "none",
        });

        // Wrong loginId must fail with expired without consuming the active attempt.
        expect(
          claudeLoginFailureMessage(
            yield* manualLogin
              .submitLoginCode({ loginId: "wrong-id", code: "valid-auth-code" })
              .pipe(Effect.flip),
          ),
        ).toBe(CLAUDE_LOGIN_ERRORS.expired);

        yield* manualLogin.submitLoginCode({ loginId: oauth.loginId, code: " valid-auth-code " });

        // Replaying the consumed loginId must fail with expired.
        expect(
          claudeLoginFailureMessage(
            yield* manualLogin
              .submitLoginCode({ loginId: oauth.loginId, code: "valid-auth-code" })
              .pipe(Effect.flip),
          ),
        ).toBe(CLAUDE_LOGIN_ERRORS.expired);

        yield* Fiber.join(fiber);
        expect(events).toEqual([
          { type: "oauth-code", loginId: oauth.loginId, authorizationUrl: VALID_CONSOLE_URL },
          { type: "authenticated" },
        ]);
        expect(succeededCalls).toBe(1);
        expect(refreshCalls).toBe(1);

        // Callback completion without code submission also emits authenticated.
        const autoLogin = yield* makeClaudeLogin({
          binaryPath: process.execPath,
          resolveLoginEnvironment: Effect.succeed({ HOME: "/tmp/claude-auto" }),
          spawner: makeFixtureSpawner(native, script, { CAFE_TEST_AUTO_COMPLETE: "1" }, (cmd) =>
            launches.push({ args: cmd.args, browser: cmd.options.env?.BROWSER }),
          ),
          fs,
          hasSessions: Effect.succeed(false),
          onLoginSucceeded: Effect.sync(() => {
            succeededCalls++;
          }),
          refresh: Effect.sync(() => {
            refreshCalls++;
            return { authenticated: true };
          }),
        });
        const autoEvents: ServerProviderDeviceLoginEvent[] = [];
        yield* autoLogin.loginDeviceCode(Effect.succeed(false), { loginMethod: "sso" }).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              autoEvents.push(event);
            }),
          ),
        );
        expect(launches[1]).toEqual({
          args: ["auth", "login", "--sso"],
          browser: "none",
        });
        expect(autoEvents[0]?.type).toBe("oauth-code");
        expect(autoEvents[1]).toEqual({ type: "authenticated" });
        expect(succeededCalls).toBe(2);
        expect(refreshCalls).toBe(2);

        // Interruption cleans up and releases the pending lock cleanly.
        const hangLogin = yield* makeClaudeLogin({
          binaryPath: process.execPath,
          resolveLoginEnvironment: Effect.succeed({}),
          spawner: makeFixtureSpawner(native, script),
          fs,
          hasSessions: Effect.succeed(false),
          onLoginSucceeded: Effect.void,
          refresh: Effect.succeed({ authenticated: true }),
        });
        const gotHangOAuth = yield* Deferred.make<string>();
        const hangFiber = yield* hangLogin.loginDeviceCode(Effect.succeed(false)).pipe(
          Stream.runForEach((event) =>
            event.type === "oauth-code"
              ? Deferred.succeed(gotHangOAuth, event.loginId)
              : Effect.void,
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(gotHangOAuth);
        yield* Fiber.interrupt(hangFiber);
        // After interruption, the pending lock is freed so a subsequent attempt checks sessions normally.
        expect(
          claudeLoginFailureMessage(
            yield* hangLogin
              .loginDeviceCode(Effect.succeed(true))
              .pipe(Stream.runCollect, Effect.flip),
          ),
        ).toBe(CLAUDE_LOGIN_ERRORS.busy);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "hands over method switches while the old login child is exiting, refuses concurrent active logins, and handles rapid switches and cancelled waiters",
    () =>
      Effect.gen(function* () {
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;

        // Fake CLI that emits the method-specific OAuth URL and takes ~120ms to
        // exit after receiving SIGTERM, matching a real CLI during shutdown.
        const slowExitScript = `
          const isConsole = process.argv.includes("--console");
          const isSso = process.argv.includes("--sso");
          const url = isConsole
            ? process.env.CAFE_TEST_CONSOLE_URL
            : isSso
              ? process.env.CAFE_TEST_SSO_URL
              : process.env.CAFE_TEST_CLAUDE_URL;
          process.on("SIGTERM", () => {
            setTimeout(() => process.exit(0), 120);
          });
          process.stdout.write("Visit:\\n" + url + "\\n");
          setInterval(() => {}, 1000);
        `;

        const launches: Array<{
          readonly args: ReadonlyArray<string>;
          readonly exited: Deferred.Deferred<void>;
          readonly killStarted: Deferred.Deferred<void>;
        }> = [];
        let activeChildren = 0;
        let maxConcurrentChildren = 0;

        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
            return native.spawn(command);
          }
          const exited = Deferred.makeUnsafe<void>();
          const killStarted = Deferred.makeUnsafe<void>();
          launches.push({ args: command.args, exited, killStarted });
          return Effect.gen(function* () {
            activeChildren += 1;
            if (activeChildren > maxConcurrentChildren) {
              maxConcurrentChildren = activeChildren;
            }
            const handle = yield* native.spawn(
              ChildProcess.make(process.execPath, ["-e", slowExitScript, ...command.args], {
                ...command.options,
                env: {
                  ...command.options.env,
                  CAFE_TEST_CLAUDE_URL: VALID_CLAUDEAI_URL,
                  CAFE_TEST_CONSOLE_URL: VALID_CONSOLE_URL,
                  CAFE_TEST_SSO_URL: VALID_SSO_URL,
                },
              }),
            );
            yield* handle.exitCode.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  activeChildren -= 1;
                  Deferred.doneUnsafe(exited, Effect.void);
                }),
              ),
              Effect.forkScoped,
            );
            return ChildProcessSpawner.makeHandle({
              pid: handle.pid,
              exitCode: handle.exitCode,
              isRunning: handle.isRunning,
              kill: (opts) =>
                Effect.sync(() => {
                  Deferred.doneUnsafe(killStarted, Effect.void);
                }).pipe(Effect.andThen(handle.kill(opts))),
              unref: handle.unref,
              stdin: handle.stdin,
              stdout: handle.stdout,
              stderr: handle.stderr,
              all: handle.all,
              getInputFd: (fd) => handle.getInputFd(fd),
              getOutputFd: (fd) => handle.getOutputFd(fd),
            });
          });
        });

        const claudeLogin = yield* makeClaudeLogin({
          binaryPath: process.execPath,
          resolveLoginEnvironment: Effect.succeed({ HOME: "/tmp/claude-switch" }),
          spawner,
          fs,
          hasSessions: Effect.succeed(false),
          onLoginSucceeded: Effect.void,
          refresh: Effect.succeed({ authenticated: true }),
        });

        const startDeviceStream = (loginMethod: "claudeai" | "console" | "sso") =>
          Effect.gen(function* () {
            const gotUrl = yield* Deferred.make<string, unknown>();
            const fiber = yield* claudeLogin
              .loginDeviceCode(Effect.succeed(false), { loginMethod })
              .pipe(
                Stream.runForEach((event) =>
                  event.type === "oauth-code"
                    ? Deferred.succeed(gotUrl, event.authorizationUrl)
                    : Effect.void,
                ),
                Effect.tapError((error) => Deferred.fail(gotUrl, error)),
                Effect.forkChild,
              );
            return { fiber, gotUrl };
          });

        // 1. Start claudeai, then verify an active concurrent attempt is still refused at once.
        const first = yield* startDeviceStream("claudeai");
        expect(yield* Deferred.await(first.gotUrl)).toBe(VALID_CLAUDEAI_URL);
        expect(launches).toHaveLength(1);

        expect(
          claudeLoginFailureMessage(
            yield* claudeLogin
              .loginDeviceCode(Effect.succeed(false), { loginMethod: "console" })
              .pipe(Stream.runCollect, Effect.flip),
          ),
        ).toBe(CLAUDE_LOGIN_ERRORS.pending);
        expect(
          claudeLoginFailureMessage(
            yield* claudeLogin
              .login(Effect.succeed(false), { loginMethod: "console" })
              .pipe(Effect.flip),
          ),
        ).toBe(CLAUDE_LOGIN_ERRORS.pending);
        expect(launches).toHaveLength(1);

        // 2. Switch immediately while the first child is still exiting after SIGTERM.
        const firstInterrupt = yield* Effect.forkChild(Fiber.interrupt(first.fiber));
        yield* Deferred.await(launches[0]!.killStarted);
        expect(yield* Deferred.isDone(launches[0]!.exited)).toBe(false);

        const second = yield* startDeviceStream("console");
        expect(yield* Deferred.await(second.gotUrl)).toBe(VALID_CONSOLE_URL);
        expect(yield* Deferred.isDone(launches[0]!.exited)).toBe(true);
        expect(launches).toHaveLength(2);
        expect(launches[1]!.args).toEqual(["auth", "login", "--console"]);
        expect(maxConcurrentChildren).toBe(1);
        yield* Fiber.join(firstInterrupt);

        // 3. Three rapid switches while the second child is exiting: only the last one runs.
        const secondInterrupt = yield* Effect.forkChild(Fiber.interrupt(second.fiber));
        yield* Deferred.await(launches[1]!.killStarted);
        expect(yield* Deferred.isDone(launches[1]!.exited)).toBe(false);

        const rapid1 = yield* startDeviceStream("sso");
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(rapid1.fiber);

        const rapid2 = yield* startDeviceStream("claudeai");
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(rapid2.fiber);

        const rapid3 = yield* startDeviceStream("sso");
        expect(yield* Deferred.await(rapid3.gotUrl)).toBe(VALID_SSO_URL);
        expect(yield* Deferred.isDone(launches[1]!.exited)).toBe(true);
        expect(launches).toHaveLength(3);
        expect(launches[2]!.args).toEqual(["auth", "login", "--sso"]);
        expect(maxConcurrentChildren).toBe(1);
        yield* Fiber.join(secondInterrupt);

        // 4. Cancelling a waiter during handover leaves no stuck state for a later sign-in.
        const thirdInterrupt = yield* Effect.forkChild(Fiber.interrupt(rapid3.fiber));
        yield* Deferred.await(launches[2]!.killStarted);
        const cancelledWaiter = yield* startDeviceStream("console");
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(cancelledWaiter.fiber);
        yield* Fiber.join(thirdInterrupt);

        const afterCancelledWaiter = yield* startDeviceStream("claudeai");
        expect(yield* Deferred.await(afterCancelledWaiter.gotUrl)).toBe(VALID_CLAUDEAI_URL);
        expect(launches).toHaveLength(4);
        expect(maxConcurrentChildren).toBe(1);

        // 5. `login` also hands over cleanly when the prior attempt is cancelling.
        const fourthInterrupt = yield* Effect.forkChild(
          Fiber.interrupt(afterCancelledWaiter.fiber),
        );
        yield* Deferred.await(launches[3]!.killStarted);
        expect(yield* Deferred.isDone(launches[3]!.exited)).toBe(false);

        const browserOutcome = yield* claudeLogin.login(Effect.succeed(false), {
          loginMethod: "console",
        });
        expect(browserOutcome).toBe("started");
        expect(yield* Deferred.isDone(launches[3]!.exited)).toBe(true);
        expect(launches).toHaveLength(5);
        expect(launches[4]!.args).toEqual(["auth", "login", "--console"]);
        expect(maxConcurrentChildren).toBe(1);
        yield* Fiber.join(fourthInterrupt);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
