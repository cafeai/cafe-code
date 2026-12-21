import {
  CommandId,
  OrchestrationReadModel,
  ProjectId,
  type ClientOrchestrationCommand,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/unstable/cli";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http";

import { AuthControlPlaneRuntimeLive } from "../auth/Layers/AuthControlPlane.ts";
import { AuthControlPlane } from "../auth/Services/AuthControlPlane.ts";
import type { AuthControlPlaneShape } from "../auth/Services/AuthControlPlane.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationLayerLive } from "../orchestration/runtimeLayer.ts";
import { layerConfig as SqlitePersistenceLayerLive } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import {
  clearPersistedServerRuntimeState,
  type PersistedServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { WorkspacePathsLive } from "../workspace/Layers/WorkspacePaths.ts";
import { WorkspacePaths } from "../workspace/Services/WorkspacePaths.ts";
import { type CliAuthLocationFlags, projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

type ProjectMutationTarget = {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
};

type ProjectCommandExecutionMode = "live" | "offline";
type ProjectCliDispatchCommand = Extract<
  ClientOrchestrationCommand,
  { type: "project.create" | "project.meta.update" | "project.delete" }
>;

class ProjectCommandError extends Data.TaggedError("ProjectCommandError")<{
  readonly message: string;
}> {}

const ProjectCliRuntimeLive = Layer.mergeAll(
  WorkspacePathsLive,
  OrchestrationLayerLive.pipe(
    Layer.provideMerge(RepositoryIdentityResolverLive),
    Layer.provideMerge(SqlitePersistenceLayerLive),
  ),
);

const PROJECT_CLI_LIVE_SERVER_TIMEOUT = Duration.seconds(1);
const OrchestrationHttpErrorResponse = Schema.Struct({
  error: Schema.String,
});

const withProjectCliSessionToken = <A, E, R>(
  authControlPlane: AuthControlPlaneShape,
  run: (token: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    authControlPlane.issueSession({
      role: "owner",
      label: "cafe code project cli",
    }),
    (issued) => run(issued.token),
    (issued) => authControlPlane.revokeSession(issued.sessionId).pipe(Effect.ignore({ log: true })),
  );

const withProjectCliLiveServerTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.timeout(PROJECT_CLI_LIVE_SERVER_TIMEOUT));

const runLiveServerRequest = <A, E extends Error, R>(
  request: HttpClientRequest.HttpClientRequest,
  handle: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const response = yield* httpClient.execute(request);
    return yield* handle(response);
  }).pipe(withProjectCliLiveServerTimeout);

const decodeOrchestrationReadModelResponse = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.schemaBodyJson(OrchestrationReadModel)(response);

const readErrorMessageFromResponse = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.schemaBodyJson(OrchestrationHttpErrorResponse)(response).pipe(
    Effect.map((body) => body.error),
    Effect.catch(() => Effect.succeed(null)),
    Effect.map((body) => {
      if (typeof body === "string" && body.trim().length > 0) {
        return body;
      }
      return `Server request failed with status ${response.status}.`;
    }),
  );

const normalizeWorkspaceRootForProjectCommand = Effect.fn(
  "normalizeWorkspaceRootForProjectCommand",
)(function* (workspaceRoot: string) {
  const workspacePaths = yield* WorkspacePaths;
  return yield* workspacePaths.normalizeWorkspaceRoot(workspaceRoot);
});

const resolveProjectTitle = Effect.fn("resolveProjectTitle")(function* (
  workspaceRoot: string,
  explicitTitle?: string,
) {
  if (explicitTitle !== undefined) {
    const trimmed = explicitTitle.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    return yield* new ProjectCommandError({ message: "Project title cannot be empty." });
  }

  const path = yield* Path.Path;
  const basename = path.basename(workspaceRoot).trim();
  return basename.length > 0 ? basename : "project";
});

const findActiveProjectTarget = Effect.fn("findActiveProjectTarget")(function* (input: {
  readonly snapshot: OrchestrationReadModel;
  readonly identifier: string;
}) {
  const trimmedIdentifier = input.identifier.trim();
  if (trimmedIdentifier.length === 0) {
    return yield* new ProjectCommandError({ message: "Project identifier cannot be empty." });
  }

  const activeProjects = input.snapshot.projects.filter((project) => project.deletedAt === null);
  const exactIdMatch = activeProjects.find((project) => project.id === trimmedIdentifier);
  if (exactIdMatch) {
    return {
      id: exactIdMatch.id,
      title: exactIdMatch.title,
      workspaceRoot: exactIdMatch.workspaceRoot,
    } satisfies ProjectMutationTarget;
  }

  const normalizedWorkspaceRootResult = yield* Effect.exit(
    normalizeWorkspaceRootForProjectCommand(trimmedIdentifier),
  );
  const normalizedWorkspaceRoot = Exit.isSuccess(normalizedWorkspaceRootResult)
    ? normalizedWorkspaceRootResult.value
    : null;

  const exactWorkspaceMatch =
    normalizedWorkspaceRoot === null
      ? undefined
      : activeProjects.find((project) => project.workspaceRoot === normalizedWorkspaceRoot);

  const resolved = exactWorkspaceMatch;
  if (!resolved) {
    return yield* new ProjectCommandError({
      message: `No active project found for '${trimmedIdentifier}'.`,
    });
  }

  return {
    id: resolved.id,
    title: resolved.title,
    workspaceRoot: resolved.workspaceRoot,
  } satisfies ProjectMutationTarget;
});

const fetchLiveOrchestrationSnapshot = (origin: string, bearerToken: string) =>
  runLiveServerRequest(
    HttpClientRequest.get(`${origin}/api/orchestration/snapshot`).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.bearerToken(bearerToken),
    ),
    HttpClientResponse.matchStatus({
      "2xx": decodeOrchestrationReadModelResponse,
      orElse: (response) =>
        readErrorMessageFromResponse(response).pipe(
          Effect.flatMap((message) => Effect.fail(new ProjectCommandError({ message }))),
        ),
    }),
  );

const dispatchLiveOrchestrationCommand = (
  origin: string,
  bearerToken: string,
  command: ProjectCliDispatchCommand,
) =>
  HttpClientRequest.post(`${origin}/api/orchestration/dispatch`).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.bearerToken(bearerToken),
    HttpClientRequest.bodyJson(command),
    Effect.flatMap((request) =>
      runLiveServerRequest(
        request,
        HttpClientResponse.matchStatus({
          "2xx": () => Effect.void,
          orElse: (response) =>
            readErrorMessageFromResponse(response).pipe(
              Effect.flatMap((message) => Effect.fail(new ProjectCommandError({ message }))),
            ),
        }),
      ),
    ),
  );

