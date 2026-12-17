// @effect-diagnostics nodeBuiltinImport:off
import * as http from "node:http";

import type { ProviderDaemonClientConfig } from "@cafecode/contracts";

import { PROVIDER_PIPELINE_POLICY } from "./providerPipelinePolicy.ts";
import {
  addProviderBackendBridgeDiagnostics,
  recordProviderBackendBridgeLine,
  setProviderBackendBridgeDiagnostics,
} from "./providerPipelineDiagnostics.ts";

export interface ProviderDaemonHttpResponse {
  readonly statusCode: number;
  readonly body: string;
}

/** An HTTP rejection, never the response body or authenticated request options. */
export class ProviderDaemonHttpStatusError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number) {
    super(`provider daemon stream failed with HTTP ${statusCode}`);
    this.name = "ProviderDaemonHttpStatusError";
    this.statusCode = statusCode;
  }
}

export interface ProviderDaemonJsonRequestOptions {
  readonly signal?: AbortSignal;
  readonly method?: "GET" | "POST";
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface ProviderDaemonNdjsonRequestOptions {
  readonly headers?: Record<string, string>;
  /** Called after a successful HTTP handshake, even when the journal is idle. */
  readonly onOpen?: () => void;
  readonly onLine: (line: string) => void | Promise<void>;
  readonly maxLineBytes?: number;
  readonly maxPendingBytes?: number;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function requirePositiveSafeInteger(value: number, optionName: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${optionName} must be a positive finite safe integer`);
  }
  return value;
}

function requestOptions(
  endpoint: ProviderDaemonClientConfig,
  path: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  connection: "pooled" | "fresh" = "pooled",
): http.RequestOptions {
  const url = new URL(
    path,
    endpoint.httpBaseUrl.endsWith("/") ? endpoint.httpBaseUrl : `${endpoint.httpBaseUrl}/`,
  );
  const common = {
    method,
    path: `${url.pathname}${url.search}`,
    headers,
    // JSON control requests are short lived and can be separated by more than
    // Node's default five-second server keep-alive budget. Reusing the process
    // global agent in that situation creates a narrow race where the daemon
    // closes an idle socket while the backend writes the next authenticated
    // command, producing EPIPE/ECONNRESET before an RPC envelope is available.
    // A one-shot local connection is cheap for loopback/IPC and removes that
    // stale-socket state entirely. The long-lived NDJSON event stream keeps the
    // normal pooled path and is therefore unaffected by this control-plane
    // policy.
    ...(connection === "fresh" ? { agent: false as const } : {}),
  } satisfies http.RequestOptions;

  if (endpoint.transport === "ipc" && endpoint.socketPath !== undefined) {
    return {
      ...common,
      socketPath: endpoint.socketPath,
    };
  }

  return {
    ...common,
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port.length > 0 ? Number.parseInt(url.port, 10) : undefined,
  };
}

export function requestProviderDaemonJson(
  endpoint: ProviderDaemonClientConfig,
  path: string,
  options: ProviderDaemonJsonRequestOptions = {},
): Promise<ProviderDaemonHttpResponse> {
  const method = options.method ?? "GET";
  const body = options.body;
  const headers = {
    authorization: `Bearer ${endpoint.token}`,
    accept: "application/json",
    ...(body === undefined
      ? {}
      : {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body, "utf8")),
        }),
    ...options.headers,
  };

  return new Promise((resolve, reject) => {
    const configuredMaxResponseBytes =
      options.maxResponseBytes ?? PROVIDER_PIPELINE_POLICY.jsonResponseMaxBytes;
    // A comparison against NaN or Infinity never trips, which would silently
    // turn a caller's malformed override into an unbounded response buffer.
    // Treat limits as configuration contracts and reject invalid values before
    // opening the authenticated daemon connection.
    const maxResponseBytes = requirePositiveSafeInteger(
      configuredMaxResponseBytes,
      "maxResponseBytes",
    );
    let settled = false;
    const settleReject = (cause: unknown): void => {
      if (settled) return;
      settled = true;
      reject(cause);
    };
    const request = http.request(
      {
        ...requestOptions(endpoint, path, method, headers, "fresh"),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let responseBytes = 0;
        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          responseBytes += chunk.byteLength;
          if (responseBytes > maxResponseBytes) {
            const cause = new RangeError(
              `provider daemon JSON response exceeds ${maxResponseBytes} bytes`,
            );
            settleReject(cause);
            response.destroy(cause);
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", settleReject);
        response.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    request.on("error", settleReject);
    request.setTimeout(options.timeoutMs ?? 30_000, () => {
      request.destroy(new Error("provider daemon request timed out"));
    });
    if (body !== undefined) {
      request.write(body);
    }
    request.end();
  });
}

export function streamProviderDaemonNdjson(
  endpoint: ProviderDaemonClientConfig,
  path: string,
  options: ProviderDaemonNdjsonRequestOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const maxLineBytes = requirePositiveSafeInteger(
      options.maxLineBytes ?? PROVIDER_PIPELINE_POLICY.ndjsonMaxLineBytes,
      "maxLineBytes",
    );
    const configuredMaxPendingBytes = requirePositiveSafeInteger(
      options.maxPendingBytes ?? PROVIDER_PIPELINE_POLICY.ndjsonMaxPendingBytes,
      "maxPendingBytes",
    );
    const maxPendingBytes = Math.max(maxLineBytes, configuredMaxPendingBytes);
    let settled = false;
    let activeRequest: http.ClientRequest | undefined;
    let activeResponse: http.IncomingMessage | undefined;
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let pauseStartedAt: number | undefined;

    const finishPause = (): void => {
      if (pauseStartedAt === undefined) return;
      addProviderBackendBridgeDiagnostics({ pausedMs: performance.now() - pauseStartedAt });
      pauseStartedAt = undefined;
    };

    const setPending = (nextPending: Buffer<ArrayBufferLike>): void => {
      pending = nextPending;
      setProviderBackendBridgeDiagnostics({ pendingBytes: nextPending.byteLength });
    };

    const clearPending = (): void => {
      if (pending.byteLength > 0) setPending(Buffer.alloc(0));
    };

    const destroyTransport = (): void => {
      if (activeResponse !== undefined && !activeResponse.destroyed) {
        activeResponse.destroy();
      }
      if (activeRequest !== undefined && !activeRequest.destroyed) {
        activeRequest.destroy();
      }
    };

    const settleReject = (
      cause: unknown,
      teardown: "destroy" | "drain-response" = "destroy",
    ): void => {
      if (settled) return;
      settled = true;
      clearPending();
      finishPause();
      if (teardown === "destroy") {
        destroyTransport();
      }
      reject(cause);
    };
    const settleResolve = (): void => {
      if (settled) return;
      settled = true;
      clearPending();
      finishPause();
      resolve();
    };
    const request = http.request(
      requestOptions(endpoint, path, "GET", {
        authorization: `Bearer ${endpoint.token}`,
        accept: "application/x-ndjson",
        ...options.headers,
      }),
      (response) => {
        response.on("error", (cause) => {
          settleReject(cause);
        });
        if (settled) {
          response.destroy();
          return;
        }
        activeResponse = response;

        if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
          settleReject(
            new ProviderDaemonHttpStatusError(response.statusCode ?? 0),
            "drain-response",
          );
          response.resume();
          return;
        }

        try {
          options.onOpen?.();
        } catch (cause) {
          settleReject(cause);
          return;
        }
        if (settled) return;

        let processing = false;
        let rerunRequested = false;
        let ended = false;

        const beginPause = (): void => {
          response.pause();
          if (pauseStartedAt !== undefined) return;
          pauseStartedAt = performance.now();
          addProviderBackendBridgeDiagnostics({ pauseCount: 1 });
        };

        const processPending = async (): Promise<void> => {
          if (settled) return;
          if (processing) {
            rerunRequested = true;
            return;
          }
          processing = true;
          try {
            let turnRecords = 0;
            let turnBytes = 0;
            let turnStartedAt = performance.now();
            do {
              rerunRequested = false;
              while (pending.byteLength > 0) {
                if (settled) return;
                const lineEnd = pending.indexOf(0x0a);
                if (lineEnd < 0) break;
                if (lineEnd > maxLineBytes) {
                  throw new RangeError(`provider daemon NDJSON line exceeds ${maxLineBytes} bytes`);
                }
                const lineBuffer = pending.subarray(0, lineEnd);
                setPending(
                  lineEnd + 1 === pending.byteLength
                    ? Buffer.alloc(0)
                    : pending.subarray(lineEnd + 1),
                );
                recordProviderBackendBridgeLine(lineBuffer.byteLength);
                const line = lineBuffer.toString("utf8").trim();
                if (line.length > 0) {
                  await options.onLine(line);
                  if (settled) return;
                  addProviderBackendBridgeDiagnostics({ decodedRecordCount: 1 });
                  turnRecords += 1;
                  turnBytes += lineBuffer.byteLength;
                }
                if (
                  turnRecords >= PROVIDER_PIPELINE_POLICY.workTurnMaxRecords ||
                  turnBytes >= PROVIDER_PIPELINE_POLICY.workTurnMaxBytes ||
                  performance.now() - turnStartedAt >= PROVIDER_PIPELINE_POLICY.workTurnMaxElapsedMs
                ) {
                  await yieldToEventLoop();
                  if (settled) return;
                  turnRecords = 0;
                  turnBytes = 0;
                  turnStartedAt = performance.now();
                }
              }
              if (settled) return;
              if (pending.indexOf(0x0a) < 0 && pending.byteLength > maxLineBytes) {
                throw new RangeError(`provider daemon NDJSON line exceeds ${maxLineBytes} bytes`);
              }
              if (pending.byteLength > maxPendingBytes) {
                throw new RangeError(
                  `provider daemon NDJSON pending data exceeds ${maxPendingBytes} bytes`,
                );
              }
              if (ended) {
                if (pending.byteLength > 0) {
                  if (pending.byteLength > maxLineBytes) {
                    throw new RangeError(
                      `provider daemon NDJSON line exceeds ${maxLineBytes} bytes`,
                    );
                  }
                  recordProviderBackendBridgeLine(pending.byteLength);
                  const trailing = pending.toString("utf8").trim();
                  setPending(Buffer.alloc(0));
                  if (trailing.length > 0) {
                    await options.onLine(trailing);
                    if (settled) return;
                    addProviderBackendBridgeDiagnostics({ decodedRecordCount: 1 });
                  }
                }
                if (settled) return;
                settleResolve();
                return;
              }
              if (
                pauseStartedAt !== undefined &&
                pending.byteLength <= PROVIDER_PIPELINE_POLICY.bridgeQueueLowWaterBytes
              ) {
                finishPause();
                response.resume();
              }
              if (settled) return;
            } while (rerunRequested);
          } catch (cause) {
            if (!settled) {
              addProviderBackendBridgeDiagnostics({ decodeFailureCount: 1 });
              settleReject(cause);
            }
          } finally {
            processing = false;
          }
        };

        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          if (pending.byteLength + chunk.byteLength > maxPendingBytes) {
            settleReject(
              new RangeError(
                `provider daemon NDJSON pending data exceeds ${maxPendingBytes} bytes`,
              ),
            );
            return;
          }
          setPending(pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]));
          if (pending.byteLength >= PROVIDER_PIPELINE_POLICY.bridgeQueueHighWaterBytes) {
            beginPause();
          }
          void processPending();
        });
        response.on("end", () => {
          if (settled) return;
          ended = true;
          void processPending();
        });
        response.on("close", () => {
          if (settled || ended || response.complete) return;
          settleReject(new Error("provider daemon NDJSON stream closed prematurely"));
        });
      },
    );
    activeRequest = request;

    request.on("error", (cause) => {
      settleReject(cause);
    });
    if (!settled) {
      request.end();
    }
  });
}
