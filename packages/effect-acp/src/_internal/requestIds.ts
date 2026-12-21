import * as RpcSerialization from "effect/unstable/rpc/RpcSerialization";
import type * as RpcMessage from "effect/unstable/rpc/RpcMessage";

type Message = RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded;

interface PendingBatch {
  readonly ids: ReadonlyArray<number>;
  readonly responses: Map<number, string>;
}

interface InboundRequest {
  readonly wireId: string | number;
  readonly key: string;
  batch: PendingBatch | undefined;
  settled: boolean;
}

const textDecoder = new TextDecoder();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function normalizeNativeError(value: unknown): unknown {
  if (
    !isRecord(value) ||
    value.jsonrpc !== "2.0" ||
    (typeof value.id !== "string" && !Number.isSafeInteger(value.id)) ||
    "method" in value ||
    "result" in value ||
    !isRecord(value.error) ||
    "_tag" in value.error ||
    !Number.isSafeInteger(value.error.code) ||
    typeof value.error.message !== "string"
  ) {
    return value;
  }
  // Effect's generic JSON-RPC codec treats untagged error objects as
  // defects. Native ACP sends standard JSON-RPC errors and expects the
  // caller to handle their code as a request failure. Keep the code only.
  const error = { code: value.error.code, message: "Native ACP request failed." };
  return {
    jsonrpc: value.jsonrpc,
    id: value.id,
    error: { ...error, _tag: "Cause", data: [{ _tag: "Fail", error }] },
  };
}

/** Keep callback aliases numeric and private. Effect preserves wire types now,
 * but treats an empty ID as a notification. An ACP peer can legitimately use
 * "", "7", "007" and 7 in one batch and must get each exact identity back.
 * The transport independently enforces its byte limit before parsing.
 */
