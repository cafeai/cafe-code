import { MessageId, ProviderInstanceId, ProviderRuntimeEvent, ThreadId } from "@cafecode/contracts";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// The native CLI owns the HTTP client. Hold its exact response and join the listener's close.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, type TestContext, vi } from "vitest";
import { ServerConfig } from "../src/config.ts";
import { makeCafeMcpServer } from "../src/mcp/CafeMcpServer.ts";
import { dependencies, shell } from "../src/mcp/http.test.fixture.ts";
import {
  installManagementSessionRuntime,
  makeManagementSessionRuntime,
} from "../src/mcp/sessionRuntime.ts";
import { makeMuseAdapter } from "../src/provider/Layers/MuseAdapter.ts";
import { musePrivateHomeEnvironment } from "../src/provider/muse/profile.ts";

const binary = process.env.CAFE_MUSE_STEER_BINARY;
const managementBinary = process.env.CAFE_MUSE_MANAGEMENT_BINARY;
const model = "muse-ember-1.1";
const initial = "SYNTHETIC_INITIAL";
const steer = "SYNTHETIC_STEER";
const workspaceRule = "SYNTHETIC_TRUSTED_WORKSPACE_RULE";
const toolName = "synthetic_noop";
const encode = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const check = Schema.decodeUnknownSync(ProviderRuntimeEvent);
const readBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      input: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          role: Schema.optionalKey(Schema.String),
          content: Schema.optionalKey(Schema.Unknown),
          call_id: Schema.optionalKey(Schema.String),
          output: Schema.optionalKey(Schema.Unknown),
        }),
      ),
      tools: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.optionalKey(Schema.String),
            tools: Schema.optionalKey(
              Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
            ),
          }),
        ),
      ),
    }),
  ),
);
const isText = Schema.is(
  Schema.Array(Schema.Struct({ type: Schema.Literal("input_text"), text: Schema.String })),
);

function sendResponse(res: ServerResponse, index: number, callTool: boolean, name = toolName) {
  const text = "Step " + index;
  const item = callTool
    ? {
        type: "function_call",
        id: "fc_" + index,
        call_id: "call_" + index,
        status: "completed",
        name,
        arguments: "{}",
      }
    : {
        type: "message",
        id: "msg_" + index,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      };
  const response = {
    id: "resp_" + index,
    object: "response",
    created_at: 1_800_000_000,
    model,
    status: "in_progress",
    output: [],
  };
  let sequence = 0;
  res.writeHead(200, { "content-type": "text/event-stream" });
  function send(type: string, payload: Record<string, unknown>) {
    res.write(
      `event: ${type}\ndata: ${encode({ type, sequence_number: sequence++, ...payload })}\n\n`,
    );
  }
  send("response.created", { response });
  send("response.output_item.added", {
    output_index: 0,
    item: { ...item, content: [], status: "in_progress" },
  });
  if (!callTool)
    send("response.output_text.delta", {
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: text,
    });
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", {
    response: {
      ...response,
      output: [item],
      status: "completed",
      usage: { input_tokens: 23, output_tokens: 3, total_tokens: 26 },
    },
  });
  res.end();
}

const instanceId = ProviderInstanceId.make("muse-steer");
const threadId = ThreadId.make("steer-chat");