const getOfflineSnapshot = Effect.fn("getOfflineSnapshot")(function* () {
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  return yield* projectionSnapshotQuery.getSnapshot();
});

const isLoopbackOrigin = (origin: string): boolean => {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]" ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname)
    );
  } catch {
    return false;
  }
};

const hasErrorList = (value: object): value is { readonly errors: ReadonlyArray<unknown> } =>
  "errors" in value && Array.isArray(value.errors);

const hasStringCode = (value: object): value is { readonly code: string } =>
  "code" in value && typeof value.code === "string";

const hasCauseProperty = (value: object): value is { readonly cause: unknown } =>
  "cause" in value && value.cause !== undefined;

const isConnectionRefusedCause = (cause: unknown, visited = new Set<unknown>()): boolean => {
  if (typeof cause !== "object" || cause === null || visited.has(cause)) {
    return false;
  }
  visited.add(cause);

  if (hasErrorList(cause)) {
    return (
      cause.errors.length > 0 &&
      cause.errors.every((entry) => isConnectionRefusedCause(entry, visited))
    );
  }

  if (hasStringCode(cause)) {
    return cause.code === "ECONNREFUSED";
  }

  if (hasCauseProperty(cause)) {
    return isConnectionRefusedCause(cause.cause, visited);
  }

  return false;
};

const isConfirmedOfflineLiveProbeError = (origin: string, error: unknown): boolean => {
  if (!isLoopbackOrigin(origin)) {
    return false;
  }
  if (!HttpClientError.isHttpClientError(error)) {
    return false;
  }
  return error.reason._tag === "TransportError" && isConnectionRefusedCause(error.reason.cause);
};

const isSamePersistedServerRuntimeState = (
  left: PersistedServerRuntimeState,
  right: PersistedServerRuntimeState,
): boolean =>
  left.version === right.version &&
  left.pid === right.pid &&
  left.host === right.host &&
  left.port === right.port &&
  left.origin === right.origin &&
  left.httpsPort === right.httpsPort &&
  left.httpsOrigin === right.httpsOrigin &&
  left.startedAt === right.startedAt;

