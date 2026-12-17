import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RpcClient } from "effect/unstable/rpc";

import { ClientTracingLive } from "../observability/clientTracing";
import {
  createWsRpcProtocolLayer,
  makeWsRpcProtocolClient,
  type WsProtocolLifecycleHandlers,
  type WsRpcProtocolClient,
  type WsRpcProtocolSocketUrlProvider,
} from "./protocol";
import { isTransportConnectionErrorMessage } from "./transportError";
import { recordWsConnectionTerminalError, resetWsReconnectBackoff } from "./wsConnectionState";

interface SubscribeOptions {
  readonly retryDelay?: Duration.Input;
  readonly retryNonTransportErrors?: boolean;
  readonly onResubscribe?: () => void;
  readonly tag?: string;
}

const DEFAULT_SUBSCRIPTION_RETRY_DELAY_MS = Duration.millis(250);
const MAX_NON_TRANSPORT_SUBSCRIPTION_RETRY_DELAY_MS = 10_000;
const NON_TRANSPORT_SUBSCRIPTION_BACKOFF_RESET_MS = 30_000;
const WS_CONNECTION_FAILURE_MESSAGE = "Unable to connect to the Cafe Code server WebSocket.";
const WS_TRANSPORT_TERMINAL_LISTENER_ERROR = Symbol.for(
  "cafecode.wsTransport.terminalListenerError",
);
const NOOP: () => void = () => undefined;

function isTerminalStreamListenerError(error: unknown): boolean {
  return (
    error instanceof Error &&
    Object.getOwnPropertyDescriptor(error, WS_TRANSPORT_TERMINAL_LISTENER_ERROR)?.value === true
  );
}

export function computeNonTransportSubscriptionRetryDelayMs(
  baseDelayMs: number,
  consecutiveFailures: number,
): number {
  const finiteBaseDelayMs = Number.isFinite(baseDelayMs) ? Math.max(0, baseDelayMs) : 0;
  const exponent = Math.min(6, Math.max(0, Math.trunc(consecutiveFailures) - 1));
  return Math.min(MAX_NON_TRANSPORT_SUBSCRIPTION_RETRY_DELAY_MS, finiteBaseDelayMs * 2 ** exponent);
}

interface TransportSession {
  readonly clientPromise: Promise<WsRpcProtocolClient>;
  readonly clientScope: Scope.Closeable;
  readonly runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>;
}

interface StreamRequestStartInfo {
  readonly id: string;
  readonly tag: string;
  readonly stream: boolean;
}

export interface WsTransportOpenEvent {
  readonly openCount: number;
  readonly reconnected: boolean;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return String(error);
}

export class WsTransport {
  private readonly url: WsRpcProtocolSocketUrlProvider;
  private readonly lifecycleHandlers: WsProtocolLifecycleHandlers | undefined;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private reportedTerminalListenerError = false;
  private hasReportedTransportDisconnect = false;
  private intentionalCloseDepth = 0;
  private reconnectChain: Promise<void> = Promise.resolve();
  private nextSessionId = 0;
  private activeSessionId = 0;
  private session: TransportSession;
  private lastHeartbeatPongAt = 0;
  private readonly streamRequestStartListeners = new Set<(info: StreamRequestStartInfo) => void>();
  private readonly openListeners = new Set<(event: WsTransportOpenEvent) => void>();
  private successfulOpenCount = 0;

  constructor(
    url: WsRpcProtocolSocketUrlProvider,
    lifecycleHandlers?: WsProtocolLifecycleHandlers,
  ) {
    this.url = url;
    this.lifecycleHandlers = lifecycleHandlers;
    this.session = this.createSession();
  }

  async request<TSuccess>(
    execute: (client: WsRpcProtocolClient) => Effect.Effect<TSuccess, Error, never>,
  ): Promise<TSuccess> {
    if (this.disposed) {
      throw new Error("Transport disposed");
    }

    const session = this.session;
    const client = await session.clientPromise;
    return await session.runtime.runPromise(Effect.suspend(() => execute(client)));
  }

