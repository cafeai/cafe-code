import {
  EnvironmentId,
  ThreadId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatFileAttachment,
  type OrchestrationQueuedFollowUp,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileAttachmentRequestError } from "../attachments/fileAttachmentErrors";
import type { ComposerImageAttachment } from "../composerDraftStore";
import {
  buildServerFollowUpEnqueueAttachments,
  buildServerFollowUpUpdateAttachments,
  composerImagesFromQueuedFollowUp,
  formatServerFollowUpBlockedReason,
  serverFollowUpBlockedTone,
  persistedFollowUpImagePreviewUrl,
} from "./serverFollowUpQueue";

const PRIMARY_ENV_ID = EnvironmentId.make("env-primary");
it("shows the blocking plugin on a held follow-up without displaying arbitrary server text", () => {
  expect(
    formatServerFollowUpBlockedReason("policy-denied", "policy-denied:quiet-hours", "en"),
  ).toBe("The quiet-hours plugin blocked this prompt.");
  expect(formatServerFollowUpBlockedReason("policy-denied", "untrusted error body", "en")).toBe(
    "A server plugin blocked this prompt.",
  );
  expect(serverFollowUpBlockedTone("policy-denied")).toBe("error");
});
const REMOTE_A_ENV_ID = EnvironmentId.make("env-remote-a");
const REMOTE_B_ENV_ID = EnvironmentId.make("env-remote-b");
const REMOTE_RELAY_ENV_ID = EnvironmentId.make("env-remote-relay");

interface MockSavedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
  readonly transport?: "relay";
}

const mocks = vi.hoisted(() => ({
  primaryEnvironment: {
    value: null as {
      readonly environmentId: EnvironmentId;
      readonly httpBaseUrl: string;
    } | null,
  },
  savedEnvironments: new Map<EnvironmentId, MockSavedEnvironment>(),
  bearerTokens: new Map<EnvironmentId, string | null>(),
  readBearerToken: vi.fn<(environmentId: EnvironmentId) => Promise<string | null>>(),
  fetchAppResource: vi.fn<typeof globalThis.fetch>(),
}));

vi.mock("../environments/primary", () => ({
  getPrimaryKnownEnvironment: () =>
    mocks.primaryEnvironment.value
      ? {
          environmentId: mocks.primaryEnvironment.value.environmentId,
          source: "desktop-managed" as const,
          target: {
            httpBaseUrl: mocks.primaryEnvironment.value.httpBaseUrl,
            wsBaseUrl: mocks.primaryEnvironment.value.httpBaseUrl.replace(/^http/, "ws"),
          },
        }
      : null,
}));

function getBaseUrl(environmentId: EnvironmentId): string | null {
  if (mocks.primaryEnvironment.value?.environmentId === environmentId) {
    return mocks.primaryEnvironment.value.httpBaseUrl;
  }
  return mocks.savedEnvironments.get(environmentId)?.httpBaseUrl ?? null;
}

vi.mock("../environments/runtime/catalog", () => {
  return {
    getEnvironmentHttpBaseUrl: getBaseUrl,
    listSavedEnvironmentRecords: () => Array.from(mocks.savedEnvironments.values()),
    readSavedEnvironmentBearerToken: (environmentId: EnvironmentId) =>
      mocks.readBearerToken(environmentId),
    resolveEnvironmentHttpUrl: (input: {
      readonly environmentId: EnvironmentId;
      readonly pathname: string;
      readonly searchParams?: Record<string, string>;
    }) => {
      const base = getBaseUrl(input.environmentId);
      if (!base) {
        throw new Error(`Unknown environment ${input.environmentId}`);
      }
      const url = new URL(base);
      url.pathname = input.pathname;
      if (input.searchParams) {
        url.search = new URLSearchParams(input.searchParams).toString();
      }
      return url.toString();
    },
  };
});

