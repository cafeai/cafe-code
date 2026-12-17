// @effect-diagnostics-next-line nodeBuiltinImport:off - NodeHttpServer.layer takes `NodeHttp.createServer` as arg
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@cafecode/shared/Net";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Command } from "effect/unstable/cli";
import { FetchHttpClient } from "effect/unstable/http";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpServer from "effect/unstable/http/HttpServer";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";

import { AuthControlPlaneRuntimeLive } from "../auth/Layers/AuthControlPlane.ts";
import { ServerAuthLive } from "../auth/Layers/ServerAuth.ts";
import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore.ts";
import { AuthControlPlane } from "../auth/Services/AuthControlPlane.ts";
import { ServerConfig, type ServerConfigShape } from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  orchestrationDispatchRouteLayer,
  orchestrationSnapshotRouteLayer,
} from "../orchestration/http.ts";
import { OrchestrationLayerLive } from "../orchestration/runtimeLayer.ts";
import { layerConfig as SqlitePersistenceLayerLive } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { WorkspacePathsLive } from "../workspace/Layers/WorkspacePaths.ts";
import { resolveCliAuthConfig } from "./config.ts";
import { projectCommand } from "./project.ts";

const IsolatedCliLayer = Layer.mergeAll(
  NodeServices.layer,
  NetService.layer,
  FetchHttpClient.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);

const projectCliTestProviderService = {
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

const runProjectCli = (args: ReadonlyArray<string>) =>
  Command.runWith(projectCommand, { version: "0.0.0" })(args);

const makeIsolatedConfig = (baseDir: string) =>
  resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());

const makePersistenceLayer = (config: ServerConfigShape) =>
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

const readPersistedSnapshot = (config: ServerConfigShape) =>
  Effect.gen(function* () {
    const query = yield* ProjectionSnapshotQuery;
    return yield* query.getSnapshot();
  }).pipe(Effect.provide(makePersistenceLayer(config)));

const makeConnectionRefusedError = (address: string, port: number) =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error(`connect ECONNREFUSED ${address}:${port}`), {
      code: "ECONNREFUSED",
    }),
  });

const assertProjectCommandError = (error: unknown, expectedSubstring: string) => {
  if (
    typeof error !== "object" ||
    error === null ||
    !("_tag" in error) ||
    error._tag !== "ProjectCommandError" ||
    !("message" in error) ||
    typeof error.message !== "string"
  ) {
    assert.fail(`Expected ProjectCommandError, got ${String(error)}`);
  }
  assert.isTrue(
    error.message.includes(expectedSubstring),
    `Expected error message "${error.message}" to include "${expectedSubstring}"`,
  );
};

