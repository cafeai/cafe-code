import * as SchemaIssue from "effect/SchemaIssue";
import * as Schema from "effect/Schema";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";

export class OrchestrationCommandInvariantError extends Schema.TaggedErrorClass<OrchestrationCommandInvariantError>()(
  "OrchestrationCommandInvariantError",
  {
    commandType: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration command invariant failed (${this.commandType}): ${this.detail}`;
  }
}

export class OrchestrationCommandPreviouslyRejectedError extends Schema.TaggedErrorClass<OrchestrationCommandPreviouslyRejectedError>()(
  "OrchestrationCommandPreviouslyRejectedError",
  {
    commandId: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Command previously rejected (${this.commandId}): ${this.detail}`;
  }
}

/** No decision or receipt was committed. A caller can retry the same ID. */
export class OrchestrationPolicyChangedError extends Schema.TaggedErrorClass<OrchestrationPolicyChangedError>()(
  "OrchestrationPolicyChangedError",
  {},
) {
  override get message(): string {
    return "Prompt policies changed during admission. Try again.";
  }
}

export class OrchestrationProjectorDecodeError extends Schema.TaggedErrorClass<OrchestrationProjectorDecodeError>()(
  "OrchestrationProjectorDecodeError",
  {
    eventType: Schema.String,
    issue: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Projector decode failed for ${this.eventType}: ${this.issue}`;
  }
}

export class OrchestrationListenerCallbackError extends Schema.TaggedErrorClass<OrchestrationListenerCallbackError>()(
  "OrchestrationListenerCallbackError",
  {
    listener: Schema.Literals(["read-model", "domain-event"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration ${this.listener} listener failed: ${this.detail}`;
  }
}

/**
 * A redacted failure at the serialized hard-delete boundary.
 *
 * SQL driver causes can contain statement text and local database details.
 * Keep those causes on the server-side log path and expose only this typed,
 * operation-scoped signal through orchestration services.
 */
export class OrchestrationThreadHardDeleteError extends Schema.TaggedErrorClass<OrchestrationThreadHardDeleteError>()(
  "OrchestrationThreadHardDeleteError",
  {
    operation: Schema.Literals(["reserve", "retire", "purge"]),
    detail: Schema.Literals(["hard-delete-persistence-failed", "hard-delete-expectation-mismatch"]),
  },
) {
  override get message(): string {
    return `Thread hard delete failed during ${this.operation}`;
  }
}

export type OrchestrationDispatchError =
  | ProjectionRepositoryError
  | OrchestrationCommandInvariantError
  | OrchestrationCommandPreviouslyRejectedError
  | OrchestrationPolicyChangedError
  | OrchestrationProjectorDecodeError
  | OrchestrationListenerCallbackError;

export function toProjectorDecodeError(eventType: string) {
  return (error: Schema.SchemaError): OrchestrationProjectorDecodeError =>
    new OrchestrationProjectorDecodeError({
      eventType,
      issue: SchemaIssue.makeFormatterDefault()(error.issue),
      cause: error,
    });
}
