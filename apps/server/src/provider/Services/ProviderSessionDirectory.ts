import type {
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderSessionRuntimeStatus,
  RuntimeMode,
  ThreadId,
} from "@cafecode/contracts";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type {
  GetProviderSubagentHistoryBindingInput,
  ProviderSubagentHistoryBinding,
} from "../../persistence/Services/ProviderSessionRuntime.ts";
import type { ProviderSubagentHistoryBindingConflictError } from "../../persistence/Errors.ts";
import type {
  ProviderSessionDirectoryPersistenceError,
  ProviderValidationError,
} from "../Errors.ts";
import type { ConversationRewindStore } from "../../persistence/Services/ConversationRewinds.ts";
import type { TaskControlJournal } from "../../persistence/TaskControlJournal.ts";

export interface ProviderRuntimeBinding {
  readonly threadId: ThreadId;
  readonly provider: ProviderDriverKind;
  /**
   * Routing key for the configured provider instance that owns this
   * session. The persistence layer promotes legacy null rows before
   * exposing bindings; runtime callers must not infer this from `provider`.
   */
  readonly providerInstanceId?: ProviderInstanceId;
  readonly adapterKey?: string;
  readonly status?: ProviderSessionRuntimeStatus;
  readonly resumeCursor?: unknown | null;
  readonly runtimePayload?: unknown | null;
  readonly runtimeMode?: RuntimeMode;
}

/** Input-only observation metadata; reads never manufacture or expose this flag. */
export interface ProviderRuntimeBindingWrite extends ProviderRuntimeBinding {
  /**
   * Internal negative-evidence boundary, never persisted or transported as
   * provider policy/authorization. A complete admitted adapter observation may
   * retire absent request proof; ordinary same-generation event writes cannot.
   */
  readonly nativeSessionObservation?: true;
}

export interface ProviderRuntimeBindingWithMetadata extends ProviderRuntimeBinding {
  readonly lastSeenAt: string;
}

export type ProviderSessionDirectoryReadError = ProviderSessionDirectoryPersistenceError;

export type ProviderSessionDirectoryWriteError =
  | ProviderValidationError
  | ProviderSessionDirectoryPersistenceError;

export interface ProviderSessionDirectoryShape {
  /** Private cross-store mutation journal, never exposed in renderer snapshots. */
  readonly rewinds?: ConversationRewindStore;
  readonly taskControls?: TaskControlJournal;
  readonly upsert: (
    binding: ProviderRuntimeBindingWrite,
  ) => Effect.Effect<void, ProviderSessionDirectoryWriteError>;

  readonly remove: (
    threadId: ThreadId,
  ) => Effect.Effect<void, ProviderSessionDirectoryPersistenceError>;

  readonly getProvider: (
    threadId: ThreadId,
  ) => Effect.Effect<ProviderDriverKind, ProviderSessionDirectoryReadError>;

  readonly getBinding: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<ProviderRuntimeBinding>, ProviderSessionDirectoryReadError>;

  readonly getBindingWithMetadata?: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Option.Option<ProviderRuntimeBindingWithMetadata>,
    ProviderSessionDirectoryReadError
  >;

  readonly getBindings?: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<
    ReadonlyMap<ThreadId, ProviderRuntimeBinding>,
    ProviderSessionDirectoryReadError
  >;

  readonly listThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProviderSessionDirectoryPersistenceError
  >;

  readonly listBindings: () => Effect.Effect<
    ReadonlyArray<ProviderRuntimeBindingWithMetadata>,
    ProviderSessionDirectoryPersistenceError
  >;

  /** List non-stopped runtime bindings (`status != 'stopped'`). */
  readonly listActiveBindings?: () => Effect.Effect<
    ReadonlyArray<ProviderRuntimeBindingWithMetadata>,
    ProviderSessionDirectoryPersistenceError
  >;

  /** Persist immutable, server-private routing for one nested-agent history. */
  readonly upsertSubagentHistoryBinding: (
    binding: ProviderSubagentHistoryBinding,
  ) => Effect.Effect<
    void,
    ProviderSessionDirectoryPersistenceError | ProviderSubagentHistoryBindingConflictError
  >;

  /** Read routing only for the exact authorized Cafe thread/turn/child tuple. */
  readonly getSubagentHistoryBinding: (
    input: GetProviderSubagentHistoryBindingInput,
  ) => Effect.Effect<
    Option.Option<ProviderSubagentHistoryBinding>,
    ProviderSessionDirectoryPersistenceError
  >;
}

export class ProviderSessionDirectory extends Context.Service<
  ProviderSessionDirectory,
  ProviderSessionDirectoryShape
>()("cafecode/provider/Services/ProviderSessionDirectory") {}
