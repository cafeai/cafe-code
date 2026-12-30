import {
  EventId,
  PROVIDER_DAEMON_DRAIN_PATH,
  PROVIDER_DAEMON_EVENTS_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_LEASES_PATH,
  PROVIDER_DAEMON_LIVENESS_PATH,
  PROVIDER_DAEMON_STARTUP_READINESS_PATH,
  PROVIDER_DAEMON_RETIRE_PATH,
  ProviderDaemonDrainResponse,
  ProviderDaemonHealth,
  ProviderDaemonLeaseRequest,
  ProviderDaemonLeaseResponse,
  ProviderDaemonLiveness,
  ProviderDaemonStartupReadiness,
  ProviderDaemonRetirementResponse,
  type ProviderDaemonRetirementRequest,
  ProviderDaemonRpcRequest,
  ProviderDaemonRpcEnvelope,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  type ProviderDaemonEventRecord,
  type ProviderRuntimeEvent,
  RuntimeTaskId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { assert, describe, expect, it, vi } from "@effect/vitest";
import type { TestContext } from "vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlError from "effect/unstable/sql/SqlError";
import { EventEmitter } from "node:events";
// Native transport fixture: retain actual loopback socket, request and close ownership qualification.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as http from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as net from "node:net";
import type { Socket } from "node:net";

import { ProviderAdapterRegistry } from "../provider/Services/ProviderAdapterRegistry.ts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterRewindOutcomeUnknownError,
  ProviderAdapterValidationError,
  ProviderValidationError,
} from "../provider/Errors.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProviderSupervisorRegistryLive } from "../providerSupervisor/ProviderSupervisorRegistry.ts";
import {
  captureProviderDaemonProcessDiagnostic,
  captureProviderDaemonProcessIdentity,
  handleProviderDaemonEventStream,
  runProviderDaemonServer,
  runProviderDaemonServerForever,
  writeProviderDaemonStreamLine,
  type ProviderDaemonServerOptions,
  type ProviderDaemonProcessIdentityDependencies,
} from "./ProviderDaemonServer.ts";
import type { ProviderDaemonPersistentEventJournal } from "./EventJournal.ts";
import {
  ProviderRuntimeInventory,
  ProviderRuntimeInventoryLocalLive,
} from "./ProviderRuntimeInventory.ts";
import {
  ProviderDaemonRpcResponseError,
  RemoteProviderServiceLive,
  requestProviderDaemonCapabilities,
} from "./RemoteProviderService.ts";
import { ServerConfig } from "../config.ts";
import {
  MANAGEMENT_SESSION_DAEMON_PATH,
  installManagementSessionRuntime,
  makeManagementSessionRuntime,
} from "../mcp/sessionRuntime.ts";
import {
  SCHEDULING_SESSION_DAEMON_PATH,
  installSchedulingSessionRuntime,
  type SchedulingSessionAuthority,
} from "../scheduledFollowups/sessionRuntime.ts";
import {
  VISUALIZATION_SESSION_DAEMON_PATH,
  installVisualizationSessionRuntime,
  type VisualizationSessionAuthority,
} from "../visualizations/sessionRuntime.ts";
import { VisualizationGenerationId } from "@cafecode/contracts/visualizations";
import * as McpAppOwner from "../mcpApps/owner.ts";
import { privateVisualizationDaemonRequestCount } from "../visualizations/privateDaemonBody.ts";
import { MCP_APP_JSON_MAX_TRANSPORT_BYTES } from "@cafecode/shared/mcpAppJson";
import { dataProfileIdentity } from "@cafecode/shared/dataProfileIdentity";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";

const decodeProviderJsonString = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeErrorKeysJsonString = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Record(Schema.String, Schema.Unknown) })),
);
const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const TEST_TOKEN = "provider-daemon-test-token-000000000000000000000000";

const decodeProviderDaemonHealth = Schema.decodeUnknownSync(ProviderDaemonHealth);
const decodeProviderDaemonDrainResponseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonDrainResponse),
);
const decodeProviderDaemonLiveness = Schema.decodeUnknownSync(ProviderDaemonLiveness);
const decodeProviderDaemonStartupReadiness = Schema.decodeUnknownSync(
  ProviderDaemonStartupReadiness,
);
const encodeProviderDaemonHealthJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonHealth),
);
const encodeProviderDaemonLeaseRequestJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonLeaseRequest),
);
const decodeProviderDaemonLeaseResponseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonLeaseResponse),
);
const encodeProviderDaemonRpcRequestJson = Schema.encodeSync(
  Schema.fromJsonString(ProviderDaemonRpcRequest),
);
const decodeProviderDaemonRpcEnvelopeJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderDaemonRpcEnvelope),
);

const asEventId = (value: string): EventId => EventId.make(value);

function makeDaemonRecord(cursor: number): ProviderDaemonEventRecord {
  return {
    cursor,
    emittedAt: "2026-08-27T00:00:00.000Z",
    event: {
      eventId: asEventId(`stream-event-${cursor}`),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId: ThreadId.make("thread-stream"),
      createdAt: "2026-08-27T00:00:00.000Z",
      type: "session.started",
      payload: { message: `event-${cursor}` },
    },
  };
}

const startProviderDaemonServerOnEphemeralPort = (
  options: Omit<ProviderDaemonServerOptions, "port">,
  identityDependencies: ProviderDaemonProcessIdentityDependencies = { platform: "linux" },
) =>
  // Default unit tests never launch an OS identity helper, including on Windows.
  // Windows authority tests below inject deterministic native observations.
  runProviderDaemonServer({ ...options, port: 0 }, identityDependencies).pipe(
    Effect.map((snapshot) => {
      if (snapshot.port === null) {
        throw new Error("Expected provider daemon test server to bind a TCP port.");
      }
      return snapshot.port;
    }),
  );

/**
 * The command qualification uses the real daemon, but does not qualify a
 * perpetual event subscription. Keep that unrelated native stream finite at a
 * test-owned facade, while forwarding control requests and responses without
 * decoding, rewriting or replacing the real authenticated RPC/health path.
 * Cleanup owns only this facade's recorded sockets and upstream requests.
 */
const makeFiniteRemoteControlFacade = (
  daemonPort: number,
  eventsRefused: Deferred.Deferred<void>,
) => {
  const sockets = new Set<Socket>();
  const upstreamRequests = new Set<http.ClientRequest>();
  let eventRequests = 0;
  return Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<http.Server>((resolve, reject) => {
          const facade = http.createServer((request, response) => {
            const refuse = () => {
              response.writeHead(401, { "content-type": "application/json", connection: "close" });
              response.end('{"error":"synthetic subscription unavailable"}');
            };
            if (request.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
              refuse();
              return;
            }
            const url = new URL(request.url ?? "/", "http://127.0.0.1");
            if (
              request.method === "GET" &&
              url.pathname === "/api/provider-daemon/events" &&
              url.search === "?after=0"
            ) {
              eventRequests += 1;
              // Observe the exact native finite response, not merely a scheduled
              // event fiber, before issuing any command assertions below.
              response.once("finish", () =>
                Effect.runSync(Deferred.succeed(eventsRefused, undefined)),
              );
              refuse();
              return;
            }
            const controlPath =
              (request.method === "GET" && request.url === "/api/provider-daemon/health") ||
              (request.method === "POST" && request.url === "/api/provider-daemon/rpc");
            if (!controlPath) {
              response.writeHead(404, { connection: "close" });
              response.end();
              return;
            }
            const upstream = http.request(
              {
                hostname: "127.0.0.1",
                port: daemonPort,
                method: request.method,
                path: request.url,
                headers: {
                  authorization: request.headers.authorization,
                  ...(request.headers["content-type"] !== undefined
                    ? { "content-type": request.headers["content-type"] }
                    : {}),
                  ...(request.headers["content-length"] !== undefined
                    ? { "content-length": request.headers["content-length"] }
                    : {}),
                },
              },
              (nativeResponse) => {
                response.writeHead(nativeResponse.statusCode ?? 502, {
                  ...(nativeResponse.headers["content-type"] !== undefined
                    ? { "content-type": nativeResponse.headers["content-type"] }
                    : {}),
                  connection: "close",
                });
                nativeResponse.once("error", () => response.destroy());
                response.once("close", () => {
                  if (!response.writableFinished) nativeResponse.destroy();
                });
                nativeResponse.pipe(response);
              },
            );
            upstreamRequests.add(upstream);
            upstream.once("close", () => upstreamRequests.delete(upstream));
            upstream.once("error", () => {
              if (response.headersSent) response.destroy();
              else {
                response.writeHead(502, { connection: "close" });
                response.end();
              }
            });
            request.once("aborted", () => upstream.destroy());
            response.once("close", () => {
              if (!response.writableFinished) upstream.destroy();
            });
            request.pipe(upstream);
          });
          facade.on("connection", (socket) => {
            sockets.add(socket);
            socket.once("close", () => sockets.delete(socket));
          });
          facade.once("error", reject);
          facade.listen(0, "127.0.0.1", () => {
            facade.off("error", reject);
            resolve(facade);
          });
        }),
    ),
    (facade) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            for (const request of upstreamRequests) request.destroy();
            for (const socket of sockets) socket.destroy();
            facade.close((error) => (error ? reject(error) : resolve()));
          }),
      ),
  ).pipe(
    Effect.map((facade) => {
      const address = facade.address();
      if (address === null || typeof address === "string")
        throw Error("Expected scoped native facade port");
      return {
        endpoint: { httpBaseUrl: `http://127.0.0.1:${address.port}`, token: TEST_TOKEN },
        eventRequestCount: () => eventRequests,
      };
    }),
  );
};

const mockProviderService = {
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

const mockProviderAdapterRegistryLayer = Layer.effect(
  ProviderAdapterRegistry,
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    return {
      getByInstance: () => Effect.die("unexpected getByInstance"),
      getInstanceInfo: () => Effect.die("unexpected getInstanceInfo"),
      getModels: () => Effect.succeed([]),
      listInstances: () => Effect.succeed([ProviderInstanceId.make("codex")]),
      listProviders: () => Effect.succeed([ProviderDriverKind.make("codex")]),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes),
    };
  }),
);

const mockServerSettingsLayer = Layer.succeed(ServerSettingsService, {
  start: Effect.void,
  ready: Effect.void,
  getSettings: Effect.die("unexpected getSettings"),
  updateSettingsWith: () => Effect.die("unused atomic settings update"),
  updateSettings: () => Effect.die("unexpected updateSettings"),
  streamChanges: Stream.empty,
});

const makeProviderDaemonServerTestLayer = (providerService: ProviderServiceShape) =>
  Layer.mergeAll(
    Layer.succeed(ProviderService, providerService),
    ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
    mockServerSettingsLayer,
    ProviderSupervisorRegistryLive,
  ).pipe(Layer.provideMerge(SqlitePersistenceTest));

const makeControlledInventoryLayer = (
  providerService: ProviderServiceShape,
  snapshot: Effect.Effect<{ readonly configuredInstanceCount: number }>,
) =>
  Layer.mergeAll(
    Layer.succeed(ProviderService, providerService),
    Layer.succeed(ProviderRuntimeInventory, { snapshot }),
    mockServerSettingsLayer,
    ProviderSupervisorRegistryLive,
  ).pipe(Layer.provideMerge(SqlitePersistenceTest), Layer.provideMerge(retirementProfileLayer));

const sendRawPostOverSocket = (port: number, route: string, token: string, body: string) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly socket: net.Socket;
          readonly closed: Promise<void>;
        }>((resolve, reject) => {
          const socket = net.connect(port, "127.0.0.1");
          const closed = new Promise<void>((done) => {
            socket.once("close", () => done());
          });
          socket.on("error", () => undefined);
          socket.once("connect", () => {
            const payload = Buffer.from(body, "utf8");
            socket.write(
              `POST ${route} HTTP/1.1\r\n` +
                `Host: 127.0.0.1:${port}\r\n` +
                `Authorization: Bearer ${token}\r\n` +
                `Content-Type: application/json\r\n` +
                `Content-Length: ${payload.byteLength}\r\n` +
                `Connection: close\r\n\r\n`,
            );
            socket.write(payload);
            resolve({ socket, closed });
          });
          socket.once("error", reject);
        }),
    ),
    ({ socket, closed }) =>
      Effect.promise(async () => {
        if (!socket.destroyed) socket.destroy();
        await closed;
      }),
  );

const makeStartSessionService = (): ProviderServiceShape => ({
  ...mockProviderService,
  startSession: (threadId, input) =>
    Effect.succeed({
      provider: input.provider ?? ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: input.runtimeMode,
      threadId,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
});

const providerDaemonServerTestLayer = makeProviderDaemonServerTestLayer(mockProviderService);

const retirementProfileLayer = Layer.effect(
  ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return { ...config, dataProfile: "debug" as const };
  }),
).pipe(
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "cafe-cooperative-retirement-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
);

class SyntheticRetirementTransportError extends Data.TaggedError(
  "SyntheticRetirementTransportError",
)<{
  readonly message: string;
}> {}

/** Register exact cancellation and completion ownership before native IO.
 * Effect interruption alone does not join an original promise's late close. */
const retirementNative = <A>(execute: (signal: AbortSignal) => Promise<A>) =>
  Effect.gen(function* () {
    const owner = yield* Effect.acquireRelease(
      Effect.sync(() => ({
        abort: new AbortController(),
        pending: undefined as Promise<A> | undefined,
      })),
      (resource) =>
        Effect.promise(async () => {
          resource.abort.abort();
          if (resource.pending !== undefined) await resource.pending.catch(() => undefined);
        }),
    );
    return yield* Effect.tryPromise({
      try: () => {
        owner.pending = execute(owner.abort.signal);
        return owner.pending;
      },
      catch: () =>
        new SyntheticRetirementTransportError({
          message: "Synthetic retirement transport failed.",
        }),
    }).pipe(Effect.orDie);
  }).pipe(Effect.scoped);

const retirementHttp = (port: number, path: string, token: string, body?: string) =>
  retirementNative(async (signal) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal,
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body }),
    });
    return { status: response.status, text: await response.text() };
  });

const startRetirementDaemon = (options: Partial<ProviderDaemonServerOptions> = {}) =>
  Effect.gen(function* () {
    const listening = yield* Deferred.make<number>();
    const closed = yield* Deferred.make<void>();
    const logger = Logger.make<unknown, void>(({ message }) => {
      if (!Array.isArray(message) || message[0] !== "provider daemon listening") return;
      const metadata: unknown = message[1];
      if (
        typeof metadata === "object" &&
        metadata !== null &&
        "port" in metadata &&
        typeof metadata.port === "number"
      )
        Deferred.doneUnsafe(listening, Effect.succeed(metadata.port));
    });
    const fiber = yield* runProviderDaemonServerForever(
      {
        port: 0,
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        runtimeBuildId: "a".repeat(64),
        ...options,
      },
      { platform: "linux" },
    ).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      Effect.ensuring(Deferred.succeed(closed, undefined)),
      Effect.forkScoped,
    );
    return { port: yield* Deferred.await(listening), closed, fiber };
  });

/** Own every new native request before admission, including hard-timeout
 * retirement. The outer task is joined after its scoped server finalizes; a
 * late listen finishes under an uninterruptible acquisition before that scope
 * may close. Diagnostic gates are released before sockets are retired, so no
 * artificial held dependency can deadlock teardown or outlive the test. */
function makeStartupReadinessNativeOwner(test: TestContext) {
  const controller = new AbortController();
  const requests = new Map<http.ClientRequest, () => void>();
  const closes = new Set<Promise<void>>();
  const releases = new Set<() => void>();
  let retired = false;
  let running: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const active = () => {
    if (retired || test.signal.aborted) throw new Error("Synthetic readiness fixture retired.");
  };
  const quiesce = () => {
    retired = true;
    for (const release of releases) release();
    for (const cancel of requests.values()) cancel();
  };
  const retire = () => {
    quiesce();
    controller.abort();
  };
  const close = () => {
    closing ??= (async () => {
      retire();
      try {
        if (running !== undefined) await running.catch(() => undefined);
        await Promise.all([...closes]);
      } finally {
        test.signal.removeEventListener("abort", retire);
      }
    })();
    return closing;
  };
  // This public owner exists before Effect layer/SQLite/server construction.
  test.signal.addEventListener("abort", retire, { once: true });
  test.onTestFinished(close);
  const request = (
    port: number,
    route: string,
    token: string | null = TEST_TOKEN,
    body?: string,
    stopAfterText?: (text: string) => boolean,
  ): Promise<{ readonly status: number; readonly text: string }> => {
    active();
    return new Promise((resolve, reject) => {
      let closed = false;
      let ended = false;
      let reply: { readonly status: number; readonly text: string } | undefined;
      const refuse = () => {
        if (!ended) reject(new Error("Synthetic readiness HTTP request did not complete."));
      };
      const settle = () => {
        if (closed && ended && reply !== undefined) resolve(reply);
      };
      const native = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: route,
          method: body === undefined ? "GET" : "POST",
          agent: false,
          headers: {
            connection: "close",
            ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.once("error", refuse);
          response.once("aborted", refuse);
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 128 * 1024) {
              refuse();
              native.destroy();
              return;
            }
            chunks.push(chunk);
            if (stopAfterText !== undefined) {
              const text = Buffer.concat(chunks).toString("utf8");
              if (stopAfterText(text)) {
                // An event subscription is intentionally open-ended. After a
                // complete terminal record, close this exact native request
                // and wait for its close just as for a finite response.
                reply = { status: response.statusCode ?? 0, text };
                ended = true;
                native.destroy();
              }
            }
          });
          response.once("end", () => {
            reply = {
              status: response.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
            };
            ended = true;
            settle();
          });
        },
      );
      native.once("error", refuse);
      let markClosed!: () => void;
      const joinedClose = new Promise<void>((done) => {
        markClosed = done;
      });
      closes.add(joinedClose);
      requests.set(native, () => {
        refuse();
        native.destroy();
      });
      native.once("close", () => {
        closed = true;
        requests.delete(native);
        closes.delete(joinedClose);
        markClosed();
        if (stopAfterText !== undefined) refuse();
        settle();
      });
      native.end(body);
    });
  };
  return {
    active,
    quiesce,
    close,
    request,
    releaseBeforeClose: (release: () => void) => releases.add(release),
    run: <E>(effect: Effect.Effect<void, E>) => {
      active();
      running = Effect.runPromise(effect, { signal: controller.signal });
      return running;
    },
  };
}

const retirementRequestFromHealth = (
  health: ProviderDaemonHealth,
): ProviderDaemonRetirementRequest => {
  if (
    health.runtimeBuildId === undefined ||
    health.dataProfile === undefined ||
    health.dataProfileId === undefined
  )
    throw new Error("Expected the synthetic daemon's exact profiled identity.");
  return {
    protocolVersion: 1,
    pid: health.pid,
    startedAt: health.startedAt,
    runtimeBuildId: health.runtimeBuildId,
    dataProfile: health.dataProfile,
    dataProfileId: health.dataProfileId,
    nonce: "c".repeat(64),
  };
};

const lateCompletion = (threadId: string): ProviderRuntimeEvent => ({
  type: "turn.completed",
  eventId: asEventId(`late-event-${threadId}`),
  provider: ProviderDriverKind.make("codex"),
  threadId: ThreadId.make(threadId),
  createdAt: "2026-01-01T00:00:00.000Z",
  payload: { state: "completed" },
});

