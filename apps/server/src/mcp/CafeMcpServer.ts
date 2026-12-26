import {
  nonEmptyString,
  entityId,
  threadIdInput,
  providerInstanceId,
  runtimeMode,
  interactionMode,
  providerOption,
  modelSelection,
  projectSummary,
  threadSummary,
  providerSummary,
  summarizeProject,
  summarizeThread,
  summarizeProvider,
} from "./views.ts";
import * as DateTime from "effect/DateTime";
// Native namespace boundary retains host drive, separator and canonical path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";

import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadGroupId,
  ThreadId,
  type ModelSelection,
  type OrchestrationProject,
  type OrchestrationProjectShell,
  type ProviderInstanceConfig,
  type ProviderOptionSelection,
  type ServerSettings,
} from "@cafecode/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { z } from "zod";

import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
} from "../orchestration/Errors.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { deriveProviderInstanceConfigMap } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import {
  DefaultModelSelectionError,
  resolveNewThreadModelSelection,
  resolveUpdatedThreadModelSelection,
} from "../provider/defaultModelSelection.ts";
import {
  DEFAULT_PROVIDER_RESTART_RESUME_MESSAGE,
  restartProviderRuntimeWithPolicy,
  type ProviderRuntimeControlDependencies,
} from "../provider/providerRuntimeControl.ts";
import type { ProviderRegistryShape } from "../provider/Services/ProviderRegistry.ts";
import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";
import type { ServerRuntimeStartupShape } from "../serverRuntimeStartup.ts";
import { redactServerSettingsForClient, type ServerSettingsShape } from "../serverSettings.ts";
import type { WorkspacePathsShape } from "../workspace/Services/WorkspacePaths.ts";
import type { ScheduledFollowupsShape } from "../scheduledFollowups/service.ts";
import {
  groupIdInput,
  loadOrganization,
  mcpThreadProvenance,
  mintCommandId,
  mintTargetId,
  registerThreadGroupTools,
  requestIdOf,
  threadDescriptionInput,
} from "./threadGroupTools.ts";
import { registerScheduledFollowupTools } from "../scheduledFollowups/mcp.ts";
import type { ManagementLaunchContext } from "../auth/managementLaunchContext.ts";
import { registerThreadUsageTool } from "./threadUsage.ts";
import { registerProviderUsageTool } from "./providerUsage.ts";
import { registerThreadQuestionTools } from "./threadQuestions.ts";
import type { DesktopPluginHandler } from "@cafecode/shared/desktopPlugins";
import { registerPluginTools } from "./pluginTools.ts";
import { installManagementToolResults } from "./managementTools.ts";
import { McpToolError } from "./results.ts";
import { matchesQuery, pageInput, pageOutput, paginate } from "./pagination.ts";
import { registerThreadStatusTools } from "./threadStatus.ts";
import {
  operationReference,
  requestIdSchema,
  type McpOperationsShape,
  type McpOperationOwner,
} from "./operations.ts";
import { patchProviderEnvironment, patchProviderConfig } from "./providerSettings.ts";

// Some providers expose only a discovered tool's description. Give them the
// same placement guidance as clients that include MCP initialization instructions.
const THREAD_GROUP_GUIDANCE =
  "Create workers under the current Cafe chat unless the user requests otherwise. Reuse a suitable group from get_cafe_context().ownedGroups or create a descriptive group with create_thread_group and pass its groupId. Omit groupId for the current chat's automatic Agents group. Only use topLevel: true when the user wants a separate top-level chat.";

const CAFE_MCP_SERVER_NAME = "cafe-code";
const CAFE_MCP_SERVER_VERSION = "2.0.0";
export const CAFE_MCP_RESTART_DELAY_MS = 750;
const BUILT_IN_CONFIG_DECODERS = new Map(
  BUILT_IN_DRIVERS.map((driver) => [
    driver.driverKind,
    Schema.decodeUnknownEffect(driver.configSchema),
  ]),
);

export interface CafeMcpDependencies extends ProviderRuntimeControlDependencies {
  readonly scheduledFollowups?: ScheduledFollowupsShape;
  readonly orchestrationEngine: Pick<OrchestrationEngineShape, "dispatch">;
  readonly projectionSnapshotQuery: Pick<
    ProjectionSnapshotQueryShape,
    | "getSnapshot"
    | "getShellSnapshot"
    | "getArchivedShellSnapshot"
    | "getDeletedShellSnapshot"
    | "getActiveProjectByWorkspaceRoot"
    | "getProjectShellById"
    | "listProjects"
    | "getThreadDetailById"
    | "getThreadMessageTail"
    | "getThreadWorkStatusById"
    | "getThreadShellById"
    | "getThreadContextWindowActivity"
    | "getThreadQuestionContextById"
    | "getThreadAsyncQuestionActivitiesPage"
    | "getThreadAsyncQuestionActivity"
    | "getThreadOrganization"
  >;
  readonly providerRegistry: Pick<
    ProviderRegistryShape,
    "getProviders" | "refreshInstance" | "readInstanceAccountQuota"
  >;
  readonly providerService: Pick<
    ProviderServiceShape,
    "getInstanceInfo" | "listSessions" | "restartProviderRuntime"
  >;
  readonly serverSettings: Pick<
    ServerSettingsShape,
    "getSettings" | "updateSettings" | "updateSettingsWith"
  >;
  readonly startup: Pick<ServerRuntimeStartupShape, "enqueueCommand">;
  readonly workspacePaths: Pick<WorkspacePathsShape, "normalizeWorkspaceRoot">;
}

export interface CafeMcpServerOptions {
  /** Verified internal launch intent; never derived from caller headers or subject text. */
  readonly managementLaunchContext?: ManagementLaunchContext;
  readonly operations?: McpOperationsShape;
  readonly operationOwner?: McpOperationOwner;
  readonly requestSignal?: AbortSignal;
  readonly managePlugins?: DesktopPluginHandler;
  /** Bound to this HTTP response and the exact Debug desktop's private pipe. */
  readonly scheduleDesktopRestart?: (onFailure: Effect.Effect<void>) => Effect.Effect<boolean>;
  /**
   * Schedule a provider restart after its tool acknowledgement is returned.
   * Tests inject a deterministic scheduler; production uses an unref'd timer.
   */
  readonly scheduleRestart?: (job: Effect.Effect<void>) => void;
}

function defaultScheduleRestart(job: Effect.Effect<void>): void {
  // Native callback deadline keeps exact socket/process lifetime, cancellation and ref/unref behavior.
  // @effect-diagnostics-next-line globalTimers:off
  const timer = setTimeout(() => {
    Effect.runFork(job);
  }, CAFE_MCP_RESTART_DELAY_MS);
  timer.unref();
}

/** Only existing configured-selection messages enter this private typed channel. */
class CafeMcpSelectionError extends Data.TaggedError("CafeMcpSelectionError")<{
  readonly message: string;
}> {
  constructor(message: string) {
    super({ message });
    this.name = "Error";
  }
}

function toolResult<T extends Record<string, unknown>>(structuredContent: T, text: string) {
  return {
    structuredContent,
    content: [{ type: "text" as const, text }],
  };
}

function publicErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof CafeMcpSelectionError && cause.message.trim().length > 0) {
    return cause.message;
  }
  return fallback;
}

