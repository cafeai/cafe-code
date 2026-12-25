import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import { ServerConfig } from "../../config.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { CodexDriver } from "./CodexDriver.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const TestHttpClientLive = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

describe("CodexDriver disabled shadow-home isolation", () => {
  it.effect(
    "does not materialize shadow home or sync auth.json when disabled, while enabled instances still materialize and sync",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-driver-disabled-" });
        const sharedHome = path.join(tmpDir, "shared-codex");
        const disabledShadowHome = path.join(tmpDir, "disabled-shadow");
        const preExistingDisabledShadow = path.join(tmpDir, "preexisting-disabled-shadow");
        const enabledShadowHome = path.join(tmpDir, "enabled-shadow");
        // A native Windows path reaches the fake spawner without a PATH search for a real executable.
        const mockBinary = path.join(
          tmpDir,
          process.platform === "win32" ? "mock-codex.exe" : "mock-codex",
        );
        const encoder = new TextEncoder();

        yield* fs.makeDirectory(path.join(sharedHome, "sessions"), { recursive: true });
        yield* fs.makeDirectory(preExistingDisabledShadow, { recursive: true });

        const initialAuth = encodeJson({
          auth_mode: "chatgpt",
          last_refresh: "2026-10-01T00:00:00.000Z",
          tokens: {
            account_id: "acct-synthetic",
            access_token: "synthetic-token-v1",
            refresh_token: "synthetic-refresh-v1",
          },
        });
        const staleShadowAuth = encodeJson({
          auth_mode: "chatgpt",
          last_refresh: "2026-09-01T00:00:00.000Z",
          tokens: {
            account_id: "acct-synthetic",
            access_token: "synthetic-token-v0",
            refresh_token: "synthetic-refresh-v0",
          },
        });
        yield* fs.writeFileString(path.join(sharedHome, "auth.json"), initialAuth);
        yield* fs.writeFileString(
          path.join(preExistingDisabledShadow, "auth.json"),
          staleShadowAuth,
        );

        let spawnCalls = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            spawnCalls++;
            const args = command._tag === "StandardCommand" ? command.args : [];
            const stdoutText = args.includes("--version")
              ? "codex-cli 0.163.0\n"
              : args.includes("status")
                ? "Logged in using ChatGPT\n"
                : "";
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode(stdoutText)),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            });
          }),
        );

        const driverEnv = Layer.mergeAll(
          ServerConfig.layerTest(tmpDir, tmpDir),
          Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          TestHttpClientLive,
        );

        // Disabled instance with non-existent shadow home must not create it on create or refresh.
        const disabledInstance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex_disabled_fresh"),
          displayName: "Codex (disabled)",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: mockBinary,
            homePath: sharedHome,
            shadowHomePath: disabledShadowHome,
          },
        }).pipe(Effect.provide(driverEnv));

        expect(yield* fs.exists(disabledShadowHome)).toBe(false);
        const disabledRefreshed = yield* disabledInstance.snapshot.refresh;
        expect(disabledRefreshed.enabled).toBe(false);
        expect(disabledRefreshed.status).toBe("disabled");
        expect(disabledRefreshed.auth.status).toBe("unknown");
        expect(yield* fs.exists(disabledShadowHome)).toBe(false);
        expect(disabledRefreshed.probePhases).toBeUndefined();

        yield* disabledInstance.snapshot.refreshAccountUsage!;
        yield* disabledInstance.snapshot.refreshModels!;
        expect(yield* disabledInstance.discoverSkills!(tmpDir)).toEqual({
          status: "disabled",
          skills: [],
        });
        const disabledResetExit = yield* Effect.exit(
          disabledInstance.usageReset!.run({ action: "preview" }),
        );
        expect(Exit.isFailure(disabledResetExit)).toBe(true);
        expect(yield* fs.exists(disabledShadowHome)).toBe(false);
        expect(spawnCalls).toBe(0);

        // Disabled instance with an existing shadow home must not overwrite its auth.json or create links.
        const disabledExisting = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex_disabled_existing"),
          displayName: "Codex (disabled existing)",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: mockBinary,
            homePath: sharedHome,
            shadowHomePath: preExistingDisabledShadow,
          },
        }).pipe(Effect.provide(driverEnv));

        yield* disabledExisting.snapshot.refresh;
        expect(yield* fs.readFileString(path.join(preExistingDisabledShadow, "auth.json"))).toBe(
          staleShadowAuth,
        );
        expect(yield* fs.exists(path.join(preExistingDisabledShadow, "sessions"))).toBe(false);
        expect(spawnCalls).toBe(0);

        // Enabled instance still materializes shadow home on create and syncs auth.json on refresh.
        const enabledInstance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex_enabled"),
          displayName: "Codex (enabled)",
          enabled: true,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: mockBinary,
            homePath: sharedHome,
            shadowHomePath: enabledShadowHome,
          },
        }).pipe(Effect.provide(driverEnv));

        expect(yield* fs.exists(enabledShadowHome)).toBe(true);
        expect(yield* fs.exists(path.join(enabledShadowHome, "sessions"))).toBe(true);
        expect(yield* fs.readFileString(path.join(enabledShadowHome, "auth.json"))).toBe(
          initialAuth,
        );

        const refreshedAuth = encodeJson({
          auth_mode: "chatgpt",
          last_refresh: "2026-10-02T00:00:00.000Z",
          tokens: {
            account_id: "acct-synthetic",
            access_token: "synthetic-token-v2",
            refresh_token: "synthetic-refresh-v2",
          },
        });
        yield* fs.writeFileString(path.join(sharedHome, "auth.json"), refreshedAuth);

        const enabledRefreshed = yield* enabledInstance.snapshot.refresh;
        expect(enabledRefreshed.enabled).toBe(true);
        expect(enabledRefreshed.status).toBe("ready");
        expect(enabledRefreshed.auth.status).toBe("authenticated");
        expect(enabledRefreshed.probePhases?.[0]?.phase).toBe("prepare-runtime-home");
        expect(enabledRefreshed.probePhases?.[0]?.outcome).toBe("success");
        expect(yield* fs.readFileString(path.join(enabledShadowHome, "auth.json"))).toBe(
          refreshedAuth,
        );
        expect(spawnCalls).toBeGreaterThan(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