vi.mock("../environments/relay/active", () => ({
  fetchAppResource: (...args: Parameters<typeof globalThis.fetch>) =>
    mocks.fetchAppResource(...args),
  readPrimaryRelay: () => undefined,
  relayForUrl: (input: string | URL) =>
    new URL(input).hostname.endsWith(".cafecode-relay.invalid") ? {} : undefined,
}));

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function makePersistedQueuedImage(input: {
  id: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}): OrchestrationQueuedFollowUp["attachments"][number] {
  return {
    type: "image",
    id: input.id,
    name: input.name ?? `${input.id}.png`,
    mimeType: input.mimeType ?? "image/png",
    sizeBytes: input.sizeBytes ?? 4,
  };
}

function makeFileAttachment(id: string, name: string): ChatFileAttachment {
  return {
    type: "file",
    id,
    name,
    mimeType: "text/plain",
    sizeBytes: 12,
  };
}

const PNG_BYTES_A = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BYTES_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

describe("serverFollowUpQueue persisted image recovery", () => {
  let rawFetchSpy: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
  let fileReaderReadSpy: ReturnType<typeof vi.fn<(blob: Blob) => void>>;

  beforeEach(() => {
    mocks.primaryEnvironment.value = {
      environmentId: PRIMARY_ENV_ID,
      httpBaseUrl: "http://127.0.0.1:3773",
    };
    mocks.savedEnvironments.clear();
    mocks.savedEnvironments.set(REMOTE_A_ENV_ID, {
      environmentId: REMOTE_A_ENV_ID,
      httpBaseUrl: "https://remote-a.example",
    });
    mocks.savedEnvironments.set(REMOTE_B_ENV_ID, {
      environmentId: REMOTE_B_ENV_ID,
      httpBaseUrl: "https://remote-b.example",
    });
    mocks.savedEnvironments.set(REMOTE_RELAY_ENV_ID, {
      environmentId: REMOTE_RELAY_ENV_ID,
      httpBaseUrl: "https://host-1.cafecode-relay.invalid",
      transport: "relay",
    });

    mocks.bearerTokens.clear();
    mocks.bearerTokens.set(REMOTE_A_ENV_ID, "bearer-token-remote-a");
    mocks.bearerTokens.set(REMOTE_B_ENV_ID, "bearer-token-remote-b");
    mocks.bearerTokens.set(REMOTE_RELAY_ENV_ID, "bearer-token-relay-host-1");

    mocks.readBearerToken.mockReset();
    mocks.readBearerToken.mockImplementation(
      async (environmentId) => mocks.bearerTokens.get(environmentId) ?? null,
    );
    mocks.fetchAppResource.mockReset();

    rawFetchSpy = vi.fn(() => {
      throw new Error("Raw global fetch must not be used for persisted follow-up attachments.");
    });
    vi.stubGlobal("fetch", rawFetchSpy);
    vi.stubGlobal("window", {
      location: { origin: "http://127.0.0.1:3773", href: "http://127.0.0.1:3773/" },
    });

    fileReaderReadSpy = vi.fn();
    class TestFileReader {
      result: string | ArrayBuffer | null = null;
      error: DOMException | null = null;
      private readonly listeners = new Map<string, Array<() => void>>();

      addEventListener(type: string, listener: () => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }

      readAsDataURL(blob: Blob): void {
        fileReaderReadSpy(blob);
        void blob.arrayBuffer().then(
          (buffer) => {
            const mime = blob.type || "application/octet-stream";
            this.result = `data:${mime};base64,${encodeBytesBase64(new Uint8Array(buffer))}`;
            for (const listener of this.listeners.get("load") ?? []) {
              listener();
            }
          },
          () => {
            for (const listener of this.listeners.get("error") ?? []) {
              listener();
            }
          },
        );
      }
    }
    vi.stubGlobal("FileReader", TestFileReader);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams 32 large images in order without encoding or retaining temporary files", async () => {
    const target = { environmentId: PRIMARY_ENV_ID, threadId: ThreadId.make("chat-a") };
    // Model the sizes without allocating a 250 MiB fixture. The mock endpoint
    // observes the exact File body and supplies the server's provisional ACK.
    const images: ComposerImageAttachment[] = Array.from({ length: 32 }, (_, index) => {
      const file = new File([PNG_BYTES_A], `plot-${index}.png`, { type: "image/png" });
      Object.defineProperty(file, "size", { value: (index < 26 ? 8 : 7) * 1024 * 1024 });
      return {
        type: "image",
        id: `local-${index}`,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
        previewUrl: "blob:preview",
      };
    });
    let active = 0;
    let next = 0;
    mocks.fetchAppResource.mockImplementation(async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:3773/api/attachments");
      expect(new Headers(init?.headers).get("x-cafe-thread-id")).toBe("chat-a");
      const index = next++;
      const source = images[index]!;
      expect(init?.body).toBe(source.file);
      expect(++active).toBe(1);
      await Promise.resolve();
      active--;
      return Response.json(
        {
          type: "file",
          id: `upload-${index}`,
          name: source.name,
          mimeType: source.mimeType,
          sizeBytes: source.sizeBytes,
        },
        {
          headers: { "x-cafe-attachment-lifecycle": "provisional-v1" },
        },
      );
    });
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("too-large"),
    );
    expect(mocks.fetchAppResource).not.toHaveBeenCalled();
    const uploads = await buildServerFollowUpEnqueueAttachments(images, [], {
      streamTarget: target,
    });
    expect(uploads).toEqual(
      images.map((image, index) => ({
        type: "image-upload",
        id: `upload-${index}`,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      })),
    );
    expect(next).toBe(32);
    // Editing a server queue row must leave its existing images in place.
    next = 0;
    const [existing] = composerImagesFromQueuedFollowUp(PRIMARY_ENV_ID, [
      makePersistedQueuedImage({ id: "stored" }),
    ]);
    const edited = await buildServerFollowUpUpdateAttachments(
      [images[0]!, existing!, ...images.slice(1, 10)],
      [],
      target,
    );
    expect(edited[1]).toMatchObject({ type: "image", id: "stored" });
    expect(next).toBe(10);
    expect(fileReaderReadSpy).not.toHaveBeenCalled();
  });

  it("recovers primary persisted images via fetchAppResource with cookies only and no bearer token", async () => {
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(PNG_BYTES_A, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const images = composerImagesFromQueuedFollowUp(PRIMARY_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-local-1",
        name: "local.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
      }),
    ]);
    expect(images[0]?.persistedEnvironmentId).toBe(PRIMARY_ENV_ID);

    const uploads = await buildServerFollowUpEnqueueAttachments(images, []);

    expect(rawFetchSpy).not.toHaveBeenCalled();
    expect(mocks.readBearerToken).not.toHaveBeenCalled();
    expect(mocks.fetchAppResource).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchAppResource.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:3773/attachments/att-local-1");
    expect(init?.credentials).toBe("include");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(uploads).toEqual([
      {
        type: "image",
        name: "local.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
        dataUrl: `data:image/png;base64,${encodeBytesBase64(PNG_BYTES_A)}`,
      },
    ]);
  });

  it("isolates remote direct, remote relay, and local credentials per environment", async () => {
    mocks.fetchAppResource.mockImplementation(async (input) => {
      const target = String(input);
      if (target.startsWith("https://remote-a.example/attachments/")) {
        return new Response(PNG_BYTES_A, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (target.startsWith("https://remote-b.example/attachments/")) {
        return new Response(PNG_BYTES_B, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (target.startsWith("https://host-1.cafecode-relay.invalid/attachments/")) {
        return new Response(JPEG_BYTES, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response(PNG_BYTES_A, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });

    const remoteAImages = composerImagesFromQueuedFollowUp(REMOTE_A_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-a",
        name: "a.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
      }),
    ]);
    const remoteBImages = composerImagesFromQueuedFollowUp(REMOTE_B_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-b",
        name: "b.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_B.byteLength,
      }),
    ]);
    const relayImages = composerImagesFromQueuedFollowUp(REMOTE_RELAY_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-relay",
        name: "relay.jpg",
        mimeType: "image/jpeg",
        sizeBytes: JPEG_BYTES.byteLength,
      }),
    ]);
    const primaryImages = composerImagesFromQueuedFollowUp(PRIMARY_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-local",
        name: "local.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
      }),
    ]);

    const [uploadsA, uploadsB, uploadsRelay, uploadsPrimary] = await Promise.all([
      buildServerFollowUpEnqueueAttachments(remoteAImages, []),
      buildServerFollowUpEnqueueAttachments(remoteBImages, []),
      buildServerFollowUpEnqueueAttachments(relayImages, []),
      buildServerFollowUpEnqueueAttachments(primaryImages, []),
    ]);

    expect(rawFetchSpy).not.toHaveBeenCalled();
    expect(mocks.fetchAppResource).toHaveBeenCalledTimes(4);

    const callsByUrl = new Map(
      mocks.fetchAppResource.mock.calls.map(([url, init]) => [String(url), init]),
    );
    const callA = callsByUrl.get("https://remote-a.example/attachments/att-a");
    const callB = callsByUrl.get("https://remote-b.example/attachments/att-b");
    const callRelay = callsByUrl.get("https://host-1.cafecode-relay.invalid/attachments/att-relay");
    const callPrimary = callsByUrl.get("http://127.0.0.1:3773/attachments/att-local");

    expect(callA?.credentials).toBe("omit");
    expect(callA?.redirect).toBe("error");
    expect(new Headers(callA?.headers).get("authorization")).toBe("Bearer bearer-token-remote-a");

    expect(callB?.credentials).toBe("omit");
    expect(callB?.redirect).toBe("error");
    expect(new Headers(callB?.headers).get("authorization")).toBe("Bearer bearer-token-remote-b");

    expect(callRelay?.credentials).toBe("omit");
    expect(callRelay?.redirect).toBe("error");
    expect(new Headers(callRelay?.headers).get("authorization")).toBe(
      "Bearer bearer-token-relay-host-1",
    );

    expect(callPrimary?.credentials).toBe("include");
    expect(callPrimary?.redirect).toBe("error");
    expect(new Headers(callPrimary?.headers).get("authorization")).toBeNull();

    expect(uploadsA[0]).toMatchObject({
      type: "image",
      name: "a.png",
      dataUrl: `data:image/png;base64,${encodeBytesBase64(PNG_BYTES_A)}`,
    });
    expect(uploadsB[0]).toMatchObject({
      type: "image",
      name: "b.png",
      dataUrl: `data:image/png;base64,${encodeBytesBase64(PNG_BYTES_B)}`,
    });
    expect(uploadsRelay[0]).toMatchObject({
      type: "image",
      name: "relay.jpg",
      mimeType: "image/jpeg",
      dataUrl: `data:image/jpeg;base64,${encodeBytesBase64(JPEG_BYTES)}`,
    });
    expect(uploadsPrimary[0]).toMatchObject({
      type: "image",
      name: "local.png",
      dataUrl: `data:image/png;base64,${encodeBytesBase64(PNG_BYTES_A)}`,
    });
  });

  it("ignores tampered previewUrl when persistedEnvironmentId is set and rejects cross-environment mismatches", async () => {
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(PNG_BYTES_A, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const [image] = composerImagesFromQueuedFollowUp(REMOTE_A_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-owned",
        name: "owned.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
      }),
    ]);
    const tampered: ComposerImageAttachment = {
      ...image!,
      previewUrl: "https://attacker.example/attachments/att-owned",
    };

    // Explicit target environment mismatch fails closed without fetching.
    await expect(
      buildServerFollowUpEnqueueAttachments([tampered], [], {
        environmentId: PRIMARY_ENV_ID,
      }),
    ).rejects.toEqual(new FileAttachmentRequestError("environment-unavailable"));
    expect(mocks.fetchAppResource).not.toHaveBeenCalled();

    // Without conflicting target, canonical environment transport URL is used (never attacker previewUrl).
    await buildServerFollowUpEnqueueAttachments([tampered], []);
    expect(mocks.fetchAppResource).toHaveBeenCalledTimes(1);
    expect(mocks.fetchAppResource.mock.calls[0]?.[0]).toBe(
      "https://remote-a.example/attachments/att-owned",
    );
  });

  it("resolves legacy persisted images without persistedEnvironmentId only for exact known origins and fails closed otherwise", async () => {
    mocks.fetchAppResource
      .mockResolvedValueOnce(
        new Response(PNG_BYTES_A, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(PNG_BYTES_B, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );

    const makeLegacyPersisted = (id: string, previewUrl: string): ComposerImageAttachment => ({
      type: "image",
      id,
      persistedAttachmentId: id,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: PNG_BYTES_A.byteLength,
      previewUrl,
      file: new File([], `${id}.png`, { type: "image/png" }),
    });

    await buildServerFollowUpEnqueueAttachments(
      [
        makeLegacyPersisted("legacy-local", "/attachments/legacy-local"),
        makeLegacyPersisted(
          "legacy-remote",
          persistedFollowUpImagePreviewUrl(REMOTE_A_ENV_ID, "legacy-remote"),
        ),
      ],
      [],
    );

    expect(mocks.fetchAppResource).toHaveBeenCalledTimes(2);
    expect(mocks.fetchAppResource.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:3773/attachments/legacy-local",
    );
    expect(mocks.fetchAppResource.mock.calls[0]?.[1]?.credentials).toBe("include");
    expect(mocks.fetchAppResource.mock.calls[1]?.[0]).toBe(
      "https://remote-a.example/attachments/legacy-remote",
    );
    expect(mocks.fetchAppResource.mock.calls[1]?.[1]?.credentials).toBe("omit");
    expect(
      new Headers(mocks.fetchAppResource.mock.calls[1]?.[1]?.headers).get("authorization"),
    ).toBe("Bearer bearer-token-remote-a");

    mocks.fetchAppResource.mockClear();
    fileReaderReadSpy.mockClear();

    for (const invalidUrl of [
      "https://unknown.example/attachments/bad-origin",
      "https://user:pass@remote-a.example/attachments/bad-creds",
      "https://remote-a.example/attachments/bad-query?extra=1",
      "https://remote-a.example/api/other/bad-path",
      "blob:http://127.0.0.1:3773/not-persisted",
    ]) {
      await expect(
        buildServerFollowUpEnqueueAttachments([makeLegacyPersisted("bad-id", invalidUrl)], []),
      ).rejects.toEqual(new FileAttachmentRequestError("environment-unavailable"));
    }

    // Ambiguous duplicate saved origins without persistedEnvironmentId fail closed.
    mocks.savedEnvironments.set(EnvironmentId.make("env-remote-dup"), {
      environmentId: EnvironmentId.make("env-remote-dup"),
      httpBaseUrl: "https://remote-a.example",
    });
    await expect(
      buildServerFollowUpEnqueueAttachments(
        [makeLegacyPersisted("ambiguous", "https://remote-a.example/attachments/ambiguous")],
        [],
      ),
    ).rejects.toEqual(new FileAttachmentRequestError("environment-unavailable"));

    expect(mocks.fetchAppResource).not.toHaveBeenCalled();
    expect(fileReaderReadSpy).not.toHaveBeenCalled();
  });

  it("fails closed when a saved remote bearer token is missing", async () => {
    mocks.bearerTokens.set(REMOTE_A_ENV_ID, null);
    const images = composerImagesFromQueuedFollowUp(REMOTE_A_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-no-bearer",
        sizeBytes: PNG_BYTES_A.byteLength,
      }),
    ]);

    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("environment-unavailable"),
    );
    expect(mocks.fetchAppResource).not.toHaveBeenCalled();
    expect(fileReaderReadSpy).not.toHaveBeenCalled();
  });

  it.each([
    [401, "owner-access"],
    [403, "owner-access"],
    [404, "unavailable"],
    [413, "too-large"],
    [429, "busy"],
    [500, "transfer-failed"],
  ] as const)(
    "rejects HTTP %i before converting response body to File and strips raw remote error text",
    async (status, expectedCode) => {
      const response = new Response("<html>private /secret/path error</html>", {
        status,
        headers: { "content-type": "text/html" },
      });
      const cancelSpy = vi.spyOn(response.body!, "cancel");
      mocks.fetchAppResource.mockResolvedValueOnce(response);

      const images = composerImagesFromQueuedFollowUp(REMOTE_A_ENV_ID, [
        makePersistedQueuedImage({
          id: `att-http-${status}`,
          sizeBytes: PNG_BYTES_A.byteLength,
        }),
      ]);

      let caught: unknown;
      try {
        await buildServerFollowUpEnqueueAttachments(images, []);
      } catch (error) {
        caught = error;
      }

      expect(caught).toEqual(new FileAttachmentRequestError(expectedCode));
      expect(caught).toBeInstanceOf(Error);
      if (caught instanceof Error) {
        expect(caught.message).not.toContain("/secret/path");
      }
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(fileReaderReadSpy).not.toHaveBeenCalled();
    },
  );

  it("rejects 204, non-image 200 responses, empty bodies, oversized responses, and network failures before File conversion", async () => {
    const images = composerImagesFromQueuedFollowUp(REMOTE_A_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-invalid",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
      }),
    ]);

    // 204 No Content
    mocks.fetchAppResource.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("unavailable"),
    );

    // 200 HTML login/proxy page
    const htmlResponse = new Response("<html>Sign in</html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    const htmlCancel = vi.spyOn(htmlResponse.body!, "cancel");
    mocks.fetchAppResource.mockResolvedValueOnce(htmlResponse);
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("unavailable"),
    );
    expect(htmlCancel).toHaveBeenCalledTimes(1);

    // 200 JSON error body
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "not found" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("unavailable"),
    );

    // 200 empty body
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(new Uint8Array(), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("unavailable"),
    );

    // 200 oversized Content-Length header
    const oversizedHeaderResponse = new Response(PNG_BYTES_A, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1),
      },
    });
    const oversizedHeaderCancel = vi.spyOn(oversizedHeaderResponse.body!, "cancel");
    mocks.fetchAppResource.mockResolvedValueOnce(oversizedHeaderResponse);
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("too-large"),
    );
    expect(oversizedHeaderCancel).toHaveBeenCalledTimes(1);

    // 200 oversized streamed body without Content-Length
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 11; index += 1) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(oversizedStream, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("too-large"),
    );

    // Network rejection
    mocks.fetchAppResource.mockRejectedValueOnce(new Error("ECONNRESET private host detail"));
    await expect(buildServerFollowUpEnqueueAttachments(images, [])).rejects.toEqual(
      new FileAttachmentRequestError("transfer-failed"),
    );

    expect(fileReaderReadSpy).not.toHaveBeenCalled();
  });

  it("recovers legacy application/octet-stream image attachments using recorded image MIME type", async () => {
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(JPEG_BYTES, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
    );

    const images = composerImagesFromQueuedFollowUp(PRIMARY_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-legacy-bin",
        name: "photo.jpg",
        mimeType: "image/jpeg",
        sizeBytes: JPEG_BYTES.byteLength,
      }),
    ]);

    const uploads = await buildServerFollowUpEnqueueAttachments(images, []);
    expect(uploads).toEqual([
      {
        type: "image",
        name: "photo.jpg",
        mimeType: "image/jpeg",
        sizeBytes: JPEG_BYTES.byteLength,
        dataUrl: `data:image/jpeg;base64,${encodeBytesBase64(JPEG_BYTES)}`,
      },
    ]);
  });

  it("preserves exact attachment order under out-of-order resolution and stays recoverable after transient failure", async () => {
    let resolveFirst!: (response: Response) => void;
    let siblingSignal: AbortSignal | undefined;

    const [firstPersisted, secondPersisted] = composerImagesFromQueuedFollowUp(REMOTE_A_ENV_ID, [
      makePersistedQueuedImage({
        id: "att-order-1",
        name: "first.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
      }),
      makePersistedQueuedImage({
        id: "att-order-3",
        name: "third.jpg",
        mimeType: "image/jpeg",
        sizeBytes: JPEG_BYTES.byteLength,
      }),
    ]);
    const localMiddleFile = new File([PNG_BYTES_B], "second-local.png", { type: "image/png" });
    const localMiddle: ComposerImageAttachment = {
      type: "image",
      id: "local-middle",
      name: "second-local.png",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES_B.byteLength,
      previewUrl: "blob:local-middle",
      file: localMiddleFile,
    };
    const images: ComposerImageAttachment[] = [firstPersisted!, localMiddle, secondPersisted!];
    const files: ChatFileAttachment[] = [
      makeFileAttachment("file-1", "alpha.txt"),
      makeFileAttachment("file-2", "beta.txt"),
    ];

    // First attempt: first persisted image fails with 503 while second is still pending.
    mocks.fetchAppResource.mockImplementation((input, init) => {
      const target = String(input);
      if (target.endsWith("/att-order-1")) {
        return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
      }
      siblingSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });

    await expect(buildServerFollowUpEnqueueAttachments(images, files)).rejects.toEqual(
      new FileAttachmentRequestError("transfer-failed"),
    );
    expect(siblingSignal?.aborted).toBe(true);
    // Inputs remain intact and unmutated for retry recovery.
    expect(images.map((image) => image.id)).toEqual(["att-order-1", "local-middle", "att-order-3"]);
    expect(images[0]?.persistedAttachmentId).toBe("att-order-1");
    expect(images[0]?.persistedEnvironmentId).toBe(REMOTE_A_ENV_ID);

    // Retry attempt: third image resolves BEFORE first image; output still keeps exact order.
    mocks.fetchAppResource.mockReset();
    mocks.fetchAppResource.mockImplementation((input) => {
      const target = String(input);
      if (target.endsWith("/att-order-1")) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        new Response(JPEG_BYTES, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      );
    });

    const retryPromise = buildServerFollowUpEnqueueAttachments(images, files);
    await vi.waitFor(() => expect(resolveFirst).toBeTypeOf("function"));
    resolveFirst(
      new Response(PNG_BYTES_A, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const recovered = await retryPromise;
    expect(recovered).toEqual([
      {
        type: "image",
        name: "first.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_A.byteLength,
        dataUrl: `data:image/png;base64,${encodeBytesBase64(PNG_BYTES_A)}`,
      },
      {
        type: "image",
        name: "second-local.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES_B.byteLength,
        dataUrl: `data:image/png;base64,${encodeBytesBase64(PNG_BYTES_B)}`,
      },
      {
        type: "image",
        name: "third.jpg",
        mimeType: "image/jpeg",
        sizeBytes: JPEG_BYTES.byteLength,
        dataUrl: `data:image/jpeg;base64,${encodeBytesBase64(JPEG_BYTES)}`,
      },
      files[0],
      files[1],
    ]);
  });
});
