/**
 * ProjectionThreadRepository - Projection repository interface for threads.
 *
 * Owns persistence operations for projected thread records in the
 * orchestration read model.
 *
 * @module ProjectionThreadRepository
 */
import {
  IsoDateTime,
  ModelSelection,
  NonNegativeInt,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  SubagentLimits,
  CodexContextWindowOverride,
  CodexPostTurnPercent,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ProjectionThread = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  title: Schema.String,
  modelSelection: ModelSelection,
  subagentLimits: Schema.optional(SubagentLimits),
  codexContextWindowOverride: Schema.optional(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optional(Schema.NullOr(CodexPostTurnPercent)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  latestTurnId: Schema.NullOr(TurnId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  pendingApprovalCount: NonNegativeInt,
  pendingUserInputCount: NonNegativeInt,
  hasActionableProposedPlan: NonNegativeInt,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectionThread = typeof ProjectionThread.Type;

/** One decoder shared by repository and snapshot reads; SQL NULL is legacy absence. */
const ProjectionThreadMappedSqlFields = ProjectionThread.mapFields(
  Struct.assign({
    modelSelection: Schema.fromJsonString(ModelSelection),
    subagentLimits: Schema.NullOr(Schema.fromJsonString(SubagentLimits)),
    codexContextWindowOverride: Schema.NullOr(CodexContextWindowOverride),
    codexPostTurnPercent: Schema.NullOr(CodexPostTurnPercent),
  }),
);
// Preserve legacy absence separately from an explicit Reset to live inheritance.
const ProjectionThreadSqlFields = Schema.Struct({
  ...ProjectionThreadMappedSqlFields.fields,
  codexContextWindowOverrideKnown: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  codexPostTurnPercentKnown: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});
export const ProjectionThreadSqlRow = ProjectionThreadSqlFields.pipe(
  Schema.decodeTo(
    Schema.toType(ProjectionThread),
    SchemaTransformation.transform<ProjectionThread, typeof ProjectionThreadSqlFields.Type>({
      decode: ({
        subagentLimits,
        codexContextWindowOverride,
        codexContextWindowOverrideKnown,
        codexPostTurnPercent,
        codexPostTurnPercentKnown,
        ...row
      }) => ({
        ...row,
        ...(subagentLimits === null ? {} : { subagentLimits }),
        ...(codexContextWindowOverrideKnown === 1 ? { codexContextWindowOverride } : {}),
        ...(codexPostTurnPercentKnown === 1 ? { codexPostTurnPercent } : {}),
      }),
      encode: (row) => ({
        ...row,
        subagentLimits: row.subagentLimits ?? null,
        codexContextWindowOverride: row.codexContextWindowOverride ?? null,
        codexContextWindowOverrideKnown: row.codexContextWindowOverride === undefined ? 0 : 1,
        codexPostTurnPercent: row.codexPostTurnPercent ?? null,
        codexPostTurnPercentKnown: row.codexPostTurnPercent === undefined ? 0 : 1,
      }),
    }),
  ),
);

export const GetProjectionThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type GetProjectionThreadInput = typeof GetProjectionThreadInput.Type;

export const DeleteProjectionThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type DeleteProjectionThreadInput = typeof DeleteProjectionThreadInput.Type;

export const ListProjectionThreadsByProjectInput = Schema.Struct({
  projectId: ProjectId,
});
export type ListProjectionThreadsByProjectInput = typeof ListProjectionThreadsByProjectInput.Type;

/**
 * ProjectionThreadRepositoryShape - Service API for projected thread records.
 */
export interface ProjectionThreadRepositoryShape {
  /**
   * Insert or replace a projected thread row.
   *
   * Upserts by `threadId`.
   */
  readonly upsert: (thread: ProjectionThread) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Read a projected thread row by id.
   */
  readonly getById: (
    input: GetProjectionThreadInput,
  ) => Effect.Effect<Option.Option<ProjectionThread>, ProjectionRepositoryError>;

  /**
   * List projected threads for a project.
   *
   * Returned in deterministic creation order.
   */
  readonly listByProjectId: (
    input: ListProjectionThreadsByProjectInput,
  ) => Effect.Effect<ReadonlyArray<ProjectionThread>, ProjectionRepositoryError>;

  /**
   * Soft-delete a projected thread row by id.
   */
  readonly deleteById: (
    input: DeleteProjectionThreadInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

/**
 * ProjectionThreadRepository - Service tag for thread projection persistence.
 */
export class ProjectionThreadRepository extends Context.Service<
  ProjectionThreadRepository,
  ProjectionThreadRepositoryShape
>()("cafecode/persistence/Services/ProjectionThreads/ProjectionThreadRepository") {}