it.layer(IsolatedCliLayer, { excludeTestServices: true })("project cli coordination", (it) => {
  it.effect(
    "routes live project commands with a single snapshot fetch and preserves runtime state",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-live-base-",
          });
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-live-ws-",
          });
          const config = yield* makeIsolatedConfig(baseDir);

          let snapshotRequests = 0;
          let dispatchRequests = 0;
          const serverLayer = HttpRouter.serve(
            Layer.mergeAll(orchestrationSnapshotRouteLayer, orchestrationDispatchRouteLayer),
            {
              disableListenLog: true,
              disableLogger: true,
            },
          ).pipe(
            Layer.provideMerge(
              ServerAuthLive.pipe(
                Layer.provideMerge(SqlitePersistenceLayerLive),
                Layer.provide(ServerSecretStoreLive),
              ),
            ),
            Layer.provideMerge(makePersistenceLayer(config)),
            Layer.provideMerge(Layer.succeed(ProviderService, projectCliTestProviderService)),
            Layer.provideMerge(
              NodeHttpServer.layer(
                () => {
                  const server = NodeHttp.createServer();
                  server.on("request", (request) => {
                    if (request.method === "GET" && request.url === "/api/orchestration/snapshot") {
                      snapshotRequests += 1;
                    } else if (
                      request.method === "POST" &&
                      request.url === "/api/orchestration/dispatch"
                    ) {
                      dispatchRequests += 1;
                    }
                  });
                  return server;
                },
                {
                  host: "127.0.0.1",
                  port: 0,
                },
              ),
            ),
            Layer.provideMerge(NodeServices.layer),
            Layer.provide(Layer.succeed(ServerConfig, config)),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                assert.fail(`Expected TCP address, got ${String(address)}`);
              }

              const persistedState = yield* makePersistedServerRuntimeState({
                config,
                port: address.port,
              });
              yield* persistServerRuntimeState({
                path: config.serverRuntimeStatePath,
                state: persistedState,
              });

              yield* runProjectCli([
                "add",
                workspaceRoot,
                "--title",
                "Live Once",
                "--base-dir",
                baseDir,
              ]);

              assert.equal(snapshotRequests, 1);
              assert.equal(dispatchRequests, 1);

              const remainingState = yield* readPersistedServerRuntimeState(
                config.serverRuntimeStatePath,
              );
              assert.deepEqual(remainingState, Option.some(persistedState));

              const snapshotQuery = yield* ProjectionSnapshotQuery;
              const snapshot = yield* snapshotQuery.getSnapshot();
              const addedProject = snapshot.projects.find(
                (project) => project.workspaceRoot === workspaceRoot && project.deletedAt === null,
              );
              assert.equal(addedProject?.title, "Live Once");
            }).pipe(Effect.provide(Layer.mergeAll(serverLayer, NodeServices.layer))),
          );

          const remainingCliSessions = yield* Effect.gen(function* () {
            const authControlPlane = yield* AuthControlPlane;
            const sessions = yield* authControlPlane.listSessions();
            return sessions.filter((session) => session.client.label === "cafe code project cli");
          }).pipe(
            Effect.provide(
              AuthControlPlaneRuntimeLive.pipe(Layer.provide(Layer.succeed(ServerConfig, config))),
            ),
          );
          assert.deepEqual(remainingCliSessions, []);
        }),
      ),
  );

  it.effect(
    "treats a timed-out live snapshot probe as inconclusive without deleting runtime state or mutating offline",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-timeout-base-",
          });
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-timeout-ws-",
          });
          const config = yield* makeIsolatedConfig(baseDir);

          let snapshotRequests = 0;
          const releaseStalled = yield* Deferred.make<void>();
          const stalledSnapshotRoute = HttpRouter.add(
            "GET",
            "/api/orchestration/snapshot",
            Effect.gen(function* () {
              snapshotRequests += 1;
              yield* Deferred.await(releaseStalled);
              return HttpServerResponse.empty({ status: 503 });
            }),
          );
          const serverLayer = HttpRouter.serve(stalledSnapshotRoute, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(
              NodeHttpServer.layer(NodeHttp.createServer, {
                host: "127.0.0.1",
                port: 0,
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          );

          const persistedState = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(releaseStalled, undefined).pipe(Effect.asVoid),
              );
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                assert.fail(`Expected TCP address, got ${String(address)}`);
              }

              const state = yield* makePersistedServerRuntimeState({
                config,
                port: address.port,
              });
              yield* persistServerRuntimeState({
                path: config.serverRuntimeStatePath,
                state,
              });

              const error = yield* runProjectCli([
                "add",
                workspaceRoot,
                "--title",
                "Timed Out",
                "--base-dir",
                baseDir,
              ]).pipe(Effect.ensuring(Deferred.succeed(releaseStalled, undefined)), Effect.flip);

              assertProjectCommandError(error, "Timed out probing the running Cafe Code server");
              return state;
            }).pipe(Effect.provide(Layer.mergeAll(serverLayer, NodeServices.layer))),
          );

          assert.equal(snapshotRequests, 1);
          const remainingState = yield* readPersistedServerRuntimeState(
            config.serverRuntimeStatePath,
          );
          assert.deepEqual(remainingState, Option.some(persistedState));

          const snapshot = yield* readPersistedSnapshot(config);
          assert.deepEqual(snapshot.projects, []);
        }),
      ),
  );

  it.effect(
    "treats an HTTP 5xx live snapshot probe as inconclusive without deleting runtime state or mutating offline",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-http5xx-base-",
          });
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-http5xx-ws-",
          });
          const config = yield* makeIsolatedConfig(baseDir);

          const errorSnapshotRoute = HttpRouter.add(
            "GET",
            "/api/orchestration/snapshot",
            Effect.succeed(
              HttpServerResponse.jsonUnsafe({ error: "Server busy" }, { status: 503 }),
            ),
          );
          const serverLayer = HttpRouter.serve(errorSnapshotRoute, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(
              NodeHttpServer.layer(NodeHttp.createServer, {
                host: "127.0.0.1",
                port: 0,
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          );

          const persistedState = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                assert.fail(`Expected TCP address, got ${String(address)}`);
              }

              const state = yield* makePersistedServerRuntimeState({
                config,
                port: address.port,
              });
              yield* persistServerRuntimeState({
                path: config.serverRuntimeStatePath,
                state,
              });

              const error = yield* runProjectCli([
                "add",
                workspaceRoot,
                "--title",
                "Busy Server",
                "--base-dir",
                baseDir,
              ]).pipe(Effect.flip);

              assertProjectCommandError(error, "Server busy");
              return state;
            }).pipe(Effect.provide(Layer.mergeAll(serverLayer, NodeServices.layer))),
          );

          const remainingState = yield* readPersistedServerRuntimeState(
            config.serverRuntimeStatePath,
          );
          assert.deepEqual(remainingState, Option.some(persistedState));

          const snapshot = yield* readPersistedSnapshot(config);
          assert.deepEqual(snapshot.projects, []);
        }),
      ),
  );

  it.effect(
    "preserves confirmed offline mutations without runtime state and after stale loopback ECONNREFUSED",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-offline-base-",
          });
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-offline-ws-",
          });
          const config = yield* makeIsolatedConfig(baseDir);

          yield* runProjectCli([
            "add",
            workspaceRoot,
            "--title",
            "Offline Initial",
            "--base-dir",
            baseDir,
          ]);
          const afterAdd = yield* readPersistedSnapshot(config);
          assert.equal(afterAdd.projects.length, 1);
          assert.equal(afterAdd.projects[0]?.title, "Offline Initial");

          const closedPort = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                assert.fail(`Expected TCP address, got ${String(address)}`);
              }
              return address.port;
            }).pipe(
              Effect.provide(
                NodeHttpServer.layer(NodeHttp.createServer, {
                  host: "127.0.0.1",
                  port: 0,
                }),
              ),
            ),
          );

          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state: yield* makePersistedServerRuntimeState({
              config,
              port: closedPort,
            }),
          });

          yield* runProjectCli([
            "rename",
            workspaceRoot,
            "Offline Recovered",
            "--base-dir",
            baseDir,
          ]);

          assert.equal(yield* fs.exists(config.serverRuntimeStatePath), false);
          const afterRename = yield* readPersistedSnapshot(config);
          assert.equal(afterRename.projects.length, 1);
          assert.equal(afterRename.projects[0]?.title, "Offline Recovered");
        }),
      ),
  );

  it.effect(
    "refuses offline fallback when runtime state is corrupt, non-loopback, or replaced during probe",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-guards-base-",
          });
          const workspaceRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "cafecode-project-cli-guards-ws-",
          });
          const config = yield* makeIsolatedConfig(baseDir);

          // Corrupt runtime descriptor present on disk
          yield* fs.writeFileString(config.serverRuntimeStatePath, "{corrupt");
          const corruptError = yield* runProjectCli([
            "add",
            workspaceRoot,
            "--title",
            "Corrupt Guard",
            "--base-dir",
            baseDir,
          ]).pipe(Effect.flip);
          assertProjectCommandError(corruptError, "refusing to modify projects offline");
          assert.equal(yield* fs.readFileString(config.serverRuntimeStatePath), "{corrupt");

          // Non-loopback ECONNREFUSED must remain inconclusive
          const remoteState = yield* makePersistedServerRuntimeState({
            config: { host: "192.0.2.10" },
            port: 3773,
          });
          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state: remoteState,
          });
          const nonLoopbackError = yield* runProjectCli([
            "add",
            workspaceRoot,
            "--title",
            "Remote Guard",
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(FetchHttpClient.Fetch, () =>
              Promise.reject(makeConnectionRefusedError("192.0.2.10", 3773)),
            ),
            Effect.flip,
          );
          assertProjectCommandError(nonLoopbackError, "refusing to modify projects offline");
          assert.deepEqual(
            yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath),
            Option.some(remoteState),
          );

          // Loopback ECONNREFUSED must not delete a replacement runtime descriptor
          const staleState = yield* makePersistedServerRuntimeState({
            config,
            port: 41_111,
          });
          const replacementState = {
            ...(yield* makePersistedServerRuntimeState({
              config,
              port: 42_222,
            })),
            pid: staleState.pid + 1,
          };
          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state: staleState,
          });
          const replacedError = yield* runProjectCli([
            "add",
            workspaceRoot,
            "--title",
            "Replaced Guard",
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(FetchHttpClient.Fetch, async () => {
              await Effect.runPromise(
                persistServerRuntimeState({
                  path: config.serverRuntimeStatePath,
                  state: replacementState,
                }).pipe(Effect.provide(NodeServices.layer)),
              );
              throw makeConnectionRefusedError("127.0.0.1", 41_111);
            }),
            Effect.flip,
          );
          assertProjectCommandError(replacedError, "Server runtime state changed");
          assert.deepEqual(
            yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath),
            Option.some(replacementState),
          );

          const snapshot = yield* readPersistedSnapshot(config);
          assert.deepEqual(snapshot.projects, []);
        }),
      ),
  );
});
