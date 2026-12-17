import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import * as Effect from "effect/Effect";
import { describe, expect, it, type TestContext } from "vitest";
import { z } from "zod";
import { installManagementToolResults, withToolErrors } from "./managementTools.ts";
import {
  operationReference,
  type McpOperation,
  type McpOperationOwner,
  type McpOperationsShape,
} from "./operations.ts";
import { jsonToolResult, McpToolError, toolFailure } from "./results.ts";

const OWNER: McpOperationOwner = {
  sessionId: "test-session-owner",
  expiresAt: "2099-01-01T00:00:00.000Z",
};

const operationKey = (owner: McpOperationOwner, requestId: string) =>
  `${owner.sessionId}:${requestId}`;

function makeMemoryOperations(): McpOperationsShape {
  const rows = new Map<string, McpOperation>();
  return {
    reserve: (owner, requestId, tool, inputHash) =>
      Effect.suspend((): ReturnType<McpOperationsShape["reserve"]> => {
        const key = operationKey(owner, requestId);
        const existing = rows.get(key);
        if (existing) {
          if (existing.tool !== tool || existing.inputHash !== inputHash) {
            return Effect.fail(
              new McpToolError(
                "conflict",
                "This requestId was already used for a different action.",
              ),
            );
          }
          return Effect.succeed({ fresh: false, operation: existing });
        }
        const now = "2099-01-01T00:00:00.000Z";
        const operation: McpOperation = {
          requestId,
          tool,
          state: "unconfirmed",
          inputHash,
          result: null,
          createdAt: now,
          updatedAt: now,
          expiresAt: owner.expiresAt,
        };
        rows.set(key, operation);
        return Effect.succeed({ fresh: true, operation });
      }),
    get: (owner, requestId) => Effect.sync(() => rows.get(operationKey(owner, requestId)) ?? null),
    settle: (owner, requestId, state, result) =>
      Effect.sync(() => {
        const key = operationKey(owner, requestId);
        const existing = rows.get(key);
        if (!existing) return;
        rows.set(key, {
          ...existing,
          state,
          result: result ?? existing.result,
        });
      }),
  };
}

