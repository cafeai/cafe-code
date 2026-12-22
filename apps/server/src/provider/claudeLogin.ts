import type {
  ServerProviderDeviceLoginEvent,
  ServerProviderLoginMethod,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { ChildProcessSpawner } from "effect/unstable/process";

import { ProviderAdapterValidationError } from "./Errors.ts";
import { terminateProbeChild } from "./providerSnapshot.ts";
import { makeWindowsSafeCommand } from "./windowsCommand.ts";

export const CLAUDE_LOGIN_ERRORS = {
  pending: "Claude sign-in is already in progress.",
  busy: "Close this account's Cafe chats before changing its native sign-in.",
  account:
    "Could not verify Claude's account status. Refresh this provider before trying sign-in again.",
  start: "Could not start Claude sign-in. Try again or run claude auth login in a terminal.",
  url: "Claude CLI returned an invalid sign-in link. Update Claude Code before trying again.",
  code: "Enter the authorization code from the browser.",
  expired: "This Claude sign-in attempt is no longer active. Close this dialog and try again.",
  failed: "Claude sign-in did not complete. Check the authorization code or try again.",
  timeout: "Claude sign-in timed out. Start again to get a new sign-in link.",
} as const;

const STARTUP_TIMEOUT_MS = 30_000;
const HANDOVER_WAIT_TIMEOUT_MS = 5_000;
const HUMAN_CODE_TIMEOUT_MS = 10 * 60_000;
const EXCHANGE_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 32_768;
const MAX_URL_LENGTH = 4_096;
const MAX_CODE_LENGTH = 4_096;

const ALLOWED_AUTH_PATHS = new Map<string, string>([
  ["https://claude.ai", "/oauth/authorize"],
  ["https://claude.com", "/cai/oauth/authorize"],
  ["https://platform.claude.com", "/oauth/authorize"],
  ["https://console.anthropic.com", "/oauth/authorize"],
]);

const invalid = (issue: string) =>
  new ProviderAdapterValidationError({ provider: "claudeAgent", operation: "login", issue });

function stripTrailingUrlPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)'"\]>]+$/u, "");
}

export function claudeLoginArgs(loginMethod?: ServerProviderLoginMethod): ReadonlyArray<string> {
  switch (loginMethod) {
    case "console":
      return ["auth", "login", "--console"];
    case "sso":
      return ["auth", "login", "--sso"];
    case "claudeai":
    case undefined:
      return ["auth", "login", "--claudeai"];
  }
}

/** Validate a Claude Code OAuth authorization link. Never project OAuth state,
 * PKCE parameters or pasted codes into public snapshots or logs. */
