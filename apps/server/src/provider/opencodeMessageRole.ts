import type { OpencodeClient } from "@opencode-ai/sdk/v2";

export const OPENCODE_MESSAGE_ROLE_READ_MS = 2_500;
const MAX_ROLE_RESPONSE_BYTES = 2 * 1024 * 1024;

export type OpenCodeMessageRole = "assistant" | "user";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The v2 SDK's exact-message GET returns { info, parts }. In the pinned
 * upstream MessageV2.get, the lookup binds message_id AND session_id. Cafe
 * needs only that row's role; its stored text, tools and signatures cannot
 * substitute for the bytes already observed in this turn's event stream. */
export async function readOpenCodeMessageRole(
  input: {
    readonly client: OpencodeClient;
    readonly sessionId: string;
    readonly messageId: string;
    readonly directory: string;
    readonly signal: AbortSignal;
  },
  fetchResponse: (request: Request) => Promise<Response> = fetch,
): Promise<OpenCodeMessageRole | undefined> {
  // Scope the new native read to ordinary opaque message ids. In particular
  // dot segments must never become URL navigation when the SDK builds the path.
  if (
    !/^[a-zA-Z0-9_-]{1,512}$/u.test(input.messageId) ||
    input.sessionId === "." ||
    input.sessionId === ".."
  )
    return undefined;
  try {
    const response = await input.client.session.message(
      { sessionID: input.sessionId, messageID: input.messageId, directory: input.directory },
      {
        signal: input.signal,
        redirect: "error",
        parseAs: "stream",
        // The SDK otherwise reads even a non-2xx response into an unbounded
        // string before delivering its error. Retire that body at the boundary.
        fetch: async (request) => {
          // The installed SDK constructs one Request before making this call.
          // An alternate input shape lacks the joined signal and redirect mode.
          if (!(request instanceof Request))
            throw new Error("OpenCode message role is unavailable.");
          const received = await fetchResponse(request);
          if (received.status !== 200) {
            await received.body?.cancel();
            throw new Error("OpenCode message role is unavailable.");
          }
          return received;
        },
      },
    );
    const body = response.response.body;
    if (!body) return undefined;
    const declaredLength = response.response.headers.get("content-length");
    if (
      response.response.status !== 200 ||
      (declaredLength !== null && Number(declaredLength) > MAX_ROLE_RESPONSE_BYTES)
    ) {
      await body.cancel();
      return undefined;
    }

    const reader = body.getReader();
    let drained = false;
    let length = 0;
    const bytes = new Uint8Array(MAX_ROLE_RESPONSE_BYTES);
    try {
      for (;;) {
        input.signal.throwIfAborted();
        const next = await reader.read();
        if (next.done) {
          drained = true;
          break;
        }
        if (next.value.byteLength > bytes.length - length) return undefined;
        bytes.set(next.value, length);
        length += next.value.byteLength;
      }
    } finally {
      if (!drained) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    input.signal.throwIfAborted();
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    );
    const info = record(record(parsed)?.info);
    return info?.id === input.messageId &&
      info.sessionID === input.sessionId &&
      (info.role === "assistant" || info.role === "user")
      ? info.role
      : undefined;
  } catch {
    // Request, response, parse and abort errors are all inconclusive. None is
    // suitable for diagnostics; they can contain paths, headers and transcripts.
    return undefined;
  }
}
