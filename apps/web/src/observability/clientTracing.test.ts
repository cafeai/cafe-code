import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockFetchAppResource } = vi.hoisted(() => ({
  mockFetchAppResource: vi.fn<typeof globalThis.fetch>(),
}));

vi.mock("../environments/primary", () => ({
  resolvePrimaryEnvironmentHttpUrl: (pathname: string) => `http://127.0.0.1:4100${pathname}`,
}));

vi.mock("../environments/relay/active", () => ({
  fetchAppResource: (...args: Parameters<typeof globalThis.fetch>) => mockFetchAppResource(...args),
}));

import {
  __resetClientTracingForTests,
  ClientTracingLive,
  configureClientTracing,
  DEFAULT_MAX_OTLP_BATCH_BYTES,
  makeByteBoundedOtlpFetch,
  splitOtlpTracesPayloadBytes,
} from "./clientTracing";

const SERVER_MAX_OTLP_BYTES = 1024 * 1024;
const utf8Encoder = new TextEncoder();

describe("clientTracing byte-bounded OTLP batching", () => {
  afterEach(async () => {
    await __resetClientTracingForTests();
    mockFetchAppResource.mockReset();
  });

  it("exports traces from a short-lived page on the default schedule", async () => {
    vi.useFakeTimers();
    try {
      mockFetchAppResource.mockResolvedValue(new Response(null, { status: 204 }));
      await configureClientTracing();
      await Effect.runPromise(
        Effect.void.pipe(Effect.withSpan("short-page"), Effect.provide(ClientTracingLive)),
      );

      await vi.advanceTimersByTimeAsync(1_000);

      expect(mockFetchAppResource).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("splits an oversized >1.4 MiB OTLP burst into valid requests under the 1 MiB server limit", async () => {
    const acceptedSpanNames: string[] = [];
    const requestByteSizes: number[] = [];

    mockFetchAppResource.mockImplementation(async (_input, init) => {
      const bodyText =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : "";
      const bodyBytes = utf8Encoder.encode(bodyText).byteLength;
      requestByteSizes.push(bodyBytes);
      if (bodyBytes > SERVER_MAX_OTLP_BYTES) {
        return new Response("Payload Too Large", { status: 413 });
      }
      const parsed = JSON.parse(bodyText) as {
        resourceSpans: Array<{
          scopeSpans: Array<{ spans: Array<{ name: string }> }>;
        }>;
      };
      for (const rs of parsed.resourceSpans) {
        for (const ss of rs.scopeSpans) {
          for (const span of ss.spans) {
            acceptedSpanNames.push(span.name);
          }
        }
      }
      return new Response(null, { status: 204 });
    });

    await configureClientTracing({ exportIntervalMs: 15_000 });

    // Emit 24 spans with ~64 KiB attributes each (>1.5 MiB total) within a
    // single 15-second export window, then flush via shutdown.
    const largePayload = "x".repeat(64 * 1024);
    await Effect.runPromise(
      Effect.forEach(
        Array.from({ length: 24 }, (_, index) => index),
        (index) =>
          Effect.void.pipe(
            Effect.withSpan(`burst-span-${index}`, {
              attributes: { payload: largePayload },
            }),
          ),
      ).pipe(Effect.provide(ClientTracingLive)),
    );

    await __resetClientTracingForTests();

    expect(requestByteSizes.length).toBeGreaterThanOrEqual(2);
    for (const byteSize of requestByteSizes) {
      expect(byteSize).toBeLessThanOrEqual(DEFAULT_MAX_OTLP_BATCH_BYTES);
      expect(byteSize).toBeLessThanOrEqual(SERVER_MAX_OTLP_BYTES);
    }
    expect(acceptedSpanNames).toEqual(
      Array.from({ length: 24 }, (_, index) => `burst-span-${index}`),
    );
  });

  it("preserves UTF-8 multi-byte boundaries and leaves small payloads untouched", async () => {
    const smallPayload = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [{ scope: { name: "cafe-code-web" }, spans: [{ name: "small" }] }],
        },
      ],
    });
    expect(splitOtlpTracesPayloadBytes(smallPayload, 1024)).toBeNull();

    const unicodePayload = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              scope: { name: "cafe-code-web" },
              spans: Array.from({ length: 6 }, (_, index) => ({
                name: `span-${index}`,
                detail: "あ".repeat(120), // 360 UTF-8 bytes per span
              })),
            },
          ],
        },
      ],
    });

    const maxBytes = 1000;
    const chunks = splitOtlpTracesPayloadBytes(unicodePayload, maxBytes);
    expect(chunks).not.toBeNull();
    expect(chunks!.length).toBeGreaterThanOrEqual(3);

    const seenNames: string[] = [];
    for (const chunk of chunks!) {
      expect(utf8Encoder.encode(chunk).byteLength).toBeLessThanOrEqual(maxBytes);
      const parsed = JSON.parse(chunk) as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
      };
      for (const span of parsed.resourceSpans[0]!.scopeSpans[0]!.spans) {
        seenNames.push(span.name);
      }
    }
    expect(seenNames).toEqual(["span-0", "span-1", "span-2", "span-3", "span-4", "span-5"]);

    const mockFetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.has("content-length")).toBe(false);
      return new Response(null, { status: 204 });
    });
    const boundedFetch = makeByteBoundedOtlpFetch(mockFetch, maxBytes);
    const response = await boundedFetch("http://127.0.0.1:4100/api/observability/v1/traces", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(utf8Encoder.encode(unicodePayload).byteLength),
      },
      body: unicodePayload,
    });
    expect(response.status).toBe(204);
    expect(mockFetch).toHaveBeenCalledTimes(chunks!.length);
  });

  it("bounds an oversized >1 MiB span without blocking sibling spans behind HTTP 413", async () => {
    const receivedSpans: Array<{
      readonly name: string;
      readonly droppedAttributesCount?: number;
    }> = [];
    const statuses: number[] = [];

    mockFetchAppResource.mockImplementation(async (_input, init) => {
      const bodyText =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : "";
      const bodyBytes = utf8Encoder.encode(bodyText).byteLength;
      if (bodyBytes > SERVER_MAX_OTLP_BYTES) {
        statuses.push(413);
        return new Response("Payload Too Large", { status: 413 });
      }
      statuses.push(204);
      const parsed = JSON.parse(bodyText) as {
        resourceSpans: Array<{
          scopeSpans: Array<{
            spans: Array<{ name: string; droppedAttributesCount?: number }>;
          }>;
        }>;
      };
      for (const rs of parsed.resourceSpans) {
        for (const ss of rs.scopeSpans) {
          for (const span of ss.spans) {
            receivedSpans.push({
              name: span.name,
              ...(span.droppedAttributesCount !== undefined
                ? { droppedAttributesCount: span.droppedAttributesCount }
                : {}),
            });
          }
        }
      }
      return new Response(null, { status: 204 });
    });

    await configureClientTracing({ exportIntervalMs: 15_000 });

    const oversizedAttribute = "z".repeat(1_200 * 1024);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.void.pipe(
          Effect.withSpan("oversized-span", {
            attributes: { huge: oversizedAttribute },
          }),
        );
        yield* Effect.void.pipe(
          Effect.withSpan("small-sibling-span", {
            attributes: { ok: true },
          }),
        );
      }).pipe(Effect.provide(ClientTracingLive)),
    );

    await __resetClientTracingForTests();

    expect(statuses).not.toContain(413);
    expect(receivedSpans.map((span) => span.name)).toEqual([
      "oversized-span",
      "small-sibling-span",
    ]);
    expect(receivedSpans[0]?.droppedAttributesCount).toBeGreaterThanOrEqual(1);
  });

  it("resumes chunked retries after HTTP 502 without resending already-accepted chunks", async () => {
    const sentChunkPayloads: Array<{
      readonly spanNames: ReadonlyArray<string>;
      readonly status: number;
    }> = [];
    let failedSecondChunkOnce = false;

    mockFetchAppResource.mockImplementation(async (_input, init) => {
      const bodyText =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : "";
      const parsed = JSON.parse(bodyText) as {
        resourceSpans: Array<{
          scopeSpans: Array<{ spans: Array<{ name: string }> }>;
        }>;
      };
      const spanNames = parsed.resourceSpans.flatMap((rs) =>
        rs.scopeSpans.flatMap((ss) => ss.spans.map((span) => span.name)),
      );
      if (sentChunkPayloads.length === 1 && !failedSecondChunkOnce) {
        failedSecondChunkOnce = true;
        sentChunkPayloads.push({ spanNames, status: 502 });
        return new Response("Bad Gateway", { status: 502 });
      }
      sentChunkPayloads.push({ spanNames, status: 204 });
      return new Response(null, { status: 204 });
    });

    await configureClientTracing({
      exportIntervalMs: 15_000,
      maxBatchBytes: 8 * 1024,
    });

    const mediumPayload = "m".repeat(5 * 1024);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.void.pipe(
          Effect.withSpan("chunk-0-span", { attributes: { payload: mediumPayload } }),
        );
        yield* Effect.void.pipe(
          Effect.withSpan("chunk-1-span", { attributes: { payload: mediumPayload } }),
        );
      }).pipe(Effect.provide(ClientTracingLive)),
    );

    await __resetClientTracingForTests();

    expect(sentChunkPayloads).toEqual([
      { spanNames: ["chunk-0-span"], status: 204 },
      { spanNames: ["chunk-1-span"], status: 502 },
      { spanNames: ["chunk-1-span"], status: 204 },
    ]);
  });

  it("continues uploading sibling chunks even if an upstream enforces a stricter HTTP 413 cap", async () => {
    const payload = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              scope: { name: "cafe-code-web" },
              spans: [
                { name: "chunk-0", detail: "a".repeat(300) },
                { name: "chunk-1", detail: "b".repeat(50) },
              ],
            },
          ],
        },
      ],
    });
    const seen: string[] = [];
    const mockFetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const bodyText = String(init?.body ?? "");
      const parsed = JSON.parse(bodyText) as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
      };
      const name = parsed.resourceSpans[0]!.scopeSpans[0]!.spans[0]!.name;
      seen.push(name);
      if (name === "chunk-0") {
        return new Response("Payload Too Large", { status: 413 });
      }
      return new Response(null, { status: 204 });
    });

    const boundedFetch = makeByteBoundedOtlpFetch(mockFetch, 450);
    const response = await boundedFetch("http://127.0.0.1:4100/api/observability/v1/traces", {
      method: "POST",
      body: payload,
    });
    expect(response.status).toBe(204);
    expect(seen).toEqual(["chunk-0", "chunk-1"]);
  });

  it("preserves an accepted chunk when a retried sibling returns HTTP 413", async () => {
    const body = JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                { name: "first", detail: "a".repeat(300) },
                { name: "second", detail: "b".repeat(300) },
              ],
            },
          ],
        },
      ],
    });
    const mockFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 413 }));
    const boundedFetch = makeByteBoundedOtlpFetch(mockFetch, 450);
    const endpoint = "http://127.0.0.1:4100/api/observability/v1/traces";
    const request = { method: "POST", body };

    expect((await boundedFetch(endpoint, request)).status).toBe(502);
    expect((await boundedFetch(endpoint, request)).status).toBe(204);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[2]?.[1]?.body).toBe(mockFetch.mock.calls[1]?.[1]?.body);
  });
});