  /** Account-changing streams belong to one gesture and one socket lifetime.
   * Never feed these through the reconnecting subscription loop below. */
  subscribeOnce<TValue>(
    connect: (client: WsRpcProtocolClient) => Stream.Stream<TValue, Error, never>,
    listener: (value: TValue) => void,
    onError: (error: unknown) => void,
    onComplete: () => void,
  ): () => void {
    if (this.disposed) {
      onError(new Error("Transport disposed"));
      return NOOP;
    }
    let active = true;
    const running = this.runStreamOnSession(
      this.session,
      connect,
      listener,
      {},
      () => active,
      NOOP,
    );
    void running.completed.then(
      () => {
        if (active) onComplete();
      },
      (error: unknown) => {
        if (active) onError(error);
      },
    );
    return () => {
      active = false;
      running.cancel();
    };
  }

  subscribe<TValue>(
    connect: (client: WsRpcProtocolClient) => Stream.Stream<TValue, Error, never>,
    listener: (value: TValue) => void,
    options?: SubscribeOptions,
  ): () => void {
    if (this.disposed) {
      return () => undefined;
    }

    let active = true;
    let hasReceivedValue = false;
    let consecutiveNonTransportFailures = 0;
    let lastNonTransportFailureAt = Number.NEGATIVE_INFINITY;
    const retryDelayMs = Duration.toMillis(
      Duration.fromInputUnsafe(options?.retryDelay ?? DEFAULT_SUBSCRIPTION_RETRY_DELAY_MS),
    );
    let cancelCurrentStream: () => void = NOOP;

    void (async () => {
      for (;;) {
        if (!active || this.disposed) {
          return;
        }

        const session = this.session;
        try {
          const runningStream = this.runStreamOnSession(
            session,
            connect,
            listener,
            {
              ...(options?.tag === undefined ? {} : { tag: options.tag }),
              ...(hasReceivedValue
                ? {
                    onStarted: () => {
                      try {
                        options?.onResubscribe?.();
                      } catch {
                        // Swallow reconnect hook errors so the stream can recover.
                      }
                    },
                  }
                : {}),
            },
            () => active,
            () => {
              this.hasReportedTransportDisconnect = false;
              hasReceivedValue = true;
            },
          );
          cancelCurrentStream = runningStream.cancel;
          await runningStream.completed;
          cancelCurrentStream = NOOP;
        } catch (error) {
          cancelCurrentStream = NOOP;
          if (!active || this.disposed) {
            return;
          }

          if (session !== this.session) {
            continue;
          }

          const formattedError = formatErrorMessage(error);
          if (!isTransportConnectionErrorMessage(formattedError)) {
            console.warn("WebSocket RPC subscription failed", {
              // Schema errors can quote received values, and provider errors
              // may carry private URLs or tokens. Classification stays local;
              // console diagnostics publish no untrusted response/error text.
              error: "The WebSocket RPC subscription failed.",
              retrying: options?.retryNonTransportErrors === true,
            });
            if (options?.retryNonTransportErrors !== true) {
              return;
            }
            const failedAt = performance.now();
            if (
              failedAt - lastNonTransportFailureAt >
              NON_TRANSPORT_SUBSCRIPTION_BACKOFF_RESET_MS
            ) {
              consecutiveNonTransportFailures = 0;
            }
            lastNonTransportFailureAt = failedAt;
            consecutiveNonTransportFailures += 1;
            await sleep(
              computeNonTransportSubscriptionRetryDelayMs(
                retryDelayMs,
                consecutiveNonTransportFailures,
              ),
            );
            continue;
          }

          if (!this.hasReportedTransportDisconnect) {
            console.warn("WebSocket RPC subscription disconnected", {
              error: formattedError,
            });
          }
          this.hasReportedTransportDisconnect = true;
          await sleep(retryDelayMs);
        }
      }
    })();

    return () => {
      active = false;
      cancelCurrentStream();
    };
  }

