import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import * as Effect from "effect/Effect";
import { z } from "zod";
import type { CafeMcpServerOptions } from "./CafeMcpServer.ts";
import {
  McpToolError,
  mcpToolErrorSchema,
  mcpToolFailureSchema,
  normalizeToolResult,
  toolFailure,
} from "./results.ts";
import {
  operationInputHash,
  operationReference,
  operationReferenceSchema,
  operationScopeId,
  PLANNED_TARGET_TOOLS,
  plannedTargetId,
  requestIdSchema,
  type OperationState,
} from "./operations.ts";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type Handler = (
  input: Record<string, unknown>,
  extra: Extra,
) => CallToolResult | Promise<CallToolResult>;
interface RegistrationConfig {
  title?: string;
  description?: string;
  inputSchema?: z.ZodRawShape | z.ZodObject;
  outputSchema?: z.ZodRawShape | z.ZodObject;
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
}
type Register = (name: string, config: RegistrationConfig, handler: Handler) => RegisteredTool;

const object = (schema: z.ZodRawShape | z.ZodObject | undefined) =>
  schema instanceof z.ZodObject ? schema : z.object(schema ?? {});
const pluginMutations = new Set(["install_plugin", "set_plugin_enabled", "remove_plugin"]);
const mutationFailureSchema = z.strictObject({
  error: mcpToolErrorSchema,
  operation: operationReferenceSchema.optional(),
});

export interface WithToolErrorsOptions {
  readonly includeOperation?: boolean | undefined;
}

interface WrappedOutputMetadata {
  readonly receipt: z.ZodObject;
  readonly includeOperation: boolean;
}

const wrappedOutputMetadata = new WeakMap<z.ZodType, WrappedOutputMetadata>();

function unwrapToolSuccessSchema(schema: z.ZodObject): z.ZodObject {
  return wrappedOutputMetadata.get(schema)?.receipt ?? schema;
}

function mutationOutput(schema: z.ZodObject) {
  return unwrapToolSuccessSchema(schema).extend({
    phase: z.enum(["recorded", "scheduled", "completed"]),
    operation: operationReferenceSchema.optional(),
  });
}

export function withToolErrors(receipt: z.ZodObject, options?: WithToolErrorsOptions): z.ZodObject {
  const includeOperation = options?.includeOperation === true;
  const existing = wrappedOutputMetadata.get(receipt);
  if (existing && existing.includeOperation === includeOperation) return receipt;
  const successSchema = existing?.receipt ?? receipt;
  const failureSchema = includeOperation ? mutationFailureSchema : mcpToolFailureSchema;
  // The SDK validates present structuredContent even on isError responses once
  // a client caches outputSchema via listTools(). Emit a root type:"object"
  // JSON Schema union so clients validate both full success payloads and typed
  // failures without relaxing required fields or additionalProperties checks.
  const {
    $schema: _omitSchema,
    id: _omitId,
    ...unionBody
  } = z.toJSONSchema(z.union([successSchema, failureSchema]), {
    target: "draft-07",
    io: "output",
  });
  const hasSuccessErrorField = Object.prototype.hasOwnProperty.call(successSchema.shape, "error");
  const wrapped = z
    .looseObject({})
    .superRefine((value, ctx) => {
      const result =
        !hasSuccessErrorField && Object.prototype.hasOwnProperty.call(value, "error")
          ? failureSchema.safeParse(value)
          : hasSuccessErrorField
            ? (() => {
                const ok = successSchema.safeParse(value);
                return ok.success ? ok : failureSchema.safeParse(value);
              })()
            : successSchema.safeParse(value);
      if (!result.success) {
        for (const issue of result.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: issue.path,
            message: issue.message,
          });
        }
      }
    })
    .meta({
      properties: undefined,
      additionalProperties: undefined,
      ...unionBody,
    });
  wrappedOutputMetadata.set(wrapped, { receipt: successSchema, includeOperation });
  return wrapped;
}

/** Adapt this repository's Zod-object registrations once, at the SDK generic
 * boundary. Individual registration sites retain the SDK's inferred argument
 * types. Narrow scheduling keeps its separate revision/approval protocol. */
