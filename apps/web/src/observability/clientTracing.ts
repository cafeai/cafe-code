import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient, HttpClient } from "effect/unstable/http";
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/unstable/observability";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { isElectron } from "../env";
import { APP_VERSION } from "~/branding";
import { fetchAppResource } from "../environments/relay/active";

// Keep the one-second interval to limit trace loss on reload or close,
// since the renderer can exit without a final OTLP flush.
const DEFAULT_EXPORT_INTERVAL_MS = 1_000;
const DEFAULT_MAX_BATCH_SIZE = 500;
// Keep each browser OTLP POST comfortably under the server's 1 MiB JSON cap
// (`readHttpJson(request, 1024 * 1024)` in apps/server/src/http.ts) so a longer
// flush interval never combines spans into an oversized rejected upload.
export const DEFAULT_MAX_OTLP_BATCH_BYTES = 768 * 1024;
const MAX_TRIMMED_SPAN_STRING_LENGTH = 1024;
const MAX_STRING_BODY_RETRY_ENTRIES = 16;
const CLIENT_TRACING_RESOURCE = {
  serviceName: "cafe-code-web",
  attributes: {
    "service.runtime": "cafe-code-web",
    "service.mode": isElectron ? "electron" : "browser",
    "service.version": APP_VERSION,
  },
} as const;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function readRawBodyBytes(body: BodyInit | null | undefined): Uint8Array | null {
  if (typeof body === "string") {
    return utf8Encoder.encode(body);
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return null;
}

function trimOversizedOtlpSpan(span: unknown): Record<string, unknown> | null {
  if (typeof span !== "object" || span === null || Array.isArray(span)) {
    return null;
  }

  const record = span as Record<string, unknown>;
  const attributes = Array.isArray(record.attributes) ? record.attributes : [];
  const events = Array.isArray(record.events) ? record.events : [];
  const links = Array.isArray(record.links) ? record.links : [];
  const existingDroppedAttributes =
    typeof record.droppedAttributesCount === "number" ? record.droppedAttributesCount : 0;
  const existingDroppedEvents =
    typeof record.droppedEventsCount === "number" ? record.droppedEventsCount : 0;
  const existingDroppedLinks =
    typeof record.droppedLinksCount === "number" ? record.droppedLinksCount : 0;

  let trimmedStatus = record.status;
  if (
    typeof trimmedStatus === "object" &&
    trimmedStatus !== null &&
    !Array.isArray(trimmedStatus) &&
    "message" in trimmedStatus &&
    typeof (trimmedStatus as { readonly message?: unknown }).message === "string" &&
    (trimmedStatus as { readonly message: string }).message.length > MAX_TRIMMED_SPAN_STRING_LENGTH
  ) {
    trimmedStatus = {
      ...(trimmedStatus as Record<string, unknown>),
      message: (trimmedStatus as { readonly message: string }).message.slice(
        0,
        MAX_TRIMMED_SPAN_STRING_LENGTH,
      ),
    };
  }

  const trimmed: Record<string, unknown> = {
    ...(typeof record.traceId === "string" ? { traceId: record.traceId } : {}),
    ...(typeof record.spanId === "string" ? { spanId: record.spanId } : {}),
    ...(typeof record.parentSpanId === "string" ? { parentSpanId: record.parentSpanId } : {}),
    ...(typeof record.name === "string"
      ? { name: record.name.slice(0, MAX_TRIMMED_SPAN_STRING_LENGTH) }
      : {}),
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
    ...(record.startTimeUnixNano !== undefined
      ? { startTimeUnixNano: record.startTimeUnixNano }
      : {}),
    ...(record.endTimeUnixNano !== undefined ? { endTimeUnixNano: record.endTimeUnixNano } : {}),
    attributes: [],
    droppedAttributesCount: existingDroppedAttributes + attributes.length,
    events: [],
    droppedEventsCount: existingDroppedEvents + events.length,
    links: [],
    droppedLinksCount: existingDroppedLinks + links.length,
    ...(trimmedStatus !== undefined ? { status: trimmedStatus } : {}),
  };

  return trimmed;
}

/**
 * Split an oversized OTLP JSON traces payload into valid `OtlpTracer.TraceData`
 * chunks whose serialized UTF-8 byte lengths each strictly stay within
 * `maxBatchBytes`.
 *
 * When a single span alone exceeds `maxBatchBytes`, its attributes/events/links
 * are stripped into standard OTLP `dropped*Count` counters so trace structure
 * survives without triggering HTTP 413; if even the trimmed span cannot fit,
 * only that unsendable span is skipped so sibling spans are never blocked.
 *
 * Returns `null` when the payload already fits within `maxBatchBytes` or is not
 * a splittable OTLP `resourceSpans` JSON object. Returns `[]` when an oversized
 * payload contains no sendable spans after bounding.
 */
export function splitOtlpTracesPayloadBytes(
  rawBody: Uint8Array | string,
  maxBatchBytes: number = DEFAULT_MAX_OTLP_BATCH_BYTES,
): ReadonlyArray<string> | null {
  const bytes = typeof rawBody === "string" ? utf8Encoder.encode(rawBody) : rawBody;
  if (bytes.byteLength <= maxBatchBytes) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof rawBody === "string" ? rawBody : utf8Decoder.decode(bytes));
  } catch {
    return null;
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("resourceSpans" in parsed) ||
    !Array.isArray(parsed.resourceSpans)
  ) {
    return null;
  }

  const chunks: string[] = [];
  for (const resourceSpan of parsed.resourceSpans as ReadonlyArray<unknown>) {
    if (
      typeof resourceSpan !== "object" ||
      resourceSpan === null ||
      !("scopeSpans" in resourceSpan) ||
      !Array.isArray(resourceSpan.scopeSpans)
    ) {
      return null;
    }

    const resource = "resource" in resourceSpan ? resourceSpan.resource : undefined;
    const resourcePart = resource !== undefined ? `"resource":${JSON.stringify(resource)},` : "";

    for (const scopeSpan of resourceSpan.scopeSpans as ReadonlyArray<unknown>) {
      if (
        typeof scopeSpan !== "object" ||
        scopeSpan === null ||
        !("spans" in scopeSpan) ||
        !Array.isArray(scopeSpan.spans)
      ) {
        return null;
      }

      const spans = scopeSpan.spans as ReadonlyArray<unknown>;
      if (spans.length === 0) {
        continue;
      }

      const scope = "scope" in scopeSpan ? scopeSpan.scope : undefined;
      const scopePart = scope !== undefined ? `"scope":${JSON.stringify(scope)},` : "";
      const prefix = `{"resourceSpans":[{${resourcePart}"scopeSpans":[{${scopePart}"spans":[`;
      const suffix = "]}]}]}";
      const envelopeBytes = utf8ByteLength(prefix) + utf8ByteLength(suffix);
      if (envelopeBytes >= maxBatchBytes) {
        continue;
      }

      let currentSpans: string[] = [];
      let currentBytes = envelopeBytes;

      for (const span of spans) {
        let spanJson = JSON.stringify(span);
        let spanBytes = utf8ByteLength(spanJson);

        if (envelopeBytes + spanBytes > maxBatchBytes) {
          const trimmed = trimOversizedOtlpSpan(span);
          if (trimmed === null) {
            continue;
          }
          const trimmedJson = JSON.stringify(trimmed);
          const trimmedBytes = utf8ByteLength(trimmedJson);
          if (envelopeBytes + trimmedBytes > maxBatchBytes) {
            continue;
          }
          spanJson = trimmedJson;
          spanBytes = trimmedBytes;
        }

        const separatorBytes = currentSpans.length > 0 ? 1 : 0;
        if (currentSpans.length > 0 && currentBytes + separatorBytes + spanBytes > maxBatchBytes) {
          chunks.push(`${prefix}${currentSpans.join(",")}${suffix}`);
          currentSpans = [spanJson];
          currentBytes = envelopeBytes + spanBytes;
        } else {
          currentSpans.push(spanJson);
          currentBytes += separatorBytes + spanBytes;
        }
      }

      if (currentSpans.length > 0) {
        chunks.push(`${prefix}${currentSpans.join(",")}${suffix}`);
      }
    }
  }

  return chunks;
}

