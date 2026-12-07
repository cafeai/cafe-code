import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { resolveProviderDaemonServerConfig } from "./providerDaemon.ts";

it.effect("admits daemon migration progress only from its explicit private bootstrap field", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-daemon-config-" });
      const bootstrap = {
        mode: "provider-daemon" as const,
        cafeCodeHome: baseDir,
        token: "synthetic-bootstrap-token-000000000000000000000000",
      };
      const without = yield* resolveProviderDaemonServerConfig({
        bootstrap,
        logLevel: "Info",
        runtimeRole: "provider-daemon",
      });
      assert.isUndefined(without.startupProgressFd);
      const admitted = yield* resolveProviderDaemonServerConfig({
        bootstrap: { ...bootstrap, startupProgressFd: 4 },
        logLevel: "Info",
        runtimeRole: "provider-daemon",
      });
      assert.equal(admitted.startupProgressFd, 4);
      // The progress field never changes capability delivery or ordinary runtime
      // paths; no database, providers, profiles or credentials are opened here.
      assert.equal(admitted.dbPath, without.dbPath);
      assert.equal(admitted.providerDaemon, undefined);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads CAFE_CODE_TRACE_MIN_LEVEL for provider-daemon and supervisor configs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-daemon-trace-level-" });
      const bootstrap = {
        mode: "provider-daemon" as const,
        cafeCodeHome: baseDir,
        token: "synthetic-bootstrap-token-000000000000000000000000",
      };

      const defaultConfig = yield* resolveProviderDaemonServerConfig({
        bootstrap,
        logLevel: "Info",
        runtimeRole: "provider-daemon",
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.equal(defaultConfig.traceMinLevel, "Info");

      const debugConfig = yield* resolveProviderDaemonServerConfig({
        bootstrap,
        logLevel: "Info",
        runtimeRole: "provider-daemon",
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { CAFE_CODE_TRACE_MIN_LEVEL: "Debug" } }),
          ),
        ),
      );
      assert.equal(debugConfig.traceMinLevel, "Debug");

      const invalidFallbackConfig = yield* resolveProviderDaemonServerConfig({
        bootstrap,
        logLevel: "Info",
        runtimeRole: "provider-supervisor",
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { CAFE_CODE_TRACE_MIN_LEVEL: "NotALevel" } }),
          ),
        ),
      );
      assert.equal(invalidFallbackConfig.traceMinLevel, "Info");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
