import assert from "node:assert/strict";

import { OpenCodeSettings, ProviderInstanceId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "../../config.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { OpenCodeRuntime, type OpenCodeRuntimeShape } from "../opencodeRuntime.ts";
import { createOpenCodeV2Client } from "../opencodeV2Client.ts";
import { OpenCodeDriver, resolveOpenCodeMaintenanceCapabilities } from "./OpenCodeDriver.ts";

describe("OpenCodeDriver maintenance capabilities (V1 and V2)", () => {
  it("recognizes native curl installs and selects the matching package advisory channel", () => {
    const v1 = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/Users/alice/.opencode/bin/opencode",
      realCommandPath: "/Users/alice/.opencode/bin/opencode",
      platform: "darwin",
      observedVersion: "1.19.4",
    });
    expect(v1.packageName).toBe("opencode-ai");
    expect(v1.update?.command).toBe("opencode upgrade");

    const v2 = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/Users/alice/.opencode/bin/opencode",
      realCommandPath: "/Users/alice/.opencode/bin/opencode",
      platform: "darwin",
      observedVersion: "2.6.5",
    });
    expect(v2.packageName).toBe("@opencode/cli");
    expect(v2.update?.command).toBe("opencode upgrade");
  });

  it("recognizes npm global installs for both opencode-ai (V1) and @opencode/cli (V2)", () => {
    const v1 = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/Users/alice/.nvm/versions/node/v24/bin/opencode",
      realCommandPath:
        "/Users/alice/.nvm/versions/node/v24/lib/node_modules/opencode-ai/bin/opencode.exe",
      platform: "darwin",
    });
    expect(v1.packageName).toBe("opencode-ai");
    expect(v1.update?.command).toBe("npm install -g opencode-ai@latest");

    const v2 = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/Users/alice/.nvm/versions/node/v24/bin/opencode",
      realCommandPath:
        "/Users/alice/.nvm/versions/node/v24/lib/node_modules/@opencode/cli/bin/opencode.exe",
      platform: "darwin",
    });
    expect(v2.packageName).toBe("@opencode/cli");
    expect(v2.update?.command).toBe("npm install -g @opencode/cli@latest");

    const v2Alias = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/Users/alice/.nvm/versions/node/v24/bin/opencode2",
      realCommandPath:
        "/Users/alice/.nvm/versions/node/v24/lib/node_modules/@opencode/cli/bin/opencode.exe",
      platform: "darwin",
    });
    expect(v2Alias.packageName).toBe("@opencode/cli");
    expect(v2Alias.update?.command).toBe("npm install -g @opencode/cli@latest");
  });

  it("recognizes Homebrew Core (V2) and anomalyco tap (V1/V2/beta) Cellar formulas", () => {
    const brewV1Tap = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/opt/homebrew/bin/opencode",
      realCommandPath: "/opt/homebrew/Cellar/opencode/1.19.4/bin/opencode",
      platform: "darwin",
    });
    expect(brewV1Tap.packageName).toBe("opencode-ai");
    expect(brewV1Tap.update?.command).toBe("brew upgrade anomalyco/tap/opencode");

    const brewV2Core = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/opt/homebrew/bin/opencode",
      realCommandPath: "/opt/homebrew/Cellar/opencode/2.5.1_1/bin/opencode",
      platform: "darwin",
    });
    expect(brewV2Core.packageName).toBe("@opencode/cli");
    expect(brewV2Core.update?.command).toBe("brew upgrade opencode");

    const brewV2Tap = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/opt/homebrew/bin/opencode",
      realCommandPath: "/opt/homebrew/Cellar/opencode-v2/2.6.6/bin/opencode",
      platform: "darwin",
    });
    expect(brewV2Tap.packageName).toBe("@opencode/cli");
    expect(brewV2Tap.update?.command).toBe("brew upgrade anomalyco/tap/opencode-v2");

    const brewBeta = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/opt/homebrew/bin/opencode",
      realCommandPath: "/opt/homebrew/Cellar/opencode-beta/2.6.6/bin/opencode",
      platform: "darwin",
    });
    expect(brewBeta.packageName).toBe("@opencode/cli");
    expect(brewBeta.update?.command).toBe("brew upgrade anomalyco/tap/opencode-beta");
  });

  it("recognizes Windows npm .cmd shims pointing to @opencode/cli", () => {
    const shimPath = "C:\\Users\\Alice\\AppData\\Roaming\\npm\\opencode.cmd";
    const targetExe =
      "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe";
    const npmShim = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*',
    ].join("\r\n");

    const resolved = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: shimPath,
      realCommandPath: shimPath,
      platform: "win32",
      env: { APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
      probeFile: (candidate) =>
        candidate.toLowerCase() === shimPath.toLowerCase() ||
        candidate.toLowerCase() === targetExe.toLowerCase(),
      readShimFile: (candidate) =>
        candidate.toLowerCase() === shimPath.toLowerCase() ? npmShim : null,
      resolveRealPath: (candidate) => candidate,
    });
    expect(resolved.packageName).toBe("@opencode/cli");
    expect(resolved.update?.command).toBe("npm.cmd install -g @opencode/cli@latest");
  });

  it("fails closed to manual-only for custom wrappers while retaining version-matched advisory package", () => {
    const customV1 = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/Users/alice/.local/bin/opencode",
      realCommandPath: "/Users/alice/.local/bin/opencode",
      platform: "darwin",
      observedVersion: "1.19.4",
    });
    expect(customV1.update).toBeNull();
    expect(customV1.packageName).toBe("opencode-ai");

    const customV2 = resolveOpenCodeMaintenanceCapabilities({
      binaryPath: "/Users/alice/.local/bin/opencode",
      realCommandPath: "/Users/alice/.local/bin/opencode",
      platform: "darwin",
      observedVersion: "2.6.5",
    });
    expect(customV2.update).toBeNull();
    expect(customV2.packageName).toBe("@opencode/cli");
  });
});