export function makeByteBoundedOtlpFetch(
  fetchImpl: typeof globalThis.fetch,
  maxBatchBytes: number = DEFAULT_MAX_OTLP_BATCH_BYTES,
): typeof globalThis.fetch {
  // OtlpExporter retries the exact same HttpClientRequest/Uint8Array body on
  // transient 5xx/network failures. Track already-settled chunk indexes per
  // body so retries resume from the failing chunk without resending accepted
  // chunks.
  type SettledChunks = Map<number, "accepted" | "oversized">;
  const settledByObjectBody = new WeakMap<object, SettledChunks>();
  const settledByStringBody = new Map<string, SettledChunks>();

  const getSettledChunks = (body: BodyInit | null | undefined): SettledChunks => {
    if (typeof body === "string") {
      const existing = settledByStringBody.get(body);
      if (existing !== undefined) {
        return existing;
      }
      if (settledByStringBody.size >= MAX_STRING_BODY_RETRY_ENTRIES) {
        const oldestKey = settledByStringBody.keys().next().value;
        if (oldestKey !== undefined) {
          settledByStringBody.delete(oldestKey);
        }
      }
      const created: SettledChunks = new Map();
      settledByStringBody.set(body, created);
      return created;
    }
    if (body !== null && body !== undefined && typeof body === "object") {
      const existing = settledByObjectBody.get(body);
      if (existing !== undefined) {
        return existing;
      }
      const created: SettledChunks = new Map();
      settledByObjectBody.set(body, created);
      return created;
    }
    return new Map();
  };

  const clearSettledChunks = (body: BodyInit | null | undefined): void => {
    if (typeof body === "string") {
      settledByStringBody.delete(body);
    } else if (body !== null && body !== undefined && typeof body === "object") {
      settledByObjectBody.delete(body);
    }
  };

  return async (input, init) => {
    const rawBodyBytes = readRawBodyBytes(init?.body);
    const chunks =
      rawBodyBytes !== null ? splitOtlpTracesPayloadBytes(rawBodyBytes, maxBatchBytes) : null;
    if (chunks === null) {
      return fetchImpl(input, init);
    }
    if (chunks.length === 0) {
      return new Response(null, { status: 204 });
    }

    let headers: Headers | undefined;
    if (init?.headers !== undefined) {
      headers = new Headers(init.headers);
      headers.delete("content-length");
    }

    const settled = getSettledChunks(init?.body);
    let lastOkResponse: Response | undefined;
    let lastPayloadTooLargeResponse: Response | undefined;

    for (let index = 0; index < chunks.length; index++) {
      if (settled.has(index)) {
        continue;
      }
      const response = await fetchImpl(input, {
        ...init,
        ...(headers !== undefined ? { headers } : {}),
        body: chunks[index]!,
      });
      if (response.ok) {
        settled.set(index, "accepted");
        lastOkResponse = response;
        continue;
      }
      // If a single chunk is still rejected as 413 by a stricter server cap,
      // settle it as unsendable so later smaller chunks are still delivered.
      if (response.status === 413) {
        settled.set(index, "oversized");
        lastPayloadTooLargeResponse = response;
        continue;
      }
      return response;
    }

    clearSettledChunks(init?.body);
    if (lastOkResponse) {
      return lastOkResponse;
    }
    // A retry can finish with a rejected chunk after a prior call delivered
    // its siblings. Preserve that success so the exporter keeps running.
    if (lastPayloadTooLargeResponse && !Array.from(settled.values()).includes("accepted")) {
      return lastPayloadTooLargeResponse;
    }
    return new Response(null, { status: 204 });
  };
}