const isInvariantError = Schema.is(OrchestrationCommandInvariantError);
const isPreviouslyRejectedError = Schema.is(OrchestrationCommandPreviouslyRejectedError);

async function runEffect<A, E>(effect: Effect.Effect<A, E>, fallback: string): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (exit._tag === "Success") return exit.value;
  const cause = Cause.squash(exit.cause);
  if (cause instanceof McpToolError) throw cause;
  // Decider refusals are fixed Cafe-authored text (never native, SQL, or
  // credential details), so surface them as invalid_request like group tools.
  if (isInvariantError(cause) || isPreviouslyRejectedError(cause)) {
    throw new McpToolError("invalid_request", cause.detail);
  }
  throw new McpToolError("unavailable", publicErrorMessage(cause, fallback));
}

function nowIso(): string {
  return DateTime.formatIso(DateTime.nowUnsafe());
}

function decodeModelSelection(input: z.infer<typeof modelSelection>): ModelSelection {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    model: input.model,
    ...(input.options !== undefined ? { options: input.options } : {}),
  };
}

function commandId(): CommandId {
  return CommandId.make(crypto.randomUUID());
}

function requireProjectFromList(
  projects: ReadonlyArray<OrchestrationProject | OrchestrationProjectShell>,
  projectId: string,
) {
  const project = projects.find((candidate) => candidate.id === projectId);
  if (!project) throw new McpToolError("invalid_request", `Project '${projectId}' does not exist.`);
  return project;
}

function effectiveProviderSettings(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): ProviderInstanceConfig | undefined {
  return deriveProviderInstanceConfigMap(settings)[instanceId];
}

function withNullableField<T extends object, K extends keyof T>(
  value: T,
  key: K,
  next: T[K] | null | undefined,
): T {
  if (next === undefined) return value;
  if (next === null) {
    const clone = { ...value };
    delete clone[key];
    return clone;
  }
  return { ...value, [key]: next };
}

function resolveCreateThreadModelSelection(
  dependencies: CafeMcpDependencies,
  input: {
    readonly instanceId?: string;
    readonly model?: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  },
  projectDefaultModelSelection?: ModelSelection | null,
) {
  return Effect.gen(function* () {
    const [settings, providers] = yield* Effect.all([
      dependencies.serverSettings.getSettings,
      dependencies.providerRegistry.getProviders,
    ]);
    return yield* resolveNewThreadModelSelection({
      settings,
      providers,
      input,
      projectDefaultModelSelection,
    }).pipe(
      Effect.mapError(
        (error: DefaultModelSelectionError) => new CafeMcpSelectionError(error.message),
      ),
    );
  });
}

function resolveUpdateThreadModelSelection(
  dependencies: CafeMcpDependencies,
  input: {
    readonly instanceId?: string;
    readonly model?: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  },
  currentSelection: ModelSelection,
) {
  return Effect.gen(function* () {
    const [settings, providers] = yield* Effect.all([
      dependencies.serverSettings.getSettings,
      dependencies.providerRegistry.getProviders,
    ]);
    return yield* resolveUpdatedThreadModelSelection({
      settings,
      providers,
      input,
      currentSelection,
    }).pipe(
      Effect.mapError(
        (error: DefaultModelSelectionError) => new CafeMcpSelectionError(error.message),
      ),
    );
  });
}

function dispatch(
  dependencies: CafeMcpDependencies,
  command: Parameters<OrchestrationEngineShape["dispatch"]>[0],
) {
  return dependencies.startup.enqueueCommand(dependencies.orchestrationEngine.dispatch(command));
}

function providerSettingsView(settings: ServerSettings, instanceId: ProviderInstanceId) {
  const redacted = redactServerSettingsForClient(settings);
  const effective = effectiveProviderSettings(redacted, instanceId);
  if (!effective)
    throw new McpToolError(
      "invalid_request",
      `Provider instance '${instanceId}' is not configured.`,
    );
  return {
    instanceId,
    source: instanceId in redacted.providerInstances ? ("explicit" as const) : ("legacy" as const),
    settings: effective,
  };
}

/** Description/provenance are not on the compact shell; read them per page. */
async function loadOrganizationOrEmpty(
  dependencies: CafeMcpDependencies,
  threadIds: ReadonlyArray<string>,
) {
  if (!dependencies.projectionSnapshotQuery.getThreadOrganization || threadIds.length === 0)
    return new Map<string, never>();
  return (await loadOrganization(dependencies, threadIds)).threads;
}

async function enrichThreadSummaries(
  dependencies: CafeMcpDependencies,
  items: ReadonlyArray<ReturnType<typeof summarizeThread>>,
) {
  const organization = await loadOrganizationOrEmpty(
    dependencies,
    items.map((item) => item.id),
  );
  return items.map((item) => {
    const record = organization.get(item.id);
    if (!record) return item;
    return {
      ...item,
      description: record.description,
      provenance: record.provenance
        ? {
            creationPath: record.provenance.creationPath,
            originThreadId: record.provenance.originThreadId ?? null,
            recordedAt: record.provenance.recordedAt,
          }
        : item.provenance,
    };
  });
}