const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);

effectIt.live(
  "keeps external OpenCode 2 server instances manual-only while refreshing the advisory package from serverVersion",
  () =>
    Effect.gen(function* () {
      const runtime: OpenCodeRuntimeShape = {
        startOpenCodeServerProcess: () => Effect.die(new Error("local spawn not expected")),
        connectToOpenCodeServer: () =>
          Effect.succeed({
            url: "http://127.0.0.1:4096",
            protocol: "v2",
            serverVersion: "2.6.6",
            exitCode: null,
            external: true,
          }),
        runOpenCodeCommand: () => Effect.die(new Error("local CLI check not expected")),
        createOpenCodeSdkClient: ({ baseUrl, directory, serverPassword, protocol }) => {
          assert.equal(protocol, "v2");
          return createOpenCodeV2Client({
            baseUrl,
            directory,
            serverPassword,
            bootstrapTimeoutMs: 0,
            fetch: async (input) => {
              const url = new URL(String(input));
              if (url.pathname === "/api/provider") {
                return new Response(
                  JSON.stringify({
                    data: [{ id: "openai", name: "OpenAI", activation: "enabled" }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (url.pathname === "/api/model") {
                return new Response(
                  JSON.stringify({
                    data: [
                      {
                        id: "gpt-5",
                        providerID: "openai",
                        name: "GPT-5",
                        type: "chat",
                        enabled: true,
                      },
                    ],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (url.pathname === "/api/agent") {
                return new Response(
                  JSON.stringify({
                    data: [{ id: "build", name: "Build", mode: "primary", hidden: false }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              return new Response("Not Found", { status: 404 });
            },
          });
        },
        loadOpenCodeInventory: (client) =>
          Effect.promise(async () => ({
            providerList: (await client.provider.list()).data!,
            agents: (await client.app.agents()).data ?? [],
          })),
      };

      const fakeHttpClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ version: "2.6.7" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );

      const layer = Layer.mergeAll(
        Layer.succeed(OpenCodeRuntime, runtime),
        Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers),
        Layer.succeed(HttpClient.HttpClient, fakeHttpClient),
        ServerConfig.layerTest(process.cwd(), { prefix: "cafe-oc2-driver-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-remote"),
          displayName: "Remote V2",
          accentColor: undefined,
          environment: [],
          processEnvironment: {},
          enabled: true,
          config: decodeOpenCodeSettings({
            enabled: true,
            binaryPath: "/Users/alice/.opencode/bin/opencode",
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "pw",
          }),
        });

        assert.equal(instance.snapshot.maintenanceCapabilities.update, null);
        const refreshed = yield* instance.snapshot.refresh;
        assert.equal(refreshed.status, "ready");
        assert.equal(refreshed.version, "2.6.6");
        assert.equal(instance.snapshot.maintenanceCapabilities.update, null);
        assert.equal(instance.snapshot.maintenanceCapabilities.packageName, "@opencode/cli");
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
);