function makeDelegateRuntimeLayer(maxBatchBytes: number) {
  return Layer.mergeAll(
    FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(
          FetchHttpClient.Fetch,
          makeByteBoundedOtlpFetch(fetchAppResource, maxBatchBytes),
        ),
      ),
    ),
    OtlpSerialization.layerJson,
    OtlpExporter.layerFlusher,
    Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
  );
}

let activeDelegate: Tracer.Tracer | null = null;
let activeRuntime: ManagedRuntime.ManagedRuntime<never, never> | null = null;
let activeScope: Scope.Closeable | null = null;
let activeConfigKey: string | null = null;
let configurationGeneration = 0;
let pendingConfiguration = Promise.resolve();

export interface ClientTracingConfig {
  readonly exportIntervalMs?: number;
  readonly maxBatchBytes?: number;
}

export const ClientTracingLive = Layer.succeed(
  Tracer.Tracer,
  Tracer.make({
    span(options) {
      return activeDelegate?.span(options) ?? new Tracer.NativeSpan(options);
    },
  }),
);

export function configureClientTracing(config: ClientTracingConfig = {}): Promise<void> {
  if (
    config.exportIntervalMs === undefined &&
    config.maxBatchBytes === undefined &&
    activeConfigKey !== null
  ) {
    return pendingConfiguration;
  }
  pendingConfiguration = pendingConfiguration.finally(() => applyClientTracingConfig(config));
  return pendingConfiguration;
}