// Use the production catalog, grant and stateless SDK protocol. Only the
// launch chat is synthetic. No real backend, model or login is contacted.
function managementProbe() {
  const runtime = makeManagementSessionRuntime();
  const sessions = new Set<string>();
  const namespaces = new Set<string>();
  const results: boolean[] = [];
  let pendingCall: string | undefined;
  async function handle(req: IncomingMessage, res: ServerResponse, signal: AbortSignal) {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) throw new Error("Missing grant");
    const { sessionId, managementLaunchContext } = await runtime.authorize(auth.slice(7));
    signal.throwIfAborted();
    if (
      managementLaunchContext?.threadId !== threadId ||
      managementLaunchContext.providerInstanceId !== instanceId
    )
      throw new Error("Wrong launch chat");
    sessions.add(sessionId);
    const server = makeCafeMcpServer(
      {
        ...dependencies,
        projectionSnapshotQuery: {
          ...dependencies.projectionSnapshotQuery,
          getThreadShellById: (id) => {
            const base = shell(id);
            return Effect.succeed(
              id === threadId
                ? Option.some({
                    ...base,
                    modelSelection: { instanceId, model },
                    session: base.session && {
                      ...base.session,
                      providerName: "muse",
                      providerInstanceId: instanceId,
                    },
                  })
                : Option.none(),
            );
          },
        },
      },
      { managementLaunchContext, requestSignal: signal },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        signal.throwIfAborted();
        if (typeof chunk !== "string" || body.length + chunk.length > 1024 * 1024)
          throw new Error("Invalid fixture request.");
        body += chunk;
      }
      signal.throwIfAborted();
      const headers = new Headers();
      for (const key of ["content-type", "accept", "mcp-protocol-version"]) {
        const value = req.headers[key];
        if (typeof value === "string") headers.set(key, value);
      }
      const response = await transport.handleRequest(
        new Request("http://127.0.0.1/mcp", { method: "POST", headers, body, signal }),
      );
      const result = await response.text();
      if (!res.destroyed && !signal.aborted)
        res.writeHead(response.status, { "content-type": "application/json" }).end(result);
    } finally {
      await server.close();
    }
  }
  return {
    runtime,
    sessions,
    namespaces,
    results,
    handle,
    answer(
      res: ServerResponse,
      index: number,
      request: Option.Option.Value<ReturnType<typeof readBody>>,
    ) {
      const name = request.tools?.find(
        (namespace) =>
          namespace.name?.startsWith("mcp__cafe_code_") &&
          namespace.tools?.some((tool) => tool.name === "get_cafe_context"),
      )?.name;
      if (!name) return false;
      namespaces.add(name);
      if (!pendingCall) {
        pendingCall = "call_" + index;
        sendResponse(res, index, true, name + ".get_cafe_context");
      } else {
        const call = request.input.find(
          (m) => m.type === "function_call_output" && m.call_id === pendingCall,
        );
        const output = encode(call?.output ?? null);
        results.push(
          output.includes("authenticated-launch") &&
            output.includes(threadId) &&
            output.includes(instanceId),
        );
        pendingCall = undefined;
        sendResponse(res, index, false);
      }
      return true;
    },
  };
}