describe("ProviderDaemonServer", () => {
  it.effect.skipIf(process.platform === "win32")(
    "publishes the exact journal cursor only after clean profiled shutdown",
    () => {
      const journaled = Deferred.makeUnsafe<void>();
      const service: ProviderServiceShape = {
        ...mockProviderService,
        streamEvents: Stream.make(makeDaemonRecord(1).event).pipe(Stream.concat(Stream.never)),
      };
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const daemonId = "abcd1234abcd1234";
        const owner = `provider-daemon:${daemonId}`;
        const daemon = yield* startRetirementDaemon({
          daemonId,
          onRuntimeEventJournaled: () => {
            Deferred.doneUnsafe(journaled, Effect.void);
          },
        });
        yield* Deferred.await(journaled);
        const receipt = () => sql<{ retired_at: string | null; last_cursor: number }>`
          SELECT retired_at, last_cursor FROM storage_journal_retirements WHERE owner_key = ${owner}`;
        assert.deepEqual(yield* receipt(), [{ retired_at: null, last_cursor: 0 }]);
        const healthReply = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_HEALTH_PATH,
          TEST_TOKEN,
        );
        const health = decodeProviderDaemonHealth(decodeProviderJsonString(healthReply.text));
        assert.isAbove(health.eventCursor, 0);
        const accepted = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_RETIRE_PATH,
          TEST_TOKEN,
          encodeProviderJsonString(retirementRequestFromHealth(health)),
        );
        assert.equal(accepted.status, 200);
        yield* Fiber.join(daemon.fiber);
        const [closed] = yield* receipt();
        assert.equal(closed?.last_cursor, health.eventCursor);
        assert.isString(closed?.retired_at);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(makeProviderDaemonServerTestLayer(service), retirementProfileLayer),
        ),
      );
    },
  );

  it.effect.skipIf(process.platform === "win32")(
    "retires only the exact root-authenticated profiled owner after its finite reply",
    () =>
      Effect.gen(function* () {
        const daemon = yield* startRetirementDaemon();
        const healthReply = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_HEALTH_PATH,
          TEST_TOKEN,
        );
        assert.equal(healthReply.status, 200);
        const health = decodeProviderDaemonHealth(decodeProviderJsonString(healthReply.text));
        assert.equal(health.retirementProtocol, 1);
        const request = retirementRequestFromHealth(health);
        const leaseReply = yield* retirementHttp(
          daemon.port,
          "/api/provider-daemon/leases",
          TEST_TOKEN,
          encodeProviderDaemonLeaseRequestJson({
            clientKind: "desktop-main",
            capabilities: ["health", "events", "rpc", "lease"],
          }),
        );
        const lease = decodeProviderDaemonLeaseResponseJson(leaseReply.text);
        for (const token of ["not-the-root-credential", lease.token]) {
          const denied = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_RETIRE_PATH,
            token,
            encodeProviderJsonString(request),
          );
          assert.equal(denied.status, 403);
          assert.deepEqual(decodeProviderJsonString(denied.text), {
            error: "Provider daemon retirement refused.",
          });
        }
        const invalidBodies = [
          ...[
            { ...request, pid: request.pid + 1 },
            { ...request, startedAt: "2026-01-01T00:00:00.000Z" },
            { ...request, runtimeBuildId: "b".repeat(64) },
            { ...request, dataProfile: "production" },
            { ...request, dataProfileId: "b".repeat(64) },
            { ...request, nonce: "c".repeat(63) },
            { ...request, nonce: `${"c".repeat(64)}\n` },
            { ...request, extra: "synthetic-secret-must-not-echo" },
            { padding: "synthetic-secret-must-not-echo".repeat(100) },
          ].map((value) => encodeProviderJsonString(value)),
          '{"nonce":"synthetic-secret-must-not-echo"',
        ];
        for (const body of invalidBodies) {
          const denied = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_RETIRE_PATH,
            TEST_TOKEN,
            body,
          );
          assert.equal(denied.status, 403);
          assert.deepEqual(decodeProviderJsonString(denied.text), {
            error: "Provider daemon retirement refused.",
          });
          assert.isFalse(yield* Deferred.isDone(daemon.closed));
        }
        const accepted = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_RETIRE_PATH,
          TEST_TOKEN,
          encodeProviderJsonString(request),
        );
        assert.equal(accepted.status, 200);
        assert.deepEqual(
          Schema.decodeUnknownSync(ProviderDaemonRetirementResponse)(
            decodeProviderJsonString(accepted.text),
          ),
          { accepted: true, ...request },
        );
        // The actual completed response is observed before joining the real
        // lifecycle. No test callback or copied PID substitutes for closure.
        yield* Deferred.await(daemon.closed);
        yield* Fiber.join(daemon.fiber);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(providerDaemonServerTestLayer, retirementProfileLayer)),
      ),
  );

  it.effect.skipIf(process.platform === "win32")(
    "consumes retirement once and closes an actual open event stream without a shutdown deadlock",
    () => {
      const journaled = Deferred.makeUnsafe<void>();
      const service: ProviderServiceShape = {
        ...mockProviderService,
        streamEvents: Stream.make(makeDaemonRecord(1).event),
      };
      return Effect.gen(function* () {
        const daemon = yield* startRetirementDaemon({
          onRuntimeEventJournaled: () => {
            Deferred.doneUnsafe(journaled, Effect.void);
          },
        });
        yield* Deferred.await(journaled);
        const healthReply = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_HEALTH_PATH,
          TEST_TOKEN,
        );
        const health = decodeProviderDaemonHealth(decodeProviderJsonString(healthReply.text));
        const request = retirementRequestFromHealth(health);
        const streamOwner = yield* Effect.acquireRelease(
          Effect.sync(() => ({
            abort: new AbortController(),
            pending: undefined as Promise<Response> | undefined,
          })),
          (resource) =>
            Effect.promise(async () => {
              resource.abort.abort();
              if (resource.pending !== undefined) {
                const lateResponse = await resource.pending.catch(() => undefined);
                await lateResponse?.body?.cancel().catch(() => undefined);
              }
            }),
        );
        const events = yield* Effect.promise(() => {
          streamOwner.pending = fetch(
            `http://127.0.0.1:${daemon.port}/api/provider-daemon/events?after=0`,
            {
              signal: streamOwner.abort.signal,
              headers: { authorization: `Bearer ${TEST_TOKEN}` },
            },
          );
          return streamOwner.pending;
        });
        assert.equal(events.status, 200);
        // Two original native requests compete for the same one-use reserve.
        // Closure can retire the losing socket before its refusal is received;
        // it must never produce a second accepted response.
        const replies = yield* retirementNative((signal) =>
          Promise.allSettled(
            [0, 1].map(async () => {
              const reply = await fetch(
                `http://127.0.0.1:${daemon.port}${PROVIDER_DAEMON_RETIRE_PATH}`,
                {
                  signal,
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${TEST_TOKEN}`,
                    "content-type": "application/json",
                  },
                  body: encodeProviderJsonString(request),
                },
              );
              return { status: reply.status, text: await reply.text() };
            }),
          ),
        );
        const accepted = replies.flatMap((reply) =>
          reply.status === "fulfilled" && reply.value.status === 200 ? [reply.value] : [],
        );
        assert.equal(accepted.length, 1);
        assert.deepEqual(decodeProviderJsonString(accepted[0]?.text ?? ""), {
          accepted: true,
          ...request,
        });
        for (const reply of replies) {
          if (reply.status === "fulfilled" && reply.value.status !== 200) {
            assert.equal(reply.value.status, 403);
            assert.deepEqual(decodeProviderJsonString(reply.value.text), {
              error: "Provider daemon retirement refused.",
            });
          }
        }
        yield* Deferred.await(daemon.closed);
        yield* Fiber.join(daemon.fiber);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(makeProviderDaemonServerTestLayer(service), retirementProfileLayer),
        ),
      );
    },
  );

  it.effect(
    "omits retirement authority from directly hosted, legacy, supervised and Windows lifecycles",
    () =>
      Effect.gen(function* () {
        const direct = yield* startProviderDaemonServerOnEphemeralPort({
          token: TEST_TOKEN,
          version: "0.0.0-test",
          runtimeBuildId: "a".repeat(64),
        });
        const directHealth = yield* retirementHttp(direct, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN);
        assert.isUndefined(
          decodeProviderDaemonHealth(decodeProviderJsonString(directHealth.text))
            .retirementProtocol,
        );
        const directDenied = yield* retirementHttp(
          direct,
          PROVIDER_DAEMON_RETIRE_PATH,
          TEST_TOKEN,
          "{}",
        );
        assert.equal(directDenied.status, 403);
        const cases: ReadonlyArray<Partial<ProviderDaemonServerOptions>> = [
          { runtimeBuildId: "legacy-build-without-binding" },
          { mode: "provider-supervisor" },
        ];
        for (const options of cases) {
          yield* Effect.gen(function* () {
            const daemon = yield* startRetirementDaemon(options);
            const reply = yield* retirementHttp(
              daemon.port,
              PROVIDER_DAEMON_HEALTH_PATH,
              TEST_TOKEN,
            );
            assert.isUndefined(
              decodeProviderDaemonHealth(decodeProviderJsonString(reply.text)).retirementProtocol,
            );
            const denied = yield* retirementHttp(
              daemon.port,
              PROVIDER_DAEMON_RETIRE_PATH,
              TEST_TOKEN,
              "{}",
            );
            assert.equal(denied.status, 403);
            assert.isFalse(yield* Deferred.isDone(daemon.closed));
          }).pipe(Effect.scoped);
        }
        const upstream = yield* startRetirementDaemon().pipe(
          Effect.provideService(ProviderRuntimeInventory, {
            snapshot: Effect.succeed({
              configuredInstanceCount: 0,
              upstreamSupervisor: { configured: true, reachable: false },
            }),
          }),
        );
        const upstreamHealth = yield* retirementHttp(
          upstream.port,
          PROVIDER_DAEMON_HEALTH_PATH,
          TEST_TOKEN,
        );
        assert.isUndefined(
          decodeProviderDaemonHealth(decodeProviderJsonString(upstreamHealth.text))
            .retirementProtocol,
        );
        const upstreamDenied = yield* retirementHttp(
          upstream.port,
          PROVIDER_DAEMON_RETIRE_PATH,
          TEST_TOKEN,
          "{}",
        );
        assert.equal(upstreamDenied.status, 403);
        if (process.platform === "win32") {
          const daemon = yield* startRetirementDaemon();
          const reply = yield* retirementHttp(daemon.port, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN);
          assert.isUndefined(
            decodeProviderDaemonHealth(decodeProviderJsonString(reply.text)).retirementProtocol,
          );
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(providerDaemonServerTestLayer, retirementProfileLayer)),
      ),
  );

  it.effect(
    "only carries pre-write Muse steering refusals over the authenticated daemon RPC",
    () => {
      const tag = "muse-follow-up-not-admitted";
      const service: ProviderServiceShape = {
        ...mockProviderService,
        steerTurn: (input) =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: input.input === "foreign" ? "gemini" : "muse",
              method: input.input === "written" ? "turn/steer" : "steerTurn",
              ...(input.input !== "unknown" ? { remoteErrorTag: tag } : {}),
              detail: "Synthetic " + tag,
            }),
          ),
      };
      return Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
        });
        for (const input of ["unsent", "foreign", "written", "unknown"]) {
          const response = yield* retirementHttp(
            port,
            "/api/provider-daemon/rpc",
            TEST_TOKEN,
            encodeProviderJsonString({
              method: "steerTurn",
              commandId: "synthetic-muse-steering-refusal-" + input,
              payload: {
                threadId: "muse-thread",
                input,
                expectedTurnId: "root",
                messageId: "msg",
                intentSequence: 41,
              },
            }),
          );
          const envelope = decodeProviderDaemonRpcEnvelopeJson(response.text);
          if (envelope.ok) return yield* Effect.die("Expected a synthetic refusal");
          assert.equal(
            envelope.error.tag,
            input === "unsent" ? tag : "ProviderAdapterRequestError",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(service)));
    },
  );

  it.effect("preserves ordinary opaque cursor data and strips unrelated unknown extras", () => {
    const seen: unknown[] = [];
    const service: ProviderServiceShape = {
      ...mockProviderService,
      startSession: (_threadId, input) =>
        Effect.sync(() => {
          seen.push(input);
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderValidationError({
                operation: "startSession",
                issue: "Synthetic refusal.",
              }),
            ),
          ),
        ),
      sendTurn: (input) =>
        Effect.sync(() => {
          seen.push(input);
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderValidationError({ operation: "sendTurn", issue: "Synthetic refusal." }),
            ),
          ),
        ),
    };
    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });
      const opaque = {
        permit: "ordinary-value",
        attemptId: "ordinary-attempt",
        entries: Array.from({ length: 5000 }, (_, index) => index),
      };
      const requests = [
        {
          method: "startSession",
          commandId: "ordinary-cursor-command-0000000000001",
          payload: {
            threadId: "ordinary-thread",
            provider: "codex",
            runtimeMode: "full-access",
            resumeCursor: opaque,
          },
        },
        {
          method: "sendTurn",
          commandId: "ordinary-extra-command-0000000000001",
          payload: {
            threadId: "ordinary-thread",
            input: "ordinary input",
            extra: { deeper: { continuationToken: "unknown-field-secret" } },
          },
        },
      ];
      for (const body of requests) {
        const response = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
            method: "POST",
            headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
            body: encodeProviderJsonString(body),
          }),
        );
        assert.equal(response.status, 400);
        yield* Effect.promise(() => response.text());
      }
      assert.equal(seen.length, 2);
      assert.deepEqual((seen[0] as { resumeCursor: unknown }).resumeCursor, opaque);
      assert.notProperty(seen[1] as object, "extra");
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT request_json FROM provider_daemon_commands`;
      assert.notInclude(encodeProviderJsonString(rows), "unknown-field-secret");
    }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(service)));
  });

  it.effect("redacts malformed private recovery before RPC validation and diagnostics", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });
      const secret = "malformed-private-secret-canary";
      const prompt = "malformed-private-prompt-canary";
      const validSecret = "a".repeat(64);
      const digest = "c".repeat(64);
      const requests = [
        {
          method: "prepareFailedRootRecovery",
          commandId: secret,
          payload: { continuationToken: secret, request: { input: prompt } },
        },
        {
          method: "sendTurn",
          commandId: secret,
          payload: { preparedFailedRootRecovery: { permit: secret }, input: prompt },
        },
        {
          method: "unrecognized",
          payload: { preparedFailedRootRecovery: { permit: secret }, input: prompt },
        },
        {
          method: "sendTurn",
          commandId: "10000000-0000-4000-8000-000000000013",
          payload: {
            attemptId: "spoof",
            preparationSequence: 1,
            continuationToken: secret,
            request: { threadId: "synthetic-thread", input: prompt },
          },
        },
        {
          method: "unrecognized",
          payload: { attemptId: "spoof", requestCommitment: digest, input: prompt },
        },
        {
          method: "sendTurn",
          commandId: "10000000-0000-4000-8000-000000000015",
          continuationToken: secret,
          payload: { threadId: "synthetic-thread", input: prompt },
        },
        {
          method: "sendTurn",
          commandId: "10000000-0000-4000-8000-000000000009",
          payload: {
            threadId: "synthetic-thread",
            preparedFailedRootRecovery: null,
            input: prompt,
          },
        },
        {
          method: "steerTurn",
          commandId: "10000000-0000-4000-8000-000000000010",
          payload: {
            threadId: "synthetic-thread",
            input: prompt,
            preparedFailedRootRecovery: { permit: secret },
          },
        },
        { method: "readFailedRootRecovery", payload: { requestCommitment: secret, input: prompt } },
        {
          method: "cancelFailedRootRecovery",
          payload: { requestCommitment: secret, input: prompt },
        },
        {
          method: "prepareFailedRootRecovery",
          commandId: "10000000-0000-4000-8000-000000000011",
          payload: {
            attemptId: "synthetic",
            preparationSequence: 1,
            continuationToken: validSecret,
            request: {
              threadId: "synthetic-thread",
              input: prompt,
              expectedFailedRoot: {
                turnId: "synthetic-root",
                providerThreadId: "synthetic-history",
                subagentRuntimeId: "10000000-0000-4000-8000-000000000012",
                providerInstanceId: "codex",
                observedAt: "2026-10-19T01:00:00.000Z",
                restartSession: true,
              },
            },
          },
        },
      ];
      for (const body of requests) {
        const response = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
            method: "POST",
            headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
            body: encodeProviderJsonString(body),
          }),
        );
        assert.equal(response.status, 400);
        const text = yield* Effect.promise(() => response.text());
        assert.notInclude(text, secret);
        assert.notInclude(text, prompt);
        assert.notInclude(text, validSecret);
        assert.notInclude(text, digest);
      }
      const broken = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
          body: `{ "method": "prepareFailedRootRecovery", "secret": "${secret}"`,
        }),
      );
      assert.equal(broken.status, 400);
      const brokenText = yield* Effect.promise(() => broken.text());
      assert.notInclude(brokenText, secret);
      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        }),
      );
      const health = yield* Effect.promise(() => healthResponse.text());
      assert.notInclude(health, secret);
      assert.notInclude(health, prompt);
      assert.notInclude(health, validSecret);
      assert.notInclude(health, digest);
      const sql = yield* SqlClient.SqlClient;
      const rows =
        yield* sql`SELECT request_json, response_json, error_json FROM provider_daemon_commands`;
      assert.notInclude(encodeProviderJsonString(rows), secret);
      assert.notInclude(encodeProviderJsonString(rows), prompt);
      assert.notInclude(encodeProviderJsonString(rows), validSecret);
      assert.notInclude(encodeProviderJsonString(rows), digest);
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  for (const profile of ["production", "debug", undefined] as const) {
    it.effect(
      `echoes only actual admitted ${profile ?? "legacy-unknown"} profile in native health and liveness`,
      () => {
        const profileLayer = Layer.effect(
          ServerConfig,
          Effect.gen(function* () {
            const config = yield* ServerConfig;
            const { dataProfile: _previousProfile, ...legacy } = config;
            return { ...legacy, ...(profile === undefined ? {} : { dataProfile: profile }) };
          }),
        ).pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "cafe-native-profile-receipt-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
        return Effect.gen(function* () {
          const config = yield* ServerConfig;
          const port = yield* startProviderDaemonServerOnEphemeralPort({
            host: "127.0.0.1",
            token: TEST_TOKEN,
            version: "0.0.0-test",
            protocolVersion: 1,
          });
          for (const route of [PROVIDER_DAEMON_HEALTH_PATH, PROVIDER_DAEMON_LIVENESS_PATH]) {
            const unauthenticated = yield* Effect.promise(() =>
              fetch(`http://127.0.0.1:${port}${route}`),
            );
            assert.equal(unauthenticated.status, 401);
            const response = yield* Effect.promise(() =>
              fetch(`http://127.0.0.1:${port}${route}`, {
                headers: { authorization: `Bearer ${TEST_TOKEN}` },
              }),
            );
            const text = yield* Effect.promise(() => response.text());
            const receipt = decodeProviderJsonString(text) as Record<string, unknown>;
            assert.equal(response.status, 200);
            assert.equal(receipt.dataProfile, profile);
            assert.equal(
              receipt.dataProfileId,
              profile === undefined ? undefined : dataProfileIdentity(profile, config.baseDir),
            );
            assert.notInclude(text, config.baseDir);
            assert.notInclude(text, TEST_TOKEN);
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(providerDaemonServerTestLayer, profileLayer)),
        );
      },
    );
  }

  it.effect(
    "carries only exact pre-retirement refusals through a real authenticated cold-send RPC",
    () => {
      const account = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("synthetic-cold-retirement-thread");
      const privateExtra = "private-retirement-payload-must-not-enter-rpc";
      const coldInput = {
        threadId,
        input: "Continue preserved work.",
        expectedFailedRoot: {
          turnId: TurnId.make("synthetic-cold-retirement-turn"),
          providerThreadId: "synthetic-private-native-history",
          subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000211"),
          providerInstanceId: account,
          observedAt: "2026-10-19T01:00:00.000Z",
          restartSession: true as const,
        },
      };
      let getterReads = 0;
      let proxyReads = 0;
      const requestError = (options?: { provider?: string; method?: string; reason?: unknown }) => {
        const error = Object.assign(
          new ProviderAdapterRequestError({
            provider: options?.provider ?? "codex",
            method: options?.method ?? "turn/start",
            detail: "The failed Codex root changed before retirement.",
          }),
          { privateProviderPayload: { content: privateExtra } },
        );
        // Preserve a real typed producer while exercising the mapper's own-data
        // finite-value checks, rather than failing in the schema constructor.
        if (options?.reason !== undefined)
          Object.defineProperty(error, "failedRootRetirementRefusal", {
            value: options.reason,
            configurable: true,
          });
        return error;
      };
      const cases = [
        {
          name: "definite",
          error: () => requestError({ reason: "notifications-pending" }),
          expected: "notifications-pending",
        },
        {
          name: "unknown-reason",
          error: () => requestError({ reason: "unrecognized-native-reason" }),
        },
        {
          name: "other-provider",
          error: () => requestError({ provider: "claudeAgent", reason: "notifications-pending" }),
        },
        {
          name: "other-native-method",
          error: () => requestError({ method: "turn/steer", reason: "notifications-pending" }),
        },
        { name: "prose-only", error: () => requestError() },
        {
          name: "tag-only",
          error: () => Object.assign(requestError(), { remoteErrorTag: "notifications-pending" }),
        },
        {
          name: "other-error-class",
          error: () =>
            Object.assign(
              new ProviderValidationError({ operation: "Synthetic.send", issue: "Fixed refusal." }),
              {
                provider: "codex",
                method: "turn/start",
                failedRootRetirementRefusal: "notifications-pending",
              },
            ),
        },
        {
          name: "accessor-reason",
          error: () =>
            Object.defineProperty(requestError(), "failedRootRetirementRefusal", {
              get: () => {
                getterReads += 1;
                return "notifications-pending";
              },
            }),
        },
        {
          name: "inherited-reason",
          error: () => {
            const error = requestError();
            Object.setPrototypeOf(
              error,
              Object.create(Object.getPrototypeOf(error), {
                failedRootRetirementRefusal: { value: "notifications-pending" },
              }),
            );
            return error;
          },
        },
        {
          name: "proxy-reason",
          error: () =>
            new Proxy(requestError({ reason: "notifications-pending" }), {
              get: () => {
                proxyReads += 1;
                throw Error("Must not inspect proxy.");
              },
              getOwnPropertyDescriptor: () => {
                proxyReads += 1;
                throw Error("Must not inspect proxy.");
              },
              getPrototypeOf: () => {
                proxyReads += 1;
                throw Error("Must not inspect proxy.");
              },
            }),
        },
        {
          name: "revoked-proxy",
          error: () => {
            const pair = Proxy.revocable(requestError({ reason: "notifications-pending" }), {});
            pair.revoke();
            return pair.proxy;
          },
        },
      ] as const;
      let current = 0;
      let sendCalls = 0;
      let startCalls = 0;
      let stopCalls = 0;
      const capabilityOwners: ProviderInstanceId[] = [];
      const providerService: ProviderServiceShape = {
        ...mockProviderService,
        sendTurn: () =>
          Effect.suspend(() => {
            sendCalls += 1;
            return Effect.fail(cases[current]!.error());
          }),
        startSession: () =>
          Effect.suspend(() => {
            startCalls += 1;
            return Effect.fail(requestError({ reason: "notifications-pending" }));
          }),
        stopSession: () =>
          Effect.sync(() => {
            stopCalls += 1;
          }),
        getCapabilities: (instanceId) =>
          Effect.sync(() => {
            capabilityOwners.push(instanceId);
            return {
              sessionModelSwitch: "in-session" as const,
              liveSteer: "supported" as const,
              codexFailedRootRestart: true,
            };
          }),
      };
      return Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
        });
        yield* Effect.gen(function* () {
          const eventsRefused = yield* Deferred.make<void>();
          const facade = yield* makeFiniteRemoteControlFacade(port, eventsRefused);
          const remoteConfigLayer = Layer.effect(
            ServerConfig,
            Effect.gen(function* () {
              const config = yield* ServerConfig;
              return { ...config, providerDaemon: facade.endpoint };
            }),
          ).pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "cafe-retirement-refusal-rpc-",
              }).pipe(Layer.provide(NodeServices.layer)),
            ),
          );
          const remoteLayer = RemoteProviderServiceLive.pipe(Layer.provide(remoteConfigLayer));
          yield* Effect.gen(function* () {
            const remote = yield* ProviderService;
            yield* remote.startEventDelivery!;
            yield* Deferred.await(eventsRefused);
            for (current = 0; current < cases.length; current += 1) {
              const testCase = cases[current]!;
              const result = yield* remote.sendTurn(coldInput).pipe(Effect.flip);
              assert.instanceOf(result, ProviderAdapterRequestError);
              // This fixture requires the exact local error class; structural lookalikes must not satisfy its provenance assertion.
              // @effect-diagnostics-next-line instanceOfSchema:off
              if (!(result instanceof ProviderAdapterRequestError))
                return yield* Effect.die("Expected typed remote refusal");
              assert.equal(result.method, "sendTurn");
              assert.equal(
                result.failedRootRetirementRefusal,
                "expected" in testCase ? testCase.expected : undefined,
              );
              assert.instanceOf(result.cause, ProviderDaemonRpcResponseError);
              if (!(result.cause instanceof ProviderDaemonRpcResponseError))
                return yield* Effect.die("Expected actual decoded RPC response");
              assert.equal(
                result.cause.failedRootRetirementRefusal,
                "expected" in testCase ? testCase.expected : undefined,
              );
              assert.notInclude(encodeProviderJsonString(result.cause), privateExtra);
              assert.equal(sendCalls, current + 1);
              assert.equal(stopCalls, 0);
              if ("expected" in testCase) {
                // Observe this exact receipt before unrelated later failures can
                // legitimately evict it from the existing bounded health tail.
                const healthResponse = yield* Effect.promise(() =>
                  fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
                    headers: { authorization: `Bearer ${TEST_TOKEN}` },
                  }),
                );
                assert.equal(healthResponse.status, 200);
                const rawHealth = yield* Effect.promise(() => healthResponse.text());
                assert.notInclude(rawHealth, privateExtra);
                const health = decodeProviderDaemonHealth(decodeProviderJsonString(rawHealth));
                assert.isTrue(
                  health.rpc?.recentFailures?.some(
                    (failure) =>
                      failure.method === "sendTurn" &&
                      failure.failedRootRetirementRefusal === testCase.expected,
                  ),
                );
                assert.isTrue(
                  health.recentFailedCommands?.some(
                    (failure) =>
                      failure.method === "sendTurn" &&
                      failure.failedRootRetirementRefusal === testCase.expected,
                  ),
                );
              }
            }
            // A definite producer error cannot lend its witness to another RPC
            // or an ordinary same-account send without cold-recovery identity.
            const start = yield* remote
              .startSession(threadId, {
                threadId,
                provider: ProviderDriverKind.make("codex"),
                providerInstanceId: account,
                runtimeMode: "full-access",
              })
              .pipe(Effect.flip);
            assert.instanceOf(start, ProviderAdapterRequestError);
            // This fixture requires the exact local error class; structural lookalikes must not satisfy its provenance assertion.
            // @effect-diagnostics-next-line instanceOfSchema:off
            if (start instanceof ProviderAdapterRequestError)
              assert.equal(start.failedRootRetirementRefusal, undefined);
            current = 0;
            const ordinary = yield* remote
              .sendTurn({ threadId, input: coldInput.input })
              .pipe(Effect.flip);
            assert.instanceOf(ordinary, ProviderAdapterRequestError);
            // This fixture requires the exact local error class; structural lookalikes must not satisfy its provenance assertion.
            // @effect-diagnostics-next-line instanceOfSchema:off
            if (ordinary instanceof ProviderAdapterRequestError)
              assert.equal(ordinary.failedRootRetirementRefusal, undefined);
          }).pipe(Effect.provide(remoteLayer), Effect.scoped);
          assert.deepEqual(capabilityOwners, Array(cases.length).fill(account));
          assert.equal(sendCalls, cases.length + 1);
          assert.equal(startCalls, 1);
          assert.equal(stopCalls, 0);
          assert.equal(getterReads, 0);
          assert.equal(proxyReads, 0);
          assert.equal(facade.eventRequestCount(), 1);
        }).pipe(Effect.scoped);
        // Bypass only the remote capability guard with a direct synthetic RPC to
        // qualify the daemon's independent completeness fence. These requests
        // still pass real authentication, schema decoding and the command ledger.
        for (const [index, expectedFailedRoot] of [
          { ...coldInput.expectedFailedRoot, observedAt: undefined },
          { ...coldInput.expectedFailedRoot, providerInstanceId: undefined },
          { ...coldInput.expectedFailedRoot, restartSession: undefined },
        ].entries()) {
          const response = yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${TEST_TOKEN}`,
                "content-type": "application/json",
              },
              body: encodeProviderDaemonRpcRequestJson({
                method: "sendTurn",
                commandId: `incomplete-cold-refusal-${index}`,
                payload: { ...coldInput, expectedFailedRoot },
              }),
            }),
          );
          assert.equal(response.status, 400);
          const envelope = decodeProviderDaemonRpcEnvelopeJson(
            yield* Effect.promise(() => response.text()),
          );
          assert.isFalse(envelope.ok);
          if (!envelope.ok) assert.equal(envelope.error.failedRootRetirementRefusal, undefined);
        }
        const healthResponse = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
          }),
        );
        assert.equal(healthResponse.status, 200);
        const rawHealth = yield* Effect.promise(() => healthResponse.text());
        assert.notInclude(rawHealth, privateExtra);
        const health = decodeProviderDaemonHealth(decodeProviderJsonString(rawHealth));
        assert.equal(health.rpc?.failedRpcCount, cases.length + 5);
        assert.equal(sendCalls, cases.length + 4);
        assert.equal(startCalls, 1);
        assert.equal(stopCalls, 0);
      }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
    },
  );

  it.effect(
    "carries only exact native reconfiguration refusals through the guarded remote start transport",
    () => {
      const account = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("synthetic-retained-policy-thread");
      const privateExtra = "private-provider-payload-must-not-enter-rpc";
      let getterReads = 0;
      const requestError = (input?: { provider?: string; method?: string; tag?: string }) =>
        Object.assign(
          new ProviderAdapterRequestError({
            provider: input?.provider ?? "codex",
            method: input?.method ?? "session/reconfigure",
            detail:
              "Provider configuration cannot change while provider work is active or uncertain.",
            ...(input?.tag !== undefined ? { remoteErrorTag: input.tag } : {}),
          }),
          { privateProviderPayload: { content: privateExtra } },
        );
      const cases = [
        {
          name: "subagent",
          error: () => requestError({ tag: "subagent-concurrency-active" }),
          expected: "subagent-concurrency-active",
          outer: "ProviderAdapterRequestError",
        },
        {
          name: "context",
          error: () => requestError({ tag: "codex-context-window-active" }),
          expected: "codex-context-window-active",
          outer: "ProviderAdapterRequestError",
        },
        {
          name: "unknown-tag",
          error: () => requestError({ tag: "unrecognized-native-refusal" }),
          outer: "ProviderAdapterRequestError",
        },
        {
          name: "other-provider",
          error: () =>
            requestError({ provider: "claudeAgent", tag: "subagent-concurrency-active" }),
          outer: "ProviderAdapterRequestError",
        },
        {
          name: "other-native-method",
          error: () => requestError({ method: "turn/start", tag: "codex-context-window-active" }),
          outer: "ProviderAdapterRequestError",
        },
        {
          name: "message-only",
          // The exact refusal prose is insufficient without typed provenance.
          error: () => requestError(),
          outer: "ProviderAdapterRequestError",
        },
        {
          name: "other-error-class",
          error: () =>
            Object.assign(
              new ProviderValidationError({
                operation: "Synthetic.start",
                issue: "Synthetic refusal",
              }),
              {
                provider: "codex",
                method: "session/reconfigure",
                remoteErrorTag: "codex-context-window-active",
              },
            ),
          outer: "ProviderValidationError",
        },
        {
          name: "accessor-tag",
          error: () =>
            Object.defineProperty(requestError(), "remoteErrorTag", {
              get: () => {
                getterReads += 1;
                return "codex-context-window-active";
              },
            }),
          outer: "ProviderAdapterRequestError",
        },
        {
          name: "inherited-tag",
          error: () => {
            const error = requestError();
            const prototype = Object.create(Object.getPrototypeOf(error));
            Object.defineProperty(prototype, "remoteErrorTag", {
              value: "codex-context-window-active",
            });
            Object.setPrototypeOf(error, prototype);
            return error;
          },
          outer: "ProviderAdapterRequestError",
        },
      ] as const;
      let current = 0;
      let startCalls = 0;
      let sendCalls = 0;
      let stopCalls = 0;
      const capabilityOwners: ProviderInstanceId[] = [];
      const providerService: ProviderServiceShape = {
        ...mockProviderService,
        startSession: () =>
          Effect.suspend(() => {
            startCalls += 1;
            return Effect.fail(cases[current]!.error());
          }),
        getCapabilities: (instanceId) =>
          Effect.sync(() => {
            capabilityOwners.push(instanceId);
            return {
              sessionModelSwitch: "in-session" as const,
              liveSteer: "supported" as const,
              codexContextWindow: true,
              codexContextCompaction: true,
              subagentConcurrency: true,
            };
          }),
        sendTurn: () =>
          Effect.sync(() => {
            sendCalls += 1;
          }).pipe(Effect.andThen(Effect.die("A refused start must never submit provider input"))),
        stopSession: () =>
          Effect.sync(() => {
            stopCalls += 1;
          }),
      };
      return Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
        });
        yield* Effect.gen(function* () {
          const eventsRefused = yield* Deferred.make<void>();
          const facade = yield* makeFiniteRemoteControlFacade(port, eventsRefused);
          const endpoint = facade.endpoint;
          // The remote service's real guards and codec run within the isolated
          // daemon scope. Its native peer is this finite fake service; configuration
          // files are scoped test-owned temporaries, never a profile or provider.
          const remoteConfigLayer = Layer.effect(
            ServerConfig,
            Effect.gen(function* () {
              const config = yield* ServerConfig;
              return { ...config, providerDaemon: endpoint };
            }),
          ).pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "cafe-session-refusal-rpc-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
          );
          const remoteLayer = RemoteProviderServiceLive.pipe(Layer.provide(remoteConfigLayer));
          yield* Effect.gen(function* () {
            const remote = yield* ProviderService;
            yield* remote.startEventDelivery!;
            yield* Deferred.await(eventsRefused);
            for (current = 0; current < cases.length; current += 1) {
              const testCase = cases[current]!;
              const result = yield* remote
                .startSession(threadId, {
                  threadId,
                  provider: ProviderDriverKind.make("codex"),
                  providerInstanceId: account,
                  runtimeMode: "full-access",
                  ...(testCase.name === "subagent"
                    ? { maxConcurrentSubagents: 9, requireIdleForSubagentLimitChange: true }
                    : {
                        codexContextWindowOverride: null,
                        requireIdleForCodexContextWindowChange: true,
                      }),
                })
                .pipe(Effect.flip);
              assert.instanceOf(result, ProviderAdapterRequestError);
              // This fixture requires the exact local error class; structural lookalikes must not satisfy its provenance assertion.
              // @effect-diagnostics-next-line instanceOfSchema:off
              if (!(result instanceof ProviderAdapterRequestError)) {
                return yield* Effect.die("Expected reconstructed typed remote refusal");
              }
              assert.equal(result.method, "startSession");
              assert.equal(
                result.remoteErrorTag,
                "expected" in testCase ? testCase.expected : testCase.outer,
              );
              assert.instanceOf(result.cause, ProviderDaemonRpcResponseError);
              if (!(result.cause instanceof ProviderDaemonRpcResponseError)) {
                return yield* Effect.die("Expected actual RPC envelope reconstruction");
              }
              assert.equal(result.cause.remoteErrorTag, testCase.outer);
              assert.equal(
                result.cause.sessionReconfigurationRefusal,
                "expected" in testCase ? testCase.expected : undefined,
              );
              assert.notInclude(encodeProviderJsonString(result.cause), privateExtra);
              assert.equal(startCalls, current + 1);
              assert.equal(sendCalls, 0);
              assert.equal(stopCalls, 0);
            }
          }).pipe(
            // Finish this scoped client's bridge fibers and provided layer before
            // the facade closes, then let the outer real daemon close. Its native
            // subscription already ended with the witnessed finite 401; this is
            // not evidence that production cancels a perpetual HTTP stream.
            // No caller-inherited fiber or global transport cleanup is assumed.
            Effect.provide(remoteLayer),
            Effect.scoped,
          );
          assert.deepEqual(capabilityOwners, Array(cases.length - 1).fill(account));
          assert.equal(getterReads, 0);
          assert.equal(startCalls, cases.length);
          assert.equal(sendCalls, 0);
          assert.equal(stopCalls, 0);
          assert.equal(facade.eventRequestCount(), 1);
        }).pipe(Effect.scoped);
      }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
    },
  );

  it.effect("publishes only the finite refusal field without copying private native extras", () => {
    const privateExtra = "private-native-extra-must-not-enter-envelope";
    let calls = 0;
    const providerService: ProviderServiceShape = {
      ...mockProviderService,
      startSession: () =>
        Effect.sync(() => {
          calls += 1;
        }).pipe(
          Effect.andThen(
            Effect.fail(
              Object.assign(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "session/reconfigure",
                  remoteErrorTag: "subagent-concurrency-active",
                  detail: "Synthetic whole-tree admission refused",
                }),
                { nativePayload: { prompt: privateExtra }, providerSpecificRefusal: privateExtra },
              ),
            ),
          ),
        ),
    };
    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
          body: encodeProviderDaemonRpcRequestJson({
            method: "startSession",
            commandId: "synthetic-reconfiguration-envelope-only",
            payload: {
              threadId: ThreadId.make("finite-refusal-thread"),
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              runtimeMode: "full-access",
            },
          }),
        }),
      );
      assert.equal(response.status, 400);
      const raw = yield* Effect.promise(() => response.text());
      assert.notInclude(raw, privateExtra);
      const envelope = decodeProviderDaemonRpcEnvelopeJson(raw);
      assert.isFalse(envelope.ok);
      if (envelope.ok) return yield* Effect.die("Expected finite failed RPC envelope");
      assert.equal(envelope.error.tag, "ProviderAdapterRequestError");
      assert.equal(envelope.error.sessionReconfigurationRefusal, "subagent-concurrency-active");
      assert.deepEqual(Object.keys(decodeErrorKeysJsonString(raw).error).sort(), [
        "diagnostics",
        "message",
        "sessionReconfigurationRefusal",
        "tag",
      ]);
      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        }),
      );
      assert.equal(healthResponse.status, 200);
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));
      assert.equal(
        health.rpc?.recentFailures?.[0]?.sessionReconfigurationRefusal,
        "subagent-concurrency-active",
      );
      assert.equal(health.rpc?.recentFailures?.[0]?.tag, "ProviderAdapterRequestError");
      assert.equal(calls, 1);
    }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
  });

  it.effect(
    "preserves exact-instance concurrency capability through authenticated remote RPC",
    () => {
      const requestedInstances: ProviderInstanceId[] = [];
      const supported = ProviderInstanceId.make("codex-qualified-account");
      const unsupported = ProviderInstanceId.make("claude-unsupported-account");
      const legacy = ProviderInstanceId.make("legacy-account");
      const malformed = ProviderInstanceId.make("malformed-account");
      const malformedContext = ProviderInstanceId.make("malformed-context-account");
      const malformedCompaction = ProviderInstanceId.make("malformed-compaction-account");
      const otherCapabilities = {
        sessionModelSwitch: "restart-resume",
        liveSteer: "unsupported",
        manualCompaction: "supported",
        threadGoals: "unsupported",
        sessionFork: "supported",
      } as const;
      const providerService: ProviderServiceShape = {
        ...mockProviderService,
        getCapabilities: (instanceId) =>
          Effect.sync(() => {
            requestedInstances.push(instanceId);
            if (instanceId === supported)
              return {
                ...otherCapabilities,
                subagentConcurrency: true,
                codexContextWindow: true,
                codexContextCompaction: true,
              };
            if (instanceId === unsupported)
              return {
                ...otherCapabilities,
                subagentConcurrency: false,
                codexContextWindow: false,
                codexContextCompaction: false,
              };
            if (instanceId === legacy) return otherCapabilities;
            if (instanceId === malformed) {
              // Deliberately malformed synthetic wire data must fail decoding,
              // never become truthy support or silently turn into omission.
              return { ...otherCapabilities, subagentConcurrency: "true" as unknown as boolean };
            }
            if (instanceId === malformedContext)
              return {
                ...otherCapabilities,
                subagentConcurrency: true,
                codexContextWindow: "true" as unknown as boolean,
              };
            if (instanceId === malformedCompaction)
              return {
                ...otherCapabilities,
                codexContextWindow: true,
                codexContextCompaction: "true" as unknown as boolean,
              };
            throw new Error("Unexpected synthetic provider instance");
          }),
      };
      return Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          protocolVersion: 1,
        });
        const denied = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeProviderDaemonRpcRequestJson({
              method: "getCapabilities",
              payload: { instanceId: supported },
            }),
          }),
        );
        assert.equal(denied.status, 401);
        assert.deepEqual(requestedInstances, []);
        // Exercise the actual finite request used by remote getCapabilities,
        // including both method-result and adapter-capability decoding, rather
        // than a test-local replacement. Its only peer is this scoped synthetic
        // daemon; there is no perpetual event bridge, provider/profile, prompt,
        // provider process or process-reaping assumption in this default test.
        const endpoint = { httpBaseUrl: `http://127.0.0.1:${port}`, token: TEST_TOKEN };
        const unauthorized = yield* requestProviderDaemonCapabilities(
          { ...endpoint, token: "invalid-synthetic-capability" },
          supported,
        ).pipe(Effect.flip);
        assert.instanceOf(unauthorized, ProviderAdapterRequestError);
        assert.equal(unauthorized.remoteErrorTag, "ProviderDaemonAuthenticationError");
        assert.deepEqual(requestedInstances, []);
        assert.deepEqual(yield* requestProviderDaemonCapabilities(endpoint, supported), {
          ...otherCapabilities,
          subagentConcurrency: true,
          codexContextWindow: true,
          codexContextCompaction: true,
        });
        assert.deepEqual(yield* requestProviderDaemonCapabilities(endpoint, unsupported), {
          ...otherCapabilities,
          subagentConcurrency: false,
          codexContextWindow: false,
          codexContextCompaction: false,
        });
        const oldCapabilities = yield* requestProviderDaemonCapabilities(endpoint, legacy);
        assert.deepEqual(oldCapabilities, otherCapabilities);
        assert.equal(oldCapabilities.subagentConcurrency, undefined);
        assert.equal(oldCapabilities.codexContextWindow, undefined);
        assert.equal(oldCapabilities.codexContextCompaction, undefined);
        const invalid = yield* requestProviderDaemonCapabilities(endpoint, malformed).pipe(
          Effect.flip,
        );
        assert.instanceOf(invalid, ProviderAdapterRequestError);
        assert.equal(invalid.method, "getCapabilities");
        const invalidContext = yield* requestProviderDaemonCapabilities(
          endpoint,
          malformedContext,
        ).pipe(Effect.flip);
        assert.instanceOf(invalidContext, ProviderAdapterRequestError);
        assert.equal(invalidContext.method, "getCapabilities");
        const invalidCompaction = yield* requestProviderDaemonCapabilities(
          endpoint,
          malformedCompaction,
        ).pipe(Effect.flip);
        assert.instanceOf(invalidCompaction, ProviderAdapterRequestError);
        assert.equal(invalidCompaction.method, "getCapabilities");
        assert.deepEqual(requestedInstances, [
          supported,
          unsupported,
          legacy,
          malformed,
          malformedContext,
          malformedCompaction,
        ]);
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM provider_daemon_commands`;
        assert.equal(ledger[0]?.count, 0);
      }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
    },
  );

  it.effect(
    "bounds the two private visualization lanes without changing scheduling or liveness",
    () =>
      Effect.gen(function* () {
        const token = "ab".repeat(32);
        const generation = VisualizationGenerationId.make("11111111-1111-4111-8111-111111111111");
        const authority: VisualizationSessionAuthority = {
          threadId: ThreadId.make("visualization-private-daemon-fixture"),
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          sessionGeneration: generation,
          runtimeGeneration: generation,
          tokenDigest: "cd".repeat(32),
          serverName: `cafe-visualizations-${"a".repeat(22)}`,
        };
        let calls = 0;
        const uninstall = installVisualizationSessionRuntime({
          bind: async () => undefined,
          close: async () => {},
          authorize: async (candidate) => {
            calls++;
            if (candidate !== token) throw new Error("PRIVATE AUTH ERROR");
            return authority;
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(uninstall));
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          protocolVersion: 1,
        });
        const request = (endpoint: string, body: Uint8Array | string) =>
          Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}${endpoint}`, {
              method: "POST",
              headers: { authorization: `Bearer ${TEST_TOKEN}` },
              body,
            }),
          );
        for (const endpoint of [
          VISUALIZATION_SESSION_DAEMON_PATH,
          McpAppOwner.MCP_APP_OWNER_PATH,
        ]) {
          for (const body of [
            Buffer.from([0xff]),
            '{"source":"PRIVATE PARSER MARKER"',
            "[".repeat(25) + "0" + "]".repeat(25),
          ]) {
            const rejected = yield* request(endpoint, body);
            assert.equal(rejected.status, 403);
            const error = yield* Effect.promise(() => rejected.text());
            assert.equal(error.includes("PRIVATE"), false);
            assert.equal(rejected.headers.get("connection"), "close");
          }
        }
        const tooLarge = yield* request(VISUALIZATION_SESSION_DAEMON_PATH, "x".repeat(1025));
        assert.equal(tooLarge.status, 403);
        yield* Effect.promise(() => tooLarge.arrayBuffer());
        assert.equal(calls, 0);
        const held: http.ClientRequest[] = [];
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const pending of held) pending.destroy();
          }),
        );
        for (const endpoint of [
          McpAppOwner.MCP_APP_OWNER_PATH,
          VISUALIZATION_SESSION_DAEMON_PATH,
          McpAppOwner.MCP_APP_OWNER_PATH,
          VISUALIZATION_SESSION_DAEMON_PATH,
        ]) {
          const pending = http.request(`http://127.0.0.1:${port}${endpoint}`, {
            method: "POST",
            headers: { authorization: `Bearer ${TEST_TOKEN}`, "transfer-encoding": "chunked" },
          });
          // Only a scoped synthetic body is held open; no provider or daemon
          // process is started. Swallow client cancellation after our teardown.
          pending.on("error", () => {});
          held.push(pending);
          pending.write("{");
        }
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.equal(privateVisualizationDaemonRequestCount(), 4)),
        );
        const busy = yield* Effect.promise(
          () =>
            new Promise<{ status: number | undefined; json: unknown }>((resolve, reject) => {
              const pending = http.request(
                `http://127.0.0.1:${port}${VISUALIZATION_SESSION_DAEMON_PATH}`,
                {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${TEST_TOKEN}`,
                    "transfer-encoding": "chunked",
                  },
                },
                (response) => {
                  const chunks: Buffer[] = [];
                  response.on("data", (chunk: Buffer) => chunks.push(chunk));
                  response.once("error", reject);
                  response.once("end", () => {
                    try {
                      resolve({
                        status: response.statusCode,
                        json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                      });
                    } catch (error) {
                      reject(error);
                    } finally {
                      pending.destroy();
                    }
                  });
                },
              );
              pending.once("error", reject);
              held.push(pending);
              // Deliberately do not end this body: a saturated lane must reply
              // and close before reading/waiting on another slow producer.
              pending.write("{");
            }),
        );
        assert.equal(busy.status, 503);
        assert.deepEqual(busy.json, {
          error: "Visualization session is unavailable.",
        });
        assert.equal(calls, 0);
        const liveness = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}${PROVIDER_DAEMON_LIVENESS_PATH}`, {
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
          }),
        );
        assert.equal(liveness.status, 200);
        yield* Effect.promise(() => liveness.arrayBuffer());
        const scheduling = yield* request(SCHEDULING_SESSION_DAEMON_PATH, "{}");
        assert.equal(scheduling.status, 403);
        yield* Effect.promise(() => scheduling.arrayBuffer());
        for (const pending of held) pending.destroy();
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.equal(privateVisualizationDaemonRequestCount(), 0)),
        );
        const accepted = yield* request(
          VISUALIZATION_SESSION_DAEMON_PATH,
          encodeProviderJsonString({ token }),
        );
        assert.equal(accepted.status, 200);
        assert.deepEqual(yield* Effect.promise(() => accepted.json()), authority);
        assert.equal(calls, 1);
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* sql<{
          count: number;
        }>`SELECT count(*) AS count FROM provider_daemon_commands`;
        assert.equal(ledger[0]?.count, 0);
      }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect(
    "admits the separately bounded escaped App transport without enlarging native JSON",
    () =>
      Effect.gen(function* () {
        const requestJson = encodeProviderJsonString({
          name: "quote-fixture",
          arguments: { text: '"'.repeat(50_000) },
        });
        const resultJson = encodeProviderJsonString({
          content: [{ type: "text", text: '"'.repeat(50_000) }],
        });
        const input = {
          threadId: "app-transport-fixture",
          providerInstanceId: "codex_fixture",
          sessionGeneration: "11111111-1111-4111-8111-111111111111",
          nativeThreadId: "native-transport-fixture",
          serverName: "fixture-server",
          originCallId: "fixture-call",
          method: "tool" as const,
          requestJson,
        };
        // Mock only the authenticated native dispatch boundary. This proves
        // real HTTP admission without any native provider/session/profile.
        const dispatch = vi
          .spyOn(McpAppOwner, "dispatchMcpAppOwnerOperation")
          .mockImplementation(async (received) => {
            assert.deepEqual(received, input);
            return resultJson;
          });
        yield* Effect.addFinalizer(() => Effect.sync(() => dispatch.mockRestore()));
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          protocolVersion: 1,
        });
        const body = encodeProviderJsonString(input);
        assert.equal(Buffer.byteLength(requestJson, "utf8") < 128 * 1024, true);
        assert.equal(Buffer.byteLength(resultJson, "utf8") < 128 * 1024, true);
        assert.equal(Buffer.byteLength(body, "utf8") > 128 * 1024, true);
        assert.equal(Buffer.byteLength(body, "utf8") < MCP_APP_JSON_MAX_TRANSPORT_BYTES, true);
        const request = (text: string) =>
          Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}${McpAppOwner.MCP_APP_OWNER_PATH}`, {
              method: "POST",
              headers: { authorization: `Bearer ${TEST_TOKEN}` },
              body: text,
            }),
          );
        const accepted = yield* request(body);
        assert.equal(accepted.status, 200);
        const result = yield* Effect.promise(() => accepted.text());
        assert.equal(Buffer.byteLength(result, "utf8") > 128 * 1024, true);
        assert.deepEqual(decodeProviderJsonString(result), { json: resultJson });
        assert.equal(dispatch.mock.calls.length, 1);
        const rejected = yield* request(" ".repeat(MCP_APP_JSON_MAX_TRANSPORT_BYTES + 1));
        assert.equal(rejected.status, 403);
        assert.deepEqual(yield* Effect.promise(() => rejected.json()), {
          error: "MCP App operation is unavailable.",
        });
        assert.equal(dispatch.mock.calls.length, 1);
        yield* Effect.promise(() =>
          vi.waitFor(() => assert.equal(privateVisualizationDaemonRequestCount(), 0)),
        );
      }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect(
    "verifies scheduling capabilities only over authenticated ephemeral RPC without ledger writes",
    () =>
      Effect.gen(function* () {
        const token = "ab".repeat(32);
        const authority: SchedulingSessionAuthority = {
          threadId: ThreadId.make("scheduling-daemon-fixture"),
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          sessionGeneration: "11111111-1111-4111-8111-111111111111",
          tokenDigest: "cd".repeat(32),
        };
        let calls = 0;
        const uninstall = installSchedulingSessionRuntime({
          bind: async () => {
            throw new Error("Fixture must not start a provider");
          },
          close: async () => {},
          authorize: async (candidate) => {
            calls++;
            if (candidate !== token) throw new Error("Fixture denied");
            return authority;
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(uninstall));
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          protocolVersion: 1,
        });
        const call = (authenticated: boolean, candidate: string) =>
          Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}${SCHEDULING_SESSION_DAEMON_PATH}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(authenticated ? { authorization: `Bearer ${TEST_TOKEN}` } : {}),
              },
              body: JSON.stringify({ token: candidate }),
            }),
          );
        const unauthenticated = yield* call(false, token);
        assert.equal(unauthenticated.status, 401);
        yield* Effect.promise(() => unauthenticated.arrayBuffer());
        assert.equal(calls, 0);
        const malformed = yield* call(true, "not-a-token");
        assert.equal(malformed.status, 403);
        yield* Effect.promise(() => malformed.arrayBuffer());
        assert.equal(calls, 0);
        const rejected = yield* call(true, "ef".repeat(32));
        assert.equal(rejected.status, 403);
        yield* Effect.promise(() => rejected.arrayBuffer());
        const accepted = yield* call(true, token);
        assert.equal(accepted.status, 200);
        assert.deepEqual(yield* Effect.promise(() => accepted.json()), authority);
        const sql = yield* SqlClient.SqlClient;
        const commands = yield* sql<{
          count: number;
        }>`SELECT count(*) AS count FROM provider_daemon_commands`;
        assert.equal(commands[0]?.count, 0);
      }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );
  it.effect(
    "authorizes ephemeral management session tokens over daemon IPC without entering the command ledger",
    () =>
      Effect.gen(function* () {
        const runtime = makeManagementSessionRuntime();
        const uninstall = installManagementSessionRuntime(runtime);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            uninstall();
            runtime.close();
          }),
        );
        const grant = yield* runtime.issue({
          threadId: ThreadId.make("daemon-mgmt-thread"),
          providerInstanceId: ProviderInstanceId.make("codex_daemon"),
        });
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          protocolVersion: 1,
        });
        const call = (authenticated: boolean, candidate: string) =>
          Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}${MANAGEMENT_SESSION_DAEMON_PATH}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(authenticated ? { authorization: `Bearer ${TEST_TOKEN}` } : {}),
              },
              body: JSON.stringify({ token: candidate }),
            }),
          );
        const unauthenticated = yield* call(false, grant.token);
        assert.equal(unauthenticated.status, 401);
        yield* Effect.promise(() => unauthenticated.arrayBuffer());
        const malformed = yield* call(true, "not-a-token");
        assert.equal(malformed.status, 403);
        yield* Effect.promise(() => malformed.arrayBuffer());
        const rejected = yield* call(true, `cafe-mgmt-session:${"ef".repeat(32)}`);
        assert.equal(rejected.status, 403);
        yield* Effect.promise(() => rejected.arrayBuffer());
        const accepted = yield* call(true, grant.token);
        assert.equal(accepted.status, 200);
        assert.deepEqual(yield* Effect.promise(() => accepted.json()), {
          sessionId: grant.sessionId,
          expiresAt: grant.expiresAt,
          managementLaunchContext: grant.managementLaunchContext,
        });
        grant.revoke();
        const afterRevoke = yield* call(true, grant.token);
        assert.equal(afterRevoke.status, 403);
        yield* Effect.promise(() => afterRevoke.arrayBuffer());
        const sql = yield* SqlClient.SqlClient;
        const commands = yield* sql<{
          count: number;
        }>`SELECT count(*) AS count FROM provider_daemon_commands`;
        assert.equal(commands[0]?.count, 0);
      }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );
  it.effect("routes authenticated rewind phases with durable exact-once receipts", () => {
    const calls: Array<{ method: string; payload: unknown }> = [];
    const providerService: ProviderServiceShape = {
      ...mockProviderService,
      prepareConversationRollback: (payload) =>
        Effect.sync(() => {
          calls.push({ method: "prepareConversationRollback", payload });
        }),
      commitConversationRollback: (payload) =>
        Effect.sync(() => {
          calls.push({ method: "commitConversationRollback", payload });
        }),
      finishConversationRollback: (payload) =>
        Effect.sync(() => {
          calls.push({ method: "finishConversationRollback", payload });
        }),
    };
    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
      });
      const identity = {
        threadId: ThreadId.make("rewind-thread"),
        operationId: "2d157a02-7309-45ee-8b1c-4bf5da146a51",
      };
      const requests = [
        {
          method: "prepareConversationRollback",
          commandId: "rewind-prepare-command-0001",
          payload: {
            ...identity,
            numTurns: 2,
            firstRemovedTurnId: TurnId.make("removed-turn"),
            retainedTurnCount: 1,
            expectedControlSequence: 7,
          },
        },
        {
          method: "commitConversationRollback",
          commandId: "rewind-commit-command-0001",
          payload: identity,
        },
        {
          method: "finishConversationRollback",
          commandId: "rewind-finish-command-0001",
          payload: { ...identity, outcome: "committed", completionCommandId: "completion-proof" },
        },
      ] as const;
      for (const request of requests) {
        const body = encodeProviderDaemonRpcRequestJson(request);
        const denied = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, { method: "POST", body }),
        );
        assert.equal(denied.status, 401);
        for (let repeat = 0; repeat < 2; repeat += 1) {
          const response = yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${TEST_TOKEN}`,
                "content-type": "application/json",
              },
              body,
            }),
          );
          const envelope = decodeProviderDaemonRpcEnvelopeJson(
            yield* Effect.promise(() => response.text()),
          );
          assert.deepEqual(envelope, { ok: true, value: null });
        }
      }
      assert.deepEqual(
        calls,
        requests.map(({ method, payload }) => ({ method, payload })),
      );
    }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
  });

  it.effect("refuses unavailable rewind phases and preserves explicit uncertain outcomes", () => {
    const providerService: ProviderServiceShape = {
      ...mockProviderService,
      commitConversationRollback: () =>
        Effect.fail(new ProviderAdapterRewindOutcomeUnknownError({})),
    };
    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
      });
      const identity = {
        threadId: ThreadId.make("rewind-thread"),
        operationId: "2d157a02-7309-45ee-8b1c-4bf5da146a51",
      };
      for (const [request, expectedTag] of [
        [
          {
            method: "prepareConversationRollback",
            commandId: "rewind-prepare-command-0001",
            payload: {
              ...identity,
              numTurns: 2,
              firstRemovedTurnId: TurnId.make("removed-turn"),
              retainedTurnCount: 1,
              expectedControlSequence: 7,
            },
          },
          "ProviderValidationError",
        ],
        [
          {
            method: "commitConversationRollback",
            commandId: "rewind-commit-command-0001",
            payload: identity,
          },
          "ProviderAdapterRewindOutcomeUnknownError",
        ],
      ] as const) {
        const response = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
            method: "POST",
            headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
            body: encodeProviderDaemonRpcRequestJson(request),
          }),
        );
        const envelope = decodeProviderDaemonRpcEnvelopeJson(
          yield* Effect.promise(() => response.text()),
        );
        assert.isFalse(envelope.ok);
        if (!envelope.ok) assert.equal(envelope.error.tag, expectedTag);
      }
    }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
  });

  it("fails closed for generation-bound Windows self-capture but preserves legacy/POSIX startup", async () => {
    const windowsOwnershipId = "9a90b48d-868f-4614-ae9c-66d50293d52b";
    const privateError = "private credential or profile content";
    for (const capture of [
      async () => ({ status: "unknown" as const }),
      async () => ({ status: "exited" as const }),
      async () => {
        throw new Error(privateError);
      },
      async () => ({
        status: "present" as const,
        identity: { pid: process.pid + 1, creationTime100ns: "1" },
      }),
    ]) {
      await expect(
        captureProviderDaemonProcessIdentity(windowsOwnershipId, { platform: "win32", capture }),
      ).rejects.toThrow("Windows provider runtime could not verify its own process identity.");
      assert.deepEqual(
        await captureProviderDaemonProcessIdentity(undefined, { platform: "win32", capture }),
        {},
      );
      for (const platform of ["darwin", "linux"] as const) {
        let calls = 0;
        assert.deepEqual(
          await captureProviderDaemonProcessIdentity(windowsOwnershipId, {
            platform,
            capture: async () => {
              calls += 1;
              return capture();
            },
          }),
          {},
        );
        assert.equal(calls, 0);
      }
    }
  });

  it.effect(
    "binds authenticated health and database-free liveness to a single cached Windows self-capture",
    () => {
      let captureCount = 0;
      const windowsOwnershipId = "9a90b48d-868f-4614-ae9c-66d50293d52b";
      const identity = { pid: process.pid, creationTime100ns: "134348901321234567" };
      return Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort(
          {
            host: "127.0.0.1",
            token: TEST_TOKEN,
            version: "0.0.0-test",
            windowsOwnershipId,
          },
          {
            platform: "win32",
            capture: async () => {
              captureCount += 1;
              return { status: "present", identity };
            },
          },
        );
        for (const endpoint of [
          PROVIDER_DAEMON_LIVENESS_PATH,
          PROVIDER_DAEMON_LIVENESS_PATH,
          PROVIDER_DAEMON_HEALTH_PATH,
        ]) {
          const denied = yield* Effect.promise(() => fetch(`http://127.0.0.1:${port}${endpoint}`));
          assert.equal(denied.status, 401);
          assert.deepEqual(yield* Effect.promise(() => denied.json()), { error: "unauthorized" });
          const response = yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}${endpoint}`, {
              headers: { authorization: `Bearer ${TEST_TOKEN}` },
            }),
          );
          const body = decodeProviderDaemonLiveness(yield* Effect.promise(() => response.json()));
          assert.deepEqual(body.windowsProcessIdentity, identity);
          assert.equal(body.windowsOwnershipId, windowsOwnershipId);
        }
        assert.equal(captureCount, 1);
      }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer));
    },
  );
  it("joins the exact backpressured write and rejects an early response close", async () => {
    class FakeSlowResponse extends EventEmitter {
      writes: string[] = [];
      complete: (() => void) | undefined;
      write(line: string, complete: () => void): boolean {
        this.writes.push(line);
        this.complete = complete;
        return false;
      }
    }

    const draining = new FakeSlowResponse();
    const drainPromise = writeProviderDaemonStreamLine(
      draining as unknown as Parameters<typeof writeProviderDaemonStreamLine>[0],
      "record\n",
    );
    let settled = false;
    void drainPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.isFalse(settled);
    draining.complete?.();
    await drainPromise;
    assert.deepEqual(draining.writes, ["record\n"]);

    const closing = new FakeSlowResponse();
    const closePromise = writeProviderDaemonStreamLine(
      closing as unknown as Parameters<typeof writeProviderDaemonStreamLine>[0],
      "record\n",
    );
    const closeResult = closePromise.then(
      () => null,
      (error: unknown) => error,
    );
    closing.emit("close");
    const closeError = await closeResult;
    assert.instanceOf(closeError, Error);
    assert.match(closeError.message, /closed before the write completed/u);
  });

  it("filters replay/live overlap before it can overflow the finite live queue", async () => {
    class FakeRequest extends EventEmitter {}
    class FakeResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      readonly lines: string[] = [];
      readonly destroyCauses: unknown[] = [];
      writeHead(): void {}
      write(line: string): boolean {
        this.lines.push(line);
        if (this.lines.length === 305) queueMicrotask(() => this.emit("close"));
        return true;
      }
      end(): void {
        this.writableEnded = true;
      }
      destroy(cause?: unknown): void {
        this.destroyed = true;
        this.destroyCauses.push(cause);
        this.emit("close");
      }
    }

    let liveListener: ((record: ProviderDaemonEventRecord) => void) | null = null;
    let replayCallCount = 0;
    const journal = {
      publish: () => Effect.die("unexpected publish"),
      replayAfter: () => Effect.die("unexpected replayAfter"),
      replayPageAfter: () => Effect.die("unexpected replayPageAfter"),
      replayPageThrough: () =>
        Effect.sync(() => {
          replayCallCount += 1;
          if (replayCallCount > 1) return [];
          // These 300 callbacks are the historical records the current replay
          // page will also return. Before boundary filtering they exceeded the
          // 256-record live queue and disconnected the stream.
          for (let cursor = 1; cursor <= 305; cursor += 1) {
            liveListener?.(makeDaemonRecord(cursor));
          }
          return Array.from({ length: 300 }, (_, index) => makeDaemonRecord(index + 1));
        }),
      subscribe: () => () => undefined,
      subscribeWithReplayBoundary: (listener: (record: ProviderDaemonEventRecord) => void) =>
        Effect.sync(() => {
          liveListener = listener;
          return {
            replayBoundaryCursor: 300,
            unsubscribe: () => {
              liveListener = null;
            },
          };
        }),
      snapshot: Effect.succeed({
        eventCursor: 300,
        retainedEventCount: 300,
        oldestCursor: 1,
        newestCursor: 300,
      }),
      startupMaintenance: Effect.void,
    } satisfies ProviderDaemonPersistentEventJournal;
    const request = new FakeRequest();
    const response = new FakeResponse();
    let cleanupCount = 0;

    await handleProviderDaemonEventStream(
      request as unknown as Parameters<typeof handleProviderDaemonEventStream>[0],
      response as unknown as Parameters<typeof handleProviderDaemonEventStream>[1],
      journal,
      0,
      (effect) => Effect.runPromise(effect),
      () => {
        cleanupCount += 1;
      },
    );

    expect(response.destroyCauses).toEqual([]);
    expect(response.lines).toHaveLength(305);
    expect(
      response.lines.map((line) => (JSON.parse(line) as ProviderDaemonEventRecord).cursor),
    ).toEqual(Array.from({ length: 305 }, (_, index) => index + 1));
    expect(cleanupCount).toBe(1);
    expect(liveListener).toBeNull();
  });

  it("delivers live overflow through bounded journal replay on the same HTTP connection", async (test) => {
    const owner = makeStartupReadinessNativeOwner(test);
    try {
      await owner.run(
        Effect.gen(function* () {
          const initialBoundary = PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords + 1;
          const terminalCursor =
            initialBoundary + PROVIDER_PIPELINE_POLICY.daemonWriterMaxRecords + 2;
          const retained = Array.from({ length: initialBoundary }, (_, index) =>
            makeDaemonRecord(index + 1),
          );
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          owner.releaseBeforeClose(() => Deferred.doneUnsafe(release, Effect.void));
          let listener: ((record: ProviderDaemonEventRecord) => void) | undefined;
          const snapshot = Effect.sync(() => ({
            eventCursor: retained.length,
            retainedEventCount: retained.length,
            oldestCursor: 1,
            newestCursor: retained.length,
          }));
          const journal = {
            publish: (event: ProviderRuntimeEvent) =>
              Effect.sync(() => {
                owner.active();
                const record = { ...makeDaemonRecord(retained.length + 1), event };
                retained.push(record);
                listener?.(record);
                return record;
              }),
            replayAfter: () => Effect.die("expected a bounded replay page"),
            replayPageAfter: () => Effect.die("expected a bounded replay high-water mark"),
            replayPageThrough: (cursor, throughCursor, limit) =>
              Effect.gen(function* () {
                const pageSize = limit ?? Infinity;
                assert.isAtMost(pageSize, PROVIDER_PIPELINE_POLICY.daemonReplayPageRecords);
                if (cursor === 0) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                }
                return retained.slice(cursor, Math.min(throughCursor, cursor + pageSize));
              }),
            subscribe: () => () => undefined,
            subscribeWithReplayBoundary: (onRecord) =>
              Effect.sync(() => {
                listener = onRecord;
                return {
                  replayBoundaryCursor: retained.length,
                  unsubscribe: () => {
                    listener = undefined;
                  },
                };
              }),
            snapshot,
            startupMaintenance: Effect.void,
          } satisfies ProviderDaemonPersistentEventJournal;
          let stream: Promise<void> | undefined;
          let requestCount = 0;
          const server = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<http.Server>((resolve, reject) => {
                  const server = http.createServer((request, response) => {
                    if (test.signal.aborted) {
                      response.end();
                      return;
                    }
                    requestCount += 1;
                    // Keep native transport error ownership when qualifying
                    // this handler without the full daemon authentication layer.
                    response.on("error", () => undefined);
                    stream = handleProviderDaemonEventStream(
                      request,
                      response,
                      journal,
                      0,
                      Effect.runPromise,
                      () => undefined,
                    );
                  });
                  server.once("error", reject);
                  server.listen(0, "127.0.0.1", () => resolve(server));
                }),
            ),
            (server) =>
              Effect.promise(async () => {
                owner.quiesce();
                await new Promise<void>((resolve) => server.close(() => resolve()));
                await stream;
              }),
          );
          const address = server.address();
          if (address === null || typeof address === "string") {
            throw new Error("Expected a loopback HTTP test server.");
          }
          const request = owner.request(
            address.port,
            "/events",
            null,
            undefined,
            (text) => text.endsWith("\n") && text.includes('"type":"turn.completed"'),
          );
          // Own a failure that closes the transport before the held page gate.
          const result = request.then(
            (value) => ({ value, error: null }),
            (error: unknown) => ({ value: null, error }),
          );
          yield* Deferred.await(entered);
          for (let cursor = initialBoundary + 1; cursor <= terminalCursor; cursor += 1) {
            const { event } = makeDaemonRecord(cursor);
            yield* journal.publish(
              cursor === terminalCursor
                ? {
                    ...event,
                    type: "turn.completed",
                    turnId: TurnId.make("stream-overflow-terminal"),
                    payload: { state: "completed" },
                  }
                : event,
            );
          }
          yield* Deferred.succeed(release, undefined);
          const reply = yield* Effect.promise(() => result);
          if (!reply.value) throw reply.error;
          assert.equal(reply.value.status, 200);
          const records = reply.value.text
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as ProviderDaemonEventRecord);
          assert.deepEqual(
            records.map((record) => record.cursor),
            retained.map((record) => record.cursor),
          );
          assert.equal(records.at(-1)?.event.type, "turn.completed");
          assert.equal(requestCount, 1);
        }).pipe(Effect.scoped),
      );
    } finally {
      await owner.close();
    }
  });

  it("cleans up the HTTP stream when replay-boundary acquisition fails", async () => {
    class FakeRequest extends EventEmitter {}
    class FakeResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      readonly destroyCauses: unknown[] = [];
      writeHead(): void {}
      write(): boolean {
        return true;
      }
      end(): void {
        this.writableEnded = true;
      }
      destroy(cause?: unknown): void {
        this.destroyed = true;
        this.destroyCauses.push(cause);
        this.emit("close");
      }
    }

    const journal = {
      publish: () => Effect.die("unexpected publish"),
      replayAfter: () => Effect.die("unexpected replayAfter"),
      replayPageAfter: () => Effect.die("unexpected replayPageAfter"),
      replayPageThrough: () => Effect.die("unexpected replayPageThrough"),
      subscribe: () => () => undefined,
      subscribeWithReplayBoundary: () => Effect.die(new Error("boundary snapshot failed")),
      snapshot: Effect.die("unexpected snapshot"),
      startupMaintenance: Effect.void,
    } satisfies ProviderDaemonPersistentEventJournal;
    const response = new FakeResponse();
    let cleanupCount = 0;

    await handleProviderDaemonEventStream(
      new FakeRequest() as unknown as Parameters<typeof handleProviderDaemonEventStream>[0],
      response as unknown as Parameters<typeof handleProviderDaemonEventStream>[1],
      journal,
      0,
      (effect) => Effect.runPromise(effect),
      () => {
        cleanupCount += 1;
      },
    );

    expect(cleanupCount).toBe(1);
    expect(response.destroyed).toBe(true);
    expect(response.destroyCauses).toHaveLength(1);
    expect(response.destroyCauses[0]).toBeInstanceOf(Error);
  });

  it("unsubscribes when the response closes during replay-boundary acquisition", async () => {
    class FakeRequest extends EventEmitter {}
    class FakeResponse extends EventEmitter {
      destroyed = false;
      writableEnded = false;
      writeHead(): void {}
      write(): boolean {
        return true;
      }
      end(): void {
        this.writableEnded = true;
      }
      destroy(): void {
        this.destroyed = true;
        this.emit("close");
      }
    }

    let signalBoundaryStarted!: () => void;
    const boundaryStarted = new Promise<void>((resolve) => {
      signalBoundaryStarted = resolve;
    });
    let releaseBoundary!: () => void;
    const boundaryGate = new Promise<void>((resolve) => {
      releaseBoundary = resolve;
    });
    let unsubscribeCount = 0;
    const journal = {
      publish: () => Effect.die("unexpected publish"),
      replayAfter: () => Effect.die("unexpected replayAfter"),
      replayPageAfter: () => Effect.die("unexpected replayPageAfter"),
      replayPageThrough: () => Effect.die("unexpected replayPageThrough"),
      subscribe: () => () => undefined,
      subscribeWithReplayBoundary: () =>
        Effect.promise(async () => {
          signalBoundaryStarted();
          await boundaryGate;
          return {
            replayBoundaryCursor: 0,
            unsubscribe: () => {
              unsubscribeCount += 1;
            },
          };
        }),
      snapshot: Effect.die("unexpected snapshot"),
      startupMaintenance: Effect.void,
    } satisfies ProviderDaemonPersistentEventJournal;
    const request = new FakeRequest();
    const response = new FakeResponse();
    let cleanupCount = 0;

    const stream = handleProviderDaemonEventStream(
      request as unknown as Parameters<typeof handleProviderDaemonEventStream>[0],
      response as unknown as Parameters<typeof handleProviderDaemonEventStream>[1],
      journal,
      0,
      (effect) => Effect.runPromise(effect),
      () => {
        cleanupCount += 1;
      },
    );

    await boundaryStarted;
    response.emit("close");
    releaseBoundary();
    await stream;

    expect(cleanupCount).toBe(1);
    expect(unsubscribeCount).toBe(1);
    expect(response.writableEnded).toBe(true);
  });

  it("serves exact startup readiness while an admitted rich-health dependency is held", async (test) => {
    const owner = makeStartupReadinessNativeOwner(test);
    try {
      await owner.run(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          owner.releaseBeforeClose(() => Deferred.doneUnsafe(release, Effect.void));
          const service: ProviderServiceShape = {
            ...mockProviderService,
            listSessions: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as([]),
              ),
          };
          const windowsOwnershipId = "9a90b48d-868f-4614-ae9c-66d50293d52b";
          const identity = { pid: process.pid, creationTime100ns: "134348901321234567" };
          yield* Effect.gen(function* () {
            const config = yield* ServerConfig;
            owner.active();
            const snapshot = yield* runProviderDaemonServer(
              {
                port: 0,
                host: "127.0.0.1",
                token: TEST_TOKEN,
                version: "0.0.0-test",
                protocolVersion: 1,
                runtimeBuildId: "b".repeat(64),
                windowsOwnershipId,
              },
              {
                platform: "win32",
                capture: async () => ({ status: "present", identity }),
              },
            ).pipe(Effect.uninterruptible);
            const port = snapshot.port;
            if (port === null) throw new Error("Expected synthetic readiness TCP endpoint.");
            owner.active();
            let richSettled = false;
            const rich = owner.request(port, PROVIDER_DAEMON_HEALTH_PATH).then(
              (reply) => {
                richSettled = true;
                return { ok: true as const, reply };
              },
              () => {
                richSettled = true;
                return { ok: false as const };
              },
            );
            // Observe the real rich HTTP handler entering its real injected
            // diagnostic dependency. Its gate stays held throughout readiness.
            yield* Deferred.await(entered);
            const reply = yield* Effect.promise(() =>
              owner.request(port, PROVIDER_DAEMON_STARTUP_READINESS_PATH),
            );
            assert.equal(reply.status, 200);
            const ready = decodeProviderDaemonStartupReadiness(
              decodeProviderJsonString(reply.text),
            );
            assert.deepEqual(ready, {
              readinessProtocol: 1,
              ok: true,
              journalState: "ready",
              mode: "provider-daemon",
              dataProfile: "debug",
              dataProfileId: dataProfileIdentity("debug", config.baseDir),
              protocolVersion: 1,
              pid: process.pid,
              ppid: process.ppid,
              version: "0.0.0-test",
              runtimeBuildId: "b".repeat(64),
              startedAt: snapshot.startedAt,
              transport: "tcp",
              windowsProcessIdentity: identity,
              windowsOwnershipId,
            });
            assert.isFalse(richSettled);
            assert.notInclude(reply.text, TEST_TOKEN);
            for (const token of [null, "wrong-synthetic-owner-token"]) {
              const refused = yield* Effect.promise(() =>
                owner.request(port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, token),
              );
              assert.equal(refused.status, 401);
              assert.deepEqual(decodeProviderJsonString(refused.text), { error: "unauthorized" });
            }
            const leaseReply = yield* Effect.promise(() =>
              owner.request(
                port,
                "/api/provider-daemon/leases",
                TEST_TOKEN,
                encodeProviderDaemonLeaseRequestJson({
                  clientKind: "test",
                  capabilities: ["rpc"],
                }),
              ),
            );
            assert.equal(leaseReply.status, 200);
            const lease = decodeProviderDaemonLeaseResponseJson(leaseReply.text);
            const refusedLease = yield* Effect.promise(() =>
              owner.request(port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, lease.token),
            );
            assert.equal(refusedLease.status, 401);
            yield* Deferred.succeed(release, undefined);
            const richReply = yield* Effect.promise(() => rich);
            assert.isTrue(richReply.ok);
            if (!richReply.ok) throw new Error("Synthetic rich health failed after release.");
            assert.equal(richReply.reply.status, 200);
            decodeProviderDaemonHealth(decodeProviderJsonString(richReply.reply.text));
          }).pipe(
            Effect.ensuring(Effect.sync(owner.quiesce)),
            Effect.scoped,
            // Feed and retain the Debug profile in one layer. Keep the inner
            // server scope above this provision so it retires before SQLite.
            Effect.provide(
              makeProviderDaemonServerTestLayer(service).pipe(
                Layer.provideMerge(retirementProfileLayer),
              ),
            ),
          );
        }).pipe(Effect.ensuring(Effect.sync(owner.quiesce)), Effect.scoped),
      );
    } finally {
      await owner.close();
    }
  });

  it("refuses startup readiness when the real durable journal lane is blocked", async (test) => {
    const owner = makeStartupReadinessNativeOwner(test);
    try {
      await owner.run(
        Effect.gen(function* () {
          const events = yield* Deferred.make<ReadonlyArray<ProviderRuntimeEvent>>();
          const blocked = yield* Deferred.make<void>();
          const service: ProviderServiceShape = {
            ...mockProviderService,
            streamEvents: Stream.fromEffect(Deferred.await(events)).pipe(
              Stream.flatMap(Stream.fromIterable),
              Stream.concat(Stream.never),
            ),
          };
          const logger = Logger.make<unknown, void>(({ message }) => {
            if (
              Array.isArray(message) &&
              message[0] === "durable write blocked; storage repair is required" &&
              typeof message[1] === "object" &&
              message[1] !== null &&
              "component" in message[1] &&
              message[1].component === "provider-journal"
            ) {
              // The production lane sets its blocked state before this event.
              Deferred.doneUnsafe(blocked, Effect.void);
            }
          });
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const faultSql = new Proxy(sql, {
              apply(target, thisArg, args) {
                const template = args[0] as TemplateStringsArray;
                if (
                  Array.isArray(template) &&
                  template.join("?").includes("INSERT INTO provider_daemon_events")
                ) {
                  return Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.UnknownError({
                        operation: "execute",
                        cause: "synthetic journal write refusal",
                      }),
                    }),
                  );
                }
                return Reflect.apply(target, thisArg, args);
              },
            });
            owner.active();
            const port = yield* startProviderDaemonServerOnEphemeralPort({
              host: "127.0.0.1",
              token: TEST_TOKEN,
              version: "0.0.0-test",
            }).pipe(
              Effect.provideService(SqlClient.SqlClient, faultSql),
              Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
              Effect.uninterruptible,
            );
            owner.active();
            yield* Deferred.succeed(events, [
              {
                type: "turn.completed",
                eventId: asEventId("startup-readiness-blocked-journal"),
                provider: ProviderDriverKind.make("codex"),
                threadId: ThreadId.make("startup-readiness-synthetic-thread"),
                createdAt: "2026-01-01T00:00:00.000Z",
                payload: { state: "completed" },
              },
            ]);
            yield* Deferred.await(blocked);
            const readiness = yield* Effect.promise(() =>
              owner.request(port, PROVIDER_DAEMON_STARTUP_READINESS_PATH),
            );
            assert.equal(readiness.status, 503);
            assert.deepEqual(decodeProviderJsonString(readiness.text), {
              error: "provider-journal-unavailable",
              state: "blocked",
            });
            const unauthenticated = yield* Effect.promise(() =>
              owner.request(port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, null),
            );
            assert.equal(unauthenticated.status, 401);
            const live = yield* Effect.promise(() =>
              owner.request(port, PROVIDER_DAEMON_LIVENESS_PATH),
            );
            assert.equal(live.status, 200);
            const health = yield* Effect.promise(() =>
              owner.request(port, PROVIDER_DAEMON_HEALTH_PATH),
            );
            assert.equal(health.status, 503);
          }).pipe(
            Effect.ensuring(Effect.sync(owner.quiesce)),
            Effect.scoped,
            Effect.provide(makeProviderDaemonServerTestLayer(service)),
          );
        }).pipe(Effect.ensuring(Effect.sync(owner.quiesce)), Effect.scoped),
      );
    } finally {
      await owner.close();
    }
  });

  it.effect("serves authenticated liveness without reading provider diagnostics", () => {
    let listSessionsCallCount = 0;
    const providerService: ProviderServiceShape = {
      ...mockProviderService,
      listSessions: () =>
        Effect.sync(() => {
          listSessionsCallCount += 1;
          return [];
        }),
    };

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
        runtimeBuildId: "runtime-build-test",
      });

      const unauthenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}${PROVIDER_DAEMON_LIVENESS_PATH}`),
      );
      assert.equal(unauthenticated.status, 401);

      const authenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}${PROVIDER_DAEMON_LIVENESS_PATH}`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const liveness = decodeProviderDaemonLiveness(
        yield* Effect.promise(() => authenticated.json()),
      );

      assert.equal(authenticated.status, 200);
      assert.equal(liveness.ok, true);
      assert.equal(liveness.mode, "provider-daemon");
      assert.equal(liveness.runtimeBuildId, "runtime-build-test");
      assert.equal(listSessionsCallCount, 0);
    }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
  });

  it.effect("rejects unauthenticated health requests and serves authorized health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
        supervisorProcess: {
          status: "spawned",
          pid: process.pid,
          httpBaseUrl: "http://provider-supervisor.local",
          transport: "ipc",
          socketPath: "/tmp/provider-supervisor.sock",
          leaseId: "lease-000000000000000000000000000",
          markerPath: "/tmp/provider-supervisor.json",
          appVersion: "0.0.0-test",
          protocolVersion: 1,
          adoptedExistingProcess: false,
          durationMs: 12.34,
        },
      });

      const unauthenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`),
      );
      assert.equal(unauthenticated.status, 401);

      const authenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => authenticated.json()));

      assert.equal(authenticated.status, 200);
      assert.equal(health.ok, true);
      assert.equal(health.mode, "provider-daemon");
      assert.equal(health.protocolVersion, 1);
      assert.equal(health.activeSessionCount, 0);
      assert.equal(health.configuredInstanceCount, 1);
      assert.equal(health.supervisor?.sessionCount, 0);
      assert.equal(health.supervisorProcess?.status, "spawned");
      assert.equal(health.supervisorProcess?.appVersion, "0.0.0-test");
      assert.equal(health.supervisorProcess?.protocolVersion, 1);
      assert.equal(health.supervisorProcess?.leaseId, "lease-000000000000000000000000000");
      assert.isDefined(health.pipelineDiagnostics);
      assert.equal(health.pipelineDiagnostics?.daemonStream.activeStreamCount, 0);
      assert.notInclude(encodeProviderDaemonHealthJson(health), TEST_TOKEN);
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("serves role-aware provider supervisor health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        mode: "provider-supervisor",
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
        protocolVersion: 1,
      });

      const authenticated = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => authenticated.json()));

      assert.equal(authenticated.status, 200);
      assert.equal(health.ok, true);
      assert.equal(health.mode, "provider-supervisor");
      assert.equal(health.protocolVersion, 1);
      assert.equal(health.activeSessionCount, 0);
      assert.equal(health.configuredInstanceCount, 1);
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("denies RPC access to health-only lease tokens", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const leaseResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/leases`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonLeaseRequestJson({
            clientKind: "test",
            capabilities: ["health"],
          }),
        }),
      );
      const lease = decodeProviderDaemonLeaseResponseJson(
        yield* Effect.promise(() => leaseResponse.text()),
      );

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${lease.token}`,
          },
        }),
      );
      assert.equal(healthResponse.status, 200);

      const rpcResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${lease.token}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "stopSession",
            commandId: "command-000000000000000000000000000",
            payload: {
              threadId: ThreadId.make("thread-1"),
            },
          }),
        }),
      );
      assert.equal(rpcResponse.status, 401);
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("records RPC and command failure diagnostics in health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const rpcResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "stopSession",
            commandId: "command-failure-0000000000000000000",
            payload: {
              threadId: ThreadId.make("thread-1"),
            },
          }),
        }),
      );
      assert.equal(rpcResponse.status, 400);

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));

      assert.equal(health.failedCommandCount, 1);
      assert.equal(health.runningCommandCount, 0);
      assert.equal(health.persistence?.sqliteBusyTimeoutMs, 15_000);
      assert.equal(
        health.recentFailedCommands?.[0]?.errorTag,
        "ProviderDaemonCommandExecutionFailed",
      );
      assert.equal(health.rpc?.failedRpcCount, 1);
      assert.equal(health.rpc?.recentFailures?.[0]?.tag, "ProviderDaemonCommandExecutionFailed");
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("forwards bounded subagent detail as a read-only daemon RPC", () => {
    const rootToJsonSentinel = "provider-root-to-json-must-not-cross-daemon";
    const nestedToJsonSentinel = "provider-message-to-json-must-not-cross-daemon";
    const activityToJsonSentinel = "provider-activity-to-json-must-not-cross-daemon";
    const privateFieldSentinel = "provider-private-field-must-not-cross-daemon";
    const readSubagentDetail = vi.fn(
      (_input: { threadId: ThreadId; turnId: TurnId; subagentId: string }) =>
        Effect.succeed({
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          messages: [
            {
              key: "m0",
              role: "user" as const,
              text: "Audit the provider",
              privateProviderField: privateFieldSentinel,
              toJSON: () => ({ leaked: nestedToJsonSentinel }),
            },
            {
              key: "m1",
              role: "assistant" as const,
              text: "## Result\n\nComplete.",
              timestamp: "2026-10-07T00:00:00.000Z",
              phase: "final_answer" as const,
            },
          ],
          activities: [
            {
              key: "a0",
              kind: "command" as const,
              detail: "git status --short",
              timestamp: "2026-10-06T23:59:59.000Z",
              command: privateFieldSentinel,
              toJSON: () => ({ leaked: activityToJsonSentinel }),
            },
          ],
          activityHistoryIncomplete: true,
          historyIncomplete: true,
          gaps: [],
          truncated: true,
          privateProviderField: privateFieldSentinel,
          toJSON: () => ({ leaked: rootToJsonSentinel }),
        }),
    );
    const detailProviderServiceLayer = Layer.succeed(ProviderService, {
      ...mockProviderService,
      readSubagentDetail,
    } satisfies ProviderServiceShape);
    const layer = Layer.mergeAll(
      detailProviderServiceLayer,
      ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
      mockServerSettingsLayer,
      ProviderSupervisorRegistryLive,
    ).pipe(Layer.provideMerge(SqlitePersistenceTest));

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "readSubagentDetail",
            payload: {
              threadId: ThreadId.make("thread-1"),
              turnId: TurnId.make("turn-1"),
              subagentId: "provider-child-1",
            },
          }),
        }),
      );
      assert.equal(response.status, 200);
      const responseText = yield* Effect.promise(() => response.text());
      assert.notInclude(responseText, rootToJsonSentinel);
      assert.notInclude(responseText, nestedToJsonSentinel);
      assert.notInclude(responseText, activityToJsonSentinel);
      assert.notInclude(responseText, privateFieldSentinel);
      const envelope = decodeProviderDaemonRpcEnvelopeJson(responseText);
      assert.equal(envelope.ok, true);
      if (envelope.ok) {
        assert.deepEqual(envelope.value, {
          provider: "codex",
          providerInstanceId: "codex",
          messages: [
            { key: "m0", role: "user", text: "Audit the provider" },
            {
              key: "m1",
              role: "assistant",
              text: "## Result\n\nComplete.",
              timestamp: "2026-10-07T00:00:00.000Z",
              phase: "final_answer",
            },
          ],
          activities: [
            {
              key: "a0",
              kind: "command",
              detail: "git status --short",
              timestamp: "2026-10-06T23:59:59.000Z",
            },
          ],
          activityHistoryIncomplete: true,
          historyIncomplete: true,
          gaps: [],
          truncated: true,
        });
      }
      assert.equal(readSubagentDetail.mock.calls.length, 1);
      assert.deepEqual(readSubagentDetail.mock.calls[0]?.[0], {
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "provider-child-1",
      });

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));
      assert.equal(health.completedCommandCount, 0);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("rejects noncanonical provider detail before it crosses the daemon boundary", () => {
    const invalidDetailSentinel = "invalid-provider-detail-must-not-cross-daemon";
    const providerService = {
      ...mockProviderService,
      readSubagentDetail: () =>
        Effect.succeed({
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          messages: [
            { key: "duplicate", role: "user" as const, text: invalidDetailSentinel },
            { key: "duplicate", role: "assistant" as const, text: "invalid duplicate key" },
          ],
          gaps: [],
          truncated: false,
        }),
    } satisfies ProviderServiceShape;

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "readSubagentDetail",
            payload: {
              threadId: ThreadId.make("thread-invalid"),
              turnId: TurnId.make("turn-invalid"),
              subagentId: "provider-child-invalid",
            },
          }),
        }),
      );
      assert.equal(response.status, 400);
      const responseText = yield* Effect.promise(() => response.text());
      assert.notInclude(responseText, invalidDetailSentinel);
      const envelope = decodeProviderDaemonRpcEnvelopeJson(responseText);
      assert.equal(envelope.ok, false);
      if (!envelope.ok) {
        assert.equal(envelope.error.tag, "ProviderSubagentDetailReadError");
        assert.equal(
          envelope.error.message,
          "Subagent detail read failed: provider-request-failed",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
  });

  it.effect("does not ledger a failed exact subagent-history recovery as a mutation", () => {
    const readSubagentDetail = vi.fn((_input: { threadId: ThreadId; subagentId: string }) =>
      Effect.fail(
        new ProviderValidationError({
          operation: "ProviderService.readSubagentDetail",
          issue: "Exact provider history resume is unavailable.",
        }),
      ),
    );
    const detailProviderServiceLayer = Layer.succeed(ProviderService, {
      ...mockProviderService,
      readSubagentDetail,
    } satisfies ProviderServiceShape);
    const layer = Layer.mergeAll(
      detailProviderServiceLayer,
      ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
      mockServerSettingsLayer,
      ProviderSupervisorRegistryLive,
    ).pipe(Layer.provideMerge(SqlitePersistenceTest));

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "readSubagentDetail",
            payload: {
              threadId: ThreadId.make("thread-ended"),
              turnId: TurnId.make("turn-ended"),
              subagentId: "provider-child-ended",
            },
          }),
        }),
      );
      assert.equal(response.status, 400);
      assert.equal(readSubagentDetail.mock.calls.length, 1);

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));
      assert.equal(health.completedCommandCount, 0);
      assert.equal(health.failedCommandCount, 0);
      assert.equal(health.runningCommandCount, 0);
      assert.equal(health.rpc?.failedRpcCount, 1);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("redacts subagent read failures from RPC, health diagnostics, and logs", () => {
    const childId = "sentinel-provider-child-id";
    const threadId = ThreadId.make("sentinel-cafe-thread-id");
    const sentinels = [
      childId,
      String(threadId),
      "/Users/private-account/.codex/rollouts/provider-child.jsonl",
      "owner-account@example.invalid",
      "raw-provider-response-body",
      "raw-provider-cause",
      "raw-provider-stack",
    ];
    const rawCause = new Error(`${sentinels[5]} ${sentinels[2]} ${sentinels[3]}`);
    rawCause.stack = `Error: ${sentinels[6]}\n    at ${sentinels[2]}:1:1`;
    const logMessages: unknown[] = [];
    const logCapture = Logger.make<unknown, void>(({ message }) => {
      if (Array.isArray(message)) {
        logMessages.push(...message);
      } else {
        logMessages.push(message);
      }
    });
    const providerService = {
      ...mockProviderService,
      readSubagentDetail: () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "thread/read-subagent-detail",
            detail: `${sentinels[4]} ${childId}`,
            cause: {
              account: sentinels[3],
              responseBody: sentinels[4],
              cause: rawCause,
            },
          }),
        ),
    } satisfies ProviderServiceShape;
    const layer = Layer.mergeAll(
      makeProviderDaemonServerTestLayer(providerService),
      Logger.layer([logCapture], { mergeWithExisting: false }),
    );

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });
      const response = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "readSubagentDetail",
            payload: { threadId, turnId: TurnId.make("turn-defect"), subagentId: childId },
          }),
        }),
      );
      assert.equal(response.status, 400);
      const responseText = yield* Effect.promise(() => response.text());
      const envelope = decodeProviderDaemonRpcEnvelopeJson(responseText);
      assert.equal(envelope.ok, false);
      if (!envelope.ok) {
        assert.equal(envelope.error.tag, "ProviderSubagentDetailReadError");
        assert.equal(
          envelope.error.message,
          "Subagent detail read failed: provider-request-failed",
        );
        assert.equal(envelope.error.diagnostics?.stack, undefined);
        assert.deepEqual(
          envelope.error.diagnostics?.causeChain.map((entry) => entry.stack),
          [undefined],
        );
      }

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        }),
      );
      const healthText = yield* Effect.promise(() => healthResponse.text());
      const health = decodeProviderDaemonHealth(decodeProviderJsonString(healthText));
      assert.equal(health.rpc?.recentFailures?.[0]?.tag, "ProviderSubagentDetailReadError");

      const serializedLogs = encodeProviderJsonString(logMessages);
      assert.match(serializedLogs, /provider daemon rpc failed/u);
      const observableOutput = `${responseText}\n${healthText}\n${serializedLogs}`;
      for (const sentinel of sentinels) {
        assert.notInclude(observableOutput, sentinel);
      }
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("exposes recent completed command summaries without prompt text in health", () => {
    const successfulSendTurnLayer = Layer.succeed(ProviderService, {
      ...mockProviderService,
      sendTurn: (input) =>
        Effect.succeed({
          threadId: input.threadId,
          turnId: TurnId.make("turn-success"),
          resumeCursor: {
            threadId: "provider-thread-success",
          },
        }),
    } satisfies ProviderServiceShape);
    const layer = Layer.mergeAll(
      successfulSendTurnLayer,
      ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
      mockServerSettingsLayer,
      ProviderSupervisorRegistryLive,
    ).pipe(Layer.provideMerge(SqlitePersistenceTest));

    return Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const rpcResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: encodeProviderDaemonRpcRequestJson({
            method: "sendTurn",
            commandId: "command-success-0000000000000000000",
            payload: {
              threadId: ThreadId.make("thread-1"),
              input: "prompt text must not be exposed by command diagnostics",
              attachments: [],
            },
          }),
        }),
      );
      assert.equal(rpcResponse.status, 200);

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));
      const completed = health.recentCompletedCommands?.[0];

      assert.equal(health.completedCommandCount, 1);
      assert.equal(completed?.method, "sendTurn");
      assert.equal(completed?.status, "completed");
      assert.equal(typeof completed?.durationMs, "number");
      assert.deepEqual(completed?.requestSummary, {
        method: "sendTurn",
        commandId: "command-success-0000000000000000000",
        threadId: "thread-1",
        inputByteLength: 54,
        attachmentCount: 0,
      });
      assert.deepEqual(completed?.responseSummary, {
        ok: true,
        threadId: "thread-1",
        turnId: "turn-success",
        hasResumeCursor: true,
        resumeCursorThreadId: "provider-thread-success",
      });
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("exposes recent process diagnostics with stack traces in health", () =>
    Effect.gen(function* () {
      const port = yield* startProviderDaemonServerOnEphemeralPort({
        host: "127.0.0.1",
        token: TEST_TOKEN,
        version: "0.0.0-test",
      });

      const diagnosticError = new Error("process diagnostic test error");
      captureProviderDaemonProcessDiagnostic("manual", diagnosticError, "test");

      const healthResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      const health = decodeProviderDaemonHealth(yield* Effect.promise(() => healthResponse.json()));
      const diagnostic = health.processDiagnostics?.recent.find(
        (entry) => entry.diagnostics.message === "process diagnostic test error",
      );

      assert.isDefined(diagnostic);
      assert.equal(diagnostic?.kind, "manual");
      assert.equal(diagnostic?.origin, "test");
      assert.include(diagnostic?.diagnostics.stack ?? "", "process diagnostic test error");
    }).pipe(Effect.scoped, Effect.provide(providerDaemonServerTestLayer)),
  );

  it.effect("exposes provider turn timing diagnostics in health", () =>
    Effect.gen(function* () {
      let releaseRuntimeEvents!: (events: ReadonlyArray<ProviderRuntimeEvent>) => void;
      const runtimeEvents = new Promise<ReadonlyArray<ProviderRuntimeEvent>>((resolve) => {
        releaseRuntimeEvents = resolve;
      });
      const streamingProviderServiceLayer = Layer.succeed(ProviderService, {
        ...mockProviderService,
        streamEvents: Stream.fromEffect(Effect.promise(() => runtimeEvents)).pipe(
          Stream.flatMap(Stream.fromIterable),
          Stream.concat(Stream.never),
        ),
      } satisfies ProviderServiceShape);
      const layer = Layer.mergeAll(
        streamingProviderServiceLayer,
        ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
        mockServerSettingsLayer,
        ProviderSupervisorRegistryLive,
      ).pipe(Layer.provideMerge(SqlitePersistenceTest));
      let signalCompletedEventJournaled!: () => void;
      const completedEventJournaled = new Promise<void>((resolve) => {
        signalCompletedEventJournaled = resolve;
      });

      yield* Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          onRuntimeEventJournaled: (event) => {
            if (event.eventId === asEventId("evt-timing-completed")) {
              signalCompletedEventJournaled();
            }
          },
        });

        const threadId = ThreadId.make("thread-timing");
        const turnId = TurnId.make("turn-timing");
        const base = {
          provider: ProviderDriverKind.make("codex"),
          threadId,
          turnId,
        } as const;

        releaseRuntimeEvents([
          {
            ...base,
            eventId: asEventId("evt-timing-accepted"),
            type: "task.progress",
            createdAt: "2026-01-01T00:00:00.000Z",
            payload: {
              taskId: RuntimeTaskId.make("codex-turn-start:turn-timing"),
              description: "Codex app-server accepted turn/start.",
              usage: {
                model: "gpt-5.3-codex",
                effort: "xhigh",
                promptByteLength: 42,
              },
            },
            raw: {
              source: "codex.app-server.notification",
              method: "codex.turnStart/accepted",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-started"),
            type: "turn.started",
            createdAt: "2026-01-01T00:00:01.000Z",
            payload: {},
            raw: {
              source: "codex.app-server.notification",
              method: "turn/started",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-retry"),
            type: "runtime.warning",
            createdAt: "2026-01-01T00:00:02.000Z",
            payload: {
              message: "Reconnecting... 5/5",
              detail: {
                willRetry: true,
                error: {
                  message: "Reconnecting... 5/5",
                  additionalDetails:
                    "stream disconnected before completion: websocket closed by server before response.completed",
                },
              },
            },
            raw: {
              source: "codex.app-server.notification",
              method: "error",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-fallback"),
            type: "runtime.warning",
            createdAt: "2026-01-01T00:00:03.000Z",
            payload: {
              message: "Falling back from WebSockets to HTTPS transport.",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "warning",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-delta"),
            type: "content.delta",
            createdAt: "2026-01-01T00:00:05.000Z",
            payload: {
              streamKind: "assistant_text",
              delta: "yes",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "item/agentMessage/delta",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-delta-2"),
            type: "content.delta",
            createdAt: "2026-01-01T00:00:06.000Z",
            payload: {
              streamKind: "assistant_text",
              delta: " done",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "item/agentMessage/delta",
              payload: {},
            },
          },
          {
            ...base,
            eventId: asEventId("evt-timing-completed"),
            type: "turn.completed",
            createdAt: "2026-01-01T00:00:07.000Z",
            payload: {
              state: "completed",
            },
            raw: {
              source: "codex.app-server.notification",
              method: "turn/completed",
              payload: {},
            },
          },
        ] satisfies ReadonlyArray<ProviderRuntimeEvent>);
        yield* Effect.promise(() => completedEventJournaled);

        const healthResponse = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
            headers: {
              authorization: `Bearer ${TEST_TOKEN}`,
            },
          }),
        );
        const health = decodeProviderDaemonHealth(
          yield* Effect.promise(() => healthResponse.json()),
        );
        const timing = health.runtimeEvents?.recentTurnTimings[0];

        assert.equal(timing?.threadId, "thread-timing");
        assert.equal(timing?.turnId, "turn-timing");
        assert.equal(timing?.acceptedToTurnStartedMs, 1000);
        assert.equal(timing?.acceptedToFirstAssistantDeltaMs, 5000);
        assert.equal(timing?.acceptedToTurnCompletedMs, 7000);
        assert.equal(timing?.lastAssistantDeltaAt, "2026-01-01T00:00:06.000Z");
        assert.equal(timing?.firstAssistantDeltaTextBytes, 3);
        assert.equal(timing?.assistantDeltaCount, 2);
        assert.equal(timing?.assistantDeltaTextBytes, 8);
        assert.equal(timing?.largestAssistantDeltaTextBytes, 5);
        assert.equal(timing?.maxAssistantDeltaGapMs, 1000);
        assert.equal(timing?.transportRetryCount, 1);
        assert.equal(timing?.responseStreamDisconnectedCount, 1);
        assert.equal(timing?.runtimeWarningCount, 2);
        assert.equal(timing?.httpFallbackAt, "2026-01-01T00:00:03.000Z");
        assert.equal(timing?.model, "gpt-5.3-codex");
        assert.equal(timing?.effort, "xhigh");
        assert.equal(timing?.inputByteLength, 42);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect(
    "retains ordered events across a transient insert failure and exposes degraded health",
    () =>
      Effect.gen(function* () {
        const events = yield* Deferred.make<ReadonlyArray<ProviderRuntimeEvent>>();
        const failedWrite = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<void>();
        const delivered: string[] = [];
        const streamingProviderServiceLayer = Layer.succeed(ProviderService, {
          ...mockProviderService,
          streamEvents: Stream.fromEffect(Deferred.await(events)).pipe(
            Stream.flatMap(Stream.fromIterable),
            Stream.concat(Stream.never),
          ),
        } satisfies ProviderServiceShape);
        const layer = Layer.mergeAll(
          streamingProviderServiceLayer,
          ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
          mockServerSettingsLayer,
          ProviderSupervisorRegistryLive,
        ).pipe(Layer.provideMerge(SqlitePersistenceTest));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          let insertAttempts = 0;
          // Inject one typed SQLite lock at the exact body INSERT, while keeping
          // real transactions/replay/health reads on the in-memory database.
          const faultSql = new Proxy(sql, {
            apply(target, thisArg, args) {
              const template = args[0] as TemplateStringsArray;
              if (
                Array.isArray(template) &&
                template.join("?").includes("INSERT INTO provider_daemon_events")
              ) {
                insertAttempts += 1;
                if (insertAttempts === 1)
                  return Deferred.succeed(failedWrite, undefined).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.LockTimeoutError({
                            operation: "execute",
                            cause: "private sql parameters",
                          }),
                        }),
                      ),
                    ),
                  );
              }
              return Reflect.apply(target, thisArg, args);
            },
          });
          const port = yield* startProviderDaemonServerOnEphemeralPort({
            host: "127.0.0.1",
            token: TEST_TOKEN,
            version: "0.0.0-test",
            onRuntimeEventJournaled: (event) => {
              delivered.push(event.eventId);
              if (delivered.length === 2) Effect.runSync(Deferred.succeed(completed, undefined));
            },
          }).pipe(Effect.provideService(SqlClient.SqlClient, faultSql));
          yield* Deferred.succeed(
            events,
            [1, 2].map((index) => ({
              type: "turn.completed" as const,
              eventId: asEventId(`ordered-journal-${index}`),
              provider: ProviderDriverKind.make("codex"),
              threadId: ThreadId.make("ordered-journal-thread"),
              createdAt: "2026-01-01T00:00:00.000Z",
              payload: { state: "completed" as const },
            })),
          );
          yield* Deferred.await(failedWrite);
          const read = (route: string) =>
            Effect.promise(() =>
              fetch(`http://127.0.0.1:${port}${route}`, {
                headers: { authorization: `Bearer ${TEST_TOKEN}` },
              }),
            );
          const unavailable = yield* read("/api/provider-daemon/health");
          assert.equal(unavailable.status, 503);
          assert.deepEqual(yield* Effect.promise(() => unavailable.json()), {
            error: "provider-journal-unavailable",
            state: "retrying",
          });
          assert.equal((yield* read(PROVIDER_DAEMON_LIVENESS_PATH)).status, 200);
          assert.deepEqual(delivered, []);
          assert.equal(insertAttempts, 1);
          yield* TestClock.adjust(100);
          yield* Deferred.await(completed);
          assert.deepEqual(delivered, ["ordered-journal-1", "ordered-journal-2"]);
          assert.equal(insertAttempts, 3);
          const healthy = yield* read("/api/provider-daemon/health");
          assert.equal(healthy.status, 200);
          assert.equal(
            decodeProviderDaemonHealth(yield* Effect.promise(() => healthy.json())).eventCursor,
            2,
          );
        }).pipe(Effect.scoped, Effect.provide(layer));
      }),
  );

  it.effect("keeps journaling runtime events after one malformed event", () =>
    Effect.gen(function* () {
      let releaseRuntimeEvents!: (events: ReadonlyArray<ProviderRuntimeEvent>) => void;
      const runtimeEvents = new Promise<ReadonlyArray<ProviderRuntimeEvent>>((resolve) => {
        releaseRuntimeEvents = resolve;
      });
      const streamingProviderServiceLayer = Layer.succeed(ProviderService, {
        ...mockProviderService,
        streamEvents: Stream.fromEffect(Effect.promise(() => runtimeEvents)).pipe(
          Stream.flatMap(Stream.fromIterable),
          Stream.concat(Stream.never),
        ),
      } satisfies ProviderServiceShape);
      const layer = Layer.mergeAll(
        streamingProviderServiceLayer,
        ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
        mockServerSettingsLayer,
        ProviderSupervisorRegistryLive,
      ).pipe(Layer.provideMerge(SqlitePersistenceTest));
      let signalValidEventJournaled!: () => void;
      const validEventJournaled = new Promise<void>((resolve) => {
        signalValidEventJournaled = resolve;
      });

      yield* Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
          onRuntimeEventJournaled: (event) => {
            if (event.eventId === asEventId("evt-journal-after-malformed")) {
              signalValidEventJournaled();
            }
          },
        });

        // This intentionally invalid object models a provider protocol or
        // serialization edge case at the journal boundary. The daemon must log
        // and discard it without killing the long-lived event bridge; otherwise
        // later valid provider output never reaches the backend/UI projections.
        const malformedEvent = {
          type: "turn.completed",
          provider: ProviderDriverKind.make("codex"),
          threadId: ThreadId.make("thread-journal-resilience"),
          createdAt: "2026-01-01T00:00:00.000Z",
        } as unknown as ProviderRuntimeEvent;

        const validEvent: ProviderRuntimeEvent = {
          type: "turn.completed",
          eventId: asEventId("evt-journal-after-malformed"),
          provider: ProviderDriverKind.make("codex"),
          threadId: ThreadId.make("thread-journal-resilience"),
          turnId: TurnId.make("turn-journal-resilience"),
          createdAt: "2026-01-01T00:00:01.000Z",
          payload: {
            state: "completed",
          },
        };
        releaseRuntimeEvents([malformedEvent, validEvent]);
        yield* Effect.promise(() => validEventJournaled);

        const healthResponse = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/api/provider-daemon/health`, {
            headers: {
              authorization: `Bearer ${TEST_TOKEN}`,
            },
          }),
        );
        const health = decodeProviderDaemonHealth(
          yield* Effect.promise(() => healthResponse.json()),
        );

        assert.isAtLeast(health.eventCursor, 1);
        assert.equal(
          health.runtimeEvents?.recentTurnTimings[0]?.threadId,
          "thread-journal-resilience",
        );
        assert.equal(health.runtimeEvents?.recentTurnTimings[0]?.turnId, "turn-journal-resilience");
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it("drops a permanently deleted chat's late event without parking other chats", async (test) => {
    const owner = makeStartupReadinessNativeOwner(test);
    try {
      await owner.run(
        Effect.gen(function* () {
          const events = yield* Deferred.make<ReadonlyArray<ProviderRuntimeEvent>>();
          const settled = yield* Deferred.make<"journaled" | "blocked">();
          const service: ProviderServiceShape = {
            ...mockProviderService,
            streamEvents: Stream.fromEffect(Deferred.await(events)).pipe(
              Stream.flatMap(Stream.fromIterable),
              Stream.concat(Stream.never),
            ),
          };
          const logger = Logger.make<unknown, void>(({ message }) => {
            if (
              Array.isArray(message) &&
              message[0] === "durable write blocked; storage repair is required"
            )
              Deferred.doneUnsafe(settled, Effect.succeed("blocked"));
          });
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            owner.active();
            const port = yield* startProviderDaemonServerOnEphemeralPort({
              host: "127.0.0.1",
              token: TEST_TOKEN,
              version: "0.0.0-test",
              onRuntimeEventJournaled: (event) => {
                if (event.threadId === "living-chat")
                  Deferred.doneUnsafe(settled, Effect.succeed("journaled"));
              },
            }).pipe(
              Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
              Effect.uninterruptible,
            );
            owner.active();
            // The real tombstone trigger refuses this chat's rows from here on.
            yield* sql`INSERT INTO hard_deleted_threads (thread_id, deleted_at)
              VALUES ('deleted-chat', '2026-01-01T00:00:00.000Z')`;
            yield* Deferred.succeed(events, [
              lateCompletion("deleted-chat"),
              lateCompletion("living-chat"),
            ]);

            assert.equal(yield* Deferred.await(settled), "journaled");
            assert.deepEqual(
              yield* sql`SELECT json_extract(event_json, '$.eventId') AS event_id
                FROM provider_daemon_events`,
              [{ event_id: "late-event-living-chat" }],
            );
            for (const path of [
              PROVIDER_DAEMON_STARTUP_READINESS_PATH,
              PROVIDER_DAEMON_HEALTH_PATH,
            ])
              assert.equal((yield* Effect.promise(() => owner.request(port, path))).status, 200);
          }).pipe(
            Effect.ensuring(Effect.sync(owner.quiesce)),
            Effect.scoped,
            Effect.provide(makeProviderDaemonServerTestLayer(service)),
          );
        }).pipe(Effect.ensuring(Effect.sync(owner.quiesce)), Effect.scoped),
      );
    } finally {
      await owner.close();
    }
  });

  it.effect("enforces root-only drain on POSIX and refuses draining on Windows", () =>
    Effect.gen(function* () {
      const activeThread = ThreadId.make("thread-drain-active");
      const activeRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000d01");
      const activeInstanceId = ProviderInstanceId.make("codex");
      const sessions = new Map<
        ThreadId,
        {
          readonly provider: ProviderDriverKind;
          readonly providerInstanceId: ProviderInstanceId;
          readonly subagentRuntimeId: SubagentRuntimeId;
          readonly status: "ready" | "running";
          readonly runtimeMode: "full-access";
          readonly threadId: ThreadId;
          readonly activeTurnId?: TurnId;
          readonly createdAt: string;
          readonly updatedAt: string;
        }
      >([
        [
          activeThread,
          {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: activeInstanceId,
            subagentRuntimeId: activeRuntimeId,
            status: "running",
            runtimeMode: "full-access",
            threadId: activeThread,
            activeTurnId: TurnId.make("turn-drain-1"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      ]);
      const reapCalls: ThreadId[] = [];
      const eventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const drainService: ProviderServiceShape = {
        ...mockProviderService,
        listSessions: () => Effect.sync(() => Array.from(sessions.values())),
        startSession: (threadId, input) =>
          Effect.succeed({
            provider: input.provider ?? ProviderDriverKind.make("codex"),
            status: "ready",
            runtimeMode: input.runtimeMode,
            threadId,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        forkSession: () => Effect.die("unexpected forkSession"),
        sendTurn: (input) =>
          Effect.succeed({
            threadId: input.threadId,
            turnId: TurnId.make("turn-drain-reply"),
          }),
        reapIdleSessionForDrain: (input) =>
          Effect.sync(() => {
            reapCalls.push(input.threadId);
            return sessions.delete(input.threadId);
          }),
        streamEvents: Stream.fromQueue(eventQueue),
      };
      const layer = makeProviderDaemonServerTestLayer(drainService).pipe(
        Layer.provideMerge(retirementProfileLayer),
      );

      yield* Effect.gen(function* () {
        const config = yield* ServerConfig;
        const daemonId = "1122334455667788";
        const daemon = yield* startRetirementDaemon({
          daemonId,
          drainPollIntervalMs: 25,
          drainIdleSessionGraceMs: 25,
          drainExitGraceMs: 30,
        });

        const healthInitial = decodeProviderDaemonHealth(
          decodeProviderJsonString(
            (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
          ),
        );
        assert.equal(healthInitial.daemonId, daemonId);
        // The synthetic identity capture in startRetirementDaemon does not
        // change the native host. Only POSIX offers cooperative retirement
        // and draining. Windows keeps its separate native ownership policy.
        if (process.platform === "win32") {
          assert.isUndefined(healthInitial.retirementProtocol);
          assert.isUndefined(healthInitial.drainProtocol);
          assert.isUndefined(healthInitial.draining);
        } else {
          assert.equal(healthInitial.retirementProtocol, 1);
          assert.equal(healthInitial.drainProtocol, 1);
          assert.equal(healthInitial.draining, false);
        }

        const leaseResponse = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_LEASES_PATH,
          TEST_TOKEN,
          encodeProviderDaemonLeaseRequestJson({
            clientKind: "desktop-main",
            capabilities: ["health", "events", "rpc", "lease"],
          }),
        );
        const lease = decodeProviderDaemonLeaseResponseJson(leaseResponse.text);
        const drainPayload = {
          protocolVersion: 1 as const,
          pid: healthInitial.pid,
          startedAt: healthInitial.startedAt,
          runtimeBuildId: "a".repeat(64),
          daemonId,
          dataProfile: "debug" as const,
          dataProfileId: dataProfileIdentity("debug", config.baseDir),
          nonce: "b".repeat(64),
        };

        // Leased token cannot invoke root-only /drain; wrong daemonId is refused.
        assert.equal(
          (yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            lease.token,
            encodeProviderJsonString(drainPayload),
          )).status,
          403,
        );
        assert.equal(
          (yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            TEST_TOKEN,
            encodeProviderJsonString({ ...drainPayload, daemonId: "0000000000000000" }),
          )).status,
          403,
        );

        const firstDrain = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_DRAIN_PATH,
          TEST_TOKEN,
          encodeProviderJsonString(drainPayload),
        );
        if (process.platform === "win32") {
          // Even an exact bootstrap request must be refused on Windows.
          // Confirm the lease still works and the active session is intact.
          assert.equal(firstDrain.status, 403);
          const reply = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_HEALTH_PATH,
            lease.token,
          );
          assert.equal(reply.status, 200);
          const health = decodeProviderDaemonHealth(decodeProviderJsonString(reply.text));
          assert.isUndefined(health.draining);
          assert.equal(health.activeSessionCount, 1);
          assert.deepEqual(reapCalls, []);
          assert.isFalse(yield* Deferred.isDone(daemon.closed));
          return;
        }
        assert.equal(firstDrain.status, 200);
        const firstDrainDecoded = Schema.decodeUnknownSync(
          Schema.fromJsonString(ProviderDaemonDrainResponse),
        )(firstDrain.text);
        assert.equal(firstDrainDecoded.alreadyDraining, undefined);

        const secondDrain = yield* retirementHttp(
          daemon.port,
          PROVIDER_DAEMON_DRAIN_PATH,
          TEST_TOKEN,
          encodeProviderJsonString({ ...drainPayload, nonce: "c".repeat(64) }),
        );
        assert.equal(secondDrain.status, 200);
        assert.equal(
          Schema.decodeUnknownSync(Schema.fromJsonString(ProviderDaemonDrainResponse))(
            secondDrain.text,
          ).alreadyDraining,
          true,
        );

        const livenessAfter = decodeProviderDaemonLiveness(
          decodeProviderJsonString(
            (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_LIVENESS_PATH, lease.token)).text,
          ),
        );
        assert.equal(livenessAfter.draining, true);
        assert.equal(
          (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, TEST_TOKEN))
            .status,
          503,
        );

        // New sessions / fork / login are fenced while existing thread turns continue.
        const newStart = decodeProviderDaemonRpcEnvelopeJson(
          (yield* retirementHttp(
            daemon.port,
            "/api/provider-daemon/rpc",
            lease.token,
            encodeProviderDaemonRpcRequestJson({
              method: "startSession",
              commandId: "cmd-drain-fence-start-1",
              payload: {
                provider: ProviderDriverKind.make("codex"),
                threadId: ThreadId.make("thread-unowned-while-draining"),
                runtimeMode: "full-access",
              },
            }),
          )).text,
        );
        assert.equal(newStart.ok, false);

        const activeSend = decodeProviderDaemonRpcEnvelopeJson(
          (yield* retirementHttp(
            daemon.port,
            "/api/provider-daemon/rpc",
            lease.token,
            encodeProviderDaemonRpcRequestJson({
              method: "sendTurn",
              commandId: "cmd-drain-active-turn-1",
              payload: {
                threadId: activeThread,
                input: "finish active work",
                attachments: [],
              },
            }),
          )).text,
        );
        assert.equal(activeSend.ok, true);

        // Open live event stream so drainMonitorLoop observes client cursor sync.
        const streamOpened = yield* Deferred.make<void>();
        const streamReq = http.request(
          {
            hostname: "127.0.0.1",
            port: daemon.port,
            path: `${PROVIDER_DAEMON_EVENTS_PATH}?after=0`,
            method: "GET",
            headers: { authorization: `Bearer ${lease.token}` },
          },
          (res) => {
            res.resume();
            Deferred.doneUnsafe(streamOpened, Effect.void);
          },
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => streamReq.destroy()));
        streamReq.on("error", () => undefined);
        streamReq.end();

        // Become idle and publish one event; daemon should reap the session and exit cleanly.
        const currentSession = sessions.get(activeThread)!;
        sessions.set(activeThread, {
          provider: currentSession.provider,
          providerInstanceId: currentSession.providerInstanceId,
          subagentRuntimeId: currentSession.subagentRuntimeId,
          status: "ready",
          runtimeMode: currentSession.runtimeMode,
          threadId: currentSession.threadId,
          createdAt: currentSession.createdAt,
          updatedAt: currentSession.updatedAt,
        });
        yield* Queue.offer(eventQueue, {
          type: "turn.completed",
          eventId: asEventId("evt-drain-turn-done"),
          provider: ProviderDriverKind.make("codex"),
          threadId: activeThread,
          turnId: TurnId.make("turn-drain-1"),
          createdAt: "2026-01-01T00:00:02.000Z",
          payload: { state: "completed" },
        });

        yield* Deferred.await(streamOpened).pipe(Effect.timeout("5 seconds"));
        yield* Deferred.await(daemon.closed).pipe(Effect.timeout("5 seconds"));
        yield* Fiber.join(daemon.fiber);
        assert.deepEqual(reapCalls, [activeThread]);
      }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(layer));
    }),
  );

  it.effect(
    "isolates EventJournal and CommandLedger across concurrent daemonIds on one SQLite DB",
    () =>
      Effect.gen(function* () {
        const serviceA: ProviderServiceShape = {
          ...mockProviderService,
          setGoal: (input) =>
            Effect.succeed({
              threadId: input.threadId,
              objective: "goal-from-daemon-a",
              status: "active",
              tokenBudget: null,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            }),
          streamEvents: Stream.fromIterable([
            makeDaemonRecord(1).event,
            { ...makeDaemonRecord(2).event, eventId: asEventId("stream-event-a-2") },
          ]).pipe(Stream.concat(Stream.never)),
        };
        const serviceB: ProviderServiceShape = {
          ...mockProviderService,
          setGoal: (input) =>
            Effect.succeed({
              threadId: input.threadId,
              objective: "goal-from-daemon-b",
              status: "active",
              tokenBudget: null,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            }),
          streamEvents: Stream.fromIterable([
            { ...makeDaemonRecord(1).event, eventId: asEventId("stream-event-b-1") },
          ]).pipe(Stream.concat(Stream.never)),
        };
        const sharedBaseLayer = Layer.mergeAll(
          ProviderRuntimeInventoryLocalLive.pipe(Layer.provide(mockProviderAdapterRegistryLayer)),
          mockServerSettingsLayer,
          ProviderSupervisorRegistryLive,
        ).pipe(Layer.provideMerge(SqlitePersistenceTest));

        yield* Effect.gen(function* () {
          let journaledA = 0;
          let journaledB = 0;
          const bothJournaled = yield* Deferred.make<void>();
          const checkDone = () => {
            if (journaledA >= 2 && journaledB >= 1) {
              Deferred.doneUnsafe(bothJournaled, Effect.void);
            }
          };

          const portA = yield* startProviderDaemonServerOnEphemeralPort({
            host: "127.0.0.1",
            token: TEST_TOKEN,
            version: "0.0.0-test",
            daemonId: "1111222233334444",
            onRuntimeEventJournaled: () => {
              journaledA += 1;
              checkDone();
            },
          }).pipe(Effect.provideService(ProviderService, serviceA));
          const portB = yield* startProviderDaemonServerOnEphemeralPort({
            host: "127.0.0.1",
            token: TEST_TOKEN,
            version: "0.0.0-test",
            daemonId: "5555666677778888",
            onRuntimeEventJournaled: () => {
              journaledB += 1;
              checkDone();
            },
          }).pipe(Effect.provideService(ProviderService, serviceB));

          yield* Deferred.await(bothJournaled).pipe(Effect.timeout("5 seconds"));

          const healthA = decodeProviderDaemonHealth(
            decodeProviderJsonString(
              (yield* retirementHttp(portA, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
            ),
          );
          const healthB = decodeProviderDaemonHealth(
            decodeProviderJsonString(
              (yield* retirementHttp(portB, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
            ),
          );
          assert.equal(healthA.retainedEventCount, 2);
          assert.equal(healthA.eventCursor, 2);
          assert.equal(healthB.retainedEventCount, 1);
          assert.equal(healthB.oldestEventCursor, healthB.newestEventCursor);
          assert.equal(healthB.eventCursor, 3);

          // Identical commandId executed concurrently against two daemon owners must not collide.
          const sharedRpcBody = encodeProviderDaemonRpcRequestJson({
            method: "setGoal",
            commandId: "cmd-shared-daemon-id-collision-check",
            payload: {
              threadId: ThreadId.make("thread-shared-cmd"),
              objective: "ignored-in-mock",
              status: "active",
              tokenBudget: null,
            },
          });
          const resA = decodeProviderDaemonRpcEnvelopeJson(
            (yield* retirementHttp(portA, "/api/provider-daemon/rpc", TEST_TOKEN, sharedRpcBody))
              .text,
          );
          const resB = decodeProviderDaemonRpcEnvelopeJson(
            (yield* retirementHttp(portB, "/api/provider-daemon/rpc", TEST_TOKEN, sharedRpcBody))
              .text,
          );
          assert.equal(resA.ok, true);
          assert.equal(resB.ok, true);
          if (resA.ok && resB.ok) {
            assert.equal(
              (resA.value as { readonly objective?: string }).objective,
              "goal-from-daemon-a",
            );
            assert.equal(
              (resB.value as { readonly objective?: string }).objective,
              "goal-from-daemon-b",
            );
          }
        }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(sharedBaseLayer));
      }),
  );

  it.effect(
    "propagates startupFailureCategory only from exact ProviderAdapterValidationError on sendTurn",
    () => {
      const privateDetail = "private-validation-path-never-leaks";
      let getterReads = 0;
      const cases = [
        {
          name: "valid-category",
          error: () =>
            new ProviderAdapterValidationError({
              provider: "gemini",
              operation: "sendTurn",
              issue: `Too large (${privateDetail})`,
              startupFailureCategory: "image-attachment-too-large",
            }),
          expectedCategory: "image-attachment-too-large",
        },
        {
          name: "unknown-category",
          error: () =>
            Object.assign(
              new ProviderAdapterValidationError({
                provider: "gemini",
                operation: "sendTurn",
                issue: "Bad image",
              }),
              { startupFailureCategory: "unrecognized-category" },
            ),
          expectedCategory: undefined,
        },
        {
          name: "accessor-category",
          error: () => {
            const error = new ProviderAdapterValidationError({
              provider: "gemini",
              operation: "sendTurn",
              issue: "Bad image",
            });
            Object.defineProperty(error, "startupFailureCategory", {
              get: () => {
                getterReads += 1;
                return "image-attachment-too-large";
              },
            });
            return error;
          },
          expectedCategory: undefined,
        },
        {
          name: "inherited-category",
          error: () => {
            const error = new ProviderAdapterValidationError({
              provider: "gemini",
              operation: "sendTurn",
              issue: "Bad image",
            });
            const proto = Object.create(Object.getPrototypeOf(error));
            Object.defineProperty(proto, "startupFailureCategory", {
              value: "image-attachment-too-large",
            });
            Object.setPrototypeOf(error, proto);
            return error;
          },
          expectedCategory: undefined,
        },
      ] as const;
      let index = 0;
      const providerService: ProviderServiceShape = {
        ...mockProviderService,
        sendTurn: () => Effect.suspend(() => Effect.fail(cases[index]!.error())),
      };
      return Effect.gen(function* () {
        const port = yield* startProviderDaemonServerOnEphemeralPort({
          host: "127.0.0.1",
          token: TEST_TOKEN,
          version: "0.0.0-test",
        });
        for (index = 0; index < cases.length; index += 1) {
          const testCase = cases[index]!;
          const response = yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}/api/provider-daemon/rpc`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${TEST_TOKEN}`,
                "content-type": "application/json",
              },
              body: encodeProviderDaemonRpcRequestJson({
                method: "sendTurn",
                commandId: `validation-category-case-${index}`,
                payload: {
                  threadId: ThreadId.make("validation-category-thread"),
                  input: "Check attachment",
                },
              }),
            }),
          );
          assert.equal(response.status, 400);
          const envelope = decodeProviderDaemonRpcEnvelopeJson(
            yield* Effect.promise(() => response.text()),
          );
          assert.isFalse(envelope.ok);
          if (envelope.ok) return yield* Effect.die("Expected failed RPC envelope");
          assert.equal(envelope.error.tag, "ProviderAdapterValidationError");
          assert.equal(envelope.error.startupFailureCategory, testCase.expectedCategory);
        }
        assert.equal(getterReads, 0);
      }).pipe(Effect.scoped, Effect.provide(makeProviderDaemonServerTestLayer(providerService)));
    },
  );

  it.effect.skipIf(process.platform === "win32")(
    "undoes /drain when the client disconnects during the await and accepts normal work and a later drain",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let gateNextSnapshot = false;
        const layer = makeControlledInventoryLayer(
          makeStartSessionService(),
          Effect.gen(function* () {
            if (gateNextSnapshot) {
              gateNextSnapshot = false;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return { configuredInstanceCount: 1 };
          }),
        );

        yield* Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(release, undefined).pipe(Effect.asVoid),
          );
          const config = yield* ServerConfig;
          const daemonId = "2233445566778899";
          const daemon = yield* startRetirementDaemon({
            daemonId,
            drainPollIntervalMs: 15,
            drainIdleSessionGraceMs: 10,
            drainExitGraceMs: 15,
            drainNoClientExitMs: 30,
          });
          const healthInitial = decodeProviderDaemonHealth(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
            ),
          );
          const drainPayload = {
            protocolVersion: 1 as const,
            pid: healthInitial.pid,
            startedAt: healthInitial.startedAt,
            runtimeBuildId: "a".repeat(64),
            daemonId,
            dataProfile: "debug" as const,
            dataProfileId: dataProfileIdentity("debug", config.baseDir),
            nonce: "1".repeat(64),
          };

          gateNextSnapshot = true;
          const client = yield* sendRawPostOverSocket(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            TEST_TOKEN,
            encodeProviderJsonString(drainPayload),
          );
          yield* Deferred.await(entered);
          client.socket.resetAndDestroy();
          yield* Effect.promise(() => client.closed);
          // Round-trip through the server's I/O loop so the server observes the closed socket.
          const livenessDuring = decodeProviderDaemonLiveness(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_LIVENESS_PATH, TEST_TOKEN)).text,
            ),
          );
          assert.equal(livenessDuring.draining, false);

          yield* Deferred.succeed(release, undefined);

          // Normal service remains available and draining was never reserved.
          const livenessAfter = decodeProviderDaemonLiveness(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_LIVENESS_PATH, TEST_TOKEN)).text,
            ),
          );
          assert.equal(livenessAfter.draining, false);
          assert.equal(
            (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, TEST_TOKEN))
              .status,
            200,
          );
          const normalRpc = decodeProviderDaemonRpcEnvelopeJson(
            (yield* retirementHttp(
              daemon.port,
              "/api/provider-daemon/rpc",
              TEST_TOKEN,
              encodeProviderDaemonRpcRequestJson({
                method: "startSession",
                commandId: "cmd-drain-await-disconnect-normal",
                payload: {
                  provider: ProviderDriverKind.make("codex"),
                  threadId: ThreadId.make("thread-drain-await-disconnect"),
                  runtimeMode: "full-access",
                },
              }),
            )).text,
          );
          assert.equal(normalRpc.ok, true);
          assert.isFalse(yield* Deferred.isDone(daemon.closed));

          // A subsequent valid /drain starts from scratch (alreadyDraining unset) and exits cleanly.
          const retry = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            TEST_TOKEN,
            encodeProviderJsonString({ ...drainPayload, nonce: "2".repeat(64) }),
          );
          assert.equal(retry.status, 200);
          const retryDecoded = decodeProviderDaemonDrainResponseJson(retry.text);
          assert.equal(retryDecoded.alreadyDraining, undefined);

          yield* Deferred.await(daemon.closed).pipe(Effect.timeout("5 seconds"));
          yield* Fiber.join(daemon.fiber);
        }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(layer));
      }),
  );

  it.effect.skipIf(process.platform === "win32")(
    "undoes /retire when the client disconnects during the await and accepts normal work and a later retire",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let gateNextSnapshot = false;
        const layer = makeControlledInventoryLayer(
          makeStartSessionService(),
          Effect.gen(function* () {
            if (gateNextSnapshot) {
              gateNextSnapshot = false;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return { configuredInstanceCount: 1 };
          }),
        );

        yield* Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(release, undefined).pipe(Effect.asVoid),
          );
          const config = yield* ServerConfig;
          const daemon = yield* startRetirementDaemon({ daemonId: "33445566778899aa" });
          const healthInitial = decodeProviderDaemonHealth(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
            ),
          );
          const retirePayload = {
            protocolVersion: 1 as const,
            pid: healthInitial.pid,
            startedAt: healthInitial.startedAt,
            runtimeBuildId: "a".repeat(64),
            dataProfile: "debug" as const,
            dataProfileId: dataProfileIdentity("debug", config.baseDir),
            nonce: "3".repeat(64),
          };

          gateNextSnapshot = true;
          const client = yield* sendRawPostOverSocket(
            daemon.port,
            PROVIDER_DAEMON_RETIRE_PATH,
            TEST_TOKEN,
            encodeProviderJsonString(retirePayload),
          );
          yield* Deferred.await(entered);
          client.socket.resetAndDestroy();
          yield* Effect.promise(() => client.closed);
          assert.equal(
            (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_LIVENESS_PATH, TEST_TOKEN)).status,
            200,
          );

          yield* Deferred.succeed(release, undefined);

          assert.equal(
            (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, TEST_TOKEN))
              .status,
            200,
          );
          const normalRpc = decodeProviderDaemonRpcEnvelopeJson(
            (yield* retirementHttp(
              daemon.port,
              "/api/provider-daemon/rpc",
              TEST_TOKEN,
              encodeProviderDaemonRpcRequestJson({
                method: "startSession",
                commandId: "cmd-retire-await-disconnect-normal",
                payload: {
                  provider: ProviderDriverKind.make("codex"),
                  threadId: ThreadId.make("thread-retire-await-disconnect"),
                  runtimeMode: "full-access",
                },
              }),
            )).text,
          );
          assert.equal(normalRpc.ok, true);
          assert.isFalse(yield* Deferred.isDone(daemon.closed));

          const retry = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_RETIRE_PATH,
            TEST_TOKEN,
            encodeProviderJsonString({ ...retirePayload, nonce: "4".repeat(64) }),
          );
          assert.equal(retry.status, 200);
          yield* Deferred.await(daemon.closed).pipe(Effect.timeout("5 seconds"));
          yield* Fiber.join(daemon.fiber);
        }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(layer));
      }),
  );

  it.effect.skipIf(process.platform === "win32")(
    "undoes /drain when the client disconnects before the response is flushed",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let gateNextSnapshot = false;
        const layer = makeControlledInventoryLayer(
          makeStartSessionService(),
          Effect.gen(function* () {
            if (gateNextSnapshot) {
              gateNextSnapshot = false;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return { configuredInstanceCount: 1 };
          }),
        );

        yield* Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(release, undefined).pipe(Effect.asVoid),
          );
          const config = yield* ServerConfig;
          const daemonId = "445566778899aabb";
          const daemon = yield* startRetirementDaemon({
            daemonId,
            drainPollIntervalMs: 15,
            drainIdleSessionGraceMs: 10,
            drainExitGraceMs: 15,
            drainNoClientExitMs: 30,
          });
          const healthInitial = decodeProviderDaemonHealth(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
            ),
          );
          const drainPayload = {
            protocolVersion: 1 as const,
            pid: healthInitial.pid,
            startedAt: healthInitial.startedAt,
            runtimeBuildId: "a".repeat(64),
            daemonId,
            dataProfile: "debug" as const,
            dataProfileId: dataProfileIdentity("debug", config.baseDir),
            nonce: "5".repeat(64),
          };

          gateNextSnapshot = true;
          const client = yield* sendRawPostOverSocket(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            TEST_TOKEN,
            encodeProviderJsonString(drainPayload),
          );
          yield* Deferred.await(entered);
          // Queue RST and release in the same turn so the handler passes its
          // pre-write check, reserves draining, writes the 200, and then sees
          // socket close before finish fires.
          client.socket.resetAndDestroy();
          Deferred.doneUnsafe(release, Effect.void);
          yield* Effect.promise(() => client.closed);

          const livenessAfter = decodeProviderDaemonLiveness(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_LIVENESS_PATH, TEST_TOKEN)).text,
            ),
          );
          assert.equal(livenessAfter.draining, false);
          assert.equal(
            (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, TEST_TOKEN))
              .status,
            200,
          );
          const normalRpc = decodeProviderDaemonRpcEnvelopeJson(
            (yield* retirementHttp(
              daemon.port,
              "/api/provider-daemon/rpc",
              TEST_TOKEN,
              encodeProviderDaemonRpcRequestJson({
                method: "startSession",
                commandId: "cmd-drain-flush-disconnect-normal",
                payload: {
                  provider: ProviderDriverKind.make("codex"),
                  threadId: ThreadId.make("thread-drain-flush-disconnect"),
                  runtimeMode: "full-access",
                },
              }),
            )).text,
          );
          assert.equal(normalRpc.ok, true);
          assert.isFalse(yield* Deferred.isDone(daemon.closed));

          const retry = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            TEST_TOKEN,
            encodeProviderJsonString({ ...drainPayload, nonce: "6".repeat(64) }),
          );
          assert.equal(retry.status, 200);
          const retryDecoded = decodeProviderDaemonDrainResponseJson(retry.text);
          assert.equal(retryDecoded.alreadyDraining, undefined);

          yield* Deferred.await(daemon.closed).pipe(Effect.timeout("5 seconds"));
          yield* Fiber.join(daemon.fiber);
        }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(layer));
      }),
  );

  it.effect.skipIf(process.platform === "win32")(
    "undoes /retire when the client disconnects before the response is flushed",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let gateNextSnapshot = false;
        const layer = makeControlledInventoryLayer(
          makeStartSessionService(),
          Effect.gen(function* () {
            if (gateNextSnapshot) {
              gateNextSnapshot = false;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return { configuredInstanceCount: 1 };
          }),
        );

        yield* Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(release, undefined).pipe(Effect.asVoid),
          );
          const config = yield* ServerConfig;
          const daemon = yield* startRetirementDaemon({ daemonId: "5566778899aabbcc" });
          const healthInitial = decodeProviderDaemonHealth(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
            ),
          );
          const retirePayload = {
            protocolVersion: 1 as const,
            pid: healthInitial.pid,
            startedAt: healthInitial.startedAt,
            runtimeBuildId: "a".repeat(64),
            dataProfile: "debug" as const,
            dataProfileId: dataProfileIdentity("debug", config.baseDir),
            nonce: "7".repeat(64),
          };

          gateNextSnapshot = true;
          const client = yield* sendRawPostOverSocket(
            daemon.port,
            PROVIDER_DAEMON_RETIRE_PATH,
            TEST_TOKEN,
            encodeProviderJsonString(retirePayload),
          );
          yield* Deferred.await(entered);
          client.socket.resetAndDestroy();
          Deferred.doneUnsafe(release, Effect.void);
          yield* Effect.promise(() => client.closed);

          assert.equal(
            (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_STARTUP_READINESS_PATH, TEST_TOKEN))
              .status,
            200,
          );
          const normalRpc = decodeProviderDaemonRpcEnvelopeJson(
            (yield* retirementHttp(
              daemon.port,
              "/api/provider-daemon/rpc",
              TEST_TOKEN,
              encodeProviderDaemonRpcRequestJson({
                method: "startSession",
                commandId: "cmd-retire-flush-disconnect-normal",
                payload: {
                  provider: ProviderDriverKind.make("codex"),
                  threadId: ThreadId.make("thread-retire-flush-disconnect"),
                  runtimeMode: "full-access",
                },
              }),
            )).text,
          );
          assert.equal(normalRpc.ok, true);
          assert.isFalse(yield* Deferred.isDone(daemon.closed));

          const retry = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_RETIRE_PATH,
            TEST_TOKEN,
            encodeProviderJsonString({ ...retirePayload, nonce: "8".repeat(64) }),
          );
          assert.equal(retry.status, 200);
          yield* Deferred.await(daemon.closed).pipe(Effect.timeout("5 seconds"));
          yield* Fiber.join(daemon.fiber);
        }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(layer));
      }),
  );

  it.effect.skipIf(process.platform === "win32")(
    "starts draining when the first /drain disconnects before flush and a concurrent alreadyDraining request is acknowledged",
    () =>
      Effect.gen(function* () {
        const enteredFirst = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const enteredSecond = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();
        let gatedCall = 0;
        const layer = makeControlledInventoryLayer(
          makeStartSessionService(),
          Effect.gen(function* () {
            if (gatedCall === 1) {
              gatedCall = 2;
              yield* Deferred.succeed(enteredFirst, undefined);
              yield* Deferred.await(releaseFirst);
            } else if (gatedCall === 2) {
              gatedCall = 0;
              yield* Deferred.succeed(enteredSecond, undefined);
              yield* Deferred.await(releaseSecond);
            }
            return { configuredInstanceCount: 1 };
          }),
        );

        yield* Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.all([
              Deferred.succeed(releaseFirst, undefined),
              Deferred.succeed(releaseSecond, undefined),
            ]).pipe(Effect.asVoid),
          );
          const config = yield* ServerConfig;
          const daemonId = "66778899aabbccdd";
          const daemon = yield* startRetirementDaemon({
            daemonId,
            drainPollIntervalMs: 15,
            drainIdleSessionGraceMs: 10,
            drainExitGraceMs: 15,
            drainNoClientExitMs: 30,
          });
          const healthInitial = decodeProviderDaemonHealth(
            decodeProviderJsonString(
              (yield* retirementHttp(daemon.port, PROVIDER_DAEMON_HEALTH_PATH, TEST_TOKEN)).text,
            ),
          );
          const drainPayload = {
            protocolVersion: 1 as const,
            pid: healthInitial.pid,
            startedAt: healthInitial.startedAt,
            runtimeBuildId: "a".repeat(64),
            daemonId,
            dataProfile: "debug" as const,
            dataProfileId: dataProfileIdentity("debug", config.baseDir),
            nonce: "9".repeat(64),
          };

          gatedCall = 1;
          const firstClient = yield* sendRawPostOverSocket(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            TEST_TOKEN,
            encodeProviderJsonString(drainPayload),
          );
          yield* Deferred.await(enteredFirst);

          const secondFiber = yield* retirementHttp(
            daemon.port,
            PROVIDER_DAEMON_DRAIN_PATH,
            TEST_TOKEN,
            encodeProviderJsonString({ ...drainPayload, nonce: "a".repeat(64) }),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(enteredSecond);

          // Queue RST on the first socket and release both continuations in the
          // same turn so request 1 reserves and starts writing before request 2
          // runs and observes alreadyDraining, while only request 2 finishes.
          firstClient.socket.resetAndDestroy();
          Deferred.doneUnsafe(releaseFirst, Effect.void);
          Deferred.doneUnsafe(releaseSecond, Effect.void);
          yield* Effect.promise(() => firstClient.closed);

          const secondReply = yield* Fiber.join(secondFiber);
          assert.equal(secondReply.status, 200);
          const secondDecoded = decodeProviderDaemonDrainResponseJson(secondReply.text);
          assert.equal(secondDecoded.alreadyDraining, true);

          // Drain monitor must actually start and exit the daemon cleanly.
          yield* Deferred.await(daemon.closed).pipe(Effect.timeout("5 seconds"));
          yield* Fiber.join(daemon.fiber);
        }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(layer));
      }),
  );
});
