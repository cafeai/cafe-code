// @effect-diagnostics nodeBuiltinImport:off
// NodeHttpServer.layer takes `NodeHttp.createServer`, and the test creates direct temp fixture dirs.
import * as NodeHttp from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@cafecode/shared/Net";
import { MAX_BEHAVIOR_PLUGIN_BYTES } from "@cafecode/contracts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpServer from "effect/unstable/http/HttpServer";
import { FetchHttpClient } from "effect/unstable/http";
import * as CliError from "effect/unstable/cli/CliError";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/unstable/cli";

import { cli } from "./bin.ts";
import { PluginValidationError } from "./cli/plugins.ts";
import { deriveServerPaths, ServerConfig, type ServerConfigShape } from "./config.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationLayerLive } from "./orchestration/runtimeLayer.ts";
import {
  orchestrationDispatchRouteLayer,
  orchestrationSnapshotRouteLayer,
} from "./orchestration/http.ts";
import { layerConfig as SqlitePersistenceLayerLive } from "./persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "./project/Layers/RepositoryIdentityResolver.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";
import { WorkspacePathsLive } from "./workspace/Layers/WorkspacePaths.ts";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { ServerAuthLive } from "./auth/Layers/ServerAuth.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService.ts";

const CliRuntimeLayer = Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer);

const cliTestProviderService = {
  startSession: () => Effect.die("unexpected startSession"),
  forkSession: () => Effect.die("unexpected forkSession"),
  discardSessionFork: () => Effect.die("unexpected discardSessionFork"),
  sendTurn: () => Effect.die("unexpected sendTurn"),
  steerTurn: () => Effect.die("unexpected steerTurn"),
  interruptTurn: () => Effect.die("unexpected interruptTurn"),
  respondToRequest: () => Effect.die("unexpected respondToRequest"),
  respondToUserInput: () => Effect.die("unexpected respondToUserInput"),
  snoozeUserInput: () => Effect.die("unexpected snoozeUserInput"),
  stopSession: () => Effect.die("unexpected stopSession"),
  quiesceThreadForHardDelete: () => Effect.die("unexpected quiesceThreadForHardDelete"),
  restartProviderRuntime: () => Effect.die("unexpected restartProviderRuntime"),
  listSessions: () => Effect.succeed([]),
  getCapabilities: () => Effect.die("unexpected getCapabilities"),
  getInstanceInfo: () => Effect.die("unexpected getInstanceInfo"),
  rollbackConversation: () => Effect.die("unexpected rollbackConversation"),
  readSubagentDetail: () => Effect.die("unexpected readSubagentDetail"),
  streamEvents: Stream.empty,
} satisfies ProviderServiceShape;

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);
const runCliWithRuntime = (args: ReadonlyArray<string>) =>
  runCli(args).pipe(Effect.provide(CliRuntimeLayer));

const captureStdout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const result = yield* effect;
    const output =
      (yield* TestConsole.logLines).findLast((line): line is string => typeof line === "string") ??
      "";
    return { result, output };
  }).pipe(Effect.provide(Layer.mergeAll(CliRuntimeLayer, TestConsole.layer)));

const makeCliTestServerConfig = (baseDir: string) =>
  Effect.gen(function* () {
    const derivedPaths = yield* deriveServerPaths(baseDir, undefined);
    return {
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpExportIntervalMs: 10_000,
      otlpServiceName: "cafe-code-server",
      mode: "web",
      port: 0,
      httpsEnabled: false,
      httpsPort: undefined,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl: undefined,
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
    } satisfies ServerConfigShape;
  });

const makeProjectPersistenceLayer = (config: ServerConfigShape) =>
  Layer.mergeAll(
    OrchestrationLayerLive.pipe(
      Layer.provideMerge(RepositoryIdentityResolverLive),
      Layer.provideMerge(SqlitePersistenceLayerLive),
    ),
    WorkspacePathsLive,
  ).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(Layer.succeed(ServerConfig, config)),
  );

const readPersistedSnapshot = (baseDir: string) =>
  Effect.gen(function* () {
    const config = yield* makeCliTestServerConfig(baseDir);
    return yield* Effect.gen(function* () {
      const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
      return yield* projectionSnapshotQuery.getSnapshot();
    }).pipe(Effect.provide(makeProjectPersistenceLayer(config)));
  });

