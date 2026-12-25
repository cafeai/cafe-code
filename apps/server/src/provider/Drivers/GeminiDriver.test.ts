// @effect-diagnostics nodeBuiltinImport:off
import { fileURLToPath } from "node:url";

import {
  ProviderInstanceId,
  ThreadId,
  type ServerProviderDeviceLoginEvent,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { ServerConfig } from "../../config.ts";
import { prepareProviderHome, resolveProviderProfileAdmission } from "../debugProviderProfile.ts";
import { clearLatestProviderVersionCacheForTests } from "../providerMaintenance.ts";
import { GeminiDriver, geminiQuotaSourceFromStat } from "./GeminiDriver.ts";

const makeManifestHttpClient = (latestVersion: string | null) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          latestVersion === null
            ? new Response("Unavailable", { status: 503 })
            : Response.json({ version: latestVersion }),
        ),
      ),
    ),
  );

const configLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "cafecode-gemini-driver-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, makeManifestHttpClient(null))));

afterEach(() => {
  clearLatestProviderVersionCacheForTests();
});
const fixture = fileURLToPath(new URL("../testUtils/geminiAcpFixture.cjs", import.meta.url));

it.live(
  "shares the tool home while using one private profile for every Gemini command and refusing foreign resume",
  () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const { cwd } = yield* ServerConfig;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "cafe-gemini-private-fixture-",
      });
      const toolHome = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-gemini-tools-" });
      const instanceId = ProviderInstanceId.make("private-gemini");
      const profile = { baseDir, dataProfile: "debug" as const };
      const config = { ...GeminiDriver.defaultConfig(), binaryPath: process.execPath };
      const admission = resolveProviderProfileAdmission({
        instanceId,
        profile,
        config,
        enabled: true,
        entry: {
          driver: GeminiDriver.driverKind,
          nativeHomeMode: "private",
          debugStateSharing: true,
        },
        baseEnvironment: { HOME: toolHome, XDG_CONFIG_HOME: toolHome, GEMINI_API_KEY: "ambient" },
      });
      if (admission.kind !== "admitted" || !admission.nativeHome) {
        throw new Error("Expected a private Gemini profile");
      }
      const { nativeHome, processEnvironment } = admission;
      yield* Effect.promise(() => prepareProviderHome(profile, nativeHome));
      const launches: Array<{ args: ReadonlyArray<string>; forceFile: string | undefined }> = [];
      let version = "1.5.15";
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        if (!command.args.includes("--version")) {
          assert.equal(command.options.env?.HOME, toolHome);
          assert.equal(command.options.env?.XDG_CONFIG_HOME, toolHome);
          assert.isUndefined(command.options.env?.GEMINI_API_KEY);
          launches.push({
            args: command.args,
            forceFile: command.options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
          });
        }
        return native.spawn(
          ChildProcess.make(command.command, [fixture, ...command.args], {
            ...command.options,
            env: { ...command.options.env, CAFE_GEMINI_FIXTURE_NATIVE_VERSION: version },
          }),
        );
      });
      const instance = yield* GeminiDriver.create({
        instanceId,
        displayName: undefined,
        nativeHome,
        processEnvironment,
        enabled: true,
        environment: [],
        config,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const unqualified = yield* instance.snapshot.refresh;
      assert.include(
        unqualified.message ?? "",
        "Private Antigravity homes require Antigravity CLI 1.5.16 or newer",
      );
      assert.isUndefined(unqualified.authActions);
      assert.deepEqual(launches, []);

      const threadId = ThreadId.make("private-gemini-thread");
      const start = {
        threadId,
        cwd,
        runtimeMode: "full-access",
        modelSelection: { instanceId, model: "gemini-4-neon" },
      } as const;
      const foreignResume = yield* instance.adapter
        .startSession({
          ...start,
          resumeCursor: { version: 1, instanceId, threadId, cwd, sessionId: "unscoped-native-id" },
        })
        .pipe(Effect.flip);
      assert.include(foreignResume.message, "another native provider home");
      assert.deepEqual(launches, []);

      version = "1.5.16";
      const ready = yield* instance.snapshot.refresh;
      assert.equal(ready.auth.status, "authenticated");
      assert.isDefined(ready.accountRateLimits);

      version = "1.5.28";
      const newerReady = yield* instance.snapshot.refresh;
      assert.equal(newerReady.version, "1.5.28");
      assert.equal(newerReady.auth.status, "authenticated");
      assert.isDefined(newerReady.accountRateLimits);
      const gotOAuth = yield* Deferred.make<string>();
      const login = yield* instance.adapter.loginDeviceCode!(Effect.succeed(false)).pipe(
        Stream.runForEach((event) =>
          event.type === "oauth-code" ? Deferred.succeed(gotOAuth, event.loginId) : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* instance.adapter.submitLoginCode!({
        loginId: yield* Deferred.await(gotOAuth),
        code: "valid-code",
      });
      yield* Fiber.join(login);
      const opened = yield* instance.adapter.startSession(start);
      assert.property(opened.resumeCursor, "nativeHomeScope");
      yield* instance.adapter.stopSession(threadId);
      yield* instance.adapter.startSession({ ...start, resumeCursor: opened.resumeCursor });
      yield* instance.adapter.stopSession(threadId);
      assert.isTrue(launches.some(({ args }) => args.includes("--login")));
      assert.isTrue(launches.some(({ args }) => args.includes("--print")));
      assert.isTrue(launches.some(({ args }) => args.includes("--status")));
      for (const { args, forceFile } of launches) {
        const homeIndex = args.indexOf("--gemini_dir");
        assert.isAtLeast(homeIndex, 0);
        assert.equal(args[homeIndex + 1], nativeHome);
        assert.equal(forceFile, "1");
      }
    }).pipe(Effect.provide(configLayer)),
);

it.live("preserves historical Gemini quota until fresh usage or a conclusive sign-in refusal", () =>
  Effect.gen(function* () {
    const native = yield* ChildProcessSpawner.ChildProcessSpawner;
    let ide = false;
    let catalogErrorCode: number | undefined;
    let usageReplyCommand = "usage";
    let remainingFraction = 0.4;
    let startedAcp = 0;
    const spawner = ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
        return native.spawn(command);
      }
      if (command.args[0] === "acp") startedAcp++;
      const args =
        ide && command.args[0] === "--version"
          ? ["-e", 'console.log("1.107.0\\n3ab42ef\\narm64")']
          : [fixture, ...command.args];
      return native.spawn(
        ChildProcess.make(command.command, args, {
          ...command.options,
          env: {
            ...command.options.env,
            CAFE_GEMINI_FIXTURE_REPLY_COMMAND: usageReplyCommand,
            CAFE_GEMINI_FIXTURE_COMMANDS: "true",
            CAFE_GEMINI_FIXTURE_QUOTA_FRACTION: String(remainingFraction),
            ...(catalogErrorCode === undefined
              ? {}
              : { CAFE_GEMINI_FIXTURE_CATALOG_ERROR_CODE: String(catalogErrorCode) }),
          },
        }),
      );
    });
    const instance = yield* GeminiDriver.create({
      instanceId: ProviderInstanceId.make("test-antigravity"),
      displayName: undefined,
      enabled: true,
      environment: [],
      processEnvironment: { CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.16" },
      config: { ...GeminiDriver.defaultConfig(), binaryPath: process.execPath },
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const ready = yield* instance.snapshot.refresh;
    assert.equal(ready.version, "1.5.16");
    assert.deepEqual(ready.slashCommands, [{ name: "compact" }]);
    assert.equal(ready.auth.status, "authenticated");
    assert.deepEqual(
      ready.models.map((model) => model.slug),
      ["gemini-4-neon"],
    );
    assert.equal(startedAcp, 1);
    assert.deepEqual(ready.accountRateLimits?.rateLimitsByLimitId, {
      "gemini-5h": {
        limitId: "gemini-5h",
        limitName: "Gemini Models",
        primary: {
          usedPercent: 60,
          windowDurationMins: 300,
          resetsAt: Date.parse("2026-11-21T07:00:00Z") / 1_000,
        },
        secondary: {
          usedPercent: 25,
          windowDurationMins: 10_080,
          resetsAt: Date.parse("2026-11-24T22:16:37Z") / 1_000,
        },
      },
      "3p-5h": {
        limitId: "3p-5h",
        limitName: "Claude and GPT Models",
        primary: {
          usedPercent: 85,
          windowDurationMins: 300,
          resetsAt: Date.parse("2026-11-21T08:00:00Z") / 1_000,
        },
      },
    });

    usageReplyCommand = "stats";
    assert.isDefined(instance.snapshot.refreshAccountUsage);
    const staleQuota = yield* instance.snapshot.refreshAccountUsage!;
    assert.equal(staleQuota.auth.status, "authenticated");
    assert.deepEqual(staleQuota.accountRateLimits, { ...ready.accountRateLimits!, stale: true });
    assert.equal(startedAcp, 1, "an account usage refresh must not open a new ACP session");

    catalogErrorCode = -32603;
    const inconclusiveStatus = yield* instance.snapshot.refresh;
    assert.equal(inconclusiveStatus.auth.status, "unknown");
    assert.equal(inconclusiveStatus.version, "1.5.16");
    assert.deepEqual(inconclusiveStatus.models, []);
    assert.deepEqual(inconclusiveStatus.accountRateLimits, staleQuota.accountRateLimits);

    catalogErrorCode = undefined;
    usageReplyCommand = "usage";
    remainingFraction = 0.5;
    const recovered = yield* instance.snapshot.refresh;
    assert.isUndefined(recovered.accountRateLimits?.stale);
    assert.equal(recovered.accountRateLimits?.rateLimits.primary?.usedPercent, 50);

    catalogErrorCode = -32000;
    const signedOut = yield* instance.snapshot.refresh;
    assert.equal(signedOut.auth.status, "unauthenticated");
    assert.isUndefined(signedOut.accountRateLimits);

    catalogErrorCode = undefined;
    usageReplyCommand = "stats";
    const signedInAgain = yield* instance.snapshot.refresh;
    assert.equal(signedInAgain.auth.status, "authenticated");
    assert.isUndefined(signedInAgain.accountRateLimits);

    ide = true;
    const unavailable = yield* instance.snapshot.refresh;
    assert.equal(unavailable.status, "error");
    assert.isNull(unavailable.version);
    assert.deepEqual(unavailable.models, []);
    assert.equal(startedAcp, 5);
  }).pipe(Effect.provide(configLayer)),
);

it.live(
  "surfaces Gemini verification-required state without leaking the URL into snapshots and supports headless login",
  () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const verificationUrl =
        "https://accounts.google.com/v3/signin/challenge/verify?continue=https%3A%2F%2Fantigravity.google";
      let catalogErrorCode: number | undefined = -32000;
      let catalogErrorMessage: string | undefined =
        `Verify your account to continue. ${verificationUrl}`;
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        return native.spawn(
          ChildProcess.make(command.command, [fixture, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              ...(catalogErrorCode === undefined
                ? {}
                : { CAFE_GEMINI_FIXTURE_CATALOG_ERROR_CODE: String(catalogErrorCode) }),
              ...(catalogErrorMessage === undefined
                ? {}
                : { CAFE_GEMINI_FIXTURE_CATALOG_ERROR_MESSAGE: catalogErrorMessage }),
            },
          }),
        );
      });
      const instance = yield* GeminiDriver.create({
        instanceId: ProviderInstanceId.make("test-antigravity-login"),
        displayName: undefined,
        enabled: true,
        environment: [],
        processEnvironment: { CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.16" },
        config: { ...GeminiDriver.defaultConfig(), binaryPath: process.execPath },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const needsVerification = yield* instance.snapshot.refresh;
      assert.equal(needsVerification.auth.status, "unauthenticated");
      assert.deepEqual(needsVerification.authActions, {
        login: true,
        deviceCodeLogin: true,
        verificationRequired: true,
      });
      assert.include(needsVerification.message ?? "", "additional verification");
      assert.notInclude(needsVerification.message ?? "", verificationUrl);

      // Opening verification when verification is pending refreshes directly without forcing OAuth.
      const directEvents: ServerProviderDeviceLoginEvent[] = [];
      yield* instance.adapter.loginDeviceCode!(Effect.succeed(true)).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            directEvents.push(event);
          }),
        ),
      );
      assert.deepEqual(directEvents, [{ type: "verification-required", verificationUrl }]);

      // Explicit account switch (forceLogin) still runs headless OAuth and surfaces verification if still required.
      const events: ServerProviderDeviceLoginEvent[] = [];
      const gotOAuth = yield* Deferred.make<string>();
      const loginFiber = yield* instance.adapter.loginDeviceCode!(Effect.succeed(false), {
        forceLogin: true,
      }).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "oauth-code") yield* Deferred.succeed(gotOAuth, event.loginId);
          }),
        ),
        Effect.forkChild,
      );
      const loginId = yield* Deferred.await(gotOAuth);
      yield* instance.adapter.submitLoginCode!({ loginId, code: "valid-code" });
      yield* Fiber.join(loginFiber);

      assert.equal(events.length, 2);
      assert.equal(events[0]?.type, "oauth-code");
      assert.deepEqual(events[1], { type: "verification-required", verificationUrl });

      // Once verified, refreshing or opening verification completes as authenticated.
      catalogErrorCode = undefined;
      catalogErrorMessage = undefined;
      const verifiedEvents: ServerProviderDeviceLoginEvent[] = [];
      yield* instance.adapter.loginDeviceCode!(Effect.succeed(false)).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            verifiedEvents.push(event);
          }),
        ),
      );
      assert.deepEqual(verifiedEvents, [{ type: "authenticated" }]);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "detects Gemini account verification required by headless /usage even when ACP model discovery succeeds",
  () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const verificationUrl =
        "https://accounts.google.com/v3/signin/continue?plt=fresh-token&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";
      let usageErrorMessage: string | undefined =
        `Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n\nPlease verify your account in your browser to continue:\n${verificationUrl}`;
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        return native.spawn(
          ChildProcess.make(command.command, [fixture, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              ...(usageErrorMessage === undefined
                ? {}
                : { CAFE_GEMINI_FIXTURE_USAGE_ERROR_MESSAGE: usageErrorMessage }),
            },
          }),
        );
      });
      const instance = yield* GeminiDriver.create({
        instanceId: ProviderInstanceId.make("test-antigravity-usage-verify"),
        displayName: undefined,
        enabled: true,
        environment: [],
        processEnvironment: { CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.16" },
        config: { ...GeminiDriver.defaultConfig(), binaryPath: process.execPath },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const needsVerification = yield* instance.snapshot.refresh;
      assert.equal(needsVerification.status, "warning");
      assert.equal(needsVerification.auth.status, "unauthenticated");
      assert.equal(needsVerification.version, "1.5.16");
      assert.deepEqual(needsVerification.models, []);
      assert.isUndefined(needsVerification.accountRateLimits);
      assert.deepEqual(needsVerification.authActions, {
        login: true,
        deviceCodeLogin: true,
        verificationRequired: true,
      });
      assert.include(needsVerification.message ?? "", "additional verification");
      assert.notInclude(needsVerification.message ?? "", verificationUrl);

      // Direct verification fetches a fresh verification URL without requiring idle sessions or OAuth.
      const events: ServerProviderDeviceLoginEvent[] = [];
      yield* instance.adapter.loginDeviceCode!(Effect.succeed(true)).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ),
      );
      assert.deepEqual(events, [{ type: "verification-required", verificationUrl }]);

      // Once verified in the browser, refreshing recovers models and quota cleanly.
      usageErrorMessage = undefined;
      const verified = yield* instance.snapshot.refresh;
      assert.equal(verified.status, "ready");
      assert.equal(verified.auth.status, "authenticated");
      assert.isDefined(verified.accountRateLimits);
      assert.deepEqual(verified.authActions, { login: true, deviceCodeLogin: true });
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "sets runtimeCapabilities.cafeSecrets only after live discovery confirms systemPrompt.append",
  () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      let supportsSystemPromptAppend = false;
      let catalogErrorCode: number | undefined;
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        return native.spawn(
          ChildProcess.make(command.command, [fixture, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              ...(supportsSystemPromptAppend
                ? { CAFE_GEMINI_FIXTURE_SUPPORTS_SYSTEM_PROMPT_APPEND: "true" }
                : {}),
              ...(catalogErrorCode === undefined
                ? {}
                : { CAFE_GEMINI_FIXTURE_CATALOG_ERROR_CODE: String(catalogErrorCode) }),
            },
          }),
        );
      });
      const instance = yield* GeminiDriver.create({
        instanceId: ProviderInstanceId.make("test-antigravity-secrets-cap"),
        displayName: undefined,
        enabled: true,
        environment: [],
        processEnvironment: { CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.28" },
        config: { ...GeminiDriver.defaultConfig(), binaryPath: process.execPath },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const initial = yield* instance.snapshot.getSnapshot;
      assert.isUndefined(initial.runtimeCapabilities?.cafeSecrets);

      const olderCli = yield* instance.snapshot.refresh;
      assert.equal(olderCli.status, "ready");
      assert.equal(olderCli.runtimeCapabilities?.cafeSecrets, false);

      supportsSystemPromptAppend = true;
      const supportedCli = yield* instance.snapshot.refresh;
      assert.equal(supportedCli.status, "ready");
      assert.equal(supportedCli.runtimeCapabilities?.cafeSecrets, true);

      catalogErrorCode = -32603;
      const failedProbe = yield* instance.snapshot.refresh;
      assert.equal(failedProbe.status, "error");
      assert.isUndefined(failedProbe.runtimeCapabilities?.cafeSecrets);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "reads signed-in email and tier on 1.5.28+, degrades gracefully on status failure, and clears stale quota across account changes",
  () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const nativeHome = yield* fs.makeTempDirectoryScoped({
        prefix: "cafe-gemini-email-fixture-",
      });
      let version = "1.5.27";
      let accountEmail: string | undefined = "alice@example.com";
      let tierName: string | undefined = "Google AI Ultra";
      let loginStatusExitCode: string | undefined;
      let usageReplyCommand = "usage";
      let usageErrorMessage: string | undefined;
      const loginStatusLaunches: Array<{
        readonly args: ReadonlyArray<string>;
        readonly forceFile: string | undefined;
      }> = [];

      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        if (command.args.includes("login") && command.args.includes("--status")) {
          loginStatusLaunches.push({
            args: command.args,
            forceFile: command.options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
          });
        }
        return native.spawn(
          ChildProcess.make(command.command, [fixture, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              CAFE_GEMINI_FIXTURE_NATIVE_VERSION: version,
              CAFE_GEMINI_FIXTURE_REPLY_COMMAND: usageReplyCommand,
              ...(accountEmail !== undefined
                ? { CAFE_GEMINI_FIXTURE_ACCOUNT_EMAIL: accountEmail }
                : {}),
              ...(tierName !== undefined ? { CAFE_GEMINI_FIXTURE_TIER_NAME: tierName } : {}),
              ...(loginStatusExitCode !== undefined
                ? { CAFE_GEMINI_FIXTURE_LOGIN_STATUS_EXIT_CODE: loginStatusExitCode }
                : {}),
              ...(usageErrorMessage !== undefined
                ? { CAFE_GEMINI_FIXTURE_USAGE_ERROR_MESSAGE: usageErrorMessage }
                : {}),
            },
          }),
        );
      });

      const instance = yield* GeminiDriver.create({
        instanceId: ProviderInstanceId.make("test-antigravity-email"),
        displayName: undefined,
        nativeHome,
        enabled: true,
        environment: [],
        config: { ...GeminiDriver.defaultConfig(), binaryPath: process.execPath },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      // Before 1.5.28: skip login --status, still surface tier label from ACP session/new.
      const pre1528 = yield* instance.snapshot.refresh;
      assert.equal(pre1528.auth.status, "authenticated");
      assert.isUndefined(pre1528.auth.email);
      assert.equal(pre1528.auth.label, "Google AI Ultra");
      assert.deepEqual(loginStatusLaunches, []);

      // On 1.5.28+: populates auth.email and auth.label, passing --gemini_dir before login --status.
      version = "1.5.28";
      const aliceReady = yield* instance.snapshot.refresh;
      assert.equal(aliceReady.auth.status, "authenticated");
      assert.equal(aliceReady.auth.email, "alice@example.com");
      assert.equal(aliceReady.auth.label, "Google AI Ultra");
      assert.isDefined(aliceReady.accountRateLimits);
      assert.isUndefined(aliceReady.accountRateLimits?.stale);
      assert.lengthOf(loginStatusLaunches, 1);
      const loginLaunch = loginStatusLaunches[0]!;
      const homeIndex = loginLaunch.args.indexOf("--gemini_dir");
      const loginIndex = loginLaunch.args.indexOf("login");
      assert.isAtLeast(homeIndex, 0);
      assert.equal(loginLaunch.args[homeIndex + 1], nativeHome);
      assert.isAbove(loginIndex, homeIndex);
      assert.equal(loginLaunch.forceFile, "1");

      // Polling refreshAccountUsage must not spawn login --status and retains Alice's stale quota.
      usageReplyCommand = "stats";
      const aliceStalePoll = yield* instance.snapshot.refreshAccountUsage!;
      assert.equal(aliceStalePoll.auth.email, "alice@example.com");
      assert.equal(aliceStalePoll.accountRateLimits?.stale, true);
      assert.lengthOf(loginStatusLaunches, 1);

      // Full refresh while still Alice and /usage still inconclusive retains Alice's stale quota.
      const aliceStaleRefresh = yield* instance.snapshot.refresh;
      assert.equal(aliceStaleRefresh.auth.email, "alice@example.com");
      assert.equal(aliceStaleRefresh.accountRateLimits?.stale, true);
      assert.lengthOf(loginStatusLaunches, 2);

      // Account switches to Bob while /usage stays inconclusive: must clear Alice's stale quota.
      accountEmail = "bob@example.com";
      tierName = "Google AI Pro";
      const bobInconclusive = yield* instance.snapshot.refresh;
      assert.equal(bobInconclusive.auth.status, "authenticated");
      assert.equal(bobInconclusive.auth.email, "bob@example.com");
      assert.equal(bobInconclusive.auth.label, "Google AI Pro");
      assert.isUndefined(bobInconclusive.accountRateLimits);
      assert.lengthOf(loginStatusLaunches, 3);

      // Graceful degradation when login --status fails while ACP succeeds.
      loginStatusExitCode = "1";
      const withoutEmail = yield* instance.snapshot.refresh;
      assert.equal(withoutEmail.auth.status, "authenticated");
      assert.isUndefined(withoutEmail.auth.email);
      assert.equal(withoutEmail.auth.label, "Google AI Pro");
      assert.lengthOf(loginStatusLaunches, 4);

      // Verification-required from /usage skips login --status and omits email and tier label.
      loginStatusExitCode = undefined;
      usageErrorMessage =
        "Verify your account: https://accounts.google.com/v3/signin/continue?plt=fresh-token";
      const verificationRequired = yield* instance.snapshot.refresh;
      assert.equal(verificationRequired.auth.status, "unauthenticated");
      assert.isUndefined(verificationRequired.auth.email);
      assert.isUndefined(verificationRequired.auth.label);
      assert.isTrue(verificationRequired.authActions?.verificationRequired);
      assert.lengthOf(loginStatusLaunches, 4);
    }).pipe(Effect.provide(configLayer)),
);