function makeEndpoint(test: TestContext, management?: ReturnType<typeof managementProbe>) {
  const first = Deferred.makeUnsafe<ServerResponse>();
  const pending = new Set<Promise<void>>();
  const primary: Array<{ initial: number; steer: number; last: boolean; toolResult: boolean }> = [];
  let retired = false,
    catalog = false,
    invalid = false,
    count = 0;
  const server = createServer((req, res) => {
    req.on("error", () => undefined);
    res.on("error", () => undefined);
    function reject() {
      invalid = true;
      res.writeHead(400).end();
    }
    if (retired) return res.destroy();
    if (management && req.url === "/mcp" && req.method === "POST") {
      const call = management.handle(req, res, test.signal).catch(() => {
        invalid = true;
        res.destroy();
      });
      pending.add(call);
      void call.then(() => pending.delete(call));
      return;
    }
    if (req.headers.authorization || req.headers.cookie || req.headers["x-api-key"])
      return reject();
    const route = req.url?.split("?")[0];
    if (req.method === "GET" && route === "/muse-code/models") {
      catalog = true;
      res.writeHead(200, { "content-type": "application/json" }).end(
        encode({
          models: [
            {
              visibility: "list",
              visible: true,
              model_id: model,
              slug: model,
              model,
              id: model,
              object: "model",
              created: 1_800_000_000,
              owned_by: "local",
              display_name: "Synthetic",
              name: "Synthetic",
              default: true,
            },
          ],
        }),
      );
      return;
    }
    if (req.method !== "POST" || route !== "/v1/responses" || ++count > 16) return reject();
    const index = count;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (part: string) => {
      if (retired || req.destroyed) return;
      if (body.length + part.length > 2 * 1024 * 1024) {
        invalid = true;
        req.destroy();
        return;
      }
      body += part;
    });
    req.on("end", () => {
      if (retired || res.destroyed) return;
      const request = Option.getOrUndefined(readBody(body));
      if (
        !request ||
        body.includes("cafe-mgmt-session:") ||
        request.tools?.some((t) => t.name === toolName)
      )
        return reject();
      // Reminder children receive copies of the transcript in their own
      // prompt. Only root requests start with the developer instructions.
      if (request.input[0]?.role === "developer") {
        // Require native project rule loading even with no Cafe MCP runtime.
        if (!body.includes(workspaceRule)) return reject();
        if (management) {
          if (!management.answer(res, index, request)) reject();
          return;
        }
        const users = request.input.flatMap((m) => {
          if (m.role !== "user" || m.type !== "message") return [];
          if (typeof m.content === "string") return [m.content];
          return isText(m.content) ? m.content.map((part) => part.text) : [];
        });
        primary.push({
          initial: users.filter((text) => text === initial).length,
          steer: users.filter((text) => text === steer).length,
          last: users.at(-1) === steer,
          toolResult: request.input.some(
            (m) => m.type === "function_call_output" && m.call_id === "call_1",
          ),
        });
      }
      if (index === 1) Deferred.doneUnsafe(first, Effect.succeed(res));
      else sendResponse(res, index, false);
    });
  });
  server.on("connection", (socket) => socket.on("error", () => undefined));
  server.on("connect", (_req, socket) => socket.destroy());

  let listening: Promise<void> | undefined;
  let joined: Promise<void> | undefined;
  function retire() {
    retired = true;
    server.closeAllConnections();
  }
  function close() {
    retire();
    return (joined ??= (async () => {
      test.signal.removeEventListener("abort", retire);
      await listening?.catch(() => undefined);
      await Promise.allSettled(pending);
      if (server.listening)
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
    })());
  }
  test.signal.addEventListener("abort", retire, { once: true });
  test.onTestFinished(close);

  const start = Effect.promise(async () => {
    test.signal.throwIfAborted();
    listening = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    await listening;
    test.signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string" || address.address !== "127.0.0.1")
      throw new Error("No private Muse endpoint.");
    return `http://127.0.0.1:${address.port}`;
  });
  return {
    start,
    first,
    primary,
    close,
    modelRequests: () => count,
    ready: () => catalog && !invalid && !retired,
  };
}

const isNativeTurn = Schema.is(
  Schema.Struct({
    sessionId: Schema.String,
    turnId: Schema.String,
    commandId: Schema.optionalKey(Schema.String),
    terminal: Schema.optionalKey(Schema.String),
  }),
);
const isSession = Schema.is(
  Schema.Struct({
    session: Schema.Struct({
      sessionId: Schema.NonEmptyString,
      providerId: Schema.Literal("meta"),
      modelId: Schema.Literal(model),
    }),
  }),
);
const isInsertion = Schema.is(
  Schema.Struct({
    sessionId: Schema.String,
    item: Schema.Struct({
      kind: Schema.Literal("userMessage"),
      steered: Schema.Literal(true),
      turnId: Schema.String,
      commandId: Schema.String,
      text: Schema.Literal(steer),
    }),
  }),
);
interface Probe {
  readonly url: string;
  readonly signal: AbortSignal;
  readonly ready: () => boolean;
  readonly started: string[];
  readonly completed: Array<{ turnId: string; terminal: string | undefined }>;
  readonly unqueued: Array<{ turnId: string; commandId: string | undefined }>;
  readonly attempts: string[];
  readonly controls: Array<{ method: string; turnId: string }>;
  readonly inserted: Array<{ turnId: string; commandId: string }>;
  readonly startCommands: string[];
  readonly steerCommands: string[];
  closed: boolean;
}
let active: Probe | undefined;
function current() {
  if (!active || active.closed) throw new Error("No live Muse fixture.");
  active.signal.throwIfAborted();
  return active;
}