function registerDiscoveryTools(server: McpServer, dependencies: CafeMcpDependencies): void {
  server.registerTool(
    "list_projects",
    {
      title: "List Cafe Code projects",
      description: "List Cafe Code projects and their stable IDs before taking project actions.",
      inputSchema: {
        includeDeleted: z.boolean().default(false),
        workspaceRoot: nonEmptyString.optional(),
        ...pageInput,
      },
      outputSchema: z.object({ projects: z.array(projectSummary), ...pageOutput }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ includeDeleted, workspaceRoot, query, limit, cursor }) => {
      // The normal discovery path deliberately avoids hydrating every thread
      // transcript. Soft-deleted projects use the lightweight project-table
      // query when available (falling back to getSnapshot only on narrow test doubles).
      const projects = includeDeleted
        ? (
            await runEffect(
              dependencies.projectionSnapshotQuery.listProjects
                ? dependencies.projectionSnapshotQuery.listProjects()
                : dependencies.projectionSnapshotQuery
                    .getSnapshot()
                    .pipe(Effect.map((snapshot) => snapshot.projects)),
              "Failed to list projects.",
            )
          ).map(summarizeProject)
        : (
            await runEffect(
              dependencies.projectionSnapshotQuery.getShellSnapshot(),
              "Failed to list projects.",
            )
          ).projects.map(summarizeProject);
      const page = paginate(
        projects.filter(
          (project) =>
            (workspaceRoot === undefined || project.workspaceRoot === workspaceRoot) &&
            matchesQuery(query, project.title),
        ),
        { limit, ...(cursor ? { cursor } : {}) },
        { tool: "list_projects", includeDeleted, workspaceRoot, query },
        (project) => project.id,
      );
      const { items, ...metadata } = page;
      return toolResult({ projects: items, ...metadata }, `Found ${projects.length} project(s).`);
    },
  );

  server.registerTool(
    "get_project",
    {
      title: "Get a Cafe Code project",
      description: "Get one project and its threads by stable project ID.",
      inputSchema: {
        projectId: entityId,
        state: z.enum(["active", "archived", "deleted", "all"]).default("active"),
        ...pageInput,
      },
      outputSchema: z.object({
        project: projectSummary,
        threads: z.array(threadSummary),
        ...pageOutput,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ projectId, state, query, limit, cursor }) => {
      const id = ProjectId.make(projectId);
      const activeProject = await runEffect(
        dependencies.projectionSnapshotQuery.getProjectShellById(id),
        "Failed to load the project.",
      );
      const project = Option.isSome(activeProject)
        ? activeProject.value
        : requireProjectFromList(
            await runEffect(
              dependencies.projectionSnapshotQuery.listProjects
                ? dependencies.projectionSnapshotQuery.listProjects()
                : dependencies.projectionSnapshotQuery
                    .getSnapshot()
                    .pipe(Effect.map((snapshot) => snapshot.projects)),
              "Failed to load the project.",
            ),
            projectId,
          );
      const snapshots = await runEffect(
        Effect.all([
          dependencies.projectionSnapshotQuery.getShellSnapshot(),
          dependencies.projectionSnapshotQuery.getArchivedShellSnapshot(),
          dependencies.projectionSnapshotQuery.getDeletedShellSnapshot(),
        ]),
        "Failed to load the project's threads.",
      );
      const threads = snapshots
        .flatMap((snapshot) => snapshot.threads)
        .filter((thread) => thread.projectId === project.id)
        .map((thread) => summarizeThread(thread));
      const page = paginate(
        threads.filter(
          (thread) =>
            matchesQuery(query, thread.title) &&
            (state === "all" || state === "deleted"
              ? state === "all" || thread.deletedAt !== null
              : state === "archived"
                ? thread.archivedAt !== null && thread.deletedAt === null
                : thread.archivedAt === null && thread.deletedAt === null),
        ),
        { limit, ...(cursor ? { cursor } : {}) },
        { tool: "get_project", projectId, state, query },
        (thread) => thread.id,
      );
      const { items, ...metadata } = page;
      return toolResult(
        {
          project: summarizeProject(project),
          threads: await enrichThreadSummaries(dependencies, items),
          ...metadata,
        },
        `Loaded project '${project.title}' with ${threads.length} thread(s).`,
      );
    },
  );

  server.registerTool(
    "list_threads",
    {
      title: "List Cafe Code threads",
      description:
        "Find chats by title substring, project, lifecycle state or provider status. Returns a bounded live page with exact IDs; duplicate titles remain separate candidates. Follow nextCursor with the same filters. Reuse a known exact ID without listing other inventories.",
      inputSchema: {
        projectId: entityId.nullable().optional(),
        state: z.enum(["active", "archived", "deleted", "all"]).default("active"),
        status: threadSummary.shape.status.optional(),
        groupId: groupIdInput.optional().describe("Only members of this exact thread group."),
        topLevelOnly: z
          .boolean()
          .default(false)
          .describe("Exclude chats that are members of a group."),
        ...pageInput,
      },
      outputSchema: z.object({ threads: z.array(threadSummary), ...pageOutput }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ projectId, state, status, groupId, topLevelOnly, query, limit, cursor }) => {
      const snapshots = await runEffect(
        state === "active"
          ? Effect.map(dependencies.projectionSnapshotQuery.getShellSnapshot(), (value) => [value])
          : state === "archived"
            ? Effect.map(
                dependencies.projectionSnapshotQuery.getArchivedShellSnapshot(),
                (value) => [value],
              )
            : state === "deleted"
              ? Effect.map(
                  dependencies.projectionSnapshotQuery.getDeletedShellSnapshot(),
                  (value) => [value],
                )
              : Effect.all([
                  dependencies.projectionSnapshotQuery.getShellSnapshot(),
                  dependencies.projectionSnapshotQuery.getArchivedShellSnapshot(),
                  dependencies.projectionSnapshotQuery.getDeletedShellSnapshot(),
                ]),
        "Failed to list threads.",
      );
      const threads = snapshots
        .flatMap((snapshot) => snapshot.threads)
        .filter(
          (thread) =>
            (projectId === undefined || thread.projectId === projectId) &&
            (groupId === undefined || thread.groupId === groupId) &&
            (!topLevelOnly || !thread.groupId),
        )
        .map((thread) => summarizeThread(thread));
      const scope =
        groupId === undefined && !topLevelOnly
          ? { tool: "list_threads", projectId, state, status, query }
          : { tool: "list_threads", projectId, state, status, query, groupId, topLevelOnly };
      const page = paginate(
        threads.filter(
          (thread) =>
            matchesQuery(query, thread.title) && (status === undefined || thread.status === status),
        ),
        { limit, ...(cursor ? { cursor } : {}) },
        scope,
        (thread) => thread.id,
      );
      const { items, ...metadata } = page;
      const enriched = await enrichThreadSummaries(dependencies, items);
      return toolResult({ threads: enriched, ...metadata }, `Found ${threads.length} thread(s).`);
    },
  );

  server.registerTool(
    "get_thread",
    {
      title: "Get a Cafe Code thread",
      description:
        "Read a chat and its bounded recent messages. Cafe Code thread IDs use the format cafe_thread_<uuid> (older threads may be a bare UUID). messageLimit=0 reads only lightweight state. Text exceeding the finite response budget is explicitly omitted. Use get_thread_status or wait_for_thread for work/attention checks.",
      inputSchema: {
        threadId: threadIdInput,
        messageLimit: z.number().int().min(0).max(100).default(20),
      },
      outputSchema: z.object({
        thread: threadSummary,
        messages: z.array(
          z.object({
            id: entityId,
            role: z.enum(["user", "assistant", "system"]),
            text: z.string(),
            turnId: z.string().nullable(),
            streaming: z.boolean(),
            createdAt: z.string(),
            updatedAt: z.string(),
            textOmitted: z.boolean(),
          }),
        ),
        hasMoreMessages: z.boolean().nullable(),
        omittedMessageTexts: z.number().int().nonnegative(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ threadId, messageLimit }) => {
      const shell = await runEffect(
        dependencies.projectionSnapshotQuery.getThreadShellById(ThreadId.make(threadId)),
        "Failed to load the thread.",
      );
      if (Option.isNone(shell))
        throw new McpToolError("not_found", `Thread '${threadId}' does not exist.`);
      const tail =
        messageLimit === 0
          ? { messages: [], hasMore: null }
          : await runEffect(
              dependencies.projectionSnapshotQuery.getThreadMessageTail({
                threadId: ThreadId.make(threadId),
                limit: messageLimit,
              }),
              "Failed to read recent messages.",
            );
      let bytes = 0;
      const messages = tail.messages
        .toReversed()
        .map((message) => {
          const value = {
            id: message.id,
            role: message.role,
            text: message.text,
            turnId: message.turnId,
            streaming: message.streaming,
            createdAt: message.createdAt,
            updatedAt: message.updatedAt,
            textOmitted: message.textOmitted,
          };
          const size = Buffer.byteLength(JSON.stringify(value), "utf8");
          if (bytes + size > 1_048_576)
            return Object.assign(value, { text: "", textOmitted: true });
          bytes += size;
          return value;
        })
        .toReversed();
      return toolResult(
        {
          thread: summarizeThread(
            shell.value,
            (await loadOrganizationOrEmpty(dependencies, [shell.value.id])).get(shell.value.id),
          ),
          messages,
          hasMoreMessages: tail.hasMore,
          omittedMessageTexts: messages.filter((message) => message.textOmitted).length,
        },
        `Loaded thread '${shell.value.title}' with ${messages.length} recent message(s).`,
      );
    },
  );

  server.registerTool(
    "list_providers",
    {
      title: "List Cafe Code providers",
      description:
        "Find configured provider instances and authentication state. For account quotas and usage limits, call get_provider_usage directly instead. Compact by default; use list_provider_models for a targeted model/options page. includeModels=true includes at most 100 models per returned provider with an explicit truncation flag.",
      inputSchema: {
        instanceId: providerInstanceId.optional(),
        includeModels: z.boolean().default(false),
        ...pageInput,
      },
      outputSchema: z.object({ providers: z.array(providerSummary), ...pageOutput }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ instanceId, includeModels, query, limit, cursor }) => {
      const providerValues = await runEffect(
        dependencies.providerRegistry.getProviders,
        "Failed to list providers.",
      );
      const providers = providerValues
        .filter(
          (provider) =>
            (instanceId === undefined || provider.instanceId === instanceId) &&
            matchesQuery(query, provider.displayName, provider.instanceId, provider.driver),
        )
        .map((provider) => summarizeProvider(provider, includeModels));
      const page = paginate(
        providers,
        { limit, ...(cursor ? { cursor } : {}) },
        { tool: "list_providers", instanceId, includeModels, query },
        (provider) => provider.instanceId,
      );
      const { items, ...metadata } = page;
      return toolResult(
        { providers: items, ...metadata },
        `Found ${providers.length} provider instance(s).`,
      );
    },
  );

  server.registerTool(
    "list_provider_models",
    {
      title: "Find a provider's models and options",
      description:
        "Read one configured provider's bounded model catalog. Search matches model name or slug. Set includeOptions=true when selecting reasoning/fast/context options; capabilities are descriptors, not provider adoption or authentication proof. No native refresh or inference.",
      inputSchema: {
        instanceId: providerInstanceId,
        includeOptions: z.boolean().default(false),
        ...pageInput,
      },
      outputSchema: z.object({
        instanceId: providerInstanceId,
        models: z.array(
          z.object({
            slug: nonEmptyString,
            name: nonEmptyString,
            capabilities: z.unknown().optional(),
          }),
        ),
        ...pageOutput,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ instanceId, includeOptions, query, limit, cursor }) => {
      const providers = await runEffect(
        dependencies.providerRegistry.getProviders,
        "Failed to read provider models.",
      );
      const provider = providers.find((provider) => provider.instanceId === instanceId);
      if (!provider)
        throw new McpToolError("not_found", "The provider instance is not configured.");
      const values = provider.models
        .filter((model) => matchesQuery(query, model.name, model.slug))
        .map((model) => ({
          slug: model.slug,
          name: model.name,
          ...(includeOptions ? { capabilities: model.capabilities } : {}),
        }));
      const { items, ...metadata } = paginate(
        values,
        { limit, ...(cursor ? { cursor } : {}) },
        { tool: "list_provider_models", instanceId, includeOptions, query },
        (model) => model.slug,
      );
      return toolResult({ instanceId, models: items, ...metadata }, "Read provider models.");
    },
  );

  server.registerTool(
    "get_provider_settings",
    {
      title: "Get provider settings",
      description:
        "Get redacted settings for one provider instance. Secrets are never returned; use this before replacing provider settings.",
      inputSchema: { instanceId: providerInstanceId },
      outputSchema: z.object({
        instanceId: providerInstanceId,
        source: z.enum(["explicit", "legacy"]),
        settings: z.unknown(),
        configSchema: z.unknown().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ instanceId }) => {
      const settings = await runEffect(
        dependencies.serverSettings.getSettings,
        "Failed to load provider settings.",
      );
      const view = providerSettingsView(settings, ProviderInstanceId.make(instanceId));
      const driver = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === view.settings.driver);
      let configSchema: unknown = null;
      if (driver) {
        try {
          const document = Schema.toJsonSchemaDocument(driver.configSchema);
          const candidate = {
            ...document.schema,
            ...(document.definitions ? { $defs: document.definitions } : {}),
          };
          if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= 65_536)
            configSchema = candidate;
        } catch {
          /* A schema conversion refusal never exposes native config or causes. */
        }
      }
      return toolResult(
        { ...view, configSchema },
        `Loaded redacted settings for provider '${instanceId}'.`,
      );
    },
  );
}

function registerProjectTools(server: McpServer, dependencies: CafeMcpDependencies): void {
  server.registerTool(
    "create_project",
    {
      title: "Create a Cafe Code project",
      description: "Create a project for an existing workspace directory, or create the directory.",
      inputSchema: {
        workspaceRoot: nonEmptyString,
        title: nonEmptyString.optional(),
        createWorkspaceRootIfMissing: z.boolean().default(false),
        additionalWorkspaceRoots: z.array(nonEmptyString).default([]),
        defaultModelSelection: modelSelection.nullable().optional(),
      },
      outputSchema: z.object({ projectId: entityId, sequence: z.number().int().nonnegative() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({
      workspaceRoot,
      title,
      createWorkspaceRootIfMissing,
      additionalWorkspaceRoots,
      defaultModelSelection,
    }) => {
      const normalizedRoot = await runEffect(
        dependencies.workspacePaths.normalizeWorkspaceRoot(workspaceRoot, {
          createIfMissing: createWorkspaceRootIfMissing,
        }),
        "Failed to normalize the project workspace.",
      );
      const normalizedAdditionalRoots = await Promise.all(
        additionalWorkspaceRoots.map((root) =>
          runEffect(
            dependencies.workspacePaths.normalizeWorkspaceRoot(root),
            "Failed to normalize an additional workspace directory.",
          ),
        ),
      );
      const existing = await runEffect(
        dependencies.projectionSnapshotQuery.getActiveProjectByWorkspaceRoot(normalizedRoot),
        "Failed to inspect existing projects.",
      );
      if (Option.isSome(existing)) {
        throw new McpToolError(
          "invalid_request",
          `Project '${existing.value.id}' already uses workspace root '${normalizedRoot}'.`,
        );
      }

      const projectId = ProjectId.make(crypto.randomUUID());
      const result = await runEffect(
        dispatch(dependencies, {
          type: "project.create",
          commandId: commandId(),
          projectId,
          title: title ?? (NodePath.basename(normalizedRoot) || "project"),
          workspaceRoot: normalizedRoot,
          additionalWorkspaceRoots: [
            ...new Set(normalizedAdditionalRoots.filter((root) => root !== normalizedRoot)),
          ],
          defaultModelSelection:
            defaultModelSelection === undefined
              ? null
              : defaultModelSelection === null
                ? null
                : decodeModelSelection(defaultModelSelection),
          createdAt: nowIso(),
        }),
        "Failed to create the project.",
      );
      return toolResult(
        { projectId, sequence: result.sequence },
        `Created project '${projectId}'.`,
      );
    },
  );

  server.registerTool(
    "update_project",
    {
      title: "Update a Cafe Code project",
      description:
        "Update project metadata. Omitted fields remain unchanged; clearDefaultModelSelection removes the project default.",
      inputSchema: {
        projectId: entityId,
        title: nonEmptyString.optional(),
        workspaceRoot: nonEmptyString.optional(),
        additionalWorkspaceRoots: z.array(nonEmptyString).optional(),
        defaultModelSelection: modelSelection.optional(),
        clearDefaultModelSelection: z.boolean().default(false),
      },
      outputSchema: z.object({ projectId: entityId, sequence: z.number().int().nonnegative() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({
      projectId,
      title,
      workspaceRoot,
      additionalWorkspaceRoots,
      defaultModelSelection,
      clearDefaultModelSelection,
    }) => {
      if (defaultModelSelection !== undefined && clearDefaultModelSelection) {
        throw new McpToolError(
          "invalid_request",
          "Choose either defaultModelSelection or clearDefaultModelSelection, not both.",
        );
      }
      const projectOption = await runEffect(
        dependencies.projectionSnapshotQuery.getProjectShellById(ProjectId.make(projectId)),
        "Failed to load the project.",
      );
      if (Option.isNone(projectOption))
        throw new McpToolError("invalid_request", `Active project '${projectId}' does not exist.`);
      const project = projectOption.value;
      const nextWorkspaceRoot = workspaceRoot
        ? await runEffect(
            dependencies.workspacePaths.normalizeWorkspaceRoot(workspaceRoot),
            "Failed to normalize the project workspace.",
          )
        : undefined;
      const nextAdditionalRoots =
        additionalWorkspaceRoots === undefined
          ? undefined
          : await Promise.all(
              additionalWorkspaceRoots.map((root) =>
                runEffect(
                  dependencies.workspacePaths.normalizeWorkspaceRoot(root),
                  "Failed to normalize an additional workspace directory.",
                ),
              ),
            );
      const primaryRoot = nextWorkspaceRoot ?? project.workspaceRoot;
      const result = await runEffect(
        dispatch(dependencies, {
          type: "project.meta.update",
          commandId: commandId(),
          projectId: project.id,
          ...(title !== undefined ? { title } : {}),
          ...(nextWorkspaceRoot !== undefined ? { workspaceRoot: nextWorkspaceRoot } : {}),
          ...(nextAdditionalRoots !== undefined
            ? {
                additionalWorkspaceRoots: [
                  ...new Set(nextAdditionalRoots.filter((root) => root !== primaryRoot)),
                ],
              }
            : {}),
          ...(clearDefaultModelSelection
            ? { defaultModelSelection: null }
            : defaultModelSelection !== undefined
              ? { defaultModelSelection: decodeModelSelection(defaultModelSelection) }
              : {}),
        }),
        "Failed to update the project.",
      );
      return toolResult(
        { projectId: project.id, sequence: result.sequence },
        `Updated project '${project.id}'.`,
      );
    },
  );

  server.registerTool(
    "delete_project",
    {
      title: "Delete a Cafe Code project",
      description: "Soft-delete a project. Set force=true to also soft-delete its active threads.",
      inputSchema: { projectId: entityId, force: z.boolean().default(false) },
      outputSchema: z.object({ projectId: entityId, sequence: z.number().int().nonnegative() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ projectId, force }) => {
      const result = await runEffect(
        dispatch(dependencies, {
          type: "project.delete",
          commandId: commandId(),
          projectId: ProjectId.make(projectId),
          force,
        }),
        "Failed to delete the project.",
      );
      return toolResult(
        { projectId, sequence: result.sequence },
        `Deleted project '${projectId}'.`,
      );
    },
  );
}

function registerThreadTools(
  server: McpServer,
  dependencies: CafeMcpDependencies,
  options: CafeMcpServerOptions,
): void {
  // Keep the legacy parser and its defaults to preserve the exact argument
  // hash on unexpired operation receipts. Access is fixed by the chat policy.
  const legacyRuntimeMode = runtimeMode.describe(
    "Deprecated receipt field. All chats use Full access.",
  );
  const legacyInteractionMode = interactionMode.describe(
    "Deprecated receipt field. Use default for Full access.",
  );
  server.registerTool(
    "create_thread",
    {
      title: "Create a Cafe Code thread",
      description:
        "Create a standalone chat or a thread in a project. Provider/model defaults resolve from Cafe settings and the selected project when omitted. " +
        (options.managementLaunchContext
          ? THREAD_GROUP_GUIDANCE
          : "This connection has no launch chat. Pass groupId to group a worker, otherwise it starts at top level.") +
        " Use description to record its purpose. Cafe records how the chat was created. Retain requestId: after a lost acknowledgement, get_operation names the exact planned threadId. Finding that ID confirms creation. Absence never authorizes a replacement request.",
      inputSchema: {
        groupId: groupIdInput.optional(),
        // Keep this optional without a schema default. Old request IDs must
        // still match the original receipt when the caller omits placement.
        topLevel: z
          .boolean()
          .optional()
          .describe("Explicitly create outside all groups. Cannot be true with groupId."),
        description: threadDescriptionInput.optional(),
        projectId: entityId.nullable().default(null),
        title: nonEmptyString.default("New chat"),
        providerInstanceId: providerInstanceId.optional(),
        model: nonEmptyString.optional(),
        providerOptions: z.array(providerOption).optional(),
        runtimeMode: legacyRuntimeMode.default(DEFAULT_RUNTIME_MODE),
        interactionMode: legacyInteractionMode.default("default"),
        branch: nonEmptyString.nullable().default(null),
        worktreePath: nonEmptyString.nullable().default(null),
      },
      outputSchema: z.object({ threadId: entityId, sequence: z.number().int().nonnegative() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      const {
        projectId,
        title,
        providerInstanceId: selectedProviderInstanceId,
        model,
        providerOptions,
        interactionMode: selectedInteractionMode,
        branch,
        worktreePath,
        groupId,
        topLevel,
        description,
      } = args;
      if (topLevel && groupId !== undefined) {
        throw new McpToolError("invalid_request", "Choose either groupId or topLevel: true.");
      }
      if (selectedInteractionMode !== DEFAULT_PROVIDER_INTERACTION_MODE) {
        throw new McpToolError(
          "invalid_request",
          "Chats use Full access without a selectable workflow.",
        );
      }
      const requestId = requestIdOf(args);
      const projectOption =
        projectId === null
          ? Option.none()
          : await runEffect(
              dependencies.projectionSnapshotQuery.getProjectShellById(ProjectId.make(projectId)),
              "Failed to load the target project.",
            );
      if (projectId !== null && Option.isNone(projectOption))
        throw new McpToolError("invalid_request", `Active project '${projectId}' does not exist.`);
      const project = Option.getOrUndefined(projectOption);
      const selection = await runEffect(
        resolveCreateThreadModelSelection(
          dependencies,
          {
            ...(selectedProviderInstanceId ? { instanceId: selectedProviderInstanceId } : {}),
            ...(model ? { model } : {}),
            ...(providerOptions ? { options: providerOptions } : {}),
          },
          project?.defaultModelSelection,
        ),
        "Failed to resolve a provider and model for the thread.",
      );
      // Derived from the reservation: the same request names the same thread,
      // and the engine refuses a second creation of an existing ID.
      const threadId = ThreadId.make(mintTargetId(options, requestId, "create_thread"));
      const createdAt = nowIso();
      const result = await runEffect(
        dispatch(dependencies, {
          type: "thread.create",
          commandId: mintCommandId(options, requestId, "create_thread"),
          threadId,
          projectId: project?.id ?? null,
          title,
          modelSelection: selection,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch,
          worktreePath,
          // The signed launch is the only implicit parent. A client cannot
          // choose it through arguments, the visible tab or a project ID.
          // Let the serial engine resolve reuse vs creation in one commit.
          ...(groupId !== undefined
            ? { groupId: ThreadGroupId.make(groupId) }
            : options.managementLaunchContext && !topLevel
              ? { defaultGroupId: ThreadGroupId.make(crypto.randomUUID()) }
              : {}),
          ...(description !== undefined ? { description } : {}),
          provenance: mcpThreadProvenance(options, createdAt),
          createdAt,
        }),
        groupId !== undefined
          ? "Failed to create the thread. Its group may have been deleted; check list_thread_groups."
          : "Failed to create the thread.",
      );
      return toolResult({ threadId, sequence: result.sequence }, `Created thread '${threadId}'.`);
    },
  );

  server.registerTool(
    "update_thread",
    {
      title: "Update a Cafe Code thread",
      description:
        "Rename or move a thread, or set its provider, model, and provider options. Changing projectId works on both idle and running chats: an in-flight turn finishes in its current workspace and future turns adopt the destination project's folder while stale branch/worktree overrides clear. Set groupId to move an existing unarchived chat (with its owned groups) into a live group, or null to return it to top level. Set originClassification to correct its human/agent/unknown label. Group and label edits preserve the exact chat, transcript, project, provider settings and running work. They grant no authority and never rewrite creation provenance.",
      inputSchema: {
        threadId: entityId,
        groupId: groupIdInput
          .nullable()
          .optional()
          .describe(
            "Destination live group; null detaches to top level; omitted keeps membership.",
          ),
        originClassification: z.enum(["human", "agent", "unknown"]).optional(),
        projectId: entityId.nullable().optional(),
        title: nonEmptyString.optional(),
        providerInstanceId: providerInstanceId.optional(),
        model: nonEmptyString.optional(),
        providerOptions: z.array(providerOption).optional(),
        runtimeMode: legacyRuntimeMode.optional(),
        interactionMode: legacyInteractionMode.optional(),
        branch: nonEmptyString.nullable().optional(),
        worktreePath: nonEmptyString.nullable().optional(),
        description: threadDescriptionInput
          .nullable()
          .optional()
          .describe("Purpose/description; null clears. Does not change the origin label."),
      },
      outputSchema: z.object({ threadId: entityId, sequences: z.array(z.number().int()) }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({
      threadId,
      groupId,
      originClassification,
      projectId,
      title,
      providerInstanceId: selectedProviderInstanceId,
      model,
      providerOptions,
      runtimeMode: selectedRuntimeMode,
      interactionMode: selectedInteractionMode,
      branch,
      worktreePath,
      description,
    }) => {
      if (selectedRuntimeMode !== undefined && selectedRuntimeMode !== DEFAULT_RUNTIME_MODE) {
        throw new McpToolError("invalid_request", "Full access is the only chat access policy.");
      }
      if (
        selectedInteractionMode !== undefined &&
        selectedInteractionMode !== DEFAULT_PROVIDER_INTERACTION_MODE
      ) {
        throw new McpToolError(
          "invalid_request",
          "Chats use Full access without a selectable workflow.",
        );
      }
      const threadOption = await runEffect(
        dependencies.projectionSnapshotQuery.getThreadShellById(ThreadId.make(threadId)),
        "Failed to load the thread.",
      );
      if (Option.isNone(threadOption))
        throw new McpToolError("invalid_request", `Active thread '${threadId}' does not exist.`);
      const thread = threadOption.value;
      if (projectId !== undefined && projectId !== null) {
        const projectOption = await runEffect(
          dependencies.projectionSnapshotQuery.getProjectShellById(ProjectId.make(projectId)),
          "Failed to load the destination project.",
        );
        if (Option.isNone(projectOption)) {
          throw new McpToolError(
            "invalid_request",
            `Active project '${projectId}' does not exist.`,
          );
        }
      }
      const selectionRequested =
        selectedProviderInstanceId !== undefined ||
        model !== undefined ||
        providerOptions !== undefined;
      const selection = selectionRequested
        ? await runEffect(
            resolveUpdateThreadModelSelection(
              dependencies,
              {
                ...(selectedProviderInstanceId ? { instanceId: selectedProviderInstanceId } : {}),
                ...(model ? { model } : {}),
                ...(providerOptions ? { options: providerOptions } : {}),
              },
              thread.modelSelection,
            ),
            "Failed to resolve the requested provider settings.",
          )
        : undefined;

      const sequences: number[] = [];
      if (
        projectId !== undefined ||
        title !== undefined ||
        selection !== undefined ||
        branch !== undefined ||
        worktreePath !== undefined
      ) {
        const result = await runEffect(
          dispatch(dependencies, {
            type: "thread.meta.update",
            commandId: commandId(),
            threadId: thread.id,
            ...(projectId !== undefined
              ? { projectId: projectId === null ? null : ProjectId.make(projectId) }
              : {}),
            ...(title !== undefined ? { title } : {}),
            ...(selection !== undefined ? { modelSelection: selection } : {}),
            ...(branch !== undefined ? { branch } : {}),
            ...(worktreePath !== undefined ? { worktreePath } : {}),
          }),
          "Failed to update thread metadata.",
        );
        sequences.push(result.sequence);
      }
      if (
        groupId !== undefined ||
        originClassification !== undefined ||
        description !== undefined
      ) {
        const result = await runEffect(
          dispatch(dependencies, {
            type: "thread.metadata.update",
            commandId: commandId(),
            threadId: thread.id,
            ...(groupId !== undefined
              ? { groupId: groupId === null ? null : ThreadGroupId.make(groupId) }
              : {}),
            ...(originClassification !== undefined ? { originClassification } : {}),
            ...(description !== undefined ? { description } : {}),
          }),
          "Failed to update thread organization. The chat and destination ancestry must be live and unarchived; groups cannot contain cycles or exceed the nesting limit.",
        );
        sequences.push(result.sequence);
      }
      return toolResult({ threadId, sequences }, `Updated thread '${threadId}'.`);
    },
  );

  server.registerTool(
    "send_message",
    {
      title: "Send a message to a Cafe Code thread",
      description:
        "Send a durable user message. Cafe Code starts a new turn or safely steers the active turn according to current runtime state.",
      inputSchema: {
        threadId: entityId,
        message: z.string().trim().min(1).max(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
      },
      outputSchema: z.object({
        threadId: entityId,
        messageId: entityId,
        sequence: z.number().int().nonnegative(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ threadId, message }) => {
      const threadOption = await runEffect(
        dependencies.projectionSnapshotQuery.getThreadShellById(ThreadId.make(threadId)),
        "Failed to load the thread.",
      );
      if (Option.isNone(threadOption))
        throw new McpToolError("invalid_request", `Active thread '${threadId}' does not exist.`);
      const thread = threadOption.value;
      const messageId = MessageId.make(crypto.randomUUID());
      const result = await runEffect(
        dispatch(dependencies, {
          type: "thread.turn.start",
          commandId: commandId(),
          threadId: thread.id,
          message: { messageId, role: "user", text: message, attachments: [] },
          // This shell can predate a queued update_thread or an active turn.
          // Let the engine bind the destination's settings at admission.
          useThreadModelSelection: true,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: nowIso(),
        }),
        "Failed to send the message.",
      );
      return toolResult(
        { threadId, messageId, sequence: result.sequence },
        `Accepted message '${messageId}' for thread '${threadId}'.`,
      );
    },
  );

  server.registerTool(
    "interrupt_thread",
    {
      title: "Interrupt a Cafe Code thread",
      description:
        "Interrupt the active provider turn for one thread without deleting its history.",
      inputSchema: { threadId: entityId },
      outputSchema: z.object({ threadId: entityId, sequence: z.number().int().nonnegative() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ threadId }) => {
      const result = await runEffect(
        dispatch(dependencies, {
          type: "thread.turn.interrupt",
          commandId: commandId(),
          threadId: ThreadId.make(threadId),
          createdAt: nowIso(),
        }),
        "Failed to interrupt the thread.",
      );
      return toolResult(
        { threadId, sequence: result.sequence },
        `Requested interruption for thread '${threadId}'.`,
      );
    },
  );

  const registerThreadLifecycleTool = (
    name: "archive_thread" | "unarchive_thread" | "delete_thread" | "restore_thread",
    config: { readonly title: string; readonly description: string; readonly destructive: boolean },
    commandType: "thread.archive" | "thread.unarchive" | "thread.delete" | "thread.restore",
  ) =>
    server.registerTool(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema: { threadId: entityId },
        outputSchema: z.object({ threadId: entityId, sequence: z.number().int().nonnegative() }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: config.destructive,
          openWorldHint: false,
        },
      },
      async ({ threadId }) => {
        const result = await runEffect(
          dispatch(dependencies, {
            type: commandType,
            commandId: commandId(),
            threadId: ThreadId.make(threadId),
          }),
          `Failed to ${name.replace("_thread", "")} the thread.`,
        );
        return toolResult(
          { threadId, sequence: result.sequence },
          `${config.title} '${threadId}'.`,
        );
      },
    );

  registerThreadLifecycleTool(
    "archive_thread",
    {
      title: "Archive a Cafe Code thread",
      description:
        "Archive a thread and the chats in its groups, including nested groups. Archived threads can be unarchived in Cafe.",
      destructive: false,
    },
    "thread.archive",
  );
  registerThreadLifecycleTool(
    "unarchive_thread",
    {
      title: "Unarchive a Cafe Code thread",
      description: "Return an archived thread to its project's active thread list.",
      destructive: false,
    },
    "thread.unarchive",
  );
  registerThreadLifecycleTool(
    "delete_thread",
    {
      title: "Delete a Cafe Code thread",
      description:
        "Move a thread, its groups and all nested chats to Trash. This requests a stop for running members.",
      destructive: true,
    },
    "thread.delete",
  );
  registerThreadLifecycleTool(
    "restore_thread",
    {
      title: "Restore a Cafe Code thread",
      description: "Restore a soft-deleted thread from Cafe Code's recycle bin.",
      destructive: false,
    },
    "thread.restore",
  );
}

function registerProviderMutationTools(
  server: McpServer,
  dependencies: CafeMcpDependencies,
  options: CafeMcpServerOptions,
): void {
  server.registerTool(
    "set_provider_settings",
    {
      title: "Set provider settings",
      description:
        "Patch one provider instance. Read get_provider_settings and its configSchema first. Omitted fields and environment names are preserved; redacted or omitted secret values preserve existing secrets. Clear a variable with clear=true or clearEnvironment. Config is a shallow patch; clearConfigKeys removes exact fields. Saved settings do not attest native adoption.",
      inputSchema: {
        instanceId: providerInstanceId,
        driver: providerInstanceId.optional(),
        displayName: nonEmptyString.nullable().optional(),
        accentColor: nonEmptyString.nullable().optional(),
        enabled: z.boolean().optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        replaceConfig: z.boolean().default(false),
        clearConfigKeys: z.array(nonEmptyString.max(128)).max(64).default([]),
        clearEnvironment: z
          .array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/))
          .max(128)
          .default([]),
        environment: z
          .array(
            z.object({
              name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/),
              value: z.string().optional(),
              sensitive: z.boolean().optional(),
              valueRedacted: z.boolean().optional(),
              clear: z.boolean().optional(),
            }),
          )
          .max(128)
          .optional(),
        defaultModel: nonEmptyString.nullable().optional(),
        defaultModelOptions: z.array(providerOption).nullable().optional(),
      },
      outputSchema: z.object({ instanceId: providerInstanceId, updated: z.literal(true) }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({
      instanceId,
      driver,
      displayName,
      accentColor,
      enabled,
      config,
      replaceConfig,
      clearConfigKeys,
      clearEnvironment,
      environment,
      defaultModel,
      defaultModelOptions,
    }) => {
      const id = ProviderInstanceId.make(instanceId);
      await runEffect(
        dependencies.serverSettings.updateSettingsWith((settings) =>
          Effect.gen(function* () {
            const existing = effectiveProviderSettings(settings, id);
            if (!existing && !driver) {
              throw new McpToolError(
                "invalid_request",
                "driver is required when creating a new provider instance.",
              );
            }
            let next: ProviderInstanceConfig = {
              ...(existing ?? { driver: ProviderDriverKind.make(driver!) }),
              ...(driver !== undefined ? { driver: ProviderDriverKind.make(driver) } : {}),
              ...(enabled !== undefined ? { enabled } : {}),
            };
            if (driver !== undefined && driver !== existing?.driver) {
              // Materialized driver-specific config can include OpenCode's
              // password. Never carry it into another driver's plain config.
              const { config: _retiredConfig, ...retained } = next;
              next = retained;
            }
            const configPatch = patchProviderConfig(
              driver !== undefined && driver !== existing?.driver ? undefined : existing?.config,
              config,
              clearConfigKeys,
              replaceConfig,
              next.driver,
            );
            if (configPatch !== undefined) next = { ...next, config: configPatch };
            const environmentPatch = patchProviderEnvironment(
              existing?.environment,
              environment,
              clearEnvironment,
            );
            if (environmentPatch !== undefined) next = { ...next, environment: environmentPatch };
            next = withNullableField(next, "displayName", displayName);
            next = withNullableField(next, "accentColor", accentColor);
            next = withNullableField(next, "defaultModel", defaultModel);
            next = withNullableField(next, "defaultModelOptions", defaultModelOptions);

            const builtInDriver = BUILT_IN_DRIVERS.find(
              (candidate) => candidate.driverKind === next.driver,
            );
            if (builtInDriver) {
              const decodeConfig = BUILT_IN_CONFIG_DECODERS.get(builtInDriver.driverKind);
              if (!decodeConfig) {
                throw new McpToolError(
                  "invalid_request",
                  `Provider driver '${next.driver}' is not available.`,
                );
              }
              const validation = yield* Effect.exit(
                decodeConfig(next.config ?? builtInDriver.defaultConfig()),
              );
              if (validation._tag === "Failure") {
                // Schema diagnostics can include submitted secret values. Keep the
                // MCP error deliberately generic and let the provider settings UI
                // expose its normal redacted validation state.
                throw new McpToolError(
                  "invalid_request",
                  `Invalid settings for provider driver '${next.driver}'.`,
                );
              }
            }

            return { providerInstances: { ...settings.providerInstances, [id]: next } };
          }),
        ),
        "Failed to save provider settings.",
      );
      return toolResult(
        { instanceId: id, updated: true as const },
        `Updated provider settings for '${id}'.`,
      );
    },
  );

  const registerRestartTool = (
    name: "restart_provider" | "restart_provider_and_resume",
    config: {
      readonly title: string;
      readonly description: string;
      readonly resumeActiveSessions: boolean;
    },
  ) =>
    server.registerTool(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema: {
          instanceId: providerInstanceId,
          requestId: requestIdSchema.optional(),
          ...(config.resumeActiveSessions
            ? {
                resumeMessage: z
                  .string()
                  .trim()
                  .min(1)
                  .max(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
                  .default(DEFAULT_PROVIDER_RESTART_RESUME_MESSAGE),
              }
            : {}),
        },
        outputSchema: z.object({
          instanceId: providerInstanceId,
          scheduled: z.literal(true),
          resumeActiveSessions: z.boolean(),
          delayMs: z.number().int().nonnegative(),
          completion: z
            .object({
              stoppedSessionCount: z.number().int().nonnegative(),
              activeSessionCount: z.number().int().nonnegative(),
              resumedThreadCount: z.number().int().nonnegative(),
              failedResumeThreadCount: z.number().int().nonnegative(),
            })
            .optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async (input) => {
        const id = ProviderInstanceId.make(input.instanceId);
        await runEffect(
          dependencies.providerService.getInstanceInfo(id),
          `Provider instance '${id}' is not available.`,
        );

        const result = {
          instanceId: id,
          scheduled: true as const,
          resumeActiveSessions: config.resumeActiveSessions,
          delayMs: CAFE_MCP_RESTART_DELAY_MS,
        };
        const settle = (state: "completed" | "failed", completion?: Record<string, unknown>) =>
          options.operations && options.operationOwner && input.requestId
            ? options.operations.settle(options.operationOwner, input.requestId, state, {
                ...result,
                phase: state,
                operation: operationReference(options.operationOwner, input.requestId, state),
                ...(completion ? { completion } : {}),
              })
            : Effect.void;
        const backgroundJob = restartProviderRuntimeWithPolicy(dependencies, {
          instanceId: id,
          resumeActiveSessions: config.resumeActiveSessions,
          ...(config.resumeActiveSessions && "resumeMessage" in input
            ? { resumeMessage: input.resumeMessage }
            : {}),
        }).pipe(
          Effect.tap((result) =>
            Effect.logInfo("scheduled MCP provider restart completed", {
              instanceId: result.instanceId,
              stoppedSessionCount: result.stoppedSessionCount,
              activeSessionCount: result.activeSessionCount,
              resumedThreadCount: result.resumedThreadIds.length,
              failedResumeThreadCount: result.failedResumeThreadIds.length,
            }),
          ),
          Effect.tap((completed) =>
            settle("completed", {
              stoppedSessionCount: completed.stoppedSessionCount,
              activeSessionCount: completed.activeSessionCount,
              resumedThreadCount: completed.resumedThreadIds.length,
              failedResumeThreadCount: completed.failedResumeThreadIds.length,
            }).pipe(
              Effect.catchCause(() =>
                Effect.logWarning("MCP restart completion receipt is unavailable", {
                  instanceId: id,
                }),
              ),
            ),
          ),
          Effect.catchCause(() =>
            settle("failed").pipe(
              Effect.catchCause(() => Effect.void),
              Effect.andThen(
                Effect.logError("scheduled MCP provider restart failed", { instanceId: id }),
              ),
            ),
          ),
          Effect.asVoid,
        );
        (options.scheduleRestart ?? defaultScheduleRestart)(backgroundJob);

        return toolResult(
          result,
          config.resumeActiveSessions
            ? `Scheduled restart of '${id}'; Cafe Code will resume threads that are running at the restart boundary.`
            : `Scheduled restart of '${id}' without automatic session resumption.`,
        );
      },
    );

  registerRestartTool("restart_provider", {
    title: "Restart a provider",
    description:
      "Restart one provider instance and interrupt its live sessions without automatically resuming them. The restart begins after this tool returns.",
    resumeActiveSessions: false,
  });
  registerRestartTool("restart_provider_and_resume", {
    title: "Restart and resume a provider",
    description:
      "Restart one provider instance, then send a durable resume message to every thread that was running when shutdown began. The restart begins after this tool returns, so an agent may safely restart its own provider.",
    resumeActiveSessions: true,
  });
}

function registerDesktopRestart(server: McpServer, options: CafeMcpServerOptions) {
  const { operations, operationOwner, scheduleDesktopRestart } = options;
  if (!operations || !operationOwner || !scheduleDesktopRestart) return;

  server.registerTool(
    "restart_cafe_code",
    {
      title: "Restart Cafe Code (Debug)",
      description:
        "Only when the user explicitly requests a Cafe Code restart, gracefully relaunch this Debug desktop and its backend. Leave the provider daemon and running chats in place. No build, provider restart or message replay. The UI briefly disconnects. A scheduled receipt does not confirm relaunch. Never retry automatically.",
      inputSchema: z.strictObject({ requestId: requestIdSchema.optional() }),
      outputSchema: z.object({
        scheduled: z.literal(true),
        target: z.literal("debug-desktop"),
        providerSessions: z.literal("leave-running"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ requestId }) => {
      // The management wrapper mints an ID even for an empty argument object
      // and reserves this exact bearer/intent before entering the handler.
      if (!requestId) throw new McpToolError("unavailable", "Missing restart receipt.");
      const onFailure = operations
        .settle(operationOwner, requestId, "failed", {
          phase: "failed",
          scheduled: false,
          operation: operationReference(operationOwner, requestId, "failed"),
        })
        .pipe(
          Effect.catch(() => Effect.logWarning("Desktop restart failure receipt unavailable")),
          Effect.andThen(Effect.logWarning("Desktop restart handoff failed")),
        );
      if (!(await Effect.runPromise(scheduleDesktopRestart(onFailure)))) {
        throw new McpToolError("conflict", "A restart was already requested for this desktop.");
      }
      return toolResult(
        { scheduled: true, target: "debug-desktop", providerSessions: "leave-running" },
        "Requested a Debug desktop relaunch with provider sessions left running.",
      );
    },
  );
}

export function makeCafeMcpServer(
  dependencies: CafeMcpDependencies,
  options: CafeMcpServerOptions = {},
): McpServer {
  const server = new McpServer(
    { name: CAFE_MCP_SERVER_NAME, version: CAFE_MCP_SERVER_VERSION },
    {
      instructions:
        "For account quotas, call get_provider_usage directly without chat discovery. For chat work, call get_cafe_context once per connection and reuse known IDs; discover only missing exact IDs. Cafe Code thread IDs use cafe_thread_<uuid> (older threads may be a bare UUID); read them with get_thread or check them with get_thread_status. Use get_thread_usage for chat context tokens and cached quota. Follow pagination and omissions. Use each action's receipt to reconcile uncertain outcomes; never auto-retry. Recorded intent is not native completion." +
        (options.managementLaunchContext ? " " + THREAD_GROUP_GUIDANCE : ""),
    },
  );

  installManagementToolResults(server, options);
  registerDiscoveryTools(server, dependencies);
  registerThreadStatusTools(server, dependencies, options);
  registerThreadUsageTool(server, dependencies, options);
  registerProviderUsageTool(server, dependencies);
  registerThreadQuestionTools(server, dependencies);
  if (dependencies.scheduledFollowups)
    registerScheduledFollowupTools(server, dependencies.scheduledFollowups);
  registerProjectTools(server, dependencies);
  registerThreadTools(server, dependencies, options);
  registerThreadGroupTools(server, dependencies, options);
  registerProviderMutationTools(server, dependencies, options);
  registerDesktopRestart(server, options);
  registerPluginTools(server, options);
  return server;
}