export function claudeOAuthAuthorizationUrl(
  text: string,
  options?: { readonly requireTerminator?: boolean },
): string | null {
  const pattern = options?.requireTerminator
    ? /https:\/\/[^\s<>"'`()[\]{}]+(?=\s)/gu
    : /https:\/\/[^\s<>"'`()[\]{}]+/gu;
  const matches = text.match(pattern);
  if (!matches) return null;
  for (const rawMatch of matches) {
    const candidate = stripTrailingUrlPunctuation(rawMatch);
    // oxlint-disable-next-line no-control-regex -- Refuse control bytes before parsing a provider-authored browser target.
    if (candidate.length > MAX_URL_LENGTH || /[\u0000-\u0020\u007f]/u.test(candidate)) continue;
    try {
      const url = new URL(candidate);
      if (
        ALLOWED_AUTH_PATHS.get(url.origin) === url.pathname &&
        !url.username &&
        !url.password &&
        !url.hash &&
        url.search.length > 1
      ) {
        return url.href;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function normalizeSubmittedClaudeLoginCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CODE_LENGTH) return null;
  // oxlint-disable-next-line no-control-regex -- Refuse line breaks and control bytes before writing to native child stdin.
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  return trimmed;
}

export function claudeLoginFailureMessage(error: unknown): string {
  // Preserve nominal local error classification here; structural wire lookalikes must not acquire this control/recovery outcome.
  // @effect-diagnostics-next-line instanceOfSchema:off
  return error instanceof ProviderAdapterValidationError &&
    error.provider === "claudeAgent" &&
    error.operation === "login" &&
    Object.values(CLAUDE_LOGIN_ERRORS).some((issue) => issue === error.issue)
    ? error.issue
    : CLAUDE_LOGIN_ERRORS.start;
}

function stripBrowserSuppression(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1" };
  for (const [key, value] of Object.entries(next)) {
    if (key.toUpperCase() === "BROWSER" && value?.trim().toLowerCase() === "none") {
      delete next[key];
    }
  }
  return next;
}

function withBrowserSuppressed(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "BROWSER")),
    BROWSER: "none",
    NO_COLOR: "1",
  };
}

const watchAuthOutput = Effect.fn("claudeLogin.watchAuthOutput")(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  const authUrlFound = yield* Deferred.make<string>();
  let capturedBytes = 0;
  let capturedText = "";

  const makeChunkConsumer = () => {
    const decoder = new TextDecoder("utf-8");
    return (chunk: Uint8Array) =>
      Effect.gen(function* () {
        if (capturedBytes < MAX_OUTPUT_BYTES) {
          const remaining = MAX_OUTPUT_BYTES - capturedBytes;
          const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
          capturedBytes += slice.byteLength;
          capturedText += decoder.decode(slice, { stream: true });
        }
        const url = claudeOAuthAuthorizationUrl(capturedText, {
          requireTerminator: true,
        });
        if (url) yield* Deferred.succeed(authUrlFound, url);
      });
  };

  const stdoutFiber = yield* Stream.runForEach(child.stdout, makeChunkConsumer()).pipe(
    Effect.ignore,
    Effect.forkScoped,
  );
  const stderrFiber = yield* Stream.runForEach(child.stderr, makeChunkConsumer()).pipe(
    Effect.ignore,
    Effect.forkScoped,
  );

  const joinOutput = Fiber.join(stdoutFiber).pipe(
    Effect.andThen(Fiber.join(stderrFiber)),
    Effect.timeout("1 second"),
    Effect.ignore,
  );

  const awaitInitialOutcome = () =>
    Effect.raceFirst(
      Deferred.await(authUrlFound).pipe(Effect.map((url) => ({ _tag: "url" as const, url }))),
      child.exitCode.pipe(
        Effect.tap(() => Fiber.join(stdoutFiber).pipe(Effect.ignore)),
        Effect.tap(() => Fiber.join(stderrFiber).pipe(Effect.ignore)),
        Effect.map((code) => ({ _tag: "exited" as const, code })),
      ),
    );

  return {
    awaitInitialOutcome,
    joinOutput,
    hasHttpsOutput: () => /https:\/\//u.test(capturedText),
  };
});

export interface ClaudeLoginRefreshResult {
  readonly authenticated: boolean;
}

/** Native browser + remote/code OAuth sign-in driven by `claude auth login`.
 * Local sign-in allows Claude Code to open the user's browser directly with its
 * loopback listener so authorization finishes automatically with one click.
 * Remote or explicit-option sign-in suppresses server browser launches and
 * streams the checked OAuth URL to the client dialog for manual code paste. */