  async reconnect() {
    if (this.disposed) {
      throw new Error("Transport disposed");
    }

    const reconnectOperation = this.reconnectChain.then(async () => {
      if (this.disposed) {
        throw new Error("Transport disposed");
      }

      this.lastHeartbeatPongAt = 0;
      const previousSession = this.session;
      const nextSession = this.createSession();
      if (this.disposed) {
        await this.closeSession(nextSession);
        throw new Error("Transport disposed");
      }
      this.session = nextSession;
      await this.closeSession(previousSession);
      if (this.disposed) {
        throw new Error("Transport disposed");
      }
    });

    this.reconnectChain = reconnectOperation.catch(() => undefined);
    await reconnectOperation;
  }

  resetReconnectBackoff(): void {
    // The singleton atom belongs only to the primary backend. Retrying a saved
    // environment cannot clear an unrelated primary outage or terminal state.
    // Its own lifecycle is reset when reconnect() creates the scoped session.
    if (this.lifecycleHandlers?.trackGlobalConnectionStatus !== false) {
      resetWsReconnectBackoff();
    }
  }

  isHeartbeatFresh(maxAgeMs = 15_000): boolean {
    return this.lastHeartbeatPongAt > 0 && Date.now() - this.lastHeartbeatPongAt <= maxAgeMs;
  }

  subscribeConnectionOpened(listener: (event: WsTransportOpenEvent) => void): () => void {
    this.openListeners.add(listener);
    return () => {
      this.openListeners.delete(listener);
    };
  }

  async dispose() {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.openListeners.clear();
    this.streamRequestStartListeners?.clear();
    const closePromise = this.closeSession(this.session);
    this.disposePromise = closePromise;
    await closePromise;
  }

  private retireFromTerminalListener(session: TransportSession): void {
    if (this.session !== session || this.reportedTerminalListenerError) {
      return;
    }
    this.reportedTerminalListenerError = true;
    if (this.lifecycleHandlers?.trackGlobalConnectionStatus !== false) {
      recordWsConnectionTerminalError(WS_CONNECTION_FAILURE_MESSAGE, {
        connectionLabel: this.lifecycleHandlers?.getConnectionLabel?.() ?? null,
        versionMismatchHint: this.lifecycleHandlers?.getVersionMismatchHint?.() ?? null,
      });
    }
    try {
      this.lifecycleHandlers?.onTerminalError?.(WS_CONNECTION_FAILURE_MESSAGE);
    } catch {
      // A renderer status observer must never prevent transport retirement.
    }
    void this.dispose().catch(() => undefined);
  }

  private closeSession(session: TransportSession) {
    this.intentionalCloseDepth += 1;
    return session.runtime.runPromise(Scope.close(session.clientScope, Exit.void)).finally(() => {
      this.intentionalCloseDepth -= 1;
      session.runtime.dispose();
    });
  }