export function makeAcpRequestIdParser(maxPendingRequests: number, maxBufferSize?: number) {
  const parser = RpcSerialization.ndJsonRpc(
    maxBufferSize === undefined ? {} : { maxBufferSize },
  ).makeUnsafe();
  const inbound = new Map<number, InboundRequest>();
  const wireIds = new Set<string>();
  let nextAlias = -1;

  const releaseInbound = (internalId: number): void => {
    const entry = inbound.get(internalId);
    if (!entry) return;
    inbound.delete(internalId);
    wireIds.delete(entry.key);
  };

  const admit = (
    value: unknown,
  ): { readonly value: unknown; readonly internalId: number | undefined } => {
    if (
      !isRecord(value) ||
      typeof value.method !== "string" ||
      value.id === undefined ||
      value.id === null
    )
      return { value, internalId: undefined };
    const wireId = value.id;
    if (
      (typeof wireId === "string" && wireId.length > 1024) ||
      (typeof wireId !== "string" && !(typeof wireId === "number" && Number.isFinite(wireId)))
    )
      throw new Error("Invalid ACP request ID.");
    const key = JSON.stringify([typeof wireId, wireId]);
    if (wireIds.has(key)) throw new Error("Duplicate pending ACP request ID.");
    if (inbound.size >= maxPendingRequests)
      throw new Error("Too many pending ACP callback requests.");
    let internalId =
      typeof wireId === "number" && Number.isSafeInteger(wireId) ? wireId : undefined;
    if (internalId === undefined || inbound.has(internalId)) {
      while (inbound.has(nextAlias)) nextAlias--;
      if (!Number.isSafeInteger(nextAlias)) throw new Error("ACP request ID space exhausted.");
      internalId = nextAlias--;
    }
    inbound.set(internalId, { wireId, key, batch: undefined, settled: false });
    wireIds.add(key);
    return { value: { ...value, id: internalId }, internalId };
  };

  return {
    decode(line: string) {
      // Decode JSON-RPC batch elements individually so Effect's ndJsonRpc
      // never counts notifications (id: "") as expected replies, and track
      // batch correlation only for admitted requests with non-null IDs.
      if (line.trimStart().startsWith("[")) {
        const batch = JSON.parse(line) as unknown;
        if (!Array.isArray(batch)) {
          throw new Error("Invalid ACP batch.");
        }
        const messages: Array<Message> = [];
        const batchRequestIds: Array<number> = [];
        try {
          for (const value of batch) {
            if (Array.isArray(value)) {
              throw new Error("Invalid ACP batch item.");
            }
            const admitted = admit(value);
            if (admitted.internalId !== undefined) {
              batchRequestIds.push(admitted.internalId);
            }
            const normalized = normalizeNativeError(admitted.value);
            const decoded = parser.decode(
              `${JSON.stringify(normalized)}\n`,
            ) as ReadonlyArray<Message>;
            if (
              decoded[0]?._tag === "Request" &&
              decoded[0].id !== "" &&
              admitted.internalId === undefined
            ) {
              throw new Error("Invalid ACP request.");
            }
            messages.push(...decoded);
          }
        } catch (error) {
          for (const id of batchRequestIds) {
            releaseInbound(id);
          }
          throw error;
        }
        if (batchRequestIds.length > 1) {
          const pendingBatch: PendingBatch = {
            ids: batchRequestIds,
            responses: new Map(),
          };
          for (const id of batchRequestIds) {
            const entry = inbound.get(id);
            if (entry) {
              entry.batch = pendingBatch;
            }
          }
        }
        return messages;
      }
      const messages = parser.decode(line) as ReadonlyArray<Message>;
      const request = messages[0];
      if (
        request?._tag === "Exit" &&
        request.exit._tag === "Failure" &&
        request.exit.cause.length === 1 &&
        request.exit.cause[0]?._tag === "Die"
      ) {
        // Leave existing Effect-branded failures and all ordinary traffic on
        // their original path. Only candidate native errors need a second read.
        const wire = JSON.parse(line) as unknown;
        const normalized = normalizeNativeError(wire);
        return normalized === wire
          ? messages
          : (parser.decode(`${JSON.stringify(normalized)}\n`) as ReadonlyArray<Message>);
      }
      if (request?._tag !== "Request" || request.isNotification) return messages;
      const wire = JSON.parse(line) as unknown;
      if (isRecord(wire) && wire.id === null) return messages;
      const { internalId } = admit(wire);
      if (internalId === undefined) throw new Error("Invalid ACP request.");
      return [{ ...request, id: internalId }];
    },
    encode(message: Message) {
      const encoded = parser.encode(message);
      if (encoded && message._tag === "Request" && message.id === "") {
        // JSON-RPC notifications omit the id entirely. An empty string is a
        // request ID to native ACP peers, so session/cancel would be ignored.
        const notification = JSON.parse(
          typeof encoded === "string" ? encoded : textDecoder.decode(encoded),
        ) as Record<string, unknown>;
        delete notification.id;
        return `${JSON.stringify(notification)}\n`;
      }
      if (!encoded || (message._tag !== "Exit" && message._tag !== "Chunk")) return encoded;
      if (typeof message.requestId !== "number") return encoded;
      const request = inbound.get(message.requestId);
      if (!request) return encoded;
      if (request.settled) return undefined;
      const text = typeof encoded === "string" ? encoded : textDecoder.decode(encoded);
      const wire = JSON.parse(text.trimEnd()) as unknown;
      if (!isRecord(wire) || typeof wire.method === "string") return encoded;
      const restoredLine = `${JSON.stringify({ ...wire, id: request.wireId })}\n`;
      if (message._tag === "Chunk" || wire.chunk === true) {
        return restoredLine;
      }
      if (!request.batch) {
        releaseInbound(message.requestId);
        return restoredLine;
      }
      request.settled = true;
      const batch = request.batch;
      batch.responses.set(message.requestId, restoredLine);
      if (batch.responses.size < batch.ids.length) return undefined;
      const lines: Array<string> = [];
      for (const id of batch.ids) {
        const responseLine = batch.responses.get(id);
        if (responseLine !== undefined) {
          lines.push(responseLine);
        }
        releaseInbound(id);
      }
      return lines.join("");
    },
  };
}