// Keep the production transport. The real launcher gets an isolated profile
// and an unauthenticated loopback endpoint for both catalog and model calls.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (file: string, args: string[], options: import("node:child_process").SpawnOptions) => {
      const probe = current();
      assert.deepEqual(args, [
        "serve",
        "--provider",
        "meta",
        "--contributor-mode",
        "off",
        "--trust-workspace",
        "--disable-sandbox",
      ]);
      assert.equal(options.env?.MUSE_NO_AUTO_UPDATE, "1");
      assert.isUndefined(options.env?.META_API_KEY);
      const child = real.spawn(
        file,
        [
          ...args,
          "--model",
          model,
          "-c",
          "endpoint_transport.base_url=" + encode(probe.url),
          "-c",
          'endpoint_transport.auth="none"',
        ],
        options,
      );
      child.once("close", () => {
        probe.closed = true;
      });
      return child;
    },
  };
});

// Only subscription and catalog metadata are synthetic. Observe native MSP
// transitions independently of the adapter's Cafe turn grouping.
vi.mock("../src/provider/muse/transport.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/provider/muse/transport.ts")>();
  return {
    ...real,
    openMuseHost: (opts: import("../src/provider/muse/transport.ts").MuseHostOptions) => {
      const probe = current();
      let sessionId: string | undefined;
      return real
        .openMuseHost({
          ...opts,
          onNotification(method, params) {
            opts.onNotification?.(method, params);
            if (isNativeTurn(params) && params.sessionId === sessionId) {
              if (method === "turn/started") probe.started.push(params.turnId);
              if (method === "turn/modelAttemptStarted") probe.attempts.push(params.turnId);
              if (method === "turn/unqueued")
                probe.unqueued.push({ turnId: params.turnId, commandId: params.commandId });
              if (method === "turn/completed")
                probe.completed.push({ turnId: params.turnId, terminal: params.terminal });
            }
            if (
              method === "item/completed" &&
              isInsertion(params) &&
              params.sessionId === sessionId
            ) {
              probe.inserted.push({ turnId: params.item.turnId, commandId: params.item.commandId });
            }
          },
        })
        .pipe(
          Effect.map((host) => {
            const request: typeof host.request = (method, params) => {
              switch (method) {
                case "account/read":
                  return Effect.succeed({ state: "accountLogin", credentialRequired: true });
                case "usage/refresh":
                  return Effect.succeed({ subscriptionActive: true });
                case "model/list": {
                  const source = { providerId: "meta", profileId: null };
                  return Effect.succeed({
                    ...source,
                    source: "providerCatalog",
                    models: [
                      { ...source, modelId: model, displayLabel: "Synthetic", isDefault: true },
                    ],
                  });
                }
                case "session/start":
                case "session/resume":
                  return host
                    .request(method, {
                      ...params,
                      config: {
                        ...(params.config && typeof params.config === "object"
                          ? params.config
                          : {}),
                        modelEndpointTransportOverride: { baseUrl: probe.url, auth: "none" },
                      },
                    })
                    .pipe(
                      Effect.tap((result) => {
                        if (!isSession(result)) return Effect.die("Missing native Muse session.");
                        sessionId = result.session.sessionId;
                        return Effect.void;
                      }),
                    );
                case "session/read":
                  return host.request(method, params);
                case "turn/unqueue":
                case "turn/interrupt":
                  if (
                    !probe.ready() ||
                    !sessionId ||
                    params.sessionId !== sessionId ||
                    typeof params.turnId !== "string"
                  )
                    return Effect.die("Unverified Muse control target.");
                  probe.controls.push({ method, turnId: params.turnId });
                  return host.request(method, params);
                case "turn/start":
                case "turn/steer":
                  if (
                    !probe.ready() ||
                    !sessionId ||
                    params.sessionId !== sessionId ||
                    (method === "turn/steer" && params.expectedTurnId !== probe.startCommands[0]) ||
                    typeof params.commandId !== "string"
                  )
                    return Effect.die("Unverified Muse loopback session.");
                  (method === "turn/start" ? probe.startCommands : probe.steerCommands).push(
                    params.commandId,
                  );
                  return host.request(method, params);
                default:
                  return Effect.die("Unexpected Muse command.");
              }
            };
            return {
              ...host,
              request,
              get closed() {
                return host.closed;
              },
            };
          }),
        );
    },
  };
});

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cafecode-muse-steer-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const openFixture = Effect.fnUntraced(function* (
  test: TestContext,
  endpoint: ReturnType<typeof makeEndpoint>,
  binaryPath: string,
) {
  const origin = yield* endpoint.start;
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "muse-steer-profile-" });
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "muse-steer-work-" });
  yield* fs.writeFileString(cwd + "/AGENTS.md", workspaceRule, { flag: "wx" });
  const probe: Probe = {
    url: origin + "/v1",
    signal: test.signal,
    ready: endpoint.ready,
    started: [],
    completed: [],
    unqueued: [],
    attempts: [],
    controls: [],
    inserted: [],
    startCommands: [],
    steerCommands: [],
    closed: false,
  };
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await endpoint.close();
      if (active === probe) active = undefined;
    }),
  );
  test.signal.throwIfAborted();
  active = probe;
  const config = yield* ServerConfig;
  const adapter = yield* makeMuseAdapter({
    enabled: true,
    instanceId,
    binaryPath,
    nativeHome: home,
    env: {
      ...musePrivateHomeEnvironment(home),
      PATH: process.env.PATH,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      SystemRoot: process.env.SystemRoot,
      HTTP_PROXY: origin,
      HTTPS_PROXY: origin,
      ALL_PROXY: origin,
      NO_PROXY: "127.0.0.1",
    },
  }).pipe(
    Effect.provideService(ServerConfig, { ...config, cafeMcpPort: Number(new URL(origin).port) }),
  );
  const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
  yield* Stream.runForEach(adapter.streamEvents, (e) => Queue.offer(events, e)).pipe(
    Effect.forkScoped({ startImmediately: true }),
  );
  const start = {
    threadId,
    cwd,
    runtimeMode: "full-access" as const,
    modelSelection: { instanceId, model },
  };
  return { probe, adapter, start, events };
});