const toInconclusiveLiveProbeError = (origin: string, error: unknown): ProjectCommandError => {
  if (Cause.isTimeoutError(error)) {
    return new ProjectCommandError({
      message: `Timed out probing the running Cafe Code server at ${origin}; refusing to modify projects offline while it may still be running.`,
    });
  }
  if (error instanceof ProjectCommandError) {
    return new ProjectCommandError({
      message: `Live Cafe Code server at ${origin} returned an error (${error.message}); refusing to modify projects offline while it may still be running.`,
    });
  }
  return new ProjectCommandError({
    message: `Could not confirm whether the Cafe Code server at ${origin} is offline; refusing to modify projects offline.`,
  });
};

const readPersistedServerRuntimeStateOrConfirmOffline = Effect.fn(
  "readPersistedServerRuntimeStateOrConfirmOffline",
)(function* (runtimeStatePath: string) {
  const runtimeState = yield* readPersistedServerRuntimeState(runtimeStatePath);
  if (Option.isSome(runtimeState)) {
    return runtimeState;
  }

  const fs = yield* FileSystem.FileSystem;
  const existsResult = yield* Effect.result(fs.exists(runtimeStatePath));
  if (Result.isFailure(existsResult) || existsResult.success) {
    return yield* new ProjectCommandError({
      message:
        "Could not verify whether a Cafe Code server is running from its runtime state file; refusing to modify projects offline.",
    });
  }

  return Option.none<PersistedServerRuntimeState>();
});

const clearConfirmedStaleServerRuntimeState = Effect.fn("clearConfirmedStaleServerRuntimeState")(
  function* (runtimeStatePath: string, probedState: PersistedServerRuntimeState) {
    const currentState = yield* readPersistedServerRuntimeState(runtimeStatePath);
    if (Option.isSome(currentState)) {
      if (!isSamePersistedServerRuntimeState(currentState.value, probedState)) {
        return yield* new ProjectCommandError({
          message:
            "Server runtime state changed while probing the Cafe Code server; refusing to clear it or modify projects offline.",
        });
      }
      yield* clearPersistedServerRuntimeState(runtimeStatePath);
      return;
    }

    const fs = yield* FileSystem.FileSystem;
    const existsResult = yield* Effect.result(fs.exists(runtimeStatePath));
    if (Result.isFailure(existsResult) || existsResult.success) {
      return yield* new ProjectCommandError({
        message:
          "Server runtime state changed while probing the Cafe Code server; refusing to clear it or modify projects offline.",
      });
    }
  },
);

