import { ORCHESTRATION_WS_METHODS, WS_METHODS, WsRpcGroup } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { RpcMessage, RpcSerialization, RpcServer } from "effect/unstable/rpc";

type RpcServerInstance = RpcServer.RpcServer<any>;

// makeNoSerialization publishes in-memory Exit/Cause values. Encode them with
// Effect's wire codec before JSON serialization, just as the real RPC server
// does; Cause.toJSON() is a diagnostic representation, not the RPC format.
// This generic peer serves many different RPCs. Preserve in-memory fixture
// values (including tagged errors and Options) through the Exit conversion.
// Unknown now requires plain JSON before the socket serializer has called
// toJSON. Use a pass-through here only. The real client still decodes every
// response against the requested RPC's schema.
const encodeExit = Schema.encodeSync(
  Schema.toCodecJson(Schema.Exit(Schema.Any, Schema.Any, Schema.Defect())),
);

type BrowserWsClient = {
  send: (data: string) => void;
};

export type NormalizedWsRpcRequestBody = {
  _tag: string;
  [key: string]: unknown;
};

/**
 * Explicit typed-failure wrapper for browser RPC tests. Rejected promises are
 * defects from Effect's point of view and can terminate the test WebSocket;
 * production handlers instead fail with the error schema declared by the RPC.
 * This wrapper lets a fixture exercise that real rejection path without
 * weakening the harness or conflating transport loss with an application
 * error.
 */
export class BrowserWsRpcFailure {
  readonly _tag = "BrowserWsRpcFailure";

  constructor(readonly error: unknown) {}
}

export function failBrowserWsRpc(error: unknown): BrowserWsRpcFailure {
  return new BrowserWsRpcFailure(error);
}

type UnaryResolverResult = unknown | Promise<unknown> | BrowserWsRpcFailure;

interface BrowserWsRpcHarnessOptions {
  readonly resolveUnary?: (request: NormalizedWsRpcRequestBody) => UnaryResolverResult;
  readonly getInitialStreamValues?: (
    request: NormalizedWsRpcRequestBody,
  ) => ReadonlyArray<unknown> | undefined;
}

const STREAM_METHODS = new Set<string>([
  ORCHESTRATION_WS_METHODS.subscribeShell,
  ORCHESTRATION_WS_METHODS.subscribeThread,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeServerLifecycle,
  WS_METHODS.serverOpenBehaviorTerminal,
  WS_METHODS.serverSubscribeBehaviorPlugins,
  WS_METHODS.serverSubscribeBehaviorView,
  WS_METHODS.serverSubscribeProviderCommands,
  WS_METHODS.serverSubscribeProviderQuota,
  WS_METHODS.serverSubscribeGeminiQuotaRefresh,
]);

const ALL_RPC_METHODS = Array.from(WsRpcGroup.requests.keys());

function normalizeRequest(tag: string, payload: unknown): NormalizedWsRpcRequestBody {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return {
      _tag: tag,
      ...(payload as Record<string, unknown>),
    };
  }
  return { _tag: tag, payload };
}

// Synthetic handlers intentionally retain arbitrary declared RPC error values;
// the actual Exit codec below, not this fixture, owns their wire representation.
// @effect-diagnostics-next-line anyUnknownInErrorContext:off
function asEffect(result: UnaryResolverResult): Effect.Effect<unknown, unknown> {
  if (result instanceof BrowserWsRpcFailure) {
    return Effect.fail(result.error);
  }
  if (result instanceof Promise) {
    return Effect.promise(() => result);
  }
  return Effect.succeed(result);
}

export class BrowserWsRpcHarness {
  readonly requests: Array<NormalizedWsRpcRequestBody> = [];

  private readonly parser = RpcSerialization.json.makeUnsafe();
  private client: BrowserWsClient | null = null;
  private scope: Scope.Closeable | null = null;
  private serverReady: Promise<RpcServerInstance> | null = null;
  private resolveUnary: NonNullable<BrowserWsRpcHarnessOptions["resolveUnary"]> = () => ({});
  private getInitialStreamValues: NonNullable<
    BrowserWsRpcHarnessOptions["getInitialStreamValues"]
  > = () => [];
  private streamPubSubs = new Map<string, PubSub.PubSub<unknown>>();
  private readonly liveStreams = new Set<NormalizedWsRpcRequestBody>();

  /** Snapshot the handlers that can receive emitStreamValue right now. The
   * request object is the same one recorded in requests, so ownership changes
   * can be observed even when two subscriptions use identical inputs. */
  activeStreamRequests(method: string): readonly NormalizedWsRpcRequestBody[] {
    return Array.from(this.liveStreams).filter((request) => request._tag === method);
  }