export const makeClaudeLogin = Effect.fn("makeClaudeLogin")(function* (options: {
  readonly binaryPath: string;
  readonly resolveLoginEnvironment: Effect.Effect<NodeJS.ProcessEnv>;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly hasSessions: Effect.Effect<boolean>;
  readonly onLoginSucceeded: Effect.Effect<void>;
  readonly refresh: Effect.Effect<ClaudeLoginRefreshResult>;
}) {
  const instanceScope = yield* Effect.scope;
  const retired = yield* Deferred.make<never, ProviderAdapterValidationError>();
  yield* Effect.addFinalizer(() => Deferred.fail(retired, invalid(CLAUDE_LOGIN_ERRORS.start)));

  interface ActiveLoginAttempt {
    cancelling: boolean;
    readonly done: Deferred.Deferred<void>;
  }
  let activeAttempt: ActiveLoginAttempt | undefined;
  let activeSubmission:
    | {
        readonly loginId: string;
        readonly submitted: Deferred.Deferred<string>;
      }
    | undefined;

  const makeAttemptReleaser = (attempt: ActiveLoginAttempt) => () => {
    attempt.cancelling = true;
    if (activeAttempt === attempt) {
      activeAttempt = undefined;
    }
    Deferred.doneUnsafe(attempt.done, Effect.void);
  };

  // An attempt that is already cancelling hands over once its exact child
  // cleanup finishes; a genuinely active attempt is refused immediately.
  const acquireAttempt = (
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    isCancelled?: () => boolean,
  ): Effect.Effect<ActiveLoginAttempt, ProviderAdapterValidationError> =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + HANDOVER_WAIT_TIMEOUT_MS;
      while (true) {
        if (isCancelled?.()) {
          return yield* Effect.interrupt;
        }
        const current = activeAttempt;
        if (!current) {
          const next: ActiveLoginAttempt = {
            cancelling: false,
            done: Deferred.makeUnsafe<void>(),
          };
          activeAttempt = next;
          return next;
        }
        if (!current.cancelling) {
          return yield* invalid(CLAUDE_LOGIN_ERRORS.pending);
        }
        const remainingMs = deadline - (yield* Clock.currentTimeMillis);
        if (remainingMs <= 0) {
          return yield* invalid(CLAUDE_LOGIN_ERRORS.pending);
        }
        const handedOver = yield* restore(
          Deferred.await(current.done).pipe(Effect.timeoutOption(remainingMs)),
        );
        if (Option.isNone(handedOver)) {
          return yield* invalid(CLAUDE_LOGIN_ERRORS.pending);
        }
      }
    });

  const assertIdle = <SessionError>(hasOwnedSessions: Effect.Effect<boolean, SessionError>) =>
    Effect.gen(function* () {
      if (
        (yield* options.hasSessions) ||
        (yield* hasOwnedSessions.pipe(
          Effect.timeout(15_000),
          Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.account)),
        ))
      ) {
        return yield* invalid(CLAUDE_LOGIN_ERRORS.busy);
      }
    });

  const submitLoginCode = (input: { readonly loginId: string; readonly code: string }) =>
    Effect.gen(function* () {
      const normalized = normalizeSubmittedClaudeLoginCode(input.code);
      if (!normalized) return yield* invalid(CLAUDE_LOGIN_ERRORS.code);
      const current = activeSubmission;
      if (!current || current.loginId !== input.loginId) {
        return yield* invalid(CLAUDE_LOGIN_ERRORS.expired);
      }
      const accepted = yield* Deferred.succeed(current.submitted, normalized);
      if (!accepted) return yield* invalid(CLAUDE_LOGIN_ERRORS.expired);
      if (activeSubmission === current) activeSubmission = undefined;
    });

  const spawnLoginChild = Effect.fn("claudeLogin.spawnLoginChild")(function* (input: {
    readonly loginMethod?: ServerProviderLoginMethod | undefined;
    readonly suppressBrowser: boolean;
  }) {
    const cwd = yield* options.fs
      .makeTempDirectoryScoped({ prefix: "cafecode-claude-login-" })
      .pipe(Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.start)));
    const loginEnv = yield* options.resolveLoginEnvironment.pipe(
      Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.start)),
    );
    const command = yield* Effect.try({
      try: () =>
        makeWindowsSafeCommand(options.binaryPath, [...claudeLoginArgs(input.loginMethod)], {
          cwd,
          env: input.suppressBrowser
            ? withBrowserSuppressed(loginEnv)
            : stripBrowserSuppression(loginEnv),
          extendEnv: false,
          stdin: "pipe",
        }),
      catch: () => invalid(CLAUDE_LOGIN_ERRORS.start),
    });
    return yield* options.spawner
      .spawn(command)
      .pipe(Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.start)));
  });

  const login = <SessionError>(
    hasOwnedSessions: Effect.Effect<boolean, SessionError> = Effect.succeed(false),
    loginOptions?: { readonly loginMethod?: ServerProviderLoginMethod },
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const attempt = yield* acquireAttempt(restore);
        const releaseAttempt = makeAttemptReleaser(attempt);
        const acknowledged = yield* Deferred.make<
          "authenticated" | "started",
          ProviderAdapterValidationError
        >();
        const worker = Effect.gen(function* () {
          let immediateAuthenticated = false;
          yield* Effect.gen(function* () {
            yield* assertIdle(hasOwnedSessions);
            const child = yield* spawnLoginChild({
              loginMethod: loginOptions?.loginMethod,
              suppressBrowser: false,
            });

            yield* Effect.gen(function* () {
              const output = yield* watchAuthOutput(child);
              const initialOutcome = yield* output.awaitInitialOutcome().pipe(
                Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.start)),
                Effect.timeoutOrElse({
                  duration: STARTUP_TIMEOUT_MS,
                  orElse: () => Effect.fail(invalid(CLAUDE_LOGIN_ERRORS.start)),
                }),
              );

              if (initialOutcome._tag === "exited") {
                if (Number(initialOutcome.code) === 0) {
                  yield* options.onLoginSucceeded.pipe(Effect.ignore);
                  yield* options.refresh.pipe(Effect.ignore);
                  immediateAuthenticated = true;
                  return;
                }
                return yield* invalid(
                  output.hasHttpsOutput() ? CLAUDE_LOGIN_ERRORS.url : CLAUDE_LOGIN_ERRORS.start,
                );
              }

              yield* Deferred.succeed(acknowledged, "started");

              const exitCode = yield* child.exitCode.pipe(
                Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.failed)),
                Effect.timeoutOrElse({
                  duration: HUMAN_CODE_TIMEOUT_MS,
                  orElse: () => Effect.fail(invalid(CLAUDE_LOGIN_ERRORS.timeout)),
                }),
              );
              yield* output.joinOutput;

              if (Number(exitCode) !== 0) {
                return yield* invalid(CLAUDE_LOGIN_ERRORS.failed);
              }
              yield* options.onLoginSucceeded.pipe(Effect.ignore);
              yield* options.refresh.pipe(Effect.ignore);
            }).pipe(
              Effect.ensuring(
                Effect.suspend(() => {
                  attempt.cancelling = true;
                  return terminateProbeChild(child, "250 millis");
                }),
              ),
            );
          }).pipe(Effect.scoped);

          if (immediateAuthenticated) {
            releaseAttempt();
            yield* Deferred.succeed(acknowledged, "authenticated");
          }
        }).pipe(
          Effect.ensuring(Effect.sync(releaseAttempt)),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const error = invalid(claudeLoginFailureMessage(Cause.squash(cause)));
              yield* Deferred.fail(acknowledged, error);
              if (Cause.hasInterrupts(cause)) return yield* Effect.interrupt;
            }),
          ),
        );

        const fiber = yield* Effect.forkIn(worker, instanceScope);
        return yield* restore(Deferred.await(acknowledged).pipe(Effect.timeout(60_000))).pipe(
          Effect.mapError((error) => invalid(claudeLoginFailureMessage(error))),
          Effect.onError(() =>
            Effect.suspend(() => {
              attempt.cancelling = true;
              return Fiber.interrupt(fiber);
            }),
          ),
        );
      }),
    );

  const loginDeviceCode = <SessionError>(
    hasOwnedSessions: Effect.Effect<boolean, SessionError>,
    loginOptions?: {
      readonly forceLogin?: boolean;
      readonly loginMethod?: ServerProviderLoginMethod;
    },
  ) =>
    Stream.callback<ServerProviderDeviceLoginEvent, ProviderAdapterValidationError>(
      (queue) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          let streamCancelled = false;
          let ownAttempt: ActiveLoginAttempt | undefined;
          const worker = Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const attempt = yield* acquireAttempt(restore, () => streamCancelled);
              ownAttempt = attempt;
              const releaseAttempt = makeAttemptReleaser(attempt);
              let authenticated = false;
              yield* restore(
                Effect.gen(function* () {
                  yield* assertIdle(hasOwnedSessions);
                  const child = yield* spawnLoginChild({
                    loginMethod: loginOptions?.loginMethod,
                    suppressBrowser: true,
                  });

                  yield* Effect.gen(function* () {
                    const output = yield* watchAuthOutput(child);
                    const codeDeferred = yield* Deferred.make<string>();

                    const initialOutcome = yield* output
                      .awaitInitialOutcome()
                      .pipe(Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.start)));

                    const completeRefresh = Effect.gen(function* () {
                      yield* options.onLoginSucceeded.pipe(Effect.ignore);
                      const refreshed = yield* options.refresh.pipe(
                        Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.failed)),
                      );
                      if (refreshed.authenticated) {
                        authenticated = true;
                        return;
                      }
                      return yield* invalid(CLAUDE_LOGIN_ERRORS.failed);
                    });

                    if (initialOutcome._tag === "exited") {
                      if (Number(initialOutcome.code) === 0) {
                        yield* options.onLoginSucceeded.pipe(Effect.ignore);
                        const refreshed = yield* options.refresh.pipe(
                          Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.account)),
                        );
                        if (refreshed.authenticated) {
                          authenticated = true;
                          return;
                        }
                        return yield* invalid(CLAUDE_LOGIN_ERRORS.start);
                      }
                      return yield* invalid(
                        output.hasHttpsOutput()
                          ? CLAUDE_LOGIN_ERRORS.url
                          : CLAUDE_LOGIN_ERRORS.start,
                      );
                    }

                    const loginId = globalThis.crypto.randomUUID();
                    const submission = { loginId, submitted: codeDeferred };
                    activeSubmission = submission;

                    const waitResult = yield* Effect.gen(function* () {
                      yield* Deferred.succeed(started, undefined);
                      yield* Queue.offer(queue, {
                        type: "oauth-code",
                        loginId,
                        authorizationUrl: initialOutcome.url,
                      });
                      return yield* Effect.raceFirst(
                        Deferred.await(codeDeferred).pipe(
                          Effect.map((code) => ({ _tag: "code" as const, code })),
                        ),
                        child.exitCode.pipe(
                          Effect.map((code) => ({ _tag: "exited" as const, code: Number(code) })),
                        ),
                      ).pipe(
                        Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.failed)),
                        Effect.timeoutOrElse({
                          duration: HUMAN_CODE_TIMEOUT_MS,
                          orElse: () => Effect.fail(invalid(CLAUDE_LOGIN_ERRORS.timeout)),
                        }),
                      );
                    }).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          if (activeSubmission === submission) activeSubmission = undefined;
                        }),
                      ),
                    );

                    if (waitResult._tag === "exited") {
                      yield* output.joinOutput;
                      if (waitResult.code !== 0) {
                        return yield* invalid(CLAUDE_LOGIN_ERRORS.failed);
                      }
                      yield* completeRefresh;
                      return;
                    }

                    yield* Stream.run(
                      Stream.encodeText(Stream.make(`${waitResult.code}\n`)),
                      child.stdin,
                    ).pipe(Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.failed)));

                    const exitCode = yield* child.exitCode.pipe(
                      Effect.mapError(() => invalid(CLAUDE_LOGIN_ERRORS.failed)),
                      Effect.timeoutOrElse({
                        duration: EXCHANGE_TIMEOUT_MS,
                        orElse: () => Effect.fail(invalid(CLAUDE_LOGIN_ERRORS.timeout)),
                      }),
                    );
                    yield* output.joinOutput;

                    if (Number(exitCode) !== 0) {
                      return yield* invalid(CLAUDE_LOGIN_ERRORS.failed);
                    }
                    yield* completeRefresh;
                  }).pipe(
                    Effect.ensuring(
                      Effect.suspend(() => {
                        attempt.cancelling = true;
                        return terminateProbeChild(child, "250 millis");
                      }),
                    ),
                  );
                }).pipe(Effect.scoped),
              ).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    activeSubmission = undefined;
                    releaseAttempt();
                  }),
                ),
              );

              if (authenticated) {
                yield* restore(Deferred.succeed(started, undefined));
                yield* restore(Queue.offer(queue, { type: "authenticated" }));
              }
            }),
          );

          const startupDeadline = Effect.sleep(STARTUP_TIMEOUT_MS).pipe(
            Effect.andThen(Deferred.isDone(started)),
            Effect.flatMap((acknowledged) =>
              acknowledged ? Effect.never : Effect.fail(invalid(CLAUDE_LOGIN_ERRORS.start)),
            ),
          );
          const fiber = yield* Effect.forkIn(
            Effect.raceFirst(worker, startupDeadline).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Queue.fail(queue, invalid(claudeLoginFailureMessage(Cause.squash(cause)))),
              ),
              Effect.andThen(Queue.end(queue)),
            ),
            instanceScope,
          );
          yield* Effect.addFinalizer(() =>
            Effect.suspend(() => {
              streamCancelled = true;
              if (ownAttempt) ownAttempt.cancelling = true;
              return Fiber.interrupt(fiber);
            }),
          );
        }).pipe(Effect.uninterruptible),
      { bufferSize: 2 },
    ).pipe(Stream.interruptWhen(Deferred.await(retired)));

  return { login, loginDeviceCode, submitLoginCode };
});