describe.skipIf(!managementBinary)("Native Muse Code management against loopback", () => {
  it.live("calls get_cafe_context through a fresh private bridge on start and resume", (test) => {
    const management = managementProbe();
    const endpoint = makeEndpoint(test, management);
    return Effect.gen(function* () {
      const release = installManagementSessionRuntime(management.runtime);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          release();
          management.runtime.close();
        }),
      );
      const { probe, adapter, start, events } = yield* openFixture(
        test,
        endpoint,
        managementBinary!,
      );
      const turn = Effect.fnUntraced(function* () {
        yield* adapter.sendTurn({ threadId, input: initial });
        while (true) {
          const event = check(yield* Queue.take(events).pipe(Effect.timeout("12 seconds")));
          if (event.type === "turn.completed") {
            assert.equal(event.payload.state, "completed");
            break;
          }
        }
        yield* adapter.stopSession(threadId);
        assert.isTrue(probe.closed);
      });
      const fs = yield* FileSystem.FileSystem;
      const extra = yield* fs.makeTempDirectoryScoped({ prefix: "muse-extra-work-" });
      const multiRoot = { ...start, additionalDirectories: [extra] };
      const first = yield* adapter.startSession(multiRoot);
      yield* turn();
      assert.deepEqual(management.results, [true]);
      test.signal.throwIfAborted();
      probe.closed = false;
      const resumed = yield* adapter.startSession({
        ...multiRoot,
        resumeCursor: first.resumeCursor,
      });
      assert.deepEqual(resumed.resumeCursor, first.resumeCursor);
      yield* turn();
      assert.deepEqual(management.results, [true, true]);
      assert.equal(management.namespaces.size, 2);
      assert.equal(management.sessions.size, 2);
      assert.isTrue(endpoint.ready());
    }).pipe(Effect.provide(layer));
  });
});

