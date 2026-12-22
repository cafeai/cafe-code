// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync, spawn } from "node:child_process";
import * as NFS from "node:fs";
import NodeOS from "node:os";
import { openBootstrapFixture } from "./bootstrapFd.fixture.ts";

import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@cafecode/contracts";
import * as NetService from "@cafecode/shared/Net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { deriveServerPaths, ensureServerDirectories } from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { resolveServerConfig, type CliServerFlags } from "./config.ts";

// Preserve deliberately malformed/historical fixture values and exact native JSON bytes;
// this codec does not replace production admission or grant received-data authority.
const encodeFixtureJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const encodeDesktopBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));

const makeDesktopBootstrap = (
  overrides: Partial<DesktopBackendBootstrapValue> = {},
): DesktopBackendBootstrapValue => ({
  mode: "desktop",
  noBrowser: true,
  port: 4888,
  cafeCodeHome: "/tmp/t3-bootstrap-home",
  host: "127.0.0.1",
  desktopBootstrapToken: "desktop-bootstrap-token",
  ...overrides,
});

it.layer(NodeServices.layer)("cli config resolution", (it) => {
  const defaultObservabilityConfig = {
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 200,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpExportIntervalMs: 10_000,
    otlpServiceName: "cafe-code-server",
  } as const;

  const openBootstrapTextFd = Effect.fn(function* (encoded: string) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* fs.makeTempFileScoped({ prefix: "t3-bootstrap-", suffix: ".ndjson" });
    yield* fs.writeFileString(filePath, `${encoded}\n`);
    return yield* openBootstrapFixture(filePath);
  });

  const openBootstrapFd = Effect.fn(function* (payload: DesktopBackendBootstrapValue) {
    return yield* openBootstrapTextFd(yield* encodeDesktopBootstrap(payload));
  });

  const readinessServerFlags: CliServerFlags = {
    mode: Option.none(),
    port: Option.none(),
    httpsPort: Option.none(),
    host: Option.none(),
    baseDir: Option.none(),
    cwd: Option.none(),
    devUrl: Option.none(),
    noBrowser: Option.none(),
    noHttps: Option.some(true),
    bootstrapFd: Option.none(),
    autoBootstrapProjectFromCwd: Option.none(),
    logWebSocketEvents: Option.none(),
  };

  it.effect("takes readiness keys only from an exact private desktop bootstrap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-readiness-config-" });
      const desktopReadinessToken = "ab".repeat(32);
      for (const mode of ["desktop", "web"] as const) {
        const fd = yield* openBootstrapFd(
          makeDesktopBootstrap({
            cafeCodeHome: baseDir,
            desktopReadinessToken,
            desktopPowerStateFd: 5,
            desktopRestartFd: 6,
            desktopPluginFds: [7, 8],
          }),
        );
        const resolved = yield* resolveServerConfig(
          { ...readinessServerFlags, mode: Option.some(mode) },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    CAFE_CODE_BOOTSTRAP_FD: String(fd),
                    CAFE_CODE_DESKTOP_READINESS_TOKEN: "cd".repeat(32),
                  },
                }),
              ),
              NetService.layer,
            ),
          ),
        );
        expect(resolved.desktopReadinessToken).toBe(
          mode === "desktop" ? desktopReadinessToken : undefined,
        );
        expect(resolved.desktopBootstrapToken).toBe("desktop-bootstrap-token");
        expect(resolved.desktopPowerStateFd).toBe(mode === "desktop" ? 5 : undefined);
        expect(resolved.desktopRestartFd).toBe(mode === "desktop" ? 6 : undefined);
        expect(resolved.desktopPluginFds).toEqual(mode === "desktop" ? [7, 8] : undefined);
      }
    }),
  );

  it.effect("does not accept an ambient readiness key without private bootstrap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-readiness-ambient-" });
      const resolved = yield* resolveServerConfig(
        { ...readinessServerFlags, mode: Option.some("desktop"), baseDir: Option.some(baseDir) },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_DESKTOP_READINESS_TOKEN: "ab".repeat(32),
                  CAFE_CODE_DESKTOP_POWER_STATE_FD: "5",
                  CAFE_CODE_DESKTOP_RESTART_FD: "6",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );
      expect(resolved.desktopReadinessToken).toBeUndefined();
      expect(resolved.desktopPowerStateFd).toBeUndefined();
      expect(resolved.desktopRestartFd).toBeUndefined();
      expect(resolved.desktopPluginFds).toBeUndefined();
    }),
  );

  it.effect(
    "refuses malformed private readiness without disclosing envelope values or opening data",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-readiness-invalid-" });
        const baseDir = path.join(parent, "must-remain-unopened");
        const privateValue = "malformed-private-readiness-value";
        const fd = yield* openBootstrapTextFd(
          encodeFixtureJson(
            makeDesktopBootstrap({ cafeCodeHome: baseDir, desktopReadinessToken: privateValue }),
          ),
        );
        const error = yield* Effect.flip(
          resolveServerConfig(readinessServerFlags, Option.none()).pipe(
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { CAFE_CODE_BOOTSTRAP_FD: String(fd) } }),
                ),
                NetService.layer,
              ),
            ),
          ),
        );
        expect(error.message).toBe(
          "Desktop backend private bootstrap is invalid or unavailable. No profile was opened.",
        );
        expect(encodeFixtureJson(error)).not.toContain(privateValue);
        expect(encodeFixtureJson(error)).not.toContain("desktop-bootstrap-token");
        expect(yield* fs.exists(baseDir)).toBe(false);
      }),
  );

  it.effect(
    "refuses a closed bootstrap descriptor without opening or creating anything in home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixtureFile = yield* fs.makeTempFileScoped({ prefix: "t3-bootstrap-closed-" });
        const closedFd = NFS.openSync(fixtureFile, "r");
        NFS.closeSync(closedFd);
        const tempHomeParent = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-bootstrap-closed-home-",
        });
        const homeDir = path.join(tempHomeParent, "must-remain-unopened");
        const cwdDir = path.join(tempHomeParent, "must-not-create-cwd");

        for (const delivery of [
          {
            flags: {
              ...readinessServerFlags,
              bootstrapFd: Option.some(closedFd),
              cwd: Option.some(cwdDir),
            },
            env: { CAFE_CODE_HOME: homeDir },
          },
          {
            flags: { ...readinessServerFlags, cwd: Option.some(cwdDir) },
            env: { CAFE_CODE_HOME: homeDir, CAFE_CODE_BOOTSTRAP_FD: String(closedFd) },
          },
        ]) {
          const error = yield* Effect.flip(
            resolveServerConfig(delivery.flags, Option.none()).pipe(
              Effect.provide(
                Layer.mergeAll(
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: delivery.env })),
                  NetService.layer,
                ),
              ),
            ),
          );
          expect(error._tag).toBe("DataProfileSelectionError");
          expect(error.message).toBe(
            "Desktop backend private bootstrap is invalid or unavailable. No profile was opened.",
          );
          expect(yield* fs.exists(homeDir)).toBe(false);
          expect(yield* fs.exists(cwdDir)).toBe(false);
          expect(yield* fs.readDirectory(tempHomeParent)).toEqual([]);
        }
      }),
  );

  it.effect(
    "refuses an empty bootstrap descriptor without opening or creating anything in home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const emptyFile = yield* fs.makeTempFileScoped({ prefix: "t3-bootstrap-empty-" });
        const fd = yield* openBootstrapFixture(emptyFile);
        const tempHomeParent = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-bootstrap-empty-home-",
        });
        const homeDir = path.join(tempHomeParent, "must-remain-unopened");
        const cwdDir = path.join(tempHomeParent, "must-not-create-cwd");

        const error = yield* Effect.flip(
          resolveServerConfig(
            { ...readinessServerFlags, bootstrapFd: Option.some(fd), cwd: Option.some(cwdDir) },
            Option.none(),
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CAFE_CODE_HOME: homeDir } })),
                NetService.layer,
              ),
            ),
          ),
        );
        expect(error._tag).toBe("DataProfileSelectionError");
        expect(error.message).toBe(
          "Desktop backend private bootstrap is invalid or unavailable. No profile was opened.",
        );
        expect(yield* fs.exists(homeDir)).toBe(false);
        expect(yield* fs.exists(cwdDir)).toBe(false);
        expect(yield* fs.readDirectory(tempHomeParent)).toEqual([]);
      }),
  );

  it.effect.skipIf(process.platform === "win32")(
    "refuses a silent bootstrap descriptor after timeout without opening or creating anything in home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fifoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bootstrap-silent-fifo-" });
        const fifoPath = path.join(fifoDir, "bootstrap.pipe");
        yield* Effect.sync(() => execFileSync("mkfifo", [fifoPath]));

        const _writer = yield* Effect.acquireRelease(
          Effect.sync(() =>
            spawn("sh", ["-c", 'exec 3>"$1"; sleep 60', "sh", fifoPath], {
              stdio: ["ignore", "ignore", "ignore"],
            }),
          ),
          (writer) =>
            Effect.sync(() => {
              writer.kill("SIGKILL");
            }),
        );

        const fd = yield* Effect.acquireRelease(
          Effect.sync(() => NFS.openSync(fifoPath, "r")),
          (openedFd) => Effect.sync(() => NFS.closeSync(openedFd)),
        );

        const tempHomeParent = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-bootstrap-silent-home-",
        });
        const homeDir = path.join(tempHomeParent, "must-remain-unopened");
        const cwdDir = path.join(tempHomeParent, "must-not-create-cwd");

        const fiber = yield* Effect.flip(
          resolveServerConfig(
            { ...readinessServerFlags, bootstrapFd: Option.some(fd), cwd: Option.some(cwdDir) },
            Option.none(),
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CAFE_CODE_HOME: homeDir } })),
                NetService.layer,
              ),
            ),
          ),
        ).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1000));

        const error = yield* Fiber.join(fiber);
        expect(error._tag).toBe("DataProfileSelectionError");
        expect(error.message).toBe(
          "Desktop backend private bootstrap is invalid or unavailable. No profile was opened.",
        );
        expect(yield* fs.exists(homeDir)).toBe(false);
        expect(yield* fs.exists(cwdDir)).toBe(false);
        expect(yield* fs.readDirectory(tempHomeParent)).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("defaults Cafe Code home to ~/.cafe-code", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;

      expect(yield* resolveBaseDir(undefined)).toBe(join(NodeOS.homedir(), ".cafe-code"));
      expect(yield* resolveBaseDir("")).toBe(join(NodeOS.homedir(), ".cafe-code"));
    }),
  );

  it.effect("falls back to effect/config values when flags are omitted", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-env-base");
      const derivedPaths = yield* deriveServerPaths(baseDir, new URL("http://127.0.0.1:5173"));
      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.none(),
          httpsPort: Option.none(),
          host: Option.none(),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_LOG_LEVEL: "Warn",
                  CAFE_CODE_MODE: "desktop",
                  CAFE_CODE_PORT: "4001",
                  CAFE_CODE_HOST: "0.0.0.0",
                  CAFE_CODE_HOME: baseDir,
                  CAFE_CODE_DEV_URL: "http://127.0.0.1:5173",
                  VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
                  CAFE_CODE_NO_BROWSER: "true",
                  CAFE_CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
                  CAFE_CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Warn",
        ...defaultObservabilityConfig,
        mode: "desktop",
        port: 4001,
        httpsEnabled: false,
        httpsPort: undefined,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "0.0.0.0",
        staticDir: undefined,
        devUrl: new URL("http://127.0.0.1:5173"),
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: true,
      });
    }),
  );

  it.effect("ignores renderer-only Vite dev URL unless Cafe Code dev URL is explicit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-config-vite-only-" });
      const derivedPaths = yield* deriveServerPaths(baseDir, undefined);
      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("desktop"),
          port: Option.none(),
          httpsPort: Option.none(),
          host: Option.none(),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_HOME: baseDir,
                  VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved.devUrl).toBeUndefined();
      expect(resolved.stateDir).toBe(derivedPaths.stateDir);
    }),
  );

  it.effect("uses CLI flags when provided", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-flags-base");
      const derivedPaths = yield* deriveServerPaths(baseDir, new URL("http://127.0.0.1:4173"));
      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(8788),
          httpsPort: Option.none(),
          host: Option.some("127.0.0.1"),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.some(true),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.some(true),
          logWebSocketEvents: Option.some(true),
        },
        Option.some("Debug"),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_LOG_LEVEL: "Warn",
                  CAFE_CODE_MODE: "desktop",
                  CAFE_CODE_PORT: "4001",
                  CAFE_CODE_HOST: "0.0.0.0",
                  CAFE_CODE_HOME: join(NodeOS.tmpdir(), "ignored-base"),
                  CAFE_CODE_DEV_URL: "http://127.0.0.1:5173",
                  VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
                  CAFE_CODE_NO_BROWSER: "false",
                  CAFE_CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
                  CAFE_CODE_LOG_WS_EVENTS: "false",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Debug",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 8788,
        httpsEnabled: false,
        httpsPort: undefined,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: undefined,
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: true,
        logWebSocketEvents: true,
      });
    }),
  );

  it.effect("enables HTTPS and resolves explicit HTTPS port flags", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-https-flags-base");

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(8788),
          httpsPort: Option.some(9443),
          host: Option.some("127.0.0.1"),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.some(true),
          noHttps: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            NetService.layer,
          ),
        ),
      );

      expect(resolved.httpsEnabled).toBe(true);
      expect(resolved.httpsPort).toBe(9443);
    }),
  );

  it.effect("preserves explicit false CLI boolean flags over env and bootstrap values", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-false-flags");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          noBrowser: true,
          cafeCodeHome: baseDir,
        }),
      );
      const derivedPaths = yield* deriveServerPaths(baseDir, new URL("http://127.0.0.1:4173"));

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(8788),
          httpsPort: Option.none(),
          host: Option.some("127.0.0.1"),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.some(false),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.some(false),
          logWebSocketEvents: Option.some(false),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_BOOTSTRAP_FD: String(fd),
                  CAFE_CODE_NO_BROWSER: "true",
                  CAFE_CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  CAFE_CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 8788,
        httpsEnabled: false,
        httpsPort: undefined,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: undefined,
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: false,
        startupPresentation: "browser",
        desktopBootstrapToken: "desktop-bootstrap-token",
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
      });
    }),
  );

  it.effect("uses bootstrap envelope values as fallbacks when flags and env are absent", () =>
    Effect.gen(function* () {
      const { join, resolve } = yield* Path.Path;
      // Bootstrap homes are resolved before they enter ServerConfig. Resolve
      // the fixture through the host path service too, so `/tmp` acquires the
      // current drive on Windows while remaining unchanged on POSIX.
      const baseDir = resolve("/tmp/t3-bootstrap-home");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          port: 4888,
          host: "127.0.0.2",
          cafeCodeHome: baseDir,
          noBrowser: true,
          desktopBootstrapToken: "desktop-token",
          startupProgressFd: 4,
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        }),
      );
      const derivedPaths = yield* deriveServerPaths(baseDir, undefined);

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.none(),
          httpsPort: Option.none(),
          host: Option.none(),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_BOOTSTRAP_FD: String(fd),
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        mode: "desktop",
        port: 4888,
        httpsEnabled: false,
        httpsPort: undefined,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.2",
        staticDir: resolved.staticDir,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: "desktop-token",
        startupProgressFd: 4,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
      });
      assert.equal(join(baseDir, "userdata"), resolved.stateDir);
    }),
  );

  it.effect("creates derived runtime directories during config resolution", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-config-dirs-" });
      const customCwd = path.join(baseDir, "nested", "project");

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("desktop"),
          port: Option.some(4888),
          httpsPort: Option.none(),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.some(customCwd),
          devUrl: Option.some(new URL("http://127.0.0.1:5173")),
          noBrowser: Option.none(),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            NetService.layer,
          ),
        ),
      );

      for (const directory of [
        customCwd,
        resolved.stateDir,
        resolved.logsDir,
        resolved.providerLogsDir,
        resolved.attachmentsDir,
        path.dirname(resolved.serverLogPath),
        path.dirname(resolved.serverTracePath),
      ]) {
        expect(yield* fs.exists(directory)).toBe(true);
      }
      expect(resolved.cwd).toBe(path.resolve(customCwd));
    }),
  );

  it.effect("applies non-storage flag then env precedence while retaining the private root", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-env-wins");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          port: 4888,
          host: "127.0.0.2",
          cafeCodeHome: baseDir,
          noBrowser: false,
          desktopBootstrapToken: "desktop-token",
        }),
      );
      const derivedPaths = yield* deriveServerPaths(baseDir, new URL("http://127.0.0.1:4173"));

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.some(8788),
          httpsPort: Option.none(),
          host: Option.some("127.0.0.1"),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.none(),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.some("Debug"),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_MODE: "web",
                  CAFE_CODE_BOOTSTRAP_FD: String(fd),
                  CAFE_CODE_HOME: baseDir,
                  CAFE_CODE_NO_BROWSER: "true",
                  CAFE_CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  CAFE_CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Debug",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 8788,
        httpsEnabled: false,
        httpsPort: undefined,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: undefined,
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: "desktop-token",
        autoBootstrapProjectFromCwd: true,
        logWebSocketEvents: true,
      });
    }),
  );

  it.effect("falls back to persisted observability settings when env vars are absent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-config-settings-" });
      const derivedPaths = yield* deriveServerPaths(baseDir, undefined);
      yield* fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true });
      yield* fs.writeFileString(
        derivedPaths.settingsPath,
        `${encodeFixtureJson({
          observability: {
            otlpTracesUrl: "http://localhost:4318/v1/traces",
            otlpMetricsUrl: "http://localhost:4318/v1/metrics",
          },
        })}\n`,
      );

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("desktop"),
          port: Option.some(4888),
          httpsPort: Option.none(),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.none(),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            NetService.layer,
          ),
        ),
      );

      expect(resolved.otlpTracesUrl).toBe("http://localhost:4318/v1/traces");
      expect(resolved.otlpMetricsUrl).toBe("http://localhost:4318/v1/metrics");
      expect(resolved).toEqual({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        mode: "desktop",
        port: 4888,
        httpsEnabled: false,
        httpsPort: undefined,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: resolved.staticDir,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
      });
    }),
  );

  it.effect("forces noBrowser and disables auto-bootstrap for headless startup presentation", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-headless-base");
      const derivedPaths = yield* deriveServerPaths(baseDir, undefined);

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(3773),
          httpsPort: Option.none(),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          noHttps: Option.some(true),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
        },
        Option.none(),
        {
          startupPresentation: "headless",
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CAFE_CODE_NO_BROWSER: "false",
                  CAFE_CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 3773,
        httpsEnabled: false,
        httpsPort: undefined,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: undefined,
        staticDir: resolved.staticDir,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "headless",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
      });
    }),
  );

  it.effect("removes the legacy anonymous analytics identifier without reading it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "cafe-code-config-test-",
      });
      const derivedPaths = yield* deriveServerPaths(baseDir, undefined);
      const legacyAnonymousIdPath = path.join(derivedPaths.stateDir, "anonymous-id");

      yield* fileSystem.makeDirectory(derivedPaths.stateDir, { recursive: true });
      yield* fileSystem.writeFileString(legacyAnonymousIdPath, "legacy-stable-id");
      yield* ensureServerDirectories(derivedPaths);

      assert.isFalse(yield* fileSystem.exists(legacyAnonymousIdPath));
    }),
  );
});