async function applyClientTracingConfig(config: ClientTracingConfig): Promise<void> {
  const otlpTracesUrl = resolvePrimaryEnvironmentHttpUrl("/api/observability/v1/traces");
  const exportIntervalMs = Math.max(10, config.exportIntervalMs ?? DEFAULT_EXPORT_INTERVAL_MS);
  const maxBatchBytes = Math.max(4 * 1024, config.maxBatchBytes ?? DEFAULT_MAX_OTLP_BATCH_BYTES);
  const nextConfigKey = `${otlpTracesUrl}|${exportIntervalMs}|${maxBatchBytes}`;

  if (activeConfigKey === nextConfigKey && activeDelegate !== null) {
    return;
  }

  activeConfigKey = nextConfigKey;
  const generation = ++configurationGeneration;

  const previousRuntime = activeRuntime;
  const previousScope = activeScope;

  activeDelegate = null;
  activeRuntime = null;
  activeScope = null;

  await disposeTracerRuntime(previousRuntime, previousScope);

  const runtime = ManagedRuntime.make(makeDelegateRuntimeLayer(maxBatchBytes));
  const scope = runtime.runSync(Scope.make());

  try {
    const delegate = await runtime.runPromise(
      Scope.provide(scope)(
        OtlpTracer.make({
          url: otlpTracesUrl,
          exportInterval: `${exportIntervalMs} millis`,
          maxBatchSize: DEFAULT_MAX_BATCH_SIZE,
          resource: CLIENT_TRACING_RESOURCE,
        }),
      ),
    );

    if (generation !== configurationGeneration) {
      await disposeTracerRuntime(runtime, scope);
      return;
    }

    activeDelegate = delegate;
    activeRuntime = runtime;
    activeScope = scope;
  } catch (error) {
    await disposeTracerRuntime(runtime, scope);

    if (generation === configurationGeneration) {
      console.warn("Failed to configure client tracing exporter", {
        error: formatError(error),
        otlpTracesUrl,
      });
    }
  }
}

async function disposeTracerRuntime(
  runtime: ManagedRuntime.ManagedRuntime<never, never> | null,
  scope: Scope.Closeable | null,
): Promise<void> {
  if (runtime === null || scope === null) {
    return;
  }

  await runtime
    .runPromise(Scope.close(scope, Exit.void))
    .catch(() => undefined)
    .finally(() => {
      runtime.dispose();
    });
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  return String(error);
}

export async function __resetClientTracingForTests() {
  configurationGeneration++;
  activeConfigKey = null;
  activeDelegate = null;
  pendingConfiguration = Promise.resolve();

  const runtime = activeRuntime;
  const scope = activeScope;
  activeRuntime = null;
  activeScope = null;

  await disposeTracerRuntime(runtime, scope);
}

/**
 * Enable the same delegating tracer path used in production without starting
 * an OTLP exporter. Unit tests that only need real trace/span identifiers must
 * not wait for a localhost export attempt during scope shutdown.
 */
export async function __enableInMemoryClientTracingForTests() {
  await __resetClientTracingForTests();
  activeConfigKey = "test:in-memory";
  activeDelegate = Tracer.make({
    span: (options) => new Tracer.NativeSpan(options),
  });
}