  private createSession(): TransportSession {
    // A replacement protocol session owns a fresh capped socket-retry
    // schedule. Notify environment-scoped lifecycle models before its first
    // URL resolution/socket attempt so their attempt counters reset with
    // the transport that actually enforces the backoff.
    try {
      this.lifecycleHandlers?.onSessionStart?.();
    } catch {
      // A renderer status observer must never prevent transport recovery.
    }
    const sessionId = this.nextSessionId + 1;
    this.nextSessionId = sessionId;
    this.activeSessionId = sessionId;
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        createWsRpcProtocolLayer(this.url, {
          ...this.lifecycleHandlers,
          isActive: () => !this.disposed && this.activeSessionId === sessionId,
          isCloseIntentional: () =>
            this.disposed ||
            this.intentionalCloseDepth > 0 ||
            this.lifecycleHandlers?.isCloseIntentional?.() === true,
          onOpen: () => {
            this.lifecycleHandlers?.onOpen?.();
            this.successfulOpenCount += 1;
            const event = {
              openCount: this.successfulOpenCount,
              reconnected: this.successfulOpenCount > 1,
            } satisfies WsTransportOpenEvent;
            for (const listener of this.openListeners) {
              try {
                listener(event);
              } catch {
                // A diagnostic/cache refresh hook must never destabilize the
                // transport lifecycle that it observes.
              }
            }
          },
          onHeartbeatPong: () => {
            this.lastHeartbeatPongAt = Date.now();
            this.lifecycleHandlers?.onHeartbeatPong?.();
          },
          onHeartbeatTimeout: () => {
            // Effect recycles the timed-out socket through its ordinary retry
            // schedule and rejects pending requests/subscriptions. Replacing
            // the whole runtime here would reset that backoff on every missed
            // Pong and keep a repeatedly half-dead peer in a rapid reconnect
            // loop. Explicit user reconnects still replace the whole session.
            this.lastHeartbeatPongAt = 0;
            this.lifecycleHandlers?.onHeartbeatTimeout?.();
          },
          onRequestStart: (info) => {
            this.lifecycleHandlers?.onRequestStart?.(info);
            if (!info.stream) {
              return;
            }
            for (const listener of this.streamRequestStartListeners) {
              listener(info);
            }
          },
        }),
        ClientTracingLive,
      ),
    );
    const clientScope = runtime.runSync(Scope.make());
    return {
      runtime,
      clientScope,
      clientPromise: runtime.runPromise(Scope.provide(clientScope)(makeWsRpcProtocolClient)),
    };
  }

  private runStreamOnSession<TValue>(
    session: TransportSession,
    connect: (client: WsRpcProtocolClient) => Stream.Stream<TValue, Error, never>,
    listener: (value: TValue) => void,
    requestStart: {
      readonly tag?: string;
      readonly onStarted?: () => void;
    },
    isActive: () => boolean,
    markValueReceived: () => void,
  ): {
    readonly cancel: () => void;
    readonly completed: Promise<void>;
  } {
    let resolveCompleted!: () => void;
    let rejectCompleted!: (error: unknown) => void;
    const completed = new Promise<void>((resolve, reject) => {
      resolveCompleted = resolve;
      rejectCompleted = reject;
    });
    let requestStartListener: ((info: StreamRequestStartInfo) => void) | null = null;
    if (requestStart.onStarted) {
      requestStartListener = (info) => {
        if (!isActive() || this.disposed || this.session !== session || !info.stream) {
          return;
        }
        if (requestStart.tag !== undefined && info.tag !== requestStart.tag) {
          return;
        }
        requestStart.onStarted?.();
        if (requestStartListener) {
          this.streamRequestStartListeners.delete(requestStartListener);
          requestStartListener = null;
        }
      };
      this.streamRequestStartListeners.add(requestStartListener);
    }
    const cancel = session.runtime.runCallback(
      Effect.promise(() => session.clientPromise).pipe(
        Effect.flatMap((client) =>
          Stream.runForEach(connect(client), (value) =>
            Effect.sync(() => {
              if (!isActive() || this.disposed || this.session !== session) {
                return;
              }

              markValueReceived();
              try {
                listener(value);
              } catch (error) {
                if (isTerminalStreamListenerError(error)) {
                  this.retireFromTerminalListener(session);
                }
                // Swallow unrelated listener errors so the stream stays live.
              }
            }),
          ),
        ),
      ),
      {
        onExit: (exit) => {
          if (requestStartListener) {
            this.streamRequestStartListeners.delete(requestStartListener);
            requestStartListener = null;
          }
          if (Exit.isSuccess(exit)) {
            resolveCompleted();
            return;
          }

          rejectCompleted(Cause.squash(exit.cause));
        },
      },
    );

    return {
      cancel,
      completed,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