async function connectTestServer(
  context: TestContext,
  register: (server: McpServer) => void,
  options: Parameters<typeof installManagementToolResults>[1] = {},
) {
  const server = new McpServer({ name: "cafe-test", version: "0.0.0" });
  installManagementToolResults(server, options);
  register(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cafe-test-client", version: "0.0.0" });
  context.onTestFinished(async () => {
    await Promise.allSettled([client.close(), server.close()]);
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("management tool output schemas and failure responses", () => {
  it("returns typed failures after listTools() for read-only, get_operation, and mutation tools", async (context) => {
    const operations = makeMemoryOperations();
    let mutationBehavior: "ok" | "known-error" | "unknown-error" = "ok";
    let readBehavior: "ok" | "not-found" | "unknown-error" | "oversize" = "ok";

    const client = await connectTestServer(
      context,
      (server) => {
        server.registerTool(
          "read_item",
          {
            inputSchema: { id: z.string() },
            outputSchema: z.object({ id: z.string(), title: z.string() }),
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          },
          async ({ id }) => {
            if (readBehavior === "not-found") {
              throw new McpToolError("not_found", `Item ${id} does not exist.`);
            }
            if (readBehavior === "unknown-error") {
              throw new Error("PRIVATE_INTERNAL_STACK /secret/path");
            }
            if (readBehavior === "oversize") {
              return jsonToolResult({ id, title: "x".repeat(4_194_400) });
            }
            return jsonToolResult({ id, title: "Ready" });
          },
        );

        server.registerTool(
          "list_wrapped_plugins",
          {
            inputSchema: {},
            outputSchema: withToolErrors(z.object({ count: z.number().int() })),
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          },
          async () => {
            throw new McpToolError("unavailable", "Plugin store unavailable.");
          },
        );

        server.registerTool(
          "update_item",
          {
            inputSchema: { id: z.string() },
            outputSchema: z.object({ id: z.string(), sequence: z.number().int().nonnegative() }),
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          },
          async ({ id }) => {
            if (mutationBehavior === "known-error") {
              throw new McpToolError("invalid_request", "Standalone item cannot change branch.");
            }
            if (mutationBehavior === "unknown-error") {
              throw new Error("PRIVATE_DB_FAILURE");
            }
            return jsonToolResult({ id, sequence: 7 });
          },
        );

        server.registerTool(
          "request_scheduled_followup",
          {
            inputSchema: { note: z.string() },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          },
          async ({ note }) => ({ content: [{ type: "text", text: JSON.stringify({ note }) }] }),
        );
      },
      { operations, operationOwner: OWNER },
    );

    const listed = await client.listTools();
    expect(listed.tools.find((t) => t.name === "request_scheduled_followup")?.outputSchema).toBe(
      undefined,
    );

    // Non-outputSchema scheduling tool keeps text-only responses.
    const scheduled = await client.callTool({
      name: "request_scheduled_followup",
      arguments: { note: "check back" },
    });
    expect(scheduled.isError).not.toBe(true);
    expect(scheduled.structuredContent).toBeUndefined();

    // Read-only tool success and typed failures after listTools().
    const readOk = await client.callTool({ name: "read_item", arguments: { id: "item-1" } });
    expect(readOk.isError).not.toBe(true);
    expect(readOk.structuredContent).toEqual({ id: "item-1", title: "Ready" });
    expect(readOk.content).toEqual([
      { type: "text", text: JSON.stringify(readOk.structuredContent) },
    ]);

    readBehavior = "not-found";
    const readMissing = await client.callTool({ name: "read_item", arguments: { id: "item-2" } });
    expect(readMissing.isError).toBe(true);
    expect(readMissing.structuredContent).toMatchObject({
      error: {
        code: "not_found",
        message: "Item item-2 does not exist.",
        mayHaveApplied: false,
      },
    });
    expect(readMissing.content).toEqual([
      { type: "text", text: JSON.stringify(readMissing.structuredContent) },
    ]);

    readBehavior = "unknown-error";
    const readUnknown = await client.callTool({ name: "read_item", arguments: { id: "item-3" } });
    expect(readUnknown.isError).toBe(true);
    expect(readUnknown.structuredContent).toMatchObject({
      error: {
        code: "unavailable",
        message: "Cafe management could not complete the request.",
        mayHaveApplied: false,
      },
    });
    expect(JSON.stringify(readUnknown)).not.toContain("PRIVATE_INTERNAL_STACK");

    readBehavior = "oversize";
    const readOversize = await client.callTool({ name: "read_item", arguments: { id: "item-4" } });
    expect(readOversize.isError).toBe(true);
    expect(readOversize.structuredContent).toMatchObject({
      error: { code: "capacity", mayHaveApplied: false },
    });

    // Pre-wrapped read-only tool (like list_plugins) also works after listTools().
    const wrappedFail = await client.callTool({ name: "list_wrapped_plugins", arguments: {} });
    expect(wrappedFail.isError).toBe(true);
    expect(wrappedFail.structuredContent).toMatchObject({
      error: { code: "unavailable", message: "Plugin store unavailable.", mayHaveApplied: false },
    });

    // Mutation success, replay, reserved failure (with operation), and conflict failure (without operation).
    const okRequestId = "11111111-1111-4111-8111-111111111111";
    const mutOk = await client.callTool({
      name: "update_item",
      arguments: { id: "item-1", requestId: okRequestId },
    });
    expect(mutOk.isError).not.toBe(true);
    expect(mutOk.structuredContent).toMatchObject({
      id: "item-1",
      sequence: 7,
      phase: "recorded",
      operation: { requestId: okRequestId, state: "recorded" },
    });
    const mutReplay = await client.callTool({
      name: "update_item",
      arguments: { id: "item-1", requestId: okRequestId },
    });
    expect(mutReplay.structuredContent).toEqual(mutOk.structuredContent);

    const failRequestId = "22222222-2222-4222-8222-222222222222";
    mutationBehavior = "known-error";
    const mutFail = await client.callTool({
      name: "update_item",
      arguments: { id: "item-1", requestId: failRequestId },
    });
    expect(mutFail.isError).toBe(true);
    expect(mutFail.structuredContent).toMatchObject({
      error: {
        code: "invalid_request",
        message: "Standalone item cannot change branch.",
        mayHaveApplied: true,
      },
      operation: { requestId: failRequestId, state: "failed" },
    });

    // Retrying a failed requestId returns a conflict failure without an operation field.
    const mutConflict = await client.callTool({
      name: "update_item",
      arguments: { id: "item-1", requestId: failRequestId },
    });
    expect(mutConflict.isError).toBe(true);
    expect(mutConflict.structuredContent).toMatchObject({
      error: { code: "conflict", mayHaveApplied: true },
    });
    expect(mutConflict.structuredContent).not.toHaveProperty("operation");

    const unknownFailRequestId = "22222222-2222-4222-8222-222222222223";
    mutationBehavior = "unknown-error";
    const mutUnknownFail = await client.callTool({
      name: "update_item",
      arguments: { id: "item-1", requestId: unknownFailRequestId },
    });
    expect(mutUnknownFail.isError).toBe(true);
    expect(mutUnknownFail.structuredContent).toMatchObject({
      error: {
        code: "unavailable",
        message: "Cafe management could not complete the request.",
        mayHaveApplied: true,
      },
      operation: { requestId: unknownFailRequestId, state: "failed" },
    });
    expect(JSON.stringify(mutUnknownFail)).not.toContain("PRIVATE_DB_FAILURE");

    // Recorded receipt preserves failure metadata.
    const receipt = await client.callTool({
      name: "get_operation",
      arguments: { requestId: failRequestId },
    });
    expect(receipt.isError).not.toBe(true);
    expect(receipt.structuredContent).toMatchObject({
      found: true,
      operation: { requestId: failRequestId, state: "failed" },
      result: { error: { code: "invalid_request", mayHaveApplied: true } },
    });
  });

  it("returns typed failures for get_operation and mutations without operation tracking after listTools()", async (context) => {
    const client = await connectTestServer(context, (server) => {
      server.registerTool(
        "mutate_item",
        {
          inputSchema: { id: z.string() },
          outputSchema: z.object({ id: z.string() }),
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async ({ id }) => jsonToolResult({ id }),
      );
    });

    await client.listTools();

    const opFail = await client.callTool({
      name: "get_operation",
      arguments: { requestId: "33333333-3333-4333-8333-333333333333" },
    });
    expect(opFail.isError).toBe(true);
    expect(opFail.structuredContent).toMatchObject({
      error: {
        code: "unavailable",
        message: "Operation tracking is unavailable on this connection.",
        mayHaveApplied: false,
      },
    });

    const mutFail = await client.callTool({
      name: "mutate_item",
      arguments: { id: "item-1", requestId: "44444444-4444-4444-8444-444444444444" },
    });
    expect(mutFail.isError).toBe(true);
    expect(mutFail.structuredContent).toMatchObject({
      error: {
        code: "unavailable",
        message: "Durable action tracking is unavailable on this connection.",
        mayHaveApplied: true,
      },
    });
  });

  it("preserves strict success and failure validators on emitted JSON schemas and server outputs", async (context) => {
    let serverMode: "valid" | "partial-success" | "forged-error-as-success" = "valid";
    const client = await connectTestServer(context, (server) => {
      server.registerTool(
        "read_strict",
        {
          inputSchema: {},
          outputSchema: withToolErrors(z.object({ id: z.string(), count: z.number().int() })),
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        },
        async () => {
          if (serverMode === "partial-success") {
            return jsonToolResult({ id: "only-id" });
          }
          if (serverMode === "forged-error-as-success") {
            return jsonToolResult({
              error: {
                code: "conflict",
                message: "not actually marked isError",
                nextAction: "stop",
                mayHaveApplied: false,
              },
            });
          }
          return jsonToolResult({ id: "ok", count: 1 });
        },
      );
      server.registerTool(
        "mutate_strict",
        {
          inputSchema: {},
          outputSchema: z.object({ id: z.string(), sequence: z.number().int() }),
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async () => jsonToolResult({ id: "ok", sequence: 1 }),
      );
    });

    const { tools } = await client.listTools();
    // Preserve the complete wire schema, including the union branches.
    const output = z.looseObject({ type: z.literal("object") });
    const ajv = new AjvJsonSchemaValidator();
    const validatorFor = (name: string) =>
      ajv.getValidator(output.parse(tools.find((tool) => tool.name === name)?.outputSchema));
    const validateRead = validatorFor("read_strict");
    const validateMutate = validatorFor("mutate_strict");
    const validError = {
      code: "conflict",
      message: "conflict",
      nextAction: "inspect",
      mayHaveApplied: true,
    };
    const validOp = operationReference(OWNER, "55555555-5555-4555-8555-555555555555", "failed");

    // Read-only JSON schema: strict on both success and failure, no double-wrapping.
    expect(validateRead({ id: "a", count: 2 }).valid).toBe(true);
    expect(validateRead({ error: { ...validError, mayHaveApplied: false } }).valid).toBe(true);
    expect(validateRead({}).valid).toBe(false);
    expect(validateRead({ id: "a" }).valid).toBe(false);
    expect(validateRead({ id: "a", count: 2, extra: true }).valid).toBe(false);
    expect(validateRead({ id: "a", count: 2, error: validError }).valid).toBe(false);
    expect(validateRead({ error: { ...validError, code: "bogus" } }).valid).toBe(false);
    expect(validateRead({ error: { code: "conflict" } }).valid).toBe(false);
    expect(validateRead({ error: validError, operation: validOp }).valid).toBe(false);

    // Mutation JSON schema: strict on success receipt and failure (+ optional operation).
    expect(validateMutate({ id: "a", sequence: 1, phase: "recorded" }).valid).toBe(true);
    expect(validateMutate({ error: validError }).valid).toBe(true);
    expect(validateMutate({ error: validError, operation: validOp }).valid).toBe(true);
    expect(validateMutate({}).valid).toBe(false);
    expect(validateMutate({ id: "a", sequence: 1 }).valid).toBe(false);
    expect(validateMutate({ operation: validOp }).valid).toBe(false);
    expect(
      validateMutate({ id: "a", sequence: 1, phase: "recorded", error: validError }).valid,
    ).toBe(false);
    expect(validateMutate({ error: { ...validError, code: "not_a_code" } }).valid).toBe(false);

    // Server-side non-error validation rejects partial success and error payloads lacking isError.
    serverMode = "partial-success";
    const partial = await client.callTool({ name: "read_strict", arguments: {} });
    expect(partial.isError).toBe(true);
    expect(partial.structuredContent).toBeUndefined();

    serverMode = "forged-error-as-success";
    const forged = await client.callTool({ name: "read_strict", arguments: {} });
    expect(forged.isError).toBe(true);
    expect(forged.structuredContent).toBeUndefined();

    // Direct Zod schema validation and idempotency.
    const base = z.object({ id: z.string() });
    const wrappedOnce = withToolErrors(base);
    const wrappedTwice = withToolErrors(wrappedOnce);
    expect(wrappedTwice).toBe(wrappedOnce);
    expect(wrappedOnce.safeParse({ id: "ok" }).success).toBe(true);
    expect(
      wrappedOnce.safeParse(toolFailure(new McpToolError("cancelled", "Stopped")).structuredContent)
        .success,
    ).toBe(true);
    expect(wrappedOnce.safeParse({}).success).toBe(false);
    expect(wrappedOnce.safeParse({ id: "ok", error: validError }).success).toBe(false);
    expect(wrappedOnce.safeParse({ error: { ...validError, code: "bogus" } }).success).toBe(false);
  });
});