it("preserves exact 64-bit Windows NTFS File IDs when identifying the Gemini quota source", () => {
  const cli = { binaryPath: "C:\\Users\\Alice\\bin\\agy.exe", version: "1.5.28" };
  // NTFS 64-bit File ID: (MFT_sequence << 48) | fileRef — exceeds Number.MAX_SAFE_INTEGER.
  const firstNtfsIno = (512n << 48n) | 123_456n;
  const adjacentNtfsIno = firstNtfsIno + 1n;
  assert.isTrue(firstNtfsIno > BigInt(Number.MAX_SAFE_INTEGER));
  // Demonstrating why JS Number loses precision for these two distinct NTFS File IDs:
  assert.equal(Number(firstNtfsIno), Number(adjacentNtfsIno));

  const firstSource = geminiQuotaSourceFromStat(cli, {
    isFile: () => true,
    dev: 0x1a2b3c4dn,
    ino: firstNtfsIno,
    mtimeNs: 1_776_000_000_000_000_123n,
    size: 42_000_000n,
  });
  const secondSource = geminiQuotaSourceFromStat(cli, {
    isFile: () => true,
    dev: 0x1a2b3c4dn,
    ino: adjacentNtfsIno,
    mtimeNs: 1_776_000_000_000_000_123n,
    size: 42_000_000n,
  });

  assert.isNotNull(firstSource);
  assert.isNotNull(secondSource);
  assert.notEqual(firstSource, secondSource);

  // Node 24's promise bigint stat returns signed 64-bit ints on Windows, so
  // MFT sequences >= 32768 produce negative bigint `ino` values.
  const signedHighBitFirst = BigInt.asIntN(64, (32_768n << 48n) | 123_456n);
  const signedHighBitAdjacent = BigInt.asIntN(64, (32_768n << 48n) | 123_457n);
  const signedMaxSequence = BigInt.asIntN(64, (65_535n << 48n) | 123_456n);
  assert.isTrue(signedHighBitFirst < 0n);
  assert.isTrue(signedMaxSequence < 0n);

  const signedFirstSource = geminiQuotaSourceFromStat(cli, {
    isFile: () => true,
    dev: 0x1a2b3c4dn,
    ino: signedHighBitFirst,
    mtimeNs: 1_776_000_000_000_000_123n,
    size: 42_000_000n,
  });
  const signedAdjacentSource = geminiQuotaSourceFromStat(cli, {
    isFile: () => true,
    dev: 0x1a2b3c4dn,
    ino: signedHighBitAdjacent,
    mtimeNs: 1_776_000_000_000_000_123n,
    size: 42_000_000n,
  });
  const signedMaxSource = geminiQuotaSourceFromStat(cli, {
    isFile: () => true,
    dev: 0x1a2b3c4dn,
    ino: signedMaxSequence,
    mtimeNs: 1_776_000_000_000_000_123n,
    size: 42_000_000n,
  });
  assert.isNotNull(signedFirstSource);
  assert.isNotNull(signedAdjacentSource);
  assert.isNotNull(signedMaxSource);
  assert.notEqual(signedFirstSource, signedAdjacentSource);
  assert.notEqual(signedFirstSource, signedMaxSource);

  assert.isNull(
    geminiQuotaSourceFromStat(cli, {
      isFile: () => false,
      dev: 1n,
      ino: firstNtfsIno,
      mtimeNs: 1_776_000_000_000_000_123n,
      size: 42_000_000n,
    }),
  );
  assert.isNull(
    geminiQuotaSourceFromStat(cli, {
      isFile: () => true,
      dev: 1n,
      ino: 0n,
      mtimeNs: 1_776_000_000_000_000_123n,
      size: 42_000_000n,
    }),
  );
});