  async reset(options?: BrowserWsRpcHarnessOptions): Promise<void> {
    await this.disconnect();
    this.requests.length = 0;
    this.resolveUnary = options?.resolveUnary ?? (() => ({}));
    this.getInitialStreamValues = options?.getInitialStreamValues ?? (() => []);
    this.initializeStreamPubSubs();
  }

  connect(client: BrowserWsClient): void {
    if (this.scope) {
      this.client = null;
      void Effect.runPromise(Scope.close(this.scope, Exit.void)).catch(() => undefined);
    }
    if (this.streamPubSubs.size === 0) {
      this.initializeStreamPubSubs();
    }
    this.client = client;
    this.scope = Effect.runSync(Scope.make());
    this.serverReady = Effect.runPromise(
      Scope.provide(this.scope)(
        RpcServer.makeNoSerialization(WsRpcGroup, this.makeServerOptions()),
      ).pipe(Effect.provide(this.makeLayer())),
    ) as Promise<RpcServerInstance>;
  }

  async disconnect(): Promise<void> {
    // Closing a running Effect RPC stream emits its terminal cause. The browser
    // clients are already disconnecting at this point, so detach them first;
    // otherwise a stale scope can deliver its terminal frame to a replacement
    // client and trigger a non-transport retry loop.
    this.client = null;
    this.serverReady = null;
    if (this.scope) {
      await Effect.runPromise(Scope.close(this.scope, Exit.void)).catch(() => undefined);
      this.scope = null;
    }
    for (const pubsub of this.streamPubSubs.values()) {
      Effect.runSync(PubSub.shutdown(pubsub));
    }
    this.streamPubSubs.clear();
  }

  private initializeStreamPubSubs(): void {
    this.streamPubSubs = new Map(
      Array.from(STREAM_METHODS, (method) => [method, Effect.runSync(PubSub.unbounded<unknown>())]),
    );
  }

  async onMessage(rawData: string): Promise<void> {
    const server = await this.serverReady;
    if (!server) {
      return;
    }
    const messages = this.parser.decode(rawData);
    for (const message of messages) {
      if (message && typeof message === "object" && "_tag" in message && message._tag === "Ping") {
        const encoded = this.parser.encode(RpcMessage.constPong);
        if (typeof encoded === "string") {
          this.client?.send(encoded);
        }
        continue;
      }
      await Effect.runPromise(server.write(0, message as never));
    }
  }

  emitStreamValue(method: string, value: unknown): void {
    const pubsub = this.streamPubSubs.get(method);
    if (!pubsub) {
      throw new Error(`No stream registered for ${method}`);
    }
    Effect.runSync(PubSub.publish(pubsub, value));
  }

  private makeLayer() {
    const handlers: Record<string, (payload: unknown) => unknown> = {};
    for (const method of ALL_RPC_METHODS) {
      // Synthetic unary handlers retain arbitrary declared RPC failures through
      // the real wire codec; wrapping that channel would change the fixture.
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off
      handlers[method] = STREAM_METHODS.has(method)
        ? (payload) => this.handleStream(method, payload)
        : (payload) => this.handleUnary(method, payload);
    }
    return WsRpcGroup.toLayer(handlers as never);
  }

  private makeServerOptions() {
    return {
      // This real-codec fixture must accept arbitrary synthetic RPC errors
      // unchanged; narrowing or wrapping them would stop qualifying that wire.
      onFromServer: (response: RpcMessage.FromServer<any>) =>
        Effect.sync(() => {
          if (!this.client) {
            return;
          }
          const encoded = this.parser.encode(
            response._tag === "Exit" ? { ...response, exit: encodeExit(response.exit) } : response,
          );
          if (typeof encoded === "string") {
            this.client.send(encoded);
          }
        }),
    };
  }

  // Preserve the same arbitrary fixture error channel through the real server
  // handler instead of replacing received errors with a different tagged value.
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off
  private handleUnary(method: string, payload: unknown) {
    const request = normalizeRequest(method, payload);
    this.requests.push(request);
    return asEffect(this.resolveUnary(request));
  }

  private handleStream(method: string, payload: unknown) {
    const request = normalizeRequest(method, payload);
    this.requests.push(request);
    const pubsub = this.streamPubSubs.get(method);
    if (!pubsub) {
      throw new Error(`No stream registered for ${method}`);
    }
    // As in Stream.fromPubSub, the stream scope owns the PubSub subscription.
    // Observe only that exact lifetime, after registration and before release.
    // Recording a request alone cannot establish readiness or cancellation.
    const live = this.liveStreams;
    const updates = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(pubsub);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            live.delete(request);
          }),
        );
        live.add(request);
        return Stream.fromSubscription(subscription);
      }),
    );
    return Stream.fromIterable(this.getInitialStreamValues(request) ?? []).pipe(
      Stream.concat(updates),
    );
  }
}