const runProjectMutation = Effect.fn("runProjectMutation")(function* (
  flags: CliAuthLocationFlags,
  run: (input: {
    readonly snapshot: OrchestrationReadModel;
    readonly dispatch: (
      command: ProjectCliDispatchCommand,
    ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
    readonly mode: ProjectCommandExecutionMode;
  }) => Effect.Effect<
    string,
    Error,
    FileSystem.FileSystem | HttpClient.HttpClient | Path.Path | WorkspacePaths
  >,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel);
  const minimumLogLevel = config.logLevel;

  const runtimeState = yield* readPersistedServerRuntimeStateOrConfirmOffline(
    config.serverRuntimeStatePath,
  );

  if (Option.isSome(runtimeState)) {
    const liveRuntimeLayer = Layer.mergeAll(AuthControlPlaneRuntimeLive, WorkspacePathsLive).pipe(
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(ServerConfig, config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
    );

    const liveAttempt = yield* Effect.gen(function* () {
      const authControlPlane = yield* AuthControlPlane;
      return yield* withProjectCliSessionToken(authControlPlane, (token) =>
        Effect.gen(function* () {
          const snapshotResult = yield* Effect.result(
            fetchLiveOrchestrationSnapshot(runtimeState.value.origin, token),
          );
          if (Result.isFailure(snapshotResult)) {
            return {
              _tag: "probe-failed" as const,
              error: snapshotResult.failure,
            };
          }

          const output = yield* run({
            snapshot: snapshotResult.success,
            dispatch: (command) =>
              dispatchLiveOrchestrationCommand(runtimeState.value.origin, token, command),
            mode: "live",
          });
          yield* Console.log(output);
          return { _tag: "live-completed" as const };
        }),
      );
    }).pipe(Effect.provide(liveRuntimeLayer));

    if (liveAttempt._tag === "live-completed") {
      return;
    }

    if (!isConfirmedOfflineLiveProbeError(runtimeState.value.origin, liveAttempt.error)) {
      return yield* toInconclusiveLiveProbeError(runtimeState.value.origin, liveAttempt.error);
    }

    yield* clearConfirmedStaleServerRuntimeState(config.serverRuntimeStatePath, runtimeState.value);
  }

  const offlineRuntimeLayer = ProjectCliRuntimeLive.pipe(
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(ServerConfig, config)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
  );

  return yield* Effect.gen(function* () {
    const snapshot = yield* getOfflineSnapshot();
    const orchestrationEngine = yield* OrchestrationEngineService;
    const output = yield* run({
      snapshot,
      dispatch: (command) => orchestrationEngine.dispatch(command),
      mode: "offline",
    });
    yield* Console.log(output);
  }).pipe(Effect.provide(offlineRuntimeLayer));
});

const projectAddCommand = Command.make("add", {
  ...projectLocationFlags,
  workspaceRoot: Argument.string("path").pipe(
    Argument.withDescription("Workspace root to add as a project."),
  ),
  title: Flag.string("title").pipe(Flag.withDescription("Optional project title."), Flag.optional),
}).pipe(
  Command.withDescription("Add a project."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectAddMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: OrchestrationReadModel;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const workspaceRoot = yield* normalizeWorkspaceRootForProjectCommand(flags.workspaceRoot);
        const existingProject = snapshot.projects.find(
          (project) => project.deletedAt === null && project.workspaceRoot === workspaceRoot,
        );
        if (existingProject) {
          return yield* new ProjectCommandError({
            message: `An active project already exists for '${workspaceRoot}'.`,
          });
        }

        const title = yield* resolveProjectTitle(workspaceRoot, Option.getOrUndefined(flags.title));
        const projectId = ProjectId.make(crypto.randomUUID());
        yield* dispatch({
          type: "project.create",
          commandId: CommandId.make(crypto.randomUUID()),
          projectId,
          title,
          workspaceRoot,
          defaultModelSelection: null,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        return `Added project ${projectId} (${title}) at ${workspaceRoot}.`;
      }),
    ),
  ),
);

const projectRemoveCommand = Command.make("remove", {
  ...projectLocationFlags,
  project: Argument.string("project").pipe(
    Argument.withDescription("Project id or workspace root to remove."),
  ),
}).pipe(
  Command.withDescription("Remove a project."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectRemoveMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: OrchestrationReadModel;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const project = yield* findActiveProjectTarget({
          snapshot,
          identifier: flags.project,
        });
        yield* dispatch({
          type: "project.delete",
          commandId: CommandId.make(crypto.randomUUID()),
          projectId: project.id,
        });
        return `Removed project ${project.id} (${project.title}).`;
      }),
    ),
  ),
);

const projectRenameCommand = Command.make("rename", {
  ...projectLocationFlags,
  project: Argument.string("project").pipe(
    Argument.withDescription("Project id or workspace root to rename."),
  ),
  title: Argument.string("title").pipe(Argument.withDescription("New project title.")),
}).pipe(
  Command.withDescription("Rename a project."),
  Command.withHandler((flags) =>
    runProjectMutation(
      flags,
      Effect.fn("projectRenameMutation")(function* ({
        snapshot,
        dispatch,
      }: {
        readonly snapshot: OrchestrationReadModel;
        readonly dispatch: (
          command: ProjectCliDispatchCommand,
        ) => Effect.Effect<void, Error, FileSystem.FileSystem | HttpClient.HttpClient | Path.Path>;
      }) {
        const project = yield* findActiveProjectTarget({
          snapshot,
          identifier: flags.project,
        });
        const nextTitle = yield* resolveProjectTitle(project.workspaceRoot, flags.title);
        if (nextTitle === project.title) {
          return `Project ${project.id} is already named ${nextTitle}.`;
        }

        yield* dispatch({
          type: "project.meta.update",
          commandId: CommandId.make(crypto.randomUUID()),
          projectId: project.id,
          title: nextTitle,
        });
        return `Renamed project ${project.id} to ${nextTitle}.`;
      }),
    ),
  ),
);

export const projectCommand = Command.make("project").pipe(
  Command.withDescription("Manage projects."),
  Command.withSubcommands([projectAddCommand, projectRemoveCommand, projectRenameCommand]),
);

// Give downstream declarations a name for the Effect error without exporting its constructor.
export type { ProjectCommandError };