export function installManagementToolResults(
  server: McpServer,
  options: CafeMcpServerOptions,
): void {
  const register = server.registerTool.bind(server) as Register;
  const wrapped: Register = (name, config, handler) => {
    const mutation =
      config.annotations?.readOnlyHint === false && !name.endsWith("scheduled_followup");
    const rawOutputSchema =
      config.outputSchema !== undefined ? object(config.outputSchema) : undefined;
    const successOutputSchema = mutation
      ? mutationOutput(rawOutputSchema ?? z.object({}))
      : rawOutputSchema
        ? unwrapToolSuccessSchema(rawOutputSchema)
        : undefined;
    const outputSchema = successOutputSchema
      ? withToolErrors(mutation ? successOutputSchema : (rawOutputSchema ?? successOutputSchema), {
          includeOperation: mutation,
        })
      : undefined;
    return register(
      name,
      {
        ...config,
        ...(mutation
          ? {
              inputSchema: object(config.inputSchema).extend({
                requestId: requestIdSchema.optional(),
              }),
            }
          : {}),
        ...(outputSchema ? { outputSchema } : {}),
      },
      async (args, extra) => {
        const execute = async (): Promise<CallToolResult> => {
          let reserved = false;
          const owner = options.operationOwner;
          const operations = options.operations;
          const requestId =
            typeof args.requestId === "string" ? args.requestId : crypto.randomUUID();
          try {
            if (!mutation) return normalizeToolResult(await handler(args, extra));
            const { requestId: _omit, ...intent } = args;
            if (args.requestId !== undefined && (!owner || !operations))
              throw new McpToolError(
                "unavailable",
                "Durable action tracking is unavailable on this connection.",
              );
            if (owner && operations) {
              const admission = await Effect.runPromise(
                operations.reserve(owner, requestId, name, operationInputHash(owner, name, intent)),
              );
              if (!admission.fresh) {
                if (admission.operation.result !== null && admission.operation.state !== "failed") {
                  return normalizeToolResult({
                    structuredContent: {
                      ...admission.operation.result,
                      operation: operationReference(owner, requestId, admission.operation.state),
                    },
                    content: [],
                  });
                }
                throw new McpToolError(
                  "conflict",
                  "This action already has an unconfirmed or failed attempt; it was not executed again.",
                  "Use get_operation and inspect the exact target. Do not automatically repeat this action.",
                );
              }
              reserved = true;
            }
            const result = await handler({ ...intent, requestId }, extra);
            if (result.isError) {
              if (reserved && owner && operations)
                await Effect.runPromise(operations.settle(owner, requestId, "failed"));
              return normalizeToolResult(result);
            }
            const state: OperationState =
              name === "restart_cafe_code" || name.startsWith("restart_provider")
                ? "scheduled"
                : name === "set_provider_settings" || pluginMutations.has(name)
                  ? "completed"
                  : "recorded";
            const value = {
              ...result.structuredContent,
              phase: state,
              ...(reserved && owner
                ? { operation: operationReference(owner, requestId, state) }
                : {}),
            };
            if (reserved && owner && operations) {
              try {
                await Effect.runPromise(operations.settle(owner, requestId, state, value));
              } catch {
                // The action returned its own exact receipt. A journal failure
                // cannot turn that into an execution failure or permit replay.
                // Retain admission and report only unsettled receipt storage.
                value.operation = operationReference(owner, requestId, "unconfirmed");
              }
            }
            return normalizeToolResult({ ...result, structuredContent: value });
          } catch (error) {
            const failure = toolFailure(error, mutation);
            if (reserved && owner && operations) {
              failure.structuredContent = {
                ...failure.structuredContent,
                operation: operationReference(owner, requestId, "failed"),
              };
              // Failure after admission can include a partial multi-command update.
              // Keep the reservation even if recording failure itself is unavailable.
              await Effect.runPromise(
                operations.settle(owner, requestId, "failed", failure.structuredContent),
              ).catch(() => undefined);
            }
            return normalizeToolResult(failure);
          }
        };
        const response = await execute();
        if (successOutputSchema && !response.isError) {
          if (!response.structuredContent) {
            throw new Error(
              `Output validation error: Tool ${name} has an output schema but no structured content was provided`,
            );
          }
          const parsed = await successOutputSchema.safeParseAsync(response.structuredContent);
          if (!parsed.success) {
            throw new Error(`Output validation error: Invalid structured content for tool ${name}`);
          }
        }
        return response;
      },
    );
  };
  server.registerTool = wrapped as typeof server.registerTool;

  server.registerTool(
    "get_operation",
    {
      title: "Reconcile a Cafe management action",
      description:
        "Read the receipt for a requestId in this exact bearer session. A missing or unconfirmed receipt does not prove that no action ran. Never automatically repeat an uncertain action. Credential rotation changes this scope; compare scopeId. Recorded means durable intent, not provider consumption or finished work. For create_thread/create_thread_group, plannedTargets names the exact ID the reserved action creates: finding it confirms the action; not finding it is not proof it will not appear later and never authorizes a replacement request.",
      inputSchema: { requestId: requestIdSchema },
      outputSchema: z.object({
        scopeId: z.string(),
        found: z.boolean(),
        operation: operationReferenceSchema.nullable(),
        tool: z.string().nullable(),
        result: z.record(z.string(), z.unknown()).nullable(),
        // Exact target a reserved create names. Use it only to confirm a
        // positive recorded result; its absence is not proof of non-creation.
        plannedTargets: z.record(z.string(), z.string()).nullable(),
        updatedAt: z.string().nullable(),
        mayHaveApplied: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ requestId }) => {
      if (!options.operations || !options.operationOwner)
        throw new McpToolError(
          "unavailable",
          "Operation tracking is unavailable on this connection.",
        );
      const owner = options.operationOwner;
      const operation = await Effect.runPromise(options.operations.get(owner, requestId));
      const plannedTargetKey =
        operation && operation.tool in PLANNED_TARGET_TOOLS
          ? PLANNED_TARGET_TOOLS[operation.tool as keyof typeof PLANNED_TARGET_TOOLS]
          : null;
      const settledTarget =
        plannedTargetKey &&
        operation?.result &&
        typeof operation.result[plannedTargetKey] === "string"
          ? operation.result[plannedTargetKey]
          : null;
      return {
        content: [],
        structuredContent: {
          scopeId: operationScopeId(owner),
          found: operation !== null,
          operation: operation ? operationReference(owner, requestId, operation.state) : null,
          tool: operation?.tool ?? null,
          result: operation?.result ?? null,
          plannedTargets:
            plannedTargetKey && operation
              ? {
                  [plannedTargetKey]:
                    settledTarget ??
                    plannedTargetId(
                      owner,
                      requestId,
                      operation.tool as keyof typeof PLANNED_TARGET_TOOLS,
                    ),
                }
              : null,
          updatedAt: operation?.updatedAt ?? null,
          mayHaveApplied: true,
        },
      };
    },
  );
}