const withLiveProjectCliServer = <A, E, R>(baseDir: string, run: () => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const config = yield* makeCliTestServerConfig(baseDir);
    const routesLayer = Layer.mergeAll(
      orchestrationSnapshotRouteLayer,
      orchestrationDispatchRouteLayer,
    );
    const appLayer = HttpRouter.serve(routesLayer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(
        ServerAuthLive.pipe(
          Layer.provideMerge(SqlitePersistenceLayerLive),
          Layer.provide(ServerSecretStoreLive),
        ),
      ),
      Layer.provideMerge(makeProjectPersistenceLayer(config)),
      Layer.provideMerge(Layer.succeed(ProviderService, cliTestProviderService)),
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: 0,
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(Layer.succeed(ServerConfig, config)),
    );

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) {
          assert.fail(`Expected TCP address, got ${address}`);
        }
        yield* persistServerRuntimeState({
          path: config.serverRuntimeStatePath,
          state: yield* makePersistedServerRuntimeState({
            config,
            port: address.port,
          }),
        });
        return yield* run();
      }).pipe(Effect.provide(Layer.mergeAll(appLayer, NodeServices.layer))),
    );
  });

it.layer(NodeServices.layer)("bin cli parsing", (it) => {
  it.effect("prints current JSON schemas for each behavior plugin document", () =>
    Effect.gen(function* () {
      for (const part of [
        "manifest",
        "commands",
        "policies",
        "panels",
        "simulation",
        "collections",
        "drivers",
        "program-input",
      ]) {
        const { output } = yield* captureStdout(runCli(["plugins", "schema", part]));
        assert.include(output, '"https://json-schema.org/draft/2020-12/schema"');
        assert.include(
          output,
          part === "manifest"
            ? '"hostApi"'
            : part === "program-input"
              ? '"turn.settled"'
              : '"minItems":1',
        );
      }
    }),
  );

  it.effect(
    "runs a single synthetic program step and rejects undeclared commands before execution",
    () =>
      Effect.gen(function* () {
        const root = join(import.meta.dirname, "../../../docs/examples");
        const zip = join(root, "turn-counter.cafe-plugin.zip");
        const { output } = yield* captureStdout(
          runCli(["plugins", "run-step", zip, join(root, "turn-counter.step.json")]),
        );
        assert.include(output, '"state":"4"');
        const fs = yield* FileSystem.FileSystem;
        const path = join(yield* fs.makeTempDirectoryScoped(), "private.json");
        yield* fs.writeFileString(
          path,
          '{"state":"sensitive","input":{"type":"command","id":"unknown"}}',
        );
        const error = yield* runCliWithRuntime(["plugins", "run-step", zip, path]).pipe(
          Effect.flip,
        );
        assert.instanceOf(error, PluginValidationError);
        const messages = (yield* TestConsole.errorLines).join(" ");
        assert.include(messages, "Program step failed");
        assert.notInclude(messages, "sensitive");
        assert.notInclude(messages, path);
      }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
  );

  it.effect("simulates the documented collection without activating a plugin", () =>
    Effect.gen(function* () {
      const path = join(import.meta.dirname, "../../../docs/examples/review-inbox.simulation.json");
      const { output } = yield* captureStdout(runCli(["plugins", "simulate", path]));
      assert.include(output, '"collection":"review-inbox"');
      assert.include(output, '"cursor":4');
      assert.include(output, '"staleCommands":1');
      assert.include(output, '"threadId":"a"');
      assert.notInclude(output, '"threadId":"b"');
      assert.notInclude(output, path);
    }),
  );

  it.effect("rejects ambiguous simulation input without echoing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-plugin-fixture-" });
      const path = join(root, "private.json");
      yield* fs.writeFileString(
        path,
        '{"collection":"private","collection":{"api":1,"id":"demo","limit":1,"on":{"completed":"upsert","error":"drop","interrupted":"ignore"},"dismiss":"done"},"inputs":[{"type":"gap","sequence":1}]}',
      );
      const error = yield* runCliWithRuntime(["plugins", "simulate", path]).pipe(Effect.flip);
      assert.instanceOf(error, PluginValidationError);
      const messages = (yield* TestConsole.errorLines).join(" ");
      assert.include(messages, "Invalid collection fixture");
      assert.notInclude(messages, "private");
    }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
  );

  it.effect("validates behavior plugin ZIPs offline and prints only the public summary", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-plugin-validation-" });
      const path = join(root, "sample.zip");
      const archive = pluginZip({
        "manifest.json": {
          format: 3,
          hostApi: 1,
          id: "sample",
          name: "Sample",
          version: "1.2.3",
          capabilities: ["commands.register"],
          contributes: { commands: { api: 1, file: "commands.json" } },
        },
        "commands.json": [
          { id: "focus", title: "Unprinted title", action: { kind: "toggleSidebar" } },
        ],
      });
      yield* fs.writeFile(path, archive);
      const { output } = yield* captureStdout(runCli(["plugins", "validate", path]));
      assert.include(output, "sample 1.2.3");
      assert.include(output, createHash("sha256").update(archive).digest("hex"));
      assert.include(output, "commands.register");
      assert.match(output, /Policies\s+0\s+Commands\s+1\s+Panels\s+0/u);
      assert.notInclude(output, path);
      assert.notInclude(output, "Unprinted title");
    }),
  );

  it.effect("fails plugin validation without printing the input path or package content", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-plugin-validation-" });
      const path = join(root, "private.zip");
      const validate = runCliWithRuntime(["plugins", "validate", path]).pipe(Effect.flip);
      const missing = yield* validate;
      assert.instanceOf(missing, PluginValidationError);
      yield* fs.writeFile(path, new Uint8Array(MAX_BEHAVIOR_PLUGIN_BYTES + 1));
      const oversized = yield* validate;
      assert.instanceOf(oversized, PluginValidationError);
      yield* fs.writeFile(path, pluginZip({ "manifest.json": { private: "unprinted" } }));
      const invalid = yield* validate;
      assert.instanceOf(invalid, PluginValidationError);
      const errors = yield* TestConsole.errorLines;
      assert.lengthOf(errors, 3);
      assert.match(String(errors[0]), /read the plugin ZIP/u);
      assert.match(String(errors[1]), /KiB limit/u);
      assert.match(String(errors[2]), /Invalid format 3/u);
      assert.notInclude(errors.join(" "), path);
      assert.notInclude(errors.join(" "), "unprinted");
    }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
  );

  it.effect("accepts canonical built-in flag values", () =>
    Effect.forEach(
      [
        ["--log-level", "debug", "--version"],
        ["--no-log-websocket-events", "--version"],
      ],
      runCliWithRuntime,
      { discard: true },
    ),
  );

  it.effect("rejects invalid log-level casing before launching the server", () =>
    Effect.gen(function* () {
      const error = yield* runCliWithRuntime(["--log-level", "Debug"]).pipe(Effect.flip);

      if (!CliError.isCliError(error)) {
        assert.fail(`Expected CliError, got ${String(error)}`);
      }
      if (error._tag !== "InvalidValue") {
        assert.fail(`Expected InvalidValue, got ${error._tag}`);
      }
      assert.equal(error.option, "log-level");
      assert.equal(error.value, "Debug");
    }),
  );

  it.effect("executes auth pairing subcommands and redacts secrets from list output", () =>
    Effect.gen(function* () {
      const baseDir = mkdtempSync(join(tmpdir(), "t3-cli-auth-pairing-test-"));

      const createdOutput = yield* captureStdout(
        runCli(["auth", "pairing", "create", "--base-dir", baseDir, "--json"]),
      );
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const created = JSON.parse(createdOutput.output) as {
        readonly id: string;
        readonly credential: string;
      };
      const listedOutput = yield* captureStdout(
        runCli(["auth", "pairing", "list", "--base-dir", baseDir, "--json"]),
      );
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const listed = JSON.parse(listedOutput.output) as ReadonlyArray<{
        readonly id: string;
        readonly credential?: string;
      }>;

      assert.equal(typeof created.id, "string");
      assert.equal(typeof created.credential, "string");
      assert.equal(created.credential.length > 0, true);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.id, created.id);
      assert.equal("credential" in (listed[0] ?? {}), false);
    }),
  );

  it.effect("executes auth session subcommands and redacts secrets from list output", () =>
    Effect.gen(function* () {
      const baseDir = mkdtempSync(join(tmpdir(), "t3-cli-auth-session-test-"));

      const issuedOutput = yield* captureStdout(
        runCli(["auth", "session", "issue", "--base-dir", baseDir, "--json"]),
      );
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const issued = JSON.parse(issuedOutput.output) as {
        readonly sessionId: string;
        readonly token: string;
        readonly role: string;
      };
      const listedOutput = yield* captureStdout(
        runCli(["auth", "session", "list", "--base-dir", baseDir, "--json"]),
      );
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const listed = JSON.parse(listedOutput.output) as ReadonlyArray<{
        readonly sessionId: string;
        readonly token?: string;
        readonly role: string;
      }>;

      assert.equal(typeof issued.sessionId, "string");
      assert.equal(typeof issued.token, "string");
      assert.equal(issued.role, "owner");
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.sessionId, issued.sessionId);
      assert.equal(listed[0]?.role, "owner");
      assert.equal("token" in (listed[0] ?? {}), false);
    }),
  );

  it.effect("rejects invalid ttl values before running auth commands", () =>
    Effect.gen(function* () {
      const error = yield* runCliWithRuntime(["auth", "pairing", "create", "--ttl", "soon"]).pipe(
        Effect.flip,
      );

      if (!CliError.isCliError(error)) {
        assert.fail(`Expected CliError, got ${String(error)}`);
      }
      if (error._tag !== "ShowHelp") {
        assert.fail(`Expected ShowHelp, got ${error._tag}`);
      }
      assert.deepEqual(error.commandPath, ["cafe-code", "auth", "pairing", "create"]);
      const ttlError = error.errors[0] as CliError.CliError | undefined;
      if (!ttlError || ttlError._tag !== "InvalidValue") {
        assert.fail(`Expected InvalidValue, got ${String(ttlError?._tag)}`);
      }
      assert.equal(ttlError.option, "ttl");
      assert.equal(ttlError.value, "soon");
      assert.isTrue(ttlError.message.includes("Invalid duration"));
      assert.isTrue(ttlError.message.includes("5m, 1h, 30d, or 15 minutes"));
    }),
  );

  it.effect("adds, renames, and removes projects offline through the orchestration engine", () =>
    Effect.gen(function* () {
      const baseDir = mkdtempSync(join(tmpdir(), "cafecode-cli-projects-offline-test-"));
      const workspaceRoot = mkdtempSync(join(tmpdir(), "cafecode-cli-projects-workspace-"));

      yield* runCliWithRuntime([
        "project",
        "add",
        workspaceRoot,
        "--title",
        "Alpha",
        "--base-dir",
        baseDir,
      ]);
      const afterAdd = yield* readPersistedSnapshot(baseDir);
      const addedProject = afterAdd.projects.find(
        (project) => project.workspaceRoot === workspaceRoot && project.deletedAt === null,
      );
      assert.isTrue(addedProject !== undefined);
      assert.equal(addedProject?.title, "Alpha");

      yield* runCliWithRuntime(["project", "rename", workspaceRoot, "Beta", "--base-dir", baseDir]);
      const afterRename = yield* readPersistedSnapshot(baseDir);
      const renamedProject = afterRename.projects.find(
        (project) => project.id === addedProject?.id,
      );
      assert.equal(renamedProject?.title, "Beta");
      assert.equal(renamedProject?.deletedAt, null);

      yield* runCliWithRuntime([
        "project",
        "remove",
        addedProject?.id ?? "",
        "--base-dir",
        baseDir,
      ]);
      const afterRemove = yield* readPersistedSnapshot(baseDir);
      const removedProject = afterRemove.projects.find(
        (project) => project.id === addedProject?.id,
      );
      assert.isTrue((removedProject?.deletedAt ?? null) !== null);
    }),
  );

  it.effect("routes project commands through a running server when runtime state is present", () =>
    Effect.gen(function* () {
      const baseDir = mkdtempSync(join(tmpdir(), "cafecode-cli-projects-live-test-"));
      const workspaceRoot = mkdtempSync(join(tmpdir(), "cafecode-cli-projects-live-workspace-"));

      yield* withLiveProjectCliServer(baseDir, () =>
        Effect.gen(function* () {
          yield* runCliWithRuntime([
            "project",
            "add",
            workspaceRoot,
            "--title",
            "Live Project",
            "--base-dir",
            baseDir,
          ]);
          const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
          const readModel = yield* projectionSnapshotQuery.getSnapshot();
          const addedProject = readModel.projects.find(
            (project) => project.workspaceRoot === workspaceRoot && project.deletedAt === null,
          );
          assert.isTrue(addedProject !== undefined);
          assert.equal(addedProject?.title, "Live Project");
        }),
      );
    }),
  );

  it.effect("rejects dev-url on project commands", () =>
    Effect.gen(function* () {
      const workspaceRoot = mkdtempSync(
        join(tmpdir(), "cafecode-cli-projects-unknown-option-workspace-"),
      );
      const error = yield* runCliWithRuntime([
        "project",
        "add",
        workspaceRoot,
        "--dev-url",
        "http://127.0.0.1:5173",
      ]).pipe(Effect.flip);

      if (!CliError.isCliError(error)) {
        assert.fail(`Expected CliError, got ${String(error)}`);
      }
      if (error._tag !== "ShowHelp") {
        assert.fail(`Expected ShowHelp, got ${error._tag}`);
      }
      assert.deepEqual(error.commandPath, ["cafe-code", "project", "add"]);
      const optionError = error.errors[0] as CliError.CliError | undefined;
      if (!optionError || optionError._tag !== "UnrecognizedOption") {
        assert.fail(`Expected UnrecognizedOption, got ${String(optionError?._tag)}`);
      }
      assert.equal(optionError.option, "--dev-url");
    }),
  );
});