it.live(
  "enriches Gemini snapshots with release-manifest version advisories and reports version on unauthenticated and private-home-unsupported failures",
  () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const tempRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "cafecode-gemini-advisory-",
      });
      const instanceId = ProviderInstanceId.make("gemini-advisory");
      let version = "1.5.28";
      let authRequired = false;
      const quotaLaunches: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        if (command.args.includes("/usage")) quotaLaunches.push(command.args);
        else assert.notInclude(command.args, "--no-server");
        return native.spawn(
          ChildProcess.make(command.command, [fixture, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              CAFE_GEMINI_FIXTURE_NATIVE_VERSION: version,
              ...(authRequired ? { CAFE_GEMINI_FIXTURE_CATALOG_ERROR_CODE: "-32000" } : {}),
            },
          }),
        );
      });

      const instance = yield* GeminiDriver.create({
        instanceId,
        displayName: undefined,
        nativeHome: tempRoot,
        enabled: true,
        environment: [],
        config: { ...GeminiDriver.defaultConfig(), binaryPath: process.execPath },
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(makeManifestHttpClient("1.6.1")),
      );

      const enrichedOutdated = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.versionAdvisory?.status === "behind_latest"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const ready = yield* instance.snapshot.refresh;
      assert.equal(ready.version, "1.5.28");
      const outdated = yield* Fiber.join(enrichedOutdated);
      assert.equal(outdated._tag, "Some");
      if (outdated._tag === "Some") {
        assert.equal(outdated.value.versionAdvisory?.status, "behind_latest");
        assert.equal(outdated.value.versionAdvisory?.latestVersion, "1.6.1");
        assert.equal(outdated.value.versionAdvisory?.canUpdate, false);
        assert.isNull(outdated.value.versionAdvisory?.updateCommand);
      }

      // Unauthenticated ACP failure still retains the qualified CLI version.
      authRequired = true;
      const unauth = yield* instance.snapshot.refresh;
      assert.equal(unauth.auth.status, "unauthenticated");
      assert.equal(unauth.version, "1.5.28");

      // Private-home-unsupported failure retains the parsed CLI version so Settings can surface updates.
      authRequired = false;
      version = "1.5.15";
      const tooOld = yield* instance.snapshot.refresh;
      assert.equal(tooOld.installed, true);
      assert.equal(tooOld.version, "1.5.15");

      // Once updated to latest, advisory transitions to current.
      version = "1.6.1";
      const enrichedCurrent = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.versionAdvisory?.status === "current"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const current = yield* instance.snapshot.refresh;
      assert.equal(current.version, "1.6.1");
      // Only the 1.6+ print command takes the standalone-server flag.
      // The private home and zero-turn slash command stay bound to this probe.
      assert.isAtLeast(quotaLaunches.length, 2);
      assert.notInclude(quotaLaunches[0]!, "--no-server");
      const latestQuota = quotaLaunches.at(-1)!;
      assert.deepEqual(latestQuota.slice(0, 3), ["--gemini_dir", tempRoot, "--no-server"]);
      assert.include(latestQuota, "--print");
      assert.isDefined(current.accountRateLimits);
      const settled = yield* Fiber.join(enrichedCurrent);
      assert.equal(settled._tag, "Some");
    }).pipe(Effect.provide(configLayer)),
);
