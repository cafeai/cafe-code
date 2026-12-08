import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import { describe, expect, it, vi } from "vitest";
import { readOpenCodeMessageRole } from "./opencodeMessageRole.ts";

const owner = { sessionId: "ses_fixture", messageId: "msg_fixture", directory: process.cwd() };
const read = (fetchResponse: (request: Request) => Promise<Response>, scope = owner) =>
  readOpenCodeMessageRole(
    {
      ...scope,
      signal: new AbortController().signal,
      client: createOpencodeClient({ baseUrl: "http://127.0.0.1:12345", throwOnError: true }),
    },
    fetchResponse,
  );

describe("bounded OpenCode role recovery through the actual v2 SDK", () => {
  it("issues only the exact scoped GET and admits only its own message's role", async () => {
    const fetchResponse = vi.fn((request: Request) => {
      const url = new URL(request.url);
      expect(request.method).toBe("GET");
      expect(request.redirect).toBe("error");
      expect(url.pathname).toBe("/session/ses_fixture/message/msg_fixture");
      expect(url.searchParams.get("directory")).toBe(owner.directory);
      return Promise.resolve(
        Response.json({
          info: { id: owner.messageId, sessionID: owner.sessionId, role: "assistant" },
          parts: [{ type: "tool", state: { output: "private tool history" } }],
        }),
      );
    });
    await expect(read(fetchResponse)).resolves.toBe("assistant");
    await expect(read(fetchResponse, { ...owner, messageId: ".." })).resolves.toBeUndefined();
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    await expect(
      read(async () =>
        Response.json({
          info: { id: "msg_other", sessionID: owner.sessionId, role: "assistant" },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it.each(["oversized-declared", "oversized-streamed", "opaque-http-error"] as const)(
    "cancels a %s response before accepting role evidence",
    async (kind) => {
      const cancel = vi.fn();
      // Emit without EOF so merely dropping the stream cannot pass the test.
      const bytes = new Uint8Array(1_048_577);
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(bytes);
      });
      await expect(
        read(
          async () =>
            new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
              status: kind === "opaque-http-error" ? 403 : 200,
              headers: kind === "oversized-declared" ? { "content-length": "2097153" } : {},
            }),
        ),
      ).resolves.toBeUndefined();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(pull).toHaveBeenCalledTimes(kind === "oversized-streamed" ? 2 : 0);
    },
  );
});