describe.skipIf(!binary)("Native Muse Code steering against loopback", () => {
  const cases = {
    tool: "inserts once in the active native turn after an unknown tool",
    rollover: "keeps Muse's next native turn inside the original Cafe turn",
    stop: "reclaims the pending steer before Stop so it cannot launch a successor",
  };
  for (const [scenario, title] of Object.entries(cases)) {
    const rollover = scenario === "rollover";
    const stop = scenario === "stop";
    it.live(title, (test) => {
      const endpoint = makeEndpoint(test);
      return Effect.gen(function* () {
        const { probe, adapter, start, events } = yield* openFixture(test, endpoint, binary!);
        yield* adapter.startSession(start);
        const sent = yield* adapter.sendTurn({ threadId, input: initial });
        const first = yield* Deferred.await(endpoint.first).pipe(Effect.timeout("10 seconds"));
        const messageId = MessageId.make("steer-message"),
          intentSequence = 7;
        const result = yield* adapter.steerTurn({
          threadId,
          expectedTurnId: sent.turnId,
          messageId,
          intentSequence,
          input: steer,
        });
        test.signal.throwIfAborted();
        // An interrupt alone lets Muse start the pending steer as a fresh
        // turn. Keep the first model call open through native cancellation.
        if (stop) yield* adapter.interruptTurn(threadId, sent.turnId);
        else sendResponse(first, 1, !rollover);
        const observed: ProviderRuntimeEvent[] = [];
        while (true) {
          const event = check(yield* Queue.take(events).pipe(Effect.timeout("10 seconds")));
          observed.push(event);
          if (event.type === "turn.completed") yield* adapter.stopSession(threadId);
          if (event.type === "session.exited") break;
        }
        assert.isTrue(probe.closed);
        assert.isTrue(endpoint.ready());
        assert.deepEqual(probe.startCommands, [sent.turnId]);
        assert.lengthOf(probe.steerCommands, 1);
        const steerId = probe.steerCommands[0]!;
        const native = rollover ? [sent.turnId, steerId] : [sent.turnId];
        const terminal = stop ? "cancelled" : "completed";
        assert.deepEqual(probe.started, native);
        assert.deepEqual(
          probe.completed,
          native.map((turnId) => ({ turnId, terminal })),
        );
        const initialRequest = { initial: 1, steer: 0, last: false, toolResult: false };
        if (stop) {
          assert.deepEqual(probe.controls, [
            { method: "turn/unqueue", turnId: steerId },
            { method: "turn/interrupt", turnId: sent.turnId },
          ]);
          assert.deepEqual(probe.unqueued, [{ turnId: steerId, commandId: steerId }]);
          assert.deepEqual(probe.inserted, []);
          assert.deepEqual(probe.attempts, [sent.turnId]);
          assert.equal(endpoint.modelRequests(), 1);
          assert.deepEqual(endpoint.primary, [initialRequest]);
        } else {
          assert.deepEqual(probe.controls, []);
          assert.deepEqual(probe.inserted, [
            { turnId: rollover ? steerId : sent.turnId, commandId: steerId },
          ]);
          assert.deepEqual(endpoint.primary, [
            initialRequest,
            { initial: 1, steer: 1, last: true, toolResult: !rollover },
          ]);
        }
        assert.equal(result.turnId, sent.turnId);
        for (const event of observed) {
          if (
            event.turnId ||
            event.type.startsWith("turn.") ||
            event.type.startsWith("item.") ||
            event.type === "content.delta"
          )
            assert.equal(event.turnId, sent.turnId);
        }
        assert.deepEqual(
          observed.filter((e) => e.type === "turn.steer.muse-receipt").map((e) => e.payload),
          [
            {
              messageId,
              intentSequence,
              outcome: stop ? "cancelled" : "submitted",
              nextTurn: rollover,
            },
          ],
        );
        assert.lengthOf(
          observed.filter((e) => e.type === "turn.started"),
          1,
        );
        assert.deepEqual(
          observed.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
          [terminal],
        );
        const replies = stop ? [] : rollover ? ["Step 1", "Step 2"] : ["Step 2"];
        assert.equal(
          observed
            .flatMap((e) =>
              e.type === "content.delta" && e.payload.streamKind === "assistant_text"
                ? [e.payload.delta]
                : [],
            )
            .join(""),
          replies.join(""),
        );
        assert.deepEqual(
          observed.flatMap((e) =>
            e.type === "item.completed" && e.payload.itemType === "assistant_message"
              ? [e.payload.detail]
              : [],
          ),
          replies,
        );
      }).pipe(Effect.provide(layer));
    });
  }
});
