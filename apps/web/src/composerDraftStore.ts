import {
  AxiomCommand,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  isRetiredProviderDriverKind,
  isPluginProviderAccount,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderDriverKind,
  ProviderOptionSelection,
  RuntimeMode,
  SubagentLimits,
  CodexContextWindowOverride,
  CodexPostTurnPercent,
  validCodexContextWindowOverride,
  validCodexPostTurnPercent,
  type ServerProvider,
  type ScopedProjectRef,
  type ScopedThreadRef,
  ThreadId,
} from "@cafecode/contracts";
import {
  parseScopedProjectKey,
  parseScopedThreadKey,
  scopedProjectKey,
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@cafecode/client-runtime";
import * as Schema from "effect/Schema";
import * as Equal from "effect/Equal";
import { DeepMutable } from "effect/Types";
import { createModelSelection, normalizeModelSlug } from "@cafecode/shared/model";
import { useMemo } from "react";
import { getLocalStorageItemWithLegacy } from "./hooks/useLocalStorage";
import { resolveAppModelSelection, resolveAppModelSelectionForInstance } from "./modelSelection";
import type { ChatAttachmentId } from "@cafecode/contracts";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type ChatImageAttachment } from "./types";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { redactCafeSecretsForPersistence } from "./cafeSecrets/draftRedaction";
import { useShallow } from "zustand/react/shallow";
import {
  createDebouncedStorage,
  createLegacyCompatibleStorage,
  createMemoryStorage,
} from "./lib/storage";
import { subagentLimitsEqual } from "./subagentConcurrency";
import { UnifiedSettings } from "@cafecode/contracts/settings";
import {
  PersistedComposerFileAttachment,
  hydrateComposerFile,
  persistComposerFile,
  type ComposerFileAttachment,
} from "./attachments/composerFiles";
const isProviderDriverKind = Schema.is(ProviderDriverKind);
// Compile once: persistence normalization and frequent composer edits reuse
// this admission instead of recompiling the same bounded schema per value.
const isSubagentLimits = Schema.is(SubagentLimits);
const isAxiomCommand = Schema.is(AxiomCommand);
const matchesAxiomCommand = (prompt: string, command: AxiomCommand) =>
  /^\s*\/([^\s]+)/u.exec(prompt)?.[1] === command.name;

export const COMPOSER_DRAFT_STORAGE_KEY = "cafe-code:composer-drafts:v1";
export const LEGACY_COMPOSER_DRAFT_STORAGE_KEY = "cafecode:composer-drafts:v1";
const COMPOSER_DRAFT_STORAGE_VERSION = 8;

export const DraftId = Schema.String.pipe(Schema.brand("DraftId"));
export type DraftId = typeof DraftId.Type;

const COMPOSER_PERSIST_DEBOUNCE_MS = 300;

const composerDebouncedStorage = createDebouncedStorage(
  createLegacyCompatibleStorage(
    typeof localStorage !== "undefined" ? localStorage : createMemoryStorage(),
    COMPOSER_DRAFT_STORAGE_KEY,
    [LEGACY_COMPOSER_DRAFT_STORAGE_KEY],
  ),
  COMPOSER_PERSIST_DEBOUNCE_MS,
);

/** Attachment metadata is small; flush it before presenting a durable draft copy. */
export function flushComposerDraftPersistence(): boolean {
  try {
    composerDebouncedStorage.flush();
    return true;
  } catch {
    return false;
  }
}

// Flush pending composer draft writes before page unload to prevent data loss.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    composerDebouncedStorage.flush();
  });
}

export const PersistedComposerImageAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  dataUrl: Schema.String,
});
export type PersistedComposerImageAttachment = typeof PersistedComposerImageAttachment.Type;

export interface ComposerImageAttachment extends Omit<ChatImageAttachment, "previewUrl"> {
  previewUrl: string;
  file: File;
  persistedAttachmentId?: ChatAttachmentId;
  persistedEnvironmentId?: EnvironmentId;
}

const PersistedComposerThreadDraftState = Schema.Struct({
  nativeInstanceId: Schema.optionalKey(ProviderInstanceId),
  prompt: Schema.String,
  attachments: Schema.Array(PersistedComposerImageAttachment),
  files: Schema.optionalKey(Schema.Array(PersistedComposerFileAttachment)),
  queueEditingItemId: Schema.optionalKey(Schema.String),
  queueEditingRevision: Schema.optionalKey(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  axiomWebEnabled: Schema.optionalKey(Schema.Boolean),
  axiomCommand: Schema.optionalKey(AxiomCommand),
  axiomMcpRevision: Schema.optionalKey(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  // Keyed by `ProviderInstanceId` (open branded slug) so custom provider
  // instances (e.g. `codex_personal`) round-trip alongside the built-in
  // `codex` / `claudeAgent` / ... entries. Every prior `ProviderDriverKind`
  // literal satisfies the `ProviderInstanceId` slug pattern, so existing
  // persisted drafts decode unchanged.
  //
  // The record's value schema is NOT wrapped in `Schema.optionalKey`:
  // that helper is only meaningful on property signatures with a known
  // key set, and `Schema.Record(<branded string>, …)` produces an index
  // signature at runtime (Schema rejects the combination). Absence of
  // an entry already encodes "no selection for this instance".
  modelSelectionByProvider: Schema.optionalKey(Schema.Record(ProviderInstanceId, ModelSelection)),
  activeProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  subagentLimits: Schema.optionalKey(SubagentLimits),
  codexContextWindowOverride: Schema.optionalKey(Schema.NullOr(CodexContextWindowOverride)),
  codexPostTurnPercent: Schema.optionalKey(Schema.NullOr(CodexPostTurnPercent)),
});
type PersistedComposerThreadDraftState = typeof PersistedComposerThreadDraftState.Type;

/**
 * Per-provider record of generic option selections. Used as a transient
 * representation when migrating legacy v2 storage payloads and when
 * deriving per-provider option bundles for downstream consumers.
 */
type ProviderOptionSelectionsByProvider = Partial<
  Record<string, ReadonlyArray<ProviderOptionSelection>>
>;

type LegacyCodexFields = {
  effort?: unknown;
  codexFastMode?: unknown;
  serviceTier?: unknown;
};

type LegacyThreadModelFields = {
  provider?: unknown;
  model?: unknown;
  modelOptions?: unknown;
};

type LegacyV2ThreadDraftFields = {
  modelSelection?: ModelSelection | null;
  modelOptions?: unknown;
};

type LegacyPersistedComposerThreadDraftState = PersistedComposerThreadDraftState &
  LegacyCodexFields &
  LegacyThreadModelFields &
  LegacyV2ThreadDraftFields;

type LegacyStickyModelFields = {
  stickyProvider?: unknown;
  stickyModel?: unknown;
  stickyModelOptions?: unknown;
};

type LegacyV2StoreFields = {
  stickyModelSelection?: ModelSelection | null;
  stickyModelOptions?: unknown;
  projectDraftThreadIdByProjectId?: Record<string, string> | null;
  draftsByThreadId?: Record<string, PersistedComposerThreadDraftState> | null;
  draftThreadsByThreadId?: Record<string, PersistedDraftThreadState> | null;
  projectDraftThreadIdByProjectKey?: Record<string, string> | null;
  draftsByThreadKey?: Record<string, PersistedComposerThreadDraftState> | null;
  draftThreadsByThreadKey?: Record<string, PersistedDraftThreadState> | null;
  projectDraftThreadKeyByProjectKey?: Record<string, string> | null;
  logicalProjectDraftThreadKeyByLogicalProjectKey?: Record<string, string> | null;
};

type LegacyPersistedComposerDraftStoreState = PersistedComposerDraftStoreState &
  LegacyStickyModelFields &
  LegacyV2StoreFields;

const PersistedDraftThreadState = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  logicalProjectKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  promotedTo: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        environmentId: Schema.String,
        threadId: Schema.String,
      }),
    ),
  ),
});
type PersistedDraftThreadState = typeof PersistedDraftThreadState.Type;

const PersistedEnvironmentStickyModelState = Schema.Struct({
  modelSelectionByProvider: Schema.optionalKey(Schema.Record(ProviderInstanceId, ModelSelection)),
  activeProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
});

const PersistedComposerDraftStoreState = Schema.Struct({
  draftsByThreadKey: Schema.Record(Schema.String, PersistedComposerThreadDraftState),
  draftThreadsByThreadKey: Schema.Record(Schema.String, PersistedDraftThreadState),
  logicalProjectDraftThreadKeyByLogicalProjectKey: Schema.Record(Schema.String, Schema.String),
  stickyModelSelectionByProvider: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, ModelSelection),
  ),
  stickyActiveProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  stickyByEnvironmentId: Schema.optionalKey(
    Schema.Record(Schema.String, PersistedEnvironmentStickyModelState),
  ),
});
type PersistedComposerDraftStoreState = typeof PersistedComposerDraftStoreState.Type;

const PersistedComposerDraftStoreStorage = Schema.Struct({
  version: Schema.Number,
  state: PersistedComposerDraftStoreState,
});

/**
 * Composer content keyed by either a draft session (`DraftId`) or a real server
 * thread (`ScopedThreadRef`). This is the editable payload shown in the composer.
 */
export interface ComposerThreadDraftState {
  /** Pinned before editing. This owner also covers off-screen queue-edit backups. */
  nativeInstanceId?: ProviderInstanceId | undefined;
  /** Volatile account binding. Never write native content or this hash to browser storage. */
  nativeContentScope?: string | undefined;
  prompt: string;
  /** Chat-local web preference; account changes clear it and new chats start off. */
  axiomWebEnabled?: boolean | undefined;
  axiomMcpRevision?: number | undefined;
  /** Volatile ownership of a review, never restored as live session authority. */
  axiomMcpOwner?: string | undefined;
  axiomCommand?: AxiomCommand | undefined;
  images: ComposerImageAttachment[];
  files: ComposerFileAttachment[];
  queueEditingItemId?: string;
  /** Server revision the user actually opened, even across a reload. */
  queueEditingRevision?: number;
  /** Volatile identity prevents an old save from settling a later edit of the same item. */
  queueEditingOwner?: object;
  nonPersistedImageIds: string[];
  persistedAttachments: PersistedComposerImageAttachment[];
  /**
   * Per-instance model selection. Keyed by `ProviderInstanceId` (open
   * branded slug) so a default `codex` instance and a user-authored
   * `codex_personal` instance each persist their own selected model. Every
   * historical `ProviderDriverKind` literal (`codex` / `claudeAgent`) also
   * satisfies the `ProviderInstanceId` slug pattern, so legacy kind-keyed
   * drafts round-trip unchanged.
   */
  modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  /** Routing key of the last picked instance (see `modelSelectionByProvider`). */
  activeProvider: ProviderInstanceId | null;
  /** Whole-object desired policy, including an explicit empty reset. Never sticky. */
  subagentLimits?: SubagentLimits;
  /** Chat-local intent; null is a reset, undefined is absent/overlay disposal. Never sticky. */
  codexContextWindowOverride?: number | null;
  /** A zero percent explicitly requests native behavior. Null restores account inheritance. */
  codexPostTurnPercent?: number | null;
}

/**
 * Mutable routing and execution context for a pre-thread draft session.
 *
 * Unlike a real server thread, a draft session can still change target
 * environment/worktree configuration before the first send.
 */
export interface DraftSessionState {
  threadId: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  logicalProjectKey: string | null;
  createdAt: string;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  branch: string | null;
  worktreePath: string | null;
  promotedTo?: ScopedThreadRef | null;
}

export type DraftThreadState = DraftSessionState;

/**
 * Draft session metadata paired with its stable draft-session identity.
 */
interface ProjectDraftSession extends DraftSessionState {
  draftId: DraftId;
}

// Zustand's shallow selectors compare row references. Cache only immutable
// metadata objects so repeated catalog reads remain referentially stable;
// WeakMap retirement follows the underlying store entry rather than keeping
// every draft ever opened in a separate long-lived catalog cache.
const standaloneDraftCatalogRows = new WeakMap<
  DraftSessionState,
  Map<string, ProjectDraftSession>
>();

function standaloneDraftCatalogRow(draftId: string, draft: DraftSessionState): ProjectDraftSession {
  let rows = standaloneDraftCatalogRows.get(draft);
  if (!rows) {
    rows = new Map();
    standaloneDraftCatalogRows.set(draft, rows);
  }
  const existing = rows.get(draftId);
  if (existing) return existing;
  const row = { ...draft, draftId: DraftId.make(draftId) };
  rows.set(draftId, row);
  return row;
}

/** Catalog metadata only; selecting a row never loads a provider or thread detail. */
export function selectStandaloneDraftSessions(
  state: Pick<ComposerDraftStoreState, "draftThreadsByThreadKey">,
  environmentId?: EnvironmentId | null,
): Array<DraftSessionState & { draftId: DraftId }> {
  return Object.entries(state.draftThreadsByThreadKey).flatMap(([draftId, draft]) =>
    draft.projectId === null &&
    draft.promotedTo == null &&
    (environmentId == null || draft.environmentId === environmentId)
      ? [standaloneDraftCatalogRow(draftId, draft)]
      : [],
  );
}

/**
 * App-facing composer identity:
 * - `DraftId` for pre-thread draft sessions
 * - `ScopedThreadRef` for server-backed threads
 *
 * Raw `ThreadId` is intentionally excluded so callers cannot drop environment
 * identity for real threads.
 */
export type ComposerThreadTarget = ScopedThreadRef | DraftId;

/**
 * Persisted store for composer content plus draft-session metadata.
 *
 * The store intentionally models two domains:
 * - draft sessions keyed by `DraftId`
 * - server thread composer state keyed by `ScopedThreadRef`
 */
interface EnvironmentStickyModelState {
  readonly modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  readonly activeProvider: ProviderInstanceId | null;
}

interface ComposerDraftStoreState {
  draftsByThreadKey: Record<string, ComposerThreadDraftState>;
  draftThreadsByThreadKey: Record<string, DraftThreadState>;
  logicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string>;
  stickyModelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  stickyActiveProvider: ProviderInstanceId | null;
  stickyByEnvironmentId: Partial<Record<EnvironmentId, EnvironmentStickyModelState>>;
  /** Returns the editable composer content for a draft session or server thread. */
  getComposerDraft: (target: ComposerThreadTarget) => ComposerThreadDraftState | null;
  /** Looks up the active draft session for a logical project identity. */
  getDraftThreadByLogicalProjectKey: (logicalProjectKey: string) => ProjectDraftSession | null;
  getDraftSessionByLogicalProjectKey: (logicalProjectKey: string) => ProjectDraftSession | null;
  getDraftThreadByProjectRef: (projectRef: ScopedProjectRef) => ProjectDraftSession | null;
  getDraftSessionByProjectRef: (projectRef: ScopedProjectRef) => ProjectDraftSession | null;
  /** Reads mutable draft-session metadata by `DraftId`. */
  getDraftSession: (draftId: DraftId) => DraftSessionState | null;
  /** Resolves a server-thread ref back to a matching draft session when one exists. */
  getDraftSessionByRef: (threadRef: ScopedThreadRef) => DraftSessionState | null;
  getDraftThreadByRef: (threadRef: ScopedThreadRef) => DraftThreadState | null;
  getDraftThread: (threadRef: ComposerThreadTarget) => DraftThreadState | null;
  listDraftThreadKeys: () => string[];
  hasDraftThreadsInEnvironment: (environmentId: EnvironmentId) => boolean;
  /** Standalone drafts have independent identities and never occupy a project draft slot. */
  createStandaloneDraftSession: (
    draftId: DraftId,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    createdAt?: string,
  ) => void;
  /** Creates or updates the draft session tracked for a logical project. */
  setLogicalProjectDraftThreadId: (
    logicalProjectKey: string,
    projectRef: ScopedProjectRef,
    draftId: DraftId,
    options?: {
      threadId?: ThreadId;
      branch?: string | null;
      worktreePath?: string | null;
      createdAt?: string;
      runtimeMode?: RuntimeMode;
    },
  ) => void;
  /** Creates or updates the draft session tracked for a concrete project ref. */
  setProjectDraftThreadId: (
    projectRef: ScopedProjectRef,
    draftId: DraftId,
    options?: {
      threadId?: ThreadId;
      branch?: string | null;
      worktreePath?: string | null;
      createdAt?: string;
      runtimeMode?: RuntimeMode;
    },
  ) => void;
  /** Updates mutable draft-session metadata without touching composer content. */
  setDraftThreadContext: (
    threadRef: ComposerThreadTarget,
    options: {
      branch?: string | null;
      worktreePath?: string | null;
      projectRef?: ScopedProjectRef;
      createdAt?: string;
      runtimeMode?: RuntimeMode;
    },
  ) => void;
  clearProjectDraftThreadId: (projectRef: ScopedProjectRef) => void;
  clearProjectDraftThreadById: (
    projectRef: ScopedProjectRef,
    threadRef: ComposerThreadTarget,
  ) => void;
  /** Marks a draft session as being promoted to a real server thread. */
  markDraftThreadPromoting: (threadRef: ComposerThreadTarget, promotedTo?: ScopedThreadRef) => void;
  /** Removes draft-session metadata after promotion is complete. */
  finalizePromotedDraftThread: (threadRef: ComposerThreadTarget) => void;
  clearDraftThread: (threadRef: ComposerThreadTarget) => void;
  setStickyModelSelection: (
    modelSelection: ModelSelection | null | undefined,
    environmentId?: EnvironmentId | null,
  ) => void;
  /**
   * Reconciles a server thread's local draft model override once the server's
   * authoritative `thread.modelSelection` is committed or updated by another
   * client. When `expectedModelSelection` is supplied, only clears the local
   * override if the user hasn't picked a different selection in the meantime.
   */
  reconcileServerModelSelection: (
    threadRef: ScopedThreadRef,
    expectedModelSelection?: ModelSelection | null,
  ) => void;
  setPrompt: (threadRef: ComposerThreadTarget, prompt: string) => void;
  setAxiomMcpRevision: (
    threadRef: ComposerThreadTarget,
    revision: number,
    instanceId: ProviderInstanceId,
    owner: string,
  ) => void;
  setAxiomCommand: (
    threadRef: ComposerThreadTarget,
    command: AxiomCommand,
    instanceId: ProviderInstanceId,
  ) => void;
  setAxiomWebEnabled: (
    threadRef: ComposerThreadTarget,
    enabled: boolean,
    instanceId?: ProviderInstanceId,
  ) => void;
  setModelSelection: (
    threadRef: ComposerThreadTarget,
    modelSelection: ModelSelection | null | undefined,
  ) => void;
  /** Replace the model options for one or more providers in the draft. */
  setModelOptions: (
    threadRef: ComposerThreadTarget,
    modelOptions:
      | Partial<Record<string, ReadonlyArray<ProviderOptionSelection>>>
      | null
      | undefined,
  ) => void;
  applyStickyState: (
    threadRef: ComposerThreadTarget,
    newChatDefaults?: NewChatComposerDefaults | null,
  ) => void;
  setProviderModelOptions: (
    threadRef: ComposerThreadTarget,
    provider: ProviderDriverKind,
    nextProviderOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
    options?: {
      /**
       * Exact configured provider instance whose traits are changing.
       *
       * Provider driver kinds remain the fallback for legacy/default slots,
       * but custom Codex/Claude accounts must never share one driver's trait
       * bucket: doing so can silently replace an explicit effort with another
       * instance's model default after a renderer refresh.
       */
      instanceId?: ProviderInstanceId;
      model?: string | null | undefined;
      persistSticky?: boolean;
    },
  ) => void;
  setSubagentLimits: (threadRef: ComposerThreadTarget, limits: SubagentLimits | undefined) => void;
  // Omit keys to leave them untouched. Pass an explicit undefined only when
  // retiring that field's acknowledged bridge to canonical server metadata.
  setCodexContextPolicy: (
    threadRef: ComposerThreadTarget,
    patch: {
      readonly codexContextWindowOverride?: number | null | undefined;
      readonly codexPostTurnPercent?: number | null | undefined;
    },
  ) => void;
  setCodexContextWindowOverride: (
    threadRef: ComposerThreadTarget,
    value: number | null | undefined,
  ) => void;
  addImage: (threadRef: ComposerThreadTarget, image: ComposerImageAttachment) => void;
  addImages: (threadRef: ComposerThreadTarget, images: ComposerImageAttachment[]) => void;
  removeImage: (threadRef: ComposerThreadTarget, imageId: string) => void;
  setFiles: (threadRef: ComposerThreadTarget, files: ComposerFileAttachment[]) => void;
  updateFile: (
    threadRef: ComposerThreadTarget,
    fileId: string,
    patch: Partial<ComposerFileAttachment>,
  ) => void;
  beginQueueEdit: (
    threadRef: ComposerThreadTarget,
    itemId: string,
    content: {
      queueEditingRevision?: number;
      prompt: string;
      images: ComposerImageAttachment[];
      files: ComposerFileAttachment[];
      modelSelection: ModelSelection;
      axiomWebEnabled?: boolean;
      axiomMcpRevision?: number;
      axiomCommand?: AxiomCommand;
    },
  ) => boolean;
  advanceQueueEditingRevision: (
    threadRef: ComposerThreadTarget,
    itemId: string,
    expectedRevision: number,
    nextRevision: number,
  ) => void;
  finishQueueEdit: (threadRef: ComposerThreadTarget, retainImages?: boolean) => void;
  clearPersistedAttachments: (threadRef: ComposerThreadTarget) => void;
  syncPersistedAttachments: (
    threadRef: ComposerThreadTarget,
    attachments: PersistedComposerImageAttachment[],
  ) => void;
  /**
   * Atomically restores a rejected send only when that exact scoped composer
   * still has no newer editable content. Returns whether ownership of `images`
   * transferred back to the draft.
   */
  restoreComposerContentIfEmpty: (
    threadRef: ComposerThreadTarget,
    content: {
      prompt: string;
      images: ComposerImageAttachment[];
      files?: ComposerFileAttachment[];
      axiomWebEnabled?: boolean;
      axiomMcpRevision?: number;
      axiomCommand?: AxiomCommand;
      axiomWebInstanceId?: ProviderInstanceId;
    },
  ) => boolean;
  clearComposerContent: (threadRef: ComposerThreadTarget) => void;
}

export interface EffectiveComposerModelState {
  selectedModel: string;
  modelOptions: ProviderOptionSelectionsByProvider | null;
}

/**
 * Explicit new-chat defaults resolved from server settings: the global
 * default provider instance plus each instance's configured default model /
 * option traits. Applied when a genuinely new draft is created — these win
 * over the sticky last-used snapshot because they are declared intent.
 */
export interface NewChatComposerDefaults {
  activeProvider: ProviderInstanceId | null;
  modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
}

function isProviderInstanceEnabledInSettings(
  settings: UnifiedSettings,
  instanceId: ProviderInstanceId,
): boolean {
  const envelope = settings.providerInstances?.[instanceId];
  if (envelope) {
    return (
      (isPluginProviderAccount(envelope.config) || (envelope.enabled ?? true)) &&
      !isRetiredProviderDriverKind(envelope.driver)
    );
  }
  // Built-in default slots without an explicit envelope still live in the
  // legacy per-driver settings struct (instance id === driver kind there).
  const legacy = (settings.providers as Record<string, { readonly enabled?: boolean } | undefined>)[
    instanceId
  ];
  return legacy?.enabled ?? false;
}

/**
 * Build `NewChatComposerDefaults` from unified settings, or `null` when the
 * user has not configured any explicit defaults. Instances that are
 * disabled, retired, or missing are skipped so a stale
 * `defaultProviderInstanceId` degrades to the historical behavior instead
 * of pointing new chats at an unusable provider. An assigned external
 * provider stays pinned through disable so sticky state cannot replace it.
 */
export function deriveNewChatComposerDefaults(
  settings: UnifiedSettings,
): NewChatComposerDefaults | null {
  const modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    if (
      (instance.enabled === false && !isPluginProviderAccount(instance.config)) ||
      isRetiredProviderDriverKind(instance.driver)
    )
      continue;
    const instanceId = rawId as ProviderInstanceId;
    if (!instance.defaultModel) continue;
    modelSelectionByProvider[instanceId] = createModelSelection(
      instanceId,
      instance.defaultModel,
      instance.defaultModelOptions,
    );
  }

  const configuredDefaultProvider = settings.defaultProviderInstanceId;
  const activeProvider =
    configuredDefaultProvider !== null &&
    isProviderInstanceEnabledInSettings(settings, configuredDefaultProvider)
      ? configuredDefaultProvider
      : null;

  if (activeProvider === null && Object.keys(modelSelectionByProvider).length === 0) {
    return null;
  }
  return {
    activeProvider,
    modelSelectionByProvider,
  };
}

interface ComposerDraftModelState {
  activeProvider: ProviderInstanceId | null;
  modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
}

function providerSelectionsFromModelSelection(
  modelSelection: ModelSelection | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!modelSelection) {
    return null;
  }
  const options = modelSelection.options;
  if (!options || options.length === 0) {
    return null;
  }
  return { [modelSelection.instanceId]: options };
}

function modelSelectionByProviderToOptions(
  map: Partial<Record<string, ModelSelection>> | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!map) return null;
  const result: ProviderOptionSelectionsByProvider = {};
  for (const [provider, selection] of Object.entries(map)) {
    if (selection?.options && selection.options.length > 0) {
      result[provider] = selection.options;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Merge option layers independently for every configured provider instance.
 *
 * A whole-map nullish fallback is incorrect here: a draft can remember traits
 * for one account while the selected account still needs its persisted thread
 * traits. Later layers are more specific and replace only the matching
 * instance, preserving unrelated account state without leaking it across
 * accounts that use the same driver.
 */
function mergeProviderOptionSelectionLayers(
  ...layers: ReadonlyArray<ProviderOptionSelectionsByProvider | null | undefined>
): ProviderOptionSelectionsByProvider | null {
  const merged: ProviderOptionSelectionsByProvider = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [instanceId, selections] of Object.entries(layer)) {
      if (selections && selections.length > 0) {
        merged[instanceId] = selections;
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

/** Ordinary traits can follow a model change. Persistent is an explicit
 * model-specific request and must never migrate via that implicit path. */
function withoutInheritedPersistentEffort(options: ReadonlyArray<ProviderOptionSelection>) {
  return options.filter(
    (option) => option.id !== "reasoningEffort" || option.value !== "persistent",
  );
}

function cloneModelSelection(selection: ModelSelection): DeepMutable<ModelSelection> {
  const { options: rawOptions, ...rest } = selection;
  const options = coerceProviderOptionSelections(rawOptions)?.map((option) => ({ ...option }));
  return {
    ...rest,
    ...(options && options.length > 0 ? { options } : {}),
  } as DeepMutable<ModelSelection>;
}

function compactModelSelectionByProvider(
  selections: Partial<Record<ProviderInstanceId, ModelSelection>>,
): DeepMutable<Record<ProviderInstanceId, ModelSelection>> {
  if (!selections || typeof selections !== "object" || Array.isArray(selections)) {
    return {} as DeepMutable<Record<ProviderInstanceId, ModelSelection>>;
  }
  return Object.fromEntries(
    Object.entries(selections)
      .filter(
        (entry): entry is [string, ModelSelection] =>
          Boolean(entry[1]) && typeof entry[1] === "object" && !Array.isArray(entry[1]),
      )
      .map(([provider, selection]) => [provider, cloneModelSelection(selection)]),
  ) as DeepMutable<Record<ProviderInstanceId, ModelSelection>>;
}

const EMPTY_PERSISTED_DRAFT_STORE_STATE = Object.freeze<PersistedComposerDraftStoreState>({
  draftsByThreadKey: {},
  draftThreadsByThreadKey: {},
  logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  stickyModelSelectionByProvider: {},
  stickyActiveProvider: null,
  stickyByEnvironmentId: {},
});

const EMPTY_IMAGES: ComposerImageAttachment[] = [];
const EMPTY_FILES: ComposerFileAttachment[] = [];
Object.freeze(EMPTY_FILES);
const EMPTY_IDS: string[] = [];
const EMPTY_PERSISTED_ATTACHMENTS: PersistedComposerImageAttachment[] = [];
Object.freeze(EMPTY_IMAGES);
Object.freeze(EMPTY_IDS);
Object.freeze(EMPTY_PERSISTED_ATTACHMENTS);
const EMPTY_MODEL_SELECTION_BY_PROVIDER: Partial<Record<ProviderDriverKind, ModelSelection>> =
  Object.freeze({});
const EMPTY_COMPOSER_DRAFT_MODEL_STATE = Object.freeze<ComposerDraftModelState>({
  activeProvider: null,
  modelSelectionByProvider: EMPTY_MODEL_SELECTION_BY_PROVIDER,
});

const EMPTY_THREAD_DRAFT = Object.freeze<ComposerThreadDraftState>({
  prompt: "",
  images: EMPTY_IMAGES,
  files: EMPTY_FILES,
  nonPersistedImageIds: EMPTY_IDS,
  persistedAttachments: EMPTY_PERSISTED_ATTACHMENTS,
  modelSelectionByProvider: EMPTY_MODEL_SELECTION_BY_PROVIDER,
  activeProvider: null,
});

export function createEmptyThreadDraft(): ComposerThreadDraftState {
  return {
    prompt: "",
    images: [],
    files: [],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    modelSelectionByProvider: {},
    activeProvider: null,
  };
}

function composerImageDedupKey(image: ComposerImageAttachment): string {
  // Keep this independent from File.lastModified so dedupe is stable for hydrated
  // images reconstructed from localStorage (which get a fresh lastModified value).
  return `${image.mimeType}\u0000${image.sizeBytes}\u0000${image.name}`;
}

function shouldRemoveDraft(draft: ComposerThreadDraftState): boolean {
  return (
    draft.nativeInstanceId === undefined &&
    draft.prompt.length === 0 &&
    draft.images.length === 0 &&
    draft.files.length === 0 &&
    draft.persistedAttachments.length === 0 &&
    draft.queueEditingItemId === undefined &&
    Object.keys(draft.modelSelectionByProvider).length === 0 &&
    draft.activeProvider === null &&
    draft.subagentLimits === undefined &&
    draft.codexContextWindowOverride === undefined &&
    draft.codexPostTurnPercent === undefined &&
    draft.axiomWebEnabled !== true &&
    draft.axiomMcpRevision === undefined &&
    draft.axiomCommand === undefined
  );
}

function normalizeProviderDriverKind(value: unknown): ProviderDriverKind | null {
  return isProviderDriverKind(value) ? value : null;
}

/**
 * Match the `ProviderInstanceId` slug pattern (letter followed by
 * letters/digits/`-`/`_`, 1..64 chars). Permissive validator — the schema
 * layer owns authoritative validation; this is used inline to gate typed
 * writes to the draft's instance-keyed maps without pulling the full
 * Effect Schema runtime into the hot path.
 */
const PROVIDER_INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Coerce an arbitrary persisted value into a valid `ProviderInstanceId`. Used
 * wherever we need to accept both legacy driver-kind keys and custom instance
 * slugs (e.g. `codex_personal`) as routing keys.
 */
function normalizeProviderInstanceId(value: unknown): ProviderInstanceId | null {
  if (typeof value !== "string") return null;
  if (!PROVIDER_INSTANCE_ID_PATTERN.test(value)) return null;
  return value as ProviderInstanceId;
}

/**
 * Coerce an unknown value into a `ReadonlyArray<ProviderOptionSelection>`.
 * Accepts either:
 *   - the v3 representation: an array of `{ id, value }` entries
 *   - the legacy v2 representation: a record of `{ id: string | boolean }`
 *
 * Validation is intentionally permissive: descriptors are the source of truth
 * for which option ids are meaningful for a given provider/model. Anything
 * outside the descriptor list is harmless trailing data and will simply be
 * ignored downstream.
 */
function coerceProviderOptionSelections(
  value: unknown,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (Array.isArray(value)) {
    const out: ProviderOptionSelection[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const id = record.id;
      const optionValue = record.value;
      if (typeof id !== "string" || id.length === 0) continue;
      if (typeof optionValue === "string" || typeof optionValue === "boolean") {
        out.push({ id, value: optionValue });
      }
    }
    return out.length > 0 ? out : undefined;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: ProviderOptionSelection[] = [];
    for (const [id, raw] of Object.entries(record)) {
      if (typeof raw === "string" || typeof raw === "boolean") {
        out.push({ id, value: raw });
      }
    }
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

/**
 * Normalize a per-provider options bag from either the v3 or legacy v2 shape.
 *
 * `provider` and `legacy` parameters are migration-only inputs used to
 * recover legacy codex fields (effort/codexFastMode/serviceTier) that lived
 * directly on the draft instead of inside `modelOptions.codex`.
 */
function normalizeProviderModelOptions(
  value: unknown,
  provider?: ProviderDriverKind | null,
  legacy?: LegacyCodexFields,
): ProviderOptionSelectionsByProvider | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const result: ProviderOptionSelectionsByProvider = {};
  for (const providerKey of ["codex", "claudeAgent"] as const) {
    const selections = coerceProviderOptionSelections(candidate?.[providerKey]);
    if (selections) {
      result[providerKey] = selections;
    }
  }

  // Recover legacy codex fields that lived outside modelOptions.
  if (provider === "codex" && legacy) {
    const codexExtras: ProviderOptionSelection[] = [];
    if (typeof legacy.effort === "string" && legacy.effort.length > 0) {
      codexExtras.push({ id: "reasoningEffort", value: legacy.effort });
    }
    const fastMode =
      legacy.codexFastMode === true ||
      (typeof legacy.serviceTier === "string" && legacy.serviceTier === "fast");
    if (fastMode) {
      codexExtras.push({ id: "fastMode", value: true });
    }
    if (codexExtras.length > 0) {
      const existing = result.codex ?? [];
      const existingIds = new Set(existing.map((entry) => entry.id));
      const merged = [...existing];
      for (const extra of codexExtras) {
        if (!existingIds.has(extra.id)) merged.push(extra);
      }
      result.codex = merged;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

// Returns a model selection whose `instanceId` is a valid
// `ProviderInstanceId` slug. Legacy `provider` fields are promoted verbatim
// because default instance ids used the same slug as the driver kind.
//
// Selections whose instance id doesn't match the slug pattern collapse to
// `null` — caller is responsible for deciding whether that's a dropped
// write or a routed error.
function normalizeModelSelection(
  value: unknown,
  legacy?: {
    provider?: unknown;
    model?: unknown;
    modelOptions?: unknown;
    legacyCodex?: LegacyCodexFields;
  },
): NormalizedModelSelection | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  // Post-migration ModelSelection carries `instanceId`; pre-migration (v2
  // storage, legacy wire shapes) carries `provider`. Accept either so both
  // normalized stores and legacy drafts round-trip through this helper.
  const instanceId = normalizeProviderInstanceId(
    candidate?.instanceId ?? candidate?.provider ?? legacy?.provider,
  );
  if (instanceId === null) {
    return null;
  }
  const rawModel = candidate?.model ?? legacy?.model;
  if (typeof rawModel !== "string") {
    return null;
  }
  // Slug normalization can use provider-kind-specific rules when a legacy
  // driver key is present. Instance-only selections are not reverse-inferred
  // into a driver kind here; they get generic default normalization.
  const driverKindHint =
    normalizeProviderDriverKind(candidate?.provider ?? legacy?.provider) ??
    ProviderDriverKind.make("codex");
  const model = normalizeModelSlug(rawModel, driverKindHint);
  if (!model) {
    return null;
  }
  if (Array.isArray(candidate?.options)) {
    const selections = coerceProviderOptionSelections(candidate.options);
    return createModelSelection(instanceId, model, selections) as NormalizedModelSelection;
  }
  if (candidate?.options && typeof candidate.options === "object" && !legacy?.legacyCodex) {
    const selections = coerceProviderOptionSelections(candidate.options);
    return createModelSelection(instanceId, model, selections) as NormalizedModelSelection;
  }
  // Per-kind options were a pre-migration concern; only recover them for a
  // built-in-kind instance. Custom instances don't have a legacy options
  // store to thread through here.
  const kindForLegacyOptions = normalizeProviderDriverKind(instanceId);
  const modelOptions = kindForLegacyOptions
    ? normalizeProviderModelOptions(
        candidate?.options ? { [kindForLegacyOptions]: candidate.options } : legacy?.modelOptions,
        kindForLegacyOptions,
        kindForLegacyOptions === "codex" ? legacy?.legacyCodex : undefined,
      )
    : null;
  const options = kindForLegacyOptions ? modelOptions?.[kindForLegacyOptions] : undefined;
  return createModelSelection(instanceId, model, options) as NormalizedModelSelection;
}

function normalizePersistedModelSelectionByProvider(
  raw: unknown,
): Partial<Record<ProviderInstanceId, ModelSelection>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const result: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const normalized = normalizeModelSelection(entry, { provider: key });
    if (!normalized) {
      continue;
    }
    result[normalized.instanceId] = normalized as ModelSelection;
  }
  return result;
}

type NormalizedModelSelection = Omit<ModelSelection, "instanceId"> & {
  readonly instanceId: ProviderInstanceId;
};

// ── Legacy sync helpers (used only during migration from v2 storage) ──
//
// These operate against the legacy kind-keyed `modelOptions` map. The
// normalized selection now carries an open `ProviderInstanceId`; legacy
// migration only recovers options for keys that existed before custom
// provider instances.

function legacySyncModelSelectionOptions(
  modelSelection: NormalizedModelSelection | null,
  modelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): NormalizedModelSelection | null {
  if (modelSelection === null) {
    return null;
  }
  const kind = normalizeProviderDriverKind(modelSelection.instanceId);
  const options = kind ? modelOptions?.[kind] : undefined;
  return createModelSelection(
    modelSelection.instanceId,
    modelSelection.model,
    options,
  ) as NormalizedModelSelection;
}

function legacyMergeModelSelectionIntoProviderModelOptions(
  modelSelection: NormalizedModelSelection | null,
  currentModelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!modelSelection?.options || modelSelection.options.length === 0) {
    return normalizeProviderModelOptions(currentModelOptions);
  }
  const kind = normalizeProviderDriverKind(modelSelection.instanceId);
  if (!kind) {
    return normalizeProviderModelOptions(currentModelOptions);
  }
  return legacyReplaceProviderModelOptions(
    normalizeProviderModelOptions(currentModelOptions),
    kind,
    modelSelection.options,
  );
}

function legacyReplaceProviderModelOptions(
  currentModelOptions: ProviderOptionSelectionsByProvider | null | undefined,
  provider: ProviderDriverKind,
  nextProviderOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  const { [provider]: _discardedProviderModelOptions, ...otherProviderModelOptions } =
    currentModelOptions ?? {};
  const merged: ProviderOptionSelectionsByProvider = { ...otherProviderModelOptions };
  if (nextProviderOptions && nextProviderOptions.length > 0) {
    merged[provider] = nextProviderOptions;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

// ── New helpers for the consolidated representation ────────────────────

function legacyToModelSelectionByProvider(
  modelSelection: NormalizedModelSelection | null,
  modelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): Partial<Record<ProviderInstanceId, ModelSelection>> {
  const result: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
  if (modelOptions) {
    for (const provider of ["codex", "claudeAgent"] as const) {
      const options = modelOptions[provider];
      if (options && options.length > 0) {
        const driverKind = ProviderDriverKind.make(provider);
        const instanceKey = defaultInstanceIdForDriver(driverKind);
        result[instanceKey] = createModelSelection(
          instanceKey,
          modelSelection?.instanceId === instanceKey
            ? modelSelection.model
            : (DEFAULT_MODEL_BY_PROVIDER[driverKind] ?? DEFAULT_MODEL),
          options,
        );
      }
    }
  }
  if (modelSelection) {
    result[modelSelection.instanceId] = modelSelection as ModelSelection;
  }
  return result;
}

function selectionMatchesSelectedProvider(
  selection: ModelSelection | null | undefined,
  draftInstanceId: ProviderInstanceId,
  selectedProvider: ProviderDriverKind,
  providers: ReadonlyArray<ServerProvider>,
  settings: UnifiedSettings,
): selection is ModelSelection {
  if (!selection) return false;
  if (selection.instanceId === draftInstanceId) return true;
  const driver =
    providers.find((provider) => provider.instanceId === selection.instanceId)?.driver ??
    settings.providerInstances?.[selection.instanceId]?.driver ??
    normalizeProviderDriverKind(selection.instanceId);
  return driver === selectedProvider;
}

export function canReconcileComposerModelSelectionWithSession(input: {
  readonly sessionInstanceId: ProviderInstanceId | null | undefined;
  readonly targetInstanceId: ProviderInstanceId;
}): boolean {
  return (
    input.sessionInstanceId === null ||
    input.sessionInstanceId === undefined ||
    input.sessionInstanceId === input.targetInstanceId
  );
}

export function deriveEffectiveComposerModelState(input: {
  draft:
    | Pick<ComposerThreadDraftState, "modelSelectionByProvider" | "activeProvider">
    | null
    | undefined;
  providers: ReadonlyArray<ServerProvider>;
  selectedProvider: ProviderDriverKind;
  /**
   * Optional routing key of the instance whose selection should override
   * the driver-level lookup. When present, the draft is queried by
   * `modelSelectionByProvider[selectedInstanceId]` so a custom Codex
   * instance (e.g. `codex_personal`) reads its own saved model instead of
   * collapsing to the default Codex bucket.
   */
  selectedInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  projectModelSelection: ModelSelection | null | undefined;
  settings: UnifiedSettings;
}): EffectiveComposerModelState {
  // The instance's configured default model sits between the thread's own
  // persisted selection and the project-level default: an explicit
  // per-instance default is more specific than the project fallback but
  // must never override what a thread already chose.
  const instanceDefaults = input.selectedInstanceId
    ? input.settings.providerInstances?.[input.selectedInstanceId]
    : undefined;
  // Without an explicit instance, legacy drafts use the driver's default id.
  const draftInstanceId =
    input.selectedInstanceId ?? defaultInstanceIdForDriver(input.selectedProvider);
  const draftSelection = input.draft?.modelSelectionByProvider?.[draftInstanceId];
  const matchingThreadSelection = selectionMatchesSelectedProvider(
    input.threadModelSelection,
    draftInstanceId,
    input.selectedProvider,
    input.providers,
    input.settings,
  )
    ? input.threadModelSelection
    : null;
  const matchingProjectSelection = selectionMatchesSelectedProvider(
    input.projectModelSelection,
    draftInstanceId,
    input.selectedProvider,
    input.providers,
    input.settings,
  )
    ? input.projectModelSelection
    : null;
  const savedSelection = draftSelection?.model ? draftSelection : matchingThreadSelection;
  const modelCandidate =
    savedSelection?.model ??
    instanceDefaults?.defaultModel ??
    matchingProjectSelection?.model ??
    null;
  const modelInstanceId =
    savedSelection?.instanceId ??
    (instanceDefaults?.defaultModel !== undefined
      ? input.selectedInstanceId
      : matchingProjectSelection?.instanceId);
  const lookupInstanceId = draftSelection?.model ? draftInstanceId : input.selectedInstanceId;
  const selectedModel =
    (lookupInstanceId
      ? resolveAppModelSelectionForInstance(
          lookupInstanceId,
          input.settings,
          input.providers,
          modelCandidate,
          { retainUnconfirmedCodexModel: modelInstanceId === lookupInstanceId },
        )
      : null) ??
    // Muse has no bundled fallback. During sign-out or discovery, retain
    // this account's saved choice for display without adding it to the picker.
    (input.selectedProvider === "muse" && lookupInstanceId && modelInstanceId === lookupInstanceId
      ? normalizeModelSlug(modelCandidate, input.selectedProvider)
      : null) ??
    resolveAppModelSelection(
      input.selectedProvider,
      input.settings,
      input.providers,
      modelCandidate,
    );
  const instanceDefaultOptions =
    input.selectedInstanceId &&
    instanceDefaults?.defaultModelOptions &&
    instanceDefaults.defaultModelOptions.length > 0
      ? { [input.selectedInstanceId]: instanceDefaults.defaultModelOptions }
      : null;
  const modelOptions = mergeProviderOptionSelectionLayers(
    instanceDefaultOptions,
    providerSelectionsFromModelSelection(input.projectModelSelection),
    providerSelectionsFromModelSelection(input.threadModelSelection),
    modelSelectionByProviderToOptions(input.draft?.modelSelectionByProvider),
  );

  // A model-only draft may inherit a lower layer's options even when it
  // selected a different model. Match the winning nonempty layer to its
  // exact owner before retaining a request through catalogue hydration.
  const selectedOptions = modelOptions?.[draftInstanceId];
  if (
    input.selectedProvider === "codex" &&
    modelOptions &&
    selectedOptions?.some(
      (option) => option.id === "reasoningEffort" && option.value === "persistent",
    )
  ) {
    const owner = [draftSelection, input.threadModelSelection, input.projectModelSelection].find(
      (selection) => selection?.instanceId === draftInstanceId && selection.options?.length,
    );
    const ownerModel = owner?.model ?? instanceDefaults?.defaultModel;
    if (normalizeModelSlug(ownerModel, input.selectedProvider) !== selectedModel) {
      modelOptions[draftInstanceId] = withoutInheritedPersistentEffort(selectedOptions);
    }
  }

  return {
    selectedModel,
    modelOptions,
  };
}

const QUEUE_EDIT_BACKUP_KEY_PREFIX = "queue-edit-backup:";

export function queueEditBackupKey(threadKey: string): string {
  return `${QUEUE_EDIT_BACKUP_KEY_PREFIX}${threadKey}`;
}

function unwrapQueueEditBackupKey(threadKey: string): string | null {
  if (!threadKey.startsWith(QUEUE_EDIT_BACKUP_KEY_PREFIX)) {
    return null;
  }
  const ownerKey = threadKey.slice(QUEUE_EDIT_BACKUP_KEY_PREFIX.length);
  return ownerKey.length > 0 ? ownerKey : null;
}

function resolveDraftOwnerKey(threadKey: string): string | null {
  if (!threadKey.startsWith(QUEUE_EDIT_BACKUP_KEY_PREFIX)) {
    return threadKey.length > 0 ? threadKey : null;
  }
  const ownerKey = unwrapQueueEditBackupKey(threadKey);
  if (ownerKey === null || ownerKey.startsWith(QUEUE_EDIT_BACKUP_KEY_PREFIX)) {
    return null;
  }
  return ownerKey;
}

function revokeObjectPreviewUrl(previewUrl: string): void {
  if (typeof URL === "undefined") {
    return;
  }
  if (!previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

function collectRetainedBlobPreviewUrls(
  draftsByThreadKey: Readonly<Record<string, ComposerThreadDraftState>>,
): Set<string> {
  const urls = new Set<string>();
  for (const draft of Object.values(draftsByThreadKey)) {
    for (const image of draft.images) {
      if (image.previewUrl.startsWith("blob:")) {
        urls.add(image.previewUrl);
      }
    }
  }
  return urls;
}

function revokeOrphanedPreviewUrls(
  previewUrls: ReadonlyArray<string>,
  retainedDraftsByThreadKey: Readonly<Record<string, ComposerThreadDraftState>>,
): void {
  const candidateUrls = new Set<string>();
  for (const previewUrl of previewUrls) {
    if (previewUrl.startsWith("blob:")) {
      candidateUrls.add(previewUrl);
    }
  }
  if (candidateUrls.size === 0) {
    return;
  }
  const retainedUrls = collectRetainedBlobPreviewUrls(retainedDraftsByThreadKey);
  for (const previewUrl of candidateUrls) {
    if (!retainedUrls.has(previewUrl)) {
      revokeObjectPreviewUrl(previewUrl);
    }
  }
}

export function revokeOrphanedDraftPreviewUrls(
  removedDrafts: ReadonlyArray<ComposerThreadDraftState | undefined>,
  retainedDraftsByThreadKey: Readonly<Record<string, ComposerThreadDraftState>>,
): void {
  const previewUrls: string[] = [];
  for (const draft of removedDrafts) {
    if (!draft) {
      continue;
    }
    for (const image of draft.images) {
      previewUrls.push(image.previewUrl);
    }
  }
  revokeOrphanedPreviewUrls(previewUrls, retainedDraftsByThreadKey);
}

function normalizePersistedAttachment(value: unknown): PersistedComposerImageAttachment | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const name = candidate.name;
  const mimeType = candidate.mimeType;
  const sizeBytes = candidate.sizeBytes;
  const dataUrl = candidate.dataUrl;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof mimeType !== "string" ||
    typeof sizeBytes !== "number" ||
    !Number.isFinite(sizeBytes) ||
    typeof dataUrl !== "string" ||
    id.length === 0 ||
    dataUrl.length === 0
  ) {
    return null;
  }
  return {
    id,
    name,
    mimeType,
    sizeBytes,
    dataUrl,
  };
}

function projectDraftKey(projectRef: ScopedProjectRef): string {
  return scopedProjectKey(projectRef);
}

function logicalProjectDraftKey(logicalProjectKey: string): string {
  return logicalProjectKey.trim();
}

/**
 * Runtime composer storage key for app-facing identities only.
 *
 * Draft sessions are keyed by `DraftId`. Real threads are keyed by
 * `ScopedThreadRef` so environment identity is always preserved.
 */
function composerTargetKey(target: ScopedThreadRef | DraftId): string {
  if (typeof target === "string") {
    return target.trim();
  }
  return scopedThreadKey(target);
}

/**
 * Legacy persisted data may still be keyed by a raw `ThreadId`. This helper is
 * intentionally migration-only so live code cannot accidentally accept that
 * incomplete identity.
 */
function normalizeLegacyComposerStorageKey(
  threadKeyOrId: string,
  options?: {
    environmentId?: EnvironmentId;
  },
): string {
  const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
  if (parsedThreadRef) {
    return composerTargetKey(parsedThreadRef);
  }
  if (options?.environmentId) {
    return composerTargetKey(scopeThreadRef(options.environmentId, threadKeyOrId as ThreadId));
  }
  return threadKeyOrId;
}

function composerThreadRefFromKey(threadKey: string): ScopedThreadRef | null {
  return parseScopedThreadKey(threadKey);
}

type ComposerThreadLookupState = Pick<
  ComposerDraftStoreState,
  "draftsByThreadKey" | "draftThreadsByThreadKey"
>;

function normalizeComposerTarget(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): ComposerThreadTarget | null {
  if (typeof target === "string") {
    const draftId = target.trim();
    return draftId.length > 0 ? DraftId.make(draftId) : null;
  }
  return target;
}

export function resolveComposerDraftKey(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): string | null {
  const normalizedTarget = normalizeComposerTarget(state, target);
  if (!normalizedTarget) {
    return null;
  }
  if (typeof normalizedTarget !== "string") {
    const scopedKey = composerTargetKey(normalizedTarget);
    if (state.draftsByThreadKey[scopedKey]) {
      return scopedKey;
    }
    for (const [draftId, draftSession] of Object.entries(state.draftThreadsByThreadKey)) {
      if (
        draftSession.environmentId === normalizedTarget.environmentId &&
        draftSession.threadId === normalizedTarget.threadId
      ) {
        return draftId;
      }
    }
    return scopedKey;
  }
  const threadKey = composerTargetKey(normalizedTarget);
  return threadKey.length > 0 ? threadKey : null;
}

export function resolveComposerThreadId(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): ThreadId | null {
  const normalizedTarget = normalizeComposerTarget(state, target);
  if (!normalizedTarget) {
    return null;
  }
  if (typeof normalizedTarget !== "string") {
    return normalizedTarget.threadId;
  }
  return state.draftThreadsByThreadKey[normalizedTarget]?.threadId ?? null;
}

function getComposerDraftState(
  state: Pick<ComposerDraftStoreState, "draftsByThreadKey" | "draftThreadsByThreadKey">,
  target: ComposerThreadTarget,
): ComposerThreadDraftState | null {
  const threadKey = resolveComposerDraftKey(state, target);
  if (!threadKey) {
    return null;
  }
  return state.draftsByThreadKey[threadKey] ?? null;
}

function isComposerThreadKeyInUse(mappings: Record<string, string>, threadKey: string): boolean {
  return Object.values(mappings).includes(threadKey);
}

function toProjectDraftSession(
  draftId: DraftId,
  draftSession: DraftSessionState,
): ProjectDraftSession {
  return {
    draftId,
    ...draftSession,
  };
}

function createDraftThreadState(
  projectRef: ScopedProjectRef,
  threadId: ThreadId,
  logicalProjectKey: string,
  existingThread: DraftThreadState | undefined,
  options?: {
    threadId?: ThreadId;
    branch?: string | null;
    worktreePath?: string | null;
    createdAt?: string;
    runtimeMode?: RuntimeMode;
  },
): DraftThreadState {
  const projectChanged =
    existingThread !== undefined &&
    (existingThread.environmentId !== projectRef.environmentId ||
      existingThread.projectId !== projectRef.projectId);
  const nextWorktreePath =
    options?.worktreePath === undefined
      ? projectChanged
        ? null
        : (existingThread?.worktreePath ?? null)
      : (options.worktreePath ?? null);
  const nextBranch =
    options?.branch === undefined
      ? projectChanged
        ? null
        : (existingThread?.branch ?? null)
      : (options.branch ?? null);
  return {
    threadId,
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    logicalProjectKey,
    createdAt: options?.createdAt ?? existingThread?.createdAt ?? new Date().toISOString(),
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    branch: nextBranch,
    worktreePath: nextWorktreePath,
    promotedTo: null,
  };
}

function scopedThreadRefsEqual(
  left: ScopedThreadRef | null | undefined,
  right: ScopedThreadRef | null | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

function isDraftThreadPromoting(draftThread: DraftThreadState | null | undefined): boolean {
  return draftThread?.promotedTo !== null && draftThread?.promotedTo !== undefined;
}

function draftThreadsEqual(left: DraftThreadState | undefined, right: DraftThreadState): boolean {
  return (
    !!left &&
    left.threadId === right.threadId &&
    left.environmentId === right.environmentId &&
    left.projectId === right.projectId &&
    left.logicalProjectKey === right.logicalProjectKey &&
    left.createdAt === right.createdAt &&
    left.runtimeMode === right.runtimeMode &&
    left.interactionMode === right.interactionMode &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    scopedThreadRefsEqual(left.promotedTo, right.promotedTo)
  );
}

function removeDraftThreadReferences(
  state: Pick<
    ComposerDraftStoreState,
    | "draftThreadsByThreadKey"
    | "draftsByThreadKey"
    | "logicalProjectDraftThreadKeyByLogicalProjectKey"
  >,
  threadKey: string,
): Pick<
  ComposerDraftStoreState,
  | "draftThreadsByThreadKey"
  | "draftsByThreadKey"
  | "logicalProjectDraftThreadKeyByLogicalProjectKey"
> {
  const nextLogicalMappings = Object.fromEntries(
    Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
      ([, draftThreadKey]) => draftThreadKey !== threadKey,
    ),
  ) as Record<string, string>;
  const { [threadKey]: _removedDraftThread, ...restDraftThreadsByThreadKey } =
    state.draftThreadsByThreadKey;
  const { [threadKey]: removedComposerDraft, ...restDraftsByThreadKey } = state.draftsByThreadKey;
  const backupKey = queueEditBackupKey(threadKey);
  const removedBackupDraft = restDraftsByThreadKey[backupKey];
  delete restDraftsByThreadKey[backupKey];
  revokeOrphanedDraftPreviewUrls([removedComposerDraft, removedBackupDraft], restDraftsByThreadKey);
  return {
    draftsByThreadKey: restDraftsByThreadKey,
    draftThreadsByThreadKey: restDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey: nextLogicalMappings,
  };
}

function normalizePersistedDraftThreads(
  rawDraftThreadsByThreadId: unknown,
  rawProjectDraftThreadIdByProjectKey: unknown,
): Pick<
  PersistedComposerDraftStoreState,
  "draftThreadsByThreadKey" | "logicalProjectDraftThreadKeyByLogicalProjectKey"
> {
  const draftThreadsByThreadKey: Record<string, PersistedDraftThreadState> = {};
  const environmentIdByThreadId = new Map<ThreadId, EnvironmentId>();
  if (
    rawProjectDraftThreadIdByProjectKey &&
    typeof rawProjectDraftThreadIdByProjectKey === "object"
  ) {
    for (const [projectKey, threadId] of Object.entries(
      rawProjectDraftThreadIdByProjectKey as Record<string, unknown>,
    )) {
      if (typeof threadId !== "string" || threadId.length === 0) {
        continue;
      }
      const projectRef = parseScopedProjectKey(projectKey);
      if (!projectRef) {
        continue;
      }
      const parsedThreadRef = parseScopedThreadKey(threadId);
      if (parsedThreadRef) {
        environmentIdByThreadId.set(parsedThreadRef.threadId, parsedThreadRef.environmentId);
        continue;
      }
      environmentIdByThreadId.set(threadId as ThreadId, projectRef.environmentId);
    }
  }
  if (rawDraftThreadsByThreadId && typeof rawDraftThreadsByThreadId === "object") {
    for (const [threadKeyOrId, rawDraftThread] of Object.entries(
      rawDraftThreadsByThreadId as Record<string, unknown>,
    )) {
      if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
        continue;
      }
      if (!rawDraftThread || typeof rawDraftThread !== "object") {
        continue;
      }
      const candidateDraftThread = rawDraftThread as Record<string, unknown>;
      const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
      const threadKey = normalizeLegacyComposerStorageKey(threadKeyOrId);
      const threadId =
        parsedThreadRef?.threadId ??
        (typeof candidateDraftThread.threadId === "string" &&
        candidateDraftThread.threadId.length > 0
          ? (candidateDraftThread.threadId as ThreadId)
          : (threadKeyOrId as ThreadId));
      const environmentId =
        parsedThreadRef?.environmentId ??
        (typeof candidateDraftThread.environmentId === "string" &&
        candidateDraftThread.environmentId.length > 0
          ? (candidateDraftThread.environmentId as EnvironmentId)
          : environmentIdByThreadId.get(threadKeyOrId as ThreadId));
      const projectId = candidateDraftThread.projectId;
      const createdAt = candidateDraftThread.createdAt;
      const branch = candidateDraftThread.branch;
      const worktreePath = candidateDraftThread.worktreePath;
      const normalizedWorktreePath = typeof worktreePath === "string" ? worktreePath : null;
      const promotedToCandidate = candidateDraftThread.promotedTo;
      const promotedToRecord =
        promotedToCandidate && typeof promotedToCandidate === "object"
          ? (promotedToCandidate as Record<string, unknown>)
          : null;
      const promotedTo =
        promotedToRecord &&
        typeof promotedToRecord.environmentId === "string" &&
        promotedToRecord.environmentId.length > 0 &&
        promotedToRecord.environmentId === environmentId &&
        typeof promotedToRecord.threadId === "string" &&
        promotedToRecord.threadId.length > 0 &&
        promotedToRecord.threadId === threadId
          ? scopeThreadRef(
              promotedToRecord.environmentId as EnvironmentId,
              promotedToRecord.threadId as ThreadId,
            )
          : null;
      if (
        (projectId !== null && (typeof projectId !== "string" || projectId.length === 0)) ||
        environmentId === undefined
      ) {
        continue;
      }
      const normalizedEnvironmentId = environmentId as EnvironmentId;
      draftThreadsByThreadKey[threadKey] = {
        threadId,
        environmentId: normalizedEnvironmentId,
        projectId: projectId as ProjectId | null,
        logicalProjectKey:
          projectId === null
            ? null
            : typeof candidateDraftThread.logicalProjectKey === "string" &&
                candidateDraftThread.logicalProjectKey.length > 0
              ? candidateDraftThread.logicalProjectKey
              : parsedThreadRef
                ? projectDraftKey(scopeProjectRef(normalizedEnvironmentId, projectId as ProjectId))
                : threadKeyOrId,
        createdAt:
          typeof createdAt === "string" && createdAt.length > 0
            ? createdAt
            : new Date().toISOString(),
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        branch: projectId !== null && typeof branch === "string" ? branch : null,
        worktreePath: projectId === null ? null : normalizedWorktreePath,
        promotedTo,
      };
    }
  }

  const logicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> = {};
  if (
    rawProjectDraftThreadIdByProjectKey &&
    typeof rawProjectDraftThreadIdByProjectKey === "object"
  ) {
    for (const [logicalProjectKey, threadKeyOrId] of Object.entries(
      rawProjectDraftThreadIdByProjectKey as Record<string, unknown>,
    )) {
      if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
        continue;
      }
      const projectRef = parseScopedProjectKey(logicalProjectKey);
      const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
      const threadKey = normalizeLegacyComposerStorageKey(threadKeyOrId);
      // A stale or forged project map must not grant an independent standalone
      // draft a workspace association while restoring local persistence.
      if (draftThreadsByThreadKey[threadKey]?.projectId === null) continue;
      logicalProjectDraftThreadKeyByLogicalProjectKey[logicalProjectKey] = threadKey;
      if (parsedThreadRef) {
        environmentIdByThreadId.set(parsedThreadRef.threadId, parsedThreadRef.environmentId);
      }
      if (!projectRef) {
        const existingDraftThread = draftThreadsByThreadKey[threadKey];
        if (existingDraftThread && !existingDraftThread.logicalProjectKey) {
          draftThreadsByThreadKey[threadKey] = {
            ...existingDraftThread,
            logicalProjectKey,
          };
        }
        continue;
      }
      if (!draftThreadsByThreadKey[threadKey]) {
        draftThreadsByThreadKey[threadKey] = {
          threadId: parsedThreadRef?.threadId ?? (threadKey as ThreadId),
          environmentId: projectRef.environmentId,
          projectId: projectRef.projectId,
          logicalProjectKey,
          createdAt: new Date().toISOString(),
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: DEFAULT_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          promotedTo: null,
        };
      } else if (
        draftThreadsByThreadKey[threadKey]?.projectId !== projectRef.projectId ||
        draftThreadsByThreadKey[threadKey]?.environmentId !== projectRef.environmentId
      ) {
        draftThreadsByThreadKey[threadKey] = {
          ...draftThreadsByThreadKey[threadKey]!,
          threadId: draftThreadsByThreadKey[threadKey]!.threadId,
          environmentId: projectRef.environmentId,
          projectId: projectRef.projectId,
          logicalProjectKey,
        };
      }
    }
  }

  return { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey };
}

function normalizePersistedDraftsByThreadId(
  rawDraftMap: unknown,
  draftThreadsByThreadKey: PersistedComposerDraftStoreState["draftThreadsByThreadKey"],
): PersistedComposerDraftStoreState["draftsByThreadKey"] {
  if (!rawDraftMap || typeof rawDraftMap !== "object") {
    return {};
  }

  const environmentIdByThreadId = new Map<ThreadId, EnvironmentId>();
  for (const [threadKey, draftThread] of Object.entries(draftThreadsByThreadKey)) {
    const parsedThreadRef = composerThreadRefFromKey(threadKey);
    if (!parsedThreadRef) {
      continue;
    }
    environmentIdByThreadId.set(
      parsedThreadRef.threadId,
      draftThread.environmentId as EnvironmentId,
    );
  }

  const nextDraftsByThreadKey: DeepMutable<PersistedComposerDraftStoreState["draftsByThreadKey"]> =
    {};
  for (const [threadKeyOrId, draftValue] of Object.entries(
    rawDraftMap as Record<string, unknown>,
  )) {
    if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
      continue;
    }
    if (!draftValue || typeof draftValue !== "object") {
      continue;
    }
    const draftCandidate = draftValue as PersistedComposerThreadDraftState;
    const promptCandidate = typeof draftCandidate.prompt === "string" ? draftCandidate.prompt : "";
    const attachments = Array.isArray(draftCandidate.attachments)
      ? draftCandidate.attachments.flatMap((entry) => {
          const normalized = normalizePersistedAttachment(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const files = Array.isArray(draftCandidate.files)
      ? draftCandidate.files.flatMap((entry) => {
          const file = hydrateComposerFile(entry);
          return file ? [persistComposerFile(file)] : [];
        })
      : [];
    const subagentLimits = isSubagentLimits(draftCandidate.subagentLimits)
      ? draftCandidate.subagentLimits
      : undefined;
    const codexContextWindowOverride =
      draftCandidate.codexContextWindowOverride === null
        ? null
        : typeof draftCandidate.codexContextWindowOverride === "number" &&
            validCodexContextWindowOverride(draftCandidate.codexContextWindowOverride)
          ? draftCandidate.codexContextWindowOverride
          : undefined;
    const codexPostTurnPercent =
      draftCandidate.codexPostTurnPercent === null
        ? null
        : typeof draftCandidate.codexPostTurnPercent === "number" &&
            validCodexPostTurnPercent(draftCandidate.codexPostTurnPercent)
          ? draftCandidate.codexPostTurnPercent
          : undefined;
    const prompt = promptCandidate;
    // If the draft already has the v3 shape, use it directly
    const legacyDraftCandidate = draftValue as LegacyPersistedComposerThreadDraftState;
    let modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
    let activeProvider: ProviderInstanceId | null = null;

    if (
      draftCandidate.modelSelectionByProvider &&
      typeof draftCandidate.modelSelectionByProvider === "object" &&
      !Array.isArray(draftCandidate.modelSelectionByProvider)
    ) {
      // v3+ format
      modelSelectionByProvider = normalizePersistedModelSelectionByProvider(
        draftCandidate.modelSelectionByProvider,
      );
      activeProvider = normalizeProviderInstanceId(draftCandidate.activeProvider);
    } else {
      // v2 or legacy format: migrate
      const normalizedModelOptions =
        normalizeProviderModelOptions(
          legacyDraftCandidate.modelOptions,
          undefined,
          legacyDraftCandidate,
        ) ?? null;
      const normalizedModelSelection = normalizeModelSelection(
        legacyDraftCandidate.modelSelection,
        {
          provider: legacyDraftCandidate.provider,
          model: legacyDraftCandidate.model,
          modelOptions: normalizedModelOptions ?? (legacyDraftCandidate.modelOptions as unknown),
          legacyCodex: legacyDraftCandidate,
        },
      );
      const mergedModelOptions = legacyMergeModelSelectionIntoProviderModelOptions(
        normalizedModelSelection,
        normalizedModelOptions,
      );
      const modelSelection = legacySyncModelSelectionOptions(
        normalizedModelSelection,
        mergedModelOptions,
      );
      modelSelectionByProvider = legacyToModelSelectionByProvider(
        modelSelection,
        mergedModelOptions,
      );
      activeProvider = modelSelection?.instanceId ?? null;
    }

    const hasModelData =
      Object.keys(modelSelectionByProvider).length > 0 || activeProvider !== null;
    if (
      promptCandidate.length === 0 &&
      attachments.length === 0 &&
      files.length === 0 &&
      !hasModelData &&
      subagentLimits === undefined &&
      codexContextWindowOverride === undefined &&
      codexPostTurnPercent === undefined
    ) {
      continue;
    }
    const isBackupKey = threadKeyOrId.startsWith(QUEUE_EDIT_BACKUP_KEY_PREFIX);
    const ownerKeyToNormalize = resolveDraftOwnerKey(threadKeyOrId);
    if (ownerKeyToNormalize === null) {
      continue;
    }
    const parsedThreadRef = parseScopedThreadKey(ownerKeyToNormalize);
    const normalizedOwnerKey =
      parsedThreadRef !== null
        ? normalizeLegacyComposerStorageKey(ownerKeyToNormalize)
        : draftThreadsByThreadKey[ownerKeyToNormalize] !== undefined
          ? ownerKeyToNormalize
          : (() => {
              const environmentId = environmentIdByThreadId.get(ownerKeyToNormalize as ThreadId);
              return environmentId
                ? normalizeLegacyComposerStorageKey(ownerKeyToNormalize, { environmentId })
                : ownerKeyToNormalize;
            })();
    const normalizedThreadKey = isBackupKey
      ? queueEditBackupKey(normalizedOwnerKey)
      : normalizedOwnerKey;
    const nativeInstanceId = normalizeProviderInstanceId(draftCandidate.nativeInstanceId);
    if (nativeInstanceId) {
      // Storage is untrusted. A reference cannot smuggle a body through hydration.
      if (!isBackupKey) {
        nextDraftsByThreadKey[normalizedThreadKey] = {
          nativeInstanceId,
          activeProvider: nativeInstanceId,
          modelSelectionByProvider: compactModelSelectionByProvider(modelSelectionByProvider),
          prompt: "",
          attachments: [],
        };
      }
      continue;
    }
    nextDraftsByThreadKey[normalizedThreadKey] = {
      prompt,
      attachments,
      files,
      ...(typeof draftCandidate.queueEditingItemId === "string"
        ? { queueEditingItemId: draftCandidate.queueEditingItemId }
        : {}),
      ...(draftCandidate.queueEditingItemId &&
      typeof draftCandidate.queueEditingRevision === "number" &&
      Number.isSafeInteger(draftCandidate.queueEditingRevision) &&
      draftCandidate.queueEditingRevision > 0
        ? { queueEditingRevision: draftCandidate.queueEditingRevision }
        : {}),
      ...(typeof draftCandidate.axiomWebEnabled === "boolean"
        ? {
            axiomWebEnabled: draftCandidate.axiomWebEnabled,
          }
        : {}),
      ...(isAxiomCommand(draftCandidate.axiomCommand) &&
      matchesAxiomCommand(prompt, draftCandidate.axiomCommand)
        ? { axiomCommand: draftCandidate.axiomCommand }
        : {}),
      ...(draftCandidate.queueEditingItemId &&
      typeof draftCandidate.axiomMcpRevision === "number" &&
      Number.isSafeInteger(draftCandidate.axiomMcpRevision) &&
      draftCandidate.axiomMcpRevision >= 0
        ? { axiomMcpRevision: draftCandidate.axiomMcpRevision }
        : {}),
      ...(hasModelData
        ? {
            modelSelectionByProvider: compactModelSelectionByProvider(modelSelectionByProvider),
            activeProvider,
          }
        : {}),
      ...(subagentLimits !== undefined ? { subagentLimits } : {}),
      ...(codexContextWindowOverride !== undefined ? { codexContextWindowOverride } : {}),
      ...(codexPostTurnPercent !== undefined ? { codexPostTurnPercent } : {}),
    };
  }

  return nextDraftsByThreadKey;
}

function normalizePersistedStickyModelState(candidate: LegacyPersistedComposerDraftStoreState): {
  readonly stickyModelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  readonly stickyActiveProvider: ProviderInstanceId | null;
} {
  if (
    (candidate.stickyModelSelectionByProvider &&
      typeof candidate.stickyModelSelectionByProvider === "object" &&
      !Array.isArray(candidate.stickyModelSelectionByProvider)) ||
    candidate.stickyActiveProvider !== undefined
  ) {
    return {
      stickyModelSelectionByProvider: normalizePersistedModelSelectionByProvider(
        candidate.stickyModelSelectionByProvider,
      ),
      stickyActiveProvider: normalizeProviderInstanceId(candidate.stickyActiveProvider),
    };
  }

  // Legacy v2 migration path
  const stickyModelOptions = normalizeProviderModelOptions(candidate.stickyModelOptions) ?? {};
  const normalizedStickyModelSelection = normalizeModelSelection(candidate.stickyModelSelection, {
    provider: candidate.stickyProvider ?? "codex",
    model: candidate.stickyModel,
    modelOptions: stickyModelOptions,
  });
  const nextStickyModelOptions = legacyMergeModelSelectionIntoProviderModelOptions(
    normalizedStickyModelSelection,
    stickyModelOptions,
  );
  const stickyModelSelection = legacySyncModelSelectionOptions(
    normalizedStickyModelSelection,
    nextStickyModelOptions,
  );
  return {
    stickyModelSelectionByProvider: legacyToModelSelectionByProvider(
      stickyModelSelection,
      nextStickyModelOptions,
    ),
    stickyActiveProvider: normalizeProviderInstanceId(candidate.stickyProvider),
  };
}

function normalizePersistedStickyByEnvironmentId(
  raw: unknown,
): Partial<Record<EnvironmentId, EnvironmentStickyModelState>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const normalized: Partial<Record<EnvironmentId, EnvironmentStickyModelState>> = {};
  for (const [envId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof envId !== "string" || envId.length === 0 || !entry || typeof entry !== "object") {
      continue;
    }
    const candidate = entry as {
      readonly modelSelectionByProvider?: unknown;
      readonly activeProvider?: unknown;
    };
    const modelSelectionByProvider = normalizePersistedModelSelectionByProvider(
      candidate.modelSelectionByProvider,
    );
    const activeProvider = normalizeProviderInstanceId(candidate.activeProvider);
    if (Object.keys(modelSelectionByProvider).length === 0 && activeProvider === null) {
      continue;
    }
    normalized[envId as EnvironmentId] = {
      modelSelectionByProvider,
      activeProvider,
    };
  }
  return normalized;
}

function compactStickyByEnvironmentId(
  map: Partial<Record<EnvironmentId, EnvironmentStickyModelState>>,
): Record<
  string,
  {
    modelSelectionByProvider: Record<ProviderInstanceId, ModelSelection>;
    activeProvider: ProviderInstanceId | null;
  }
> {
  const result: Record<
    string,
    {
      modelSelectionByProvider: Record<ProviderInstanceId, ModelSelection>;
      activeProvider: ProviderInstanceId | null;
    }
  > = {};
  for (const [envId, entry] of Object.entries(map)) {
    if (!entry) continue;
    const compacted = compactModelSelectionByProvider(entry.modelSelectionByProvider);
    if (Object.keys(compacted).length === 0 && entry.activeProvider === null) continue;
    result[envId] = {
      modelSelectionByProvider: compacted,
      activeProvider: entry.activeProvider,
    };
  }
  return result;
}

function resolveComposerTargetEnvironmentId(
  state: Pick<ComposerDraftStoreState, "draftThreadsByThreadKey">,
  threadRef: ComposerThreadTarget,
  threadKey: string,
): EnvironmentId | null {
  if (typeof threadRef === "object" && threadRef !== null && "environmentId" in threadRef) {
    return threadRef.environmentId;
  }
  const draftThread = state.draftThreadsByThreadKey[threadKey];
  if (draftThread?.environmentId) {
    return draftThread.environmentId;
  }
  return parseScopedThreadKey(threadKey)?.environmentId ?? null;
}

function migratePersistedComposerDraftStoreState(
  persistedState: unknown,
): PersistedComposerDraftStoreState {
  if (!persistedState || typeof persistedState !== "object") {
    return EMPTY_PERSISTED_DRAFT_STORE_STATE;
  }
  const candidate = persistedState as LegacyPersistedComposerDraftStoreState;
  const rawDraftMap = candidate.draftsByThreadKey ?? candidate.draftsByThreadId;
  const rawDraftThreadsByThreadId =
    candidate.draftThreadsByThreadKey ?? candidate.draftThreadsByThreadId;
  const rawProjectDraftThreadIdByProjectKey =
    candidate.logicalProjectDraftThreadKeyByLogicalProjectKey ??
    candidate.projectDraftThreadKeyByProjectKey ??
    candidate.projectDraftThreadIdByProjectKey ??
    candidate.projectDraftThreadIdByProjectId;

  const { stickyModelSelectionByProvider, stickyActiveProvider } =
    normalizePersistedStickyModelState(candidate);
  const stickyByEnvironmentId = normalizePersistedStickyByEnvironmentId(
    candidate.stickyByEnvironmentId,
  );

  const { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey } =
    normalizePersistedDraftThreads(rawDraftThreadsByThreadId, rawProjectDraftThreadIdByProjectKey);
  const draftsByThreadKey = normalizePersistedDraftsByThreadId(
    rawDraftMap,
    draftThreadsByThreadKey,
  );
  return {
    draftsByThreadKey,
    draftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(stickyModelSelectionByProvider),
    stickyActiveProvider,
    stickyByEnvironmentId: compactStickyByEnvironmentId(stickyByEnvironmentId),
  };
}

function hasNativeDraftEvidence(draft: ComposerThreadDraftState): boolean {
  return (
    draft.activeProvider === "axiom" ||
    draft.axiomWebEnabled !== undefined ||
    draft.axiomCommand !== undefined ||
    draft.axiomMcpRevision !== undefined ||
    draft.images.some((image) => image.persistedAttachmentId?.startsWith("astrea_")) ||
    draft.files.some((file) => file.attachment?.id.startsWith("astrea_"))
  );
}

function partializeComposerDraftStoreState(
  state: ComposerDraftStoreState,
): PersistedComposerDraftStoreState {
  const persistedDraftsByThreadKey: DeepMutable<
    PersistedComposerDraftStoreState["draftsByThreadKey"]
  > = {};
  for (const [threadKey, draft] of Object.entries(state.draftsByThreadKey)) {
    if (typeof threadKey !== "string" || threadKey.length === 0) {
      continue;
    }
    const owner = resolveDraftOwnerKey(threadKey);
    const nativeEvidence = hasNativeDraftEvidence(draft);
    const nativeInstanceId =
      draft.nativeInstanceId ??
      (owner ? state.draftsByThreadKey[owner]?.nativeInstanceId : undefined) ??
      (nativeEvidence ? draft.activeProvider : undefined);
    if (!nativeInstanceId && nativeEvidence) continue;
    if (nativeInstanceId) {
      // Never send private text, commands, files, queue edits or image data URLs
      // through JSON.stringify, including the beforeunload and legacy writers.
      if (owner === threadKey) {
        const selection = draft.modelSelectionByProvider[nativeInstanceId];
        persistedDraftsByThreadKey[threadKey] = {
          nativeInstanceId,
          activeProvider: nativeInstanceId,
          modelSelectionByProvider: selection
            ? { [nativeInstanceId]: { instanceId: nativeInstanceId, model: selection.model } }
            : {},
          prompt: "",
          attachments: [],
        };
      }
      continue;
    }
    const hasModelData =
      Object.keys(draft.modelSelectionByProvider).length > 0 || draft.activeProvider !== null;
    if (
      draft.prompt.length === 0 &&
      draft.persistedAttachments.length === 0 &&
      draft.files.length === 0 &&
      !hasModelData &&
      draft.subagentLimits === undefined &&
      draft.codexContextWindowOverride === undefined &&
      draft.codexPostTurnPercent === undefined
    ) {
      continue;
    }
    const persistedDraft: DeepMutable<PersistedComposerThreadDraftState> = {
      // Raw Cafe Secret values (complete or still being typed) never enter
      // browser storage; the in-memory editor keeps them until send/prepare.
      prompt: redactCafeSecretsForPersistence(draft.prompt),
      attachments: draft.persistedAttachments,
      files: draft.files.map(persistComposerFile),
      ...(draft.queueEditingItemId ? { queueEditingItemId: draft.queueEditingItemId } : {}),
      ...(draft.queueEditingItemId && draft.queueEditingRevision !== undefined
        ? { queueEditingRevision: draft.queueEditingRevision }
        : {}),
      ...(draft.axiomWebEnabled !== undefined ? { axiomWebEnabled: draft.axiomWebEnabled } : {}),
      ...(draft.axiomCommand && matchesAxiomCommand(draft.prompt, draft.axiomCommand)
        ? { axiomCommand: draft.axiomCommand }
        : {}),
      ...(draft.queueEditingItemId && draft.axiomMcpRevision !== undefined
        ? { axiomMcpRevision: draft.axiomMcpRevision }
        : {}),
      ...(hasModelData
        ? {
            modelSelectionByProvider: compactModelSelectionByProvider(
              draft.modelSelectionByProvider,
            ),
            activeProvider: draft.activeProvider,
          }
        : {}),
      ...(draft.subagentLimits !== undefined ? { subagentLimits: draft.subagentLimits } : {}),
      ...(draft.codexContextWindowOverride !== undefined
        ? { codexContextWindowOverride: draft.codexContextWindowOverride }
        : {}),
      ...(draft.codexPostTurnPercent !== undefined
        ? { codexPostTurnPercent: draft.codexPostTurnPercent }
        : {}),
    };
    persistedDraftsByThreadKey[threadKey] = persistedDraft;
  }
  return {
    draftsByThreadKey: persistedDraftsByThreadKey,
    draftThreadsByThreadKey: state.draftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey:
      state.logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(
      state.stickyModelSelectionByProvider,
    ),
    stickyActiveProvider: state.stickyActiveProvider,
    stickyByEnvironmentId: compactStickyByEnvironmentId(state.stickyByEnvironmentId),
  };
}

function normalizeCurrentPersistedComposerDraftStoreState(
  persistedState: unknown,
): PersistedComposerDraftStoreState {
  if (!persistedState || typeof persistedState !== "object") {
    return EMPTY_PERSISTED_DRAFT_STORE_STATE;
  }
  const normalizedPersistedState = persistedState as LegacyPersistedComposerDraftStoreState;
  const { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey } =
    normalizePersistedDraftThreads(
      normalizedPersistedState.draftThreadsByThreadKey ??
        normalizedPersistedState.draftThreadsByThreadId,
      normalizedPersistedState.logicalProjectDraftThreadKeyByLogicalProjectKey ??
        normalizedPersistedState.projectDraftThreadKeyByProjectKey ??
        normalizedPersistedState.projectDraftThreadIdByProjectKey ??
        normalizedPersistedState.projectDraftThreadIdByProjectId,
    );

  const { stickyModelSelectionByProvider, stickyActiveProvider } =
    normalizePersistedStickyModelState(normalizedPersistedState);
  const stickyByEnvironmentId = normalizePersistedStickyByEnvironmentId(
    normalizedPersistedState.stickyByEnvironmentId,
  );

  return {
    draftsByThreadKey: normalizePersistedDraftsByThreadId(
      normalizedPersistedState.draftsByThreadKey ?? normalizedPersistedState.draftsByThreadId,
      draftThreadsByThreadKey,
    ),
    draftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(stickyModelSelectionByProvider),
    stickyActiveProvider,
    stickyByEnvironmentId: compactStickyByEnvironmentId(stickyByEnvironmentId),
  };
}

function readPersistedAttachmentIdsFromStorage(threadKey: string): string[] {
  if (threadKey.length === 0) {
    return [];
  }
  try {
    const persisted = getLocalStorageItemWithLegacy(
      COMPOSER_DRAFT_STORAGE_KEY,
      [LEGACY_COMPOSER_DRAFT_STORAGE_KEY],
      PersistedComposerDraftStoreStorage,
    );
    if (!persisted || persisted.version !== COMPOSER_DRAFT_STORAGE_VERSION) {
      return [];
    }
    return (persisted.state.draftsByThreadKey[threadKey]?.attachments ?? []).map(
      (attachment) => attachment.id,
    );
  } catch {
    return [];
  }
}

function verifyPersistedAttachments(
  threadKey: string,
  attachments: PersistedComposerImageAttachment[],
  set: (
    partial:
      | ComposerDraftStoreState
      | Partial<ComposerDraftStoreState>
      | ((
          state: ComposerDraftStoreState,
        ) => ComposerDraftStoreState | Partial<ComposerDraftStoreState>),
    replace?: false,
  ) => void,
): void {
  let persistedIdSet = new Set<string>();
  try {
    composerDebouncedStorage.flush();
    persistedIdSet = new Set(readPersistedAttachmentIdsFromStorage(threadKey));
  } catch {
    persistedIdSet = new Set();
  }
  set((state) => {
    const current = state.draftsByThreadKey[threadKey];
    if (!current) {
      return state;
    }
    const imageIdSet = new Set(current.images.map((image) => image.id));
    const persistedAttachments = attachments.filter(
      (attachment) => imageIdSet.has(attachment.id) && persistedIdSet.has(attachment.id),
    );
    const nonPersistedImageIds = current.images
      .map((image) => image.id)
      .filter((imageId) => !persistedIdSet.has(imageId));
    const nextDraft: ComposerThreadDraftState = {
      ...current,
      persistedAttachments,
      nonPersistedImageIds,
    };
    const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
    if (shouldRemoveDraft(nextDraft)) {
      delete nextDraftsByThreadKey[threadKey];
    } else {
      nextDraftsByThreadKey[threadKey] = nextDraft;
    }
    return { draftsByThreadKey: nextDraftsByThreadKey };
  });
}

function hydratePersistedComposerImageAttachment(
  attachment: PersistedComposerImageAttachment,
): File | null {
  const commaIndex = attachment.dataUrl.indexOf(",");
  const header = commaIndex === -1 ? attachment.dataUrl : attachment.dataUrl.slice(0, commaIndex);
  const payload = commaIndex === -1 ? "" : attachment.dataUrl.slice(commaIndex + 1);
  if (payload.length === 0) {
    return null;
  }
  try {
    const isBase64 = header.includes(";base64");
    if (!isBase64) {
      const decodedText = decodeURIComponent(payload);
      const inferredMimeType =
        header.startsWith("data:") && header.includes(";")
          ? header.slice("data:".length, header.indexOf(";"))
          : attachment.mimeType;
      return new File([decodedText], attachment.name, {
        type: inferredMimeType || attachment.mimeType,
      });
    }
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new File([bytes], attachment.name, { type: attachment.mimeType });
  } catch {
    return null;
  }
}

export function hydrateImagesFromPersisted(
  attachments: ReadonlyArray<PersistedComposerImageAttachment>,
): ComposerImageAttachment[] {
  return attachments.flatMap((attachment) => {
    const file = hydratePersistedComposerImageAttachment(attachment);
    if (!file) return [];

    return [
      {
        type: "image" as const,
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        previewUrl: attachment.dataUrl,
        file,
      } satisfies ComposerImageAttachment,
    ];
  });
}

function toHydratedThreadDraft(
  persistedDraft: PersistedComposerThreadDraftState,
): ComposerThreadDraftState {
  // The persisted draft is already in v3 shape (migration handles older formats)
  const modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> =
    persistedDraft.modelSelectionByProvider ?? {};
  const activeProvider = normalizeProviderInstanceId(persistedDraft.activeProvider) ?? null;

  return {
    prompt: persistedDraft.prompt,
    ...(persistedDraft.nativeInstanceId
      ? { nativeInstanceId: persistedDraft.nativeInstanceId }
      : {}),
    images: hydrateImagesFromPersisted(persistedDraft.attachments),
    files: (persistedDraft.files ?? []).flatMap((value) => {
      const file = hydrateComposerFile(value);
      return file ? [file] : [];
    }),
    ...(persistedDraft.queueEditingItemId
      ? {
          queueEditingItemId: persistedDraft.queueEditingItemId,
          queueEditingOwner: {},
          ...(persistedDraft.queueEditingRevision !== undefined
            ? { queueEditingRevision: persistedDraft.queueEditingRevision }
            : {}),
        }
      : {}),
    ...(persistedDraft.axiomWebEnabled !== undefined
      ? { axiomWebEnabled: persistedDraft.axiomWebEnabled }
      : {}),
    ...(persistedDraft.axiomCommand &&
    matchesAxiomCommand(persistedDraft.prompt, persistedDraft.axiomCommand)
      ? { axiomCommand: persistedDraft.axiomCommand }
      : {}),
    ...(persistedDraft.queueEditingItemId && persistedDraft.axiomMcpRevision !== undefined
      ? { axiomMcpRevision: persistedDraft.axiomMcpRevision }
      : {}),
    nonPersistedImageIds: [],
    persistedAttachments: [...persistedDraft.attachments],
    modelSelectionByProvider,
    activeProvider,
    ...(persistedDraft.subagentLimits !== undefined
      ? { subagentLimits: persistedDraft.subagentLimits }
      : {}),
    ...(persistedDraft.codexContextWindowOverride !== undefined
      ? { codexContextWindowOverride: persistedDraft.codexContextWindowOverride }
      : {}),
    ...(persistedDraft.codexPostTurnPercent !== undefined
      ? { codexPostTurnPercent: persistedDraft.codexPostTurnPercent }
      : {}),
  };
}

function toHydratedDraftThreadState(
  persistedDraftThread: PersistedDraftThreadState,
): DraftThreadState {
  return {
    threadId: persistedDraftThread.threadId,
    environmentId: persistedDraftThread.environmentId as EnvironmentId,
    projectId: persistedDraftThread.projectId,
    logicalProjectKey:
      persistedDraftThread.projectId === null
        ? null
        : (persistedDraftThread.logicalProjectKey ??
          projectDraftKey(
            scopeProjectRef(
              persistedDraftThread.environmentId as EnvironmentId,
              persistedDraftThread.projectId,
            ),
          )),
    createdAt: persistedDraftThread.createdAt,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    branch: persistedDraftThread.branch,
    worktreePath: persistedDraftThread.worktreePath,
    promotedTo: persistedDraftThread.promotedTo
      ? scopeThreadRef(
          persistedDraftThread.promotedTo.environmentId as EnvironmentId,
          persistedDraftThread.promotedTo.threadId as ThreadId,
        )
      : null,
  };
}

const composerDraftStore = create<ComposerDraftStoreState>()(
  persist(
    (setBase, get) => {
      const set = setBase;

      return {
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        stickyModelSelectionByProvider: {},
        stickyActiveProvider: null,
        stickyByEnvironmentId: {},
        getComposerDraft: (target) => getComposerDraftState(get(), target),
        getDraftThreadByLogicalProjectKey: (logicalProjectKey) => {
          return get().getDraftSessionByLogicalProjectKey(logicalProjectKey);
        },
        getDraftSessionByLogicalProjectKey: (logicalProjectKey) => {
          const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
          if (normalizedLogicalProjectKey.length === 0) {
            return null;
          }
          const draftId =
            get().logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
          if (!draftId) {
            return null;
          }
          const draftThread = get().draftThreadsByThreadKey[draftId];
          if (!draftThread || isDraftThreadPromoting(draftThread)) {
            return null;
          }
          return toProjectDraftSession(DraftId.make(draftId), draftThread);
        },
        getDraftThreadByProjectRef: (projectRef) => {
          return get().getDraftSessionByProjectRef(projectRef);
        },
        getDraftSessionByProjectRef: (projectRef) => {
          for (const [draftId, draftThread] of Object.entries(get().draftThreadsByThreadKey)) {
            if (isDraftThreadPromoting(draftThread)) {
              continue;
            }
            if (
              draftThread.projectId === projectRef.projectId &&
              draftThread.environmentId === projectRef.environmentId
            ) {
              return toProjectDraftSession(DraftId.make(draftId), draftThread);
            }
          }
          return null;
        },
        getDraftSession: (draftId) => get().draftThreadsByThreadKey[draftId] ?? null,
        getDraftSessionByRef: (threadRef) => {
          for (const draftSession of Object.values(get().draftThreadsByThreadKey)) {
            if (
              draftSession.environmentId === threadRef.environmentId &&
              draftSession.threadId === threadRef.threadId
            ) {
              return draftSession;
            }
          }
          return null;
        },
        getDraftThread: (threadRef) => {
          if (typeof threadRef === "string") {
            return get().getDraftSession(DraftId.make(threadRef));
          }
          return get().getDraftSessionByRef(threadRef);
        },
        getDraftThreadByRef: (threadRef) => {
          return get().getDraftSessionByRef(threadRef);
        },
        listDraftThreadKeys: () =>
          Object.values(get().draftThreadsByThreadKey).map((draftThread) =>
            scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
          ),
        hasDraftThreadsInEnvironment: (environmentId) =>
          Object.values(get().draftThreadsByThreadKey).some(
            (draftThread) => draftThread.environmentId === environmentId,
          ),
        createStandaloneDraftSession: (draftId, environmentId, threadId, createdAt) => {
          if (!draftId || !environmentId || !threadId) return;
          set((state) => {
            // A collision must never overwrite a different unsent conversation.
            if (state.draftThreadsByThreadKey[draftId]) return state;
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [draftId]: {
                  threadId,
                  environmentId,
                  projectId: null,
                  logicalProjectKey: null,
                  createdAt: createdAt ?? new Date().toISOString(),
                  runtimeMode: DEFAULT_RUNTIME_MODE,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  branch: null,
                  worktreePath: null,
                  promotedTo: null,
                },
              },
            };
          });
        },
        setLogicalProjectDraftThreadId: (logicalProjectKey, projectRef, draftId, options) => {
          const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
          if (normalizedLogicalProjectKey.length === 0 || draftId.length === 0) {
            return;
          }
          set((state) => {
            const existingThread = state.draftThreadsByThreadKey[draftId];
            // Project draft reuse cannot claim an already-created standalone
            // identity; association changes require a separate explicit flow.
            if (existingThread?.projectId === null) return state;
            const previousThreadKeyForLogicalProject =
              state.logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
            const nextDraftThread = createDraftThreadState(
              projectRef,
              options?.threadId ?? existingThread?.threadId ?? ThreadId.make(draftId),
              normalizedLogicalProjectKey,
              existingThread,
              options,
            );
            const hasSameLogicalMapping = previousThreadKeyForLogicalProject === draftId;
            if (hasSameLogicalMapping && draftThreadsEqual(existingThread, nextDraftThread)) {
              return state;
            }
            const nextLogicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> = {
              ...state.logicalProjectDraftThreadKeyByLogicalProjectKey,
              [normalizedLogicalProjectKey]: draftId,
            };
            const nextDraftThreadsByThreadKey: Record<string, DraftThreadState> = {
              ...state.draftThreadsByThreadKey,
              [draftId]: nextDraftThread,
            };
            let nextDraftsByThreadKey = state.draftsByThreadKey;
            const previousDraftThread =
              previousThreadKeyForLogicalProject === undefined
                ? undefined
                : nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
            if (
              previousThreadKeyForLogicalProject &&
              previousThreadKeyForLogicalProject !== draftId &&
              !isComposerThreadKeyInUse(
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
                previousThreadKeyForLogicalProject,
              ) &&
              previousDraftThread?.environmentId === projectRef.environmentId &&
              !isDraftThreadPromoting(previousDraftThread)
            ) {
              delete nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
              const previousBackupKey = queueEditBackupKey(previousThreadKeyForLogicalProject);
              const removedDraft = state.draftsByThreadKey[previousThreadKeyForLogicalProject];
              const removedBackup = state.draftsByThreadKey[previousBackupKey];
              if (removedDraft !== undefined || removedBackup !== undefined) {
                nextDraftsByThreadKey = { ...state.draftsByThreadKey };
                delete nextDraftsByThreadKey[previousThreadKeyForLogicalProject];
                delete nextDraftsByThreadKey[previousBackupKey];
                revokeOrphanedDraftPreviewUrls(
                  [removedDraft, removedBackup],
                  nextDraftsByThreadKey,
                );
              }
            }
            return {
              draftsByThreadKey: nextDraftsByThreadKey,
              draftThreadsByThreadKey: nextDraftThreadsByThreadKey,
              logicalProjectDraftThreadKeyByLogicalProjectKey:
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
            };
          });
        },
        setProjectDraftThreadId: (projectRef, draftId, options) => {
          get().setLogicalProjectDraftThreadId(
            projectDraftKey(projectRef),
            projectRef,
            draftId,
            options,
          );
        },
        setDraftThreadContext: (threadRef, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing) {
              return state;
            }
            const nextProjectRef = (existing.projectId === null
              ? undefined
              : options.projectRef) ?? {
              environmentId: existing.environmentId,
              projectId: existing.projectId,
            };
            if (
              nextProjectRef.projectId?.length === 0 ||
              nextProjectRef.environmentId.length === 0
            ) {
              return state;
            }
            const projectChanged =
              nextProjectRef.environmentId !== existing.environmentId ||
              nextProjectRef.projectId !== existing.projectId;
            const nextWorktreePath =
              nextProjectRef.projectId === null
                ? null
                : options.worktreePath === undefined
                  ? projectChanged
                    ? null
                    : existing.worktreePath
                  : (options.worktreePath ?? null);
            const nextBranch =
              nextProjectRef.projectId === null
                ? null
                : options.branch === undefined
                  ? projectChanged
                    ? null
                    : existing.branch
                  : (options.branch ?? null);
            const nextDraftThread: DraftThreadState = {
              threadId: existing.threadId,
              environmentId: nextProjectRef.environmentId,
              projectId: nextProjectRef.projectId,
              logicalProjectKey: existing.logicalProjectKey,
              createdAt:
                options.createdAt === undefined
                  ? existing.createdAt
                  : options.createdAt || existing.createdAt,
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: DEFAULT_INTERACTION_MODE,
              branch: nextBranch,
              worktreePath: nextWorktreePath,
              promotedTo: existing.promotedTo ?? null,
            };
            const isUnchanged =
              nextDraftThread.environmentId === existing.environmentId &&
              nextDraftThread.projectId === existing.projectId &&
              nextDraftThread.logicalProjectKey === existing.logicalProjectKey &&
              nextDraftThread.createdAt === existing.createdAt &&
              nextDraftThread.runtimeMode === existing.runtimeMode &&
              nextDraftThread.interactionMode === existing.interactionMode &&
              nextDraftThread.branch === existing.branch &&
              nextDraftThread.worktreePath === existing.worktreePath &&
              scopedThreadRefsEqual(nextDraftThread.promotedTo, existing.promotedTo);
            if (isUnchanged) {
              return state;
            }
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [threadKey]: nextDraftThread,
              },
            };
          });
        },
        clearProjectDraftThreadId: (projectRef) => {
          set((state) => {
            const matchingThreadEntry = Object.entries(state.draftThreadsByThreadKey).find(
              ([, draftThread]) =>
                draftThread.projectId === projectRef.projectId &&
                draftThread.environmentId === projectRef.environmentId,
            );
            if (!matchingThreadEntry) {
              return state;
            }
            return removeDraftThreadReferences(state, matchingThreadEntry[0]);
          });
        },
        clearProjectDraftThreadById: (projectRef, threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const draftThread = state.draftThreadsByThreadKey[threadKey];
            if (
              !draftThread ||
              draftThread.projectId !== projectRef.projectId ||
              draftThread.environmentId !== projectRef.environmentId
            ) {
              return state;
            }
            return removeDraftThreadReferences(state, threadKey);
          });
        },
        markDraftThreadPromoting: (threadRef, promotedTo) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing) {
              return state;
            }
            const nextPromotedTo =
              promotedTo ?? scopeThreadRef(existing.environmentId, existing.threadId);
            // Promotion confirms the preallocated server identity; a sibling
            // environment or unrelated thread cannot consume this draft.
            if (
              nextPromotedTo.environmentId !== existing.environmentId ||
              nextPromotedTo.threadId !== existing.threadId
            )
              return state;
            if (scopedThreadRefsEqual(existing.promotedTo, nextPromotedTo)) {
              return state;
            }
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [threadKey]: {
                  ...existing,
                  promotedTo: nextPromotedTo,
                },
              },
            };
          });
        },
        finalizePromotedDraftThread: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing?.promotedTo) {
              return state;
            }
            const draft = state.draftsByThreadKey[threadKey];
            const next = removeDraftThreadReferences(state, threadKey);
            const targetKey = scopedThreadKey(existing.promotedTo);
            // The first send retires the draft identity. Carry its web setting
            // into the exact server chat without replacing a newer composer.
            if (
              draft?.activeProvider &&
              (draft.axiomWebEnabled !== undefined || draft.nativeInstanceId !== undefined) &&
              !next.draftsByThreadKey[targetKey]
            ) {
              next.draftsByThreadKey[targetKey] = {
                ...createEmptyThreadDraft(),
                activeProvider: draft.activeProvider,
                nativeInstanceId: draft.nativeInstanceId,
                nativeContentScope: draft.nativeContentScope,
                axiomWebEnabled: draft.axiomWebEnabled,
              };
            }
            return next;
          });
        },
        clearDraftThread: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const hasDraftThread = state.draftThreadsByThreadKey[threadKey] !== undefined;
            const hasLogicalProjectMapping = Object.values(
              state.logicalProjectDraftThreadKeyByLogicalProjectKey,
            ).includes(threadKey);
            const hasComposerDraft = state.draftsByThreadKey[threadKey] !== undefined;
            const hasQueueEditBackup =
              state.draftsByThreadKey[queueEditBackupKey(threadKey)] !== undefined;
            if (
              !hasDraftThread &&
              !hasLogicalProjectMapping &&
              !hasComposerDraft &&
              !hasQueueEditBackup
            ) {
              return state;
            }
            return removeDraftThreadReferences(state, threadKey);
          });
        },
        setStickyModelSelection: (modelSelection, environmentId) => {
          const normalized = normalizeModelSelection(modelSelection);
          set((state) => {
            if (!normalized) {
              return state;
            }
            if (environmentId) {
              const existingEnv = state.stickyByEnvironmentId[environmentId];
              const nextEnvMap: Partial<Record<ProviderInstanceId, ModelSelection>> = {
                ...existingEnv?.modelSelectionByProvider,
                [normalized.instanceId]: normalized,
              };
              if (
                existingEnv &&
                Equal.equals(existingEnv.modelSelectionByProvider, nextEnvMap) &&
                existingEnv.activeProvider === normalized.instanceId
              ) {
                return state;
              }
              return {
                stickyModelSelectionByProvider: nextEnvMap,
                stickyActiveProvider: normalized.instanceId,
                stickyByEnvironmentId: {
                  ...state.stickyByEnvironmentId,
                  [environmentId]: {
                    modelSelectionByProvider: nextEnvMap,
                    activeProvider: normalized.instanceId,
                  },
                },
              };
            }
            const nextMap: Partial<Record<ProviderInstanceId, ModelSelection>> = {
              ...state.stickyModelSelectionByProvider,
              [normalized.instanceId]: normalized,
            };
            if (
              Equal.equals(state.stickyModelSelectionByProvider, nextMap) &&
              state.stickyActiveProvider === normalized.instanceId &&
              Object.keys(state.stickyByEnvironmentId).length === 0
            ) {
              return state;
            }
            return {
              stickyModelSelectionByProvider: nextMap,
              stickyActiveProvider: normalized.instanceId,
              stickyByEnvironmentId: {},
            };
          });
        },
        reconcileServerModelSelection: (threadRef, expectedModelSelection) => {
          const threadKey = scopedThreadKey(threadRef);
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const hasModelOverrides =
              Object.keys(current.modelSelectionByProvider).length > 0 ||
              current.activeProvider !== null;
            if (!hasModelOverrides) {
              return state;
            }
            const normalizedExpected = expectedModelSelection
              ? (normalizeModelSelection(expectedModelSelection) ?? expectedModelSelection)
              : null;
            if (normalizedExpected) {
              const currentSelection =
                current.activeProvider !== null
                  ? current.modelSelectionByProvider[current.activeProvider]
                  : undefined;
              // If the user already switched to a different model while the
              // previous send was in flight, preserve their newer local pick.
              if (
                current.activeProvider !== null &&
                current.activeProvider !== normalizedExpected.instanceId
              ) {
                return state;
              }
              if (currentSelection && !Equal.equals(currentSelection, normalizedExpected)) {
                return state;
              }
            }
            // Preserve Axiom web consent when clearing stale model overrides
            // after a same-account send; a server account change still drops it.
            const keepAxiomWeb =
              current.axiomWebEnabled !== undefined &&
              (!normalizedExpected || current.activeProvider === normalizedExpected.instanceId);
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              modelSelectionByProvider: {},
              activeProvider: keepAxiomWeb ? current.activeProvider : null,
              ...(keepAxiomWeb ? {} : { axiomWebEnabled: undefined }),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        applyStickyState: (threadRef, newChatDefaults) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const targetEnvId = resolveComposerTargetEnvironmentId(state, threadRef, threadKey);
            const hasEnvScopedSticky = Object.keys(state.stickyByEnvironmentId).length > 0;
            const envSticky = targetEnvId ? state.stickyByEnvironmentId[targetEnvId] : undefined;
            const stickyMap = envSticky
              ? envSticky.modelSelectionByProvider
              : hasEnvScopedSticky
                ? {}
                : state.stickyModelSelectionByProvider;
            const stickyActiveProvider = envSticky
              ? envSticky.activeProvider
              : hasEnvScopedSticky
                ? null
                : state.stickyActiveProvider;
            const defaultsMap = newChatDefaults?.modelSelectionByProvider ?? {};
            const defaultsActiveProvider = newChatDefaults?.activeProvider ?? null;
            if (
              Object.keys(stickyMap).length === 0 &&
              stickyActiveProvider === null &&
              Object.keys(defaultsMap).length === 0 &&
              defaultsActiveProvider === null
            ) {
              return state;
            }
            const existing = state.draftsByThreadKey[threadKey];
            const base = existing ?? createEmptyThreadDraft();
            const nextMap = { ...base.modelSelectionByProvider };
            for (const [provider, selection] of Object.entries(stickyMap)) {
              if (selection) {
                // Iteration key comes from the instance-keyed sticky map,
                // so coerce the string back to `ProviderInstanceId` for
                // the typed lookup.
                const instanceKey = provider as ProviderInstanceId;
                const current = nextMap[instanceKey];
                nextMap[instanceKey] = {
                  ...selection,
                  model: current?.model ?? selection.model,
                };
              }
            }
            // Explicit per-instance defaults from settings replace whatever
            // the sticky snapshot remembered for those instances.
            for (const [provider, selection] of Object.entries(defaultsMap)) {
              if (selection) {
                nextMap[provider as ProviderInstanceId] = selection;
              }
            }
            const nextActiveProvider = defaultsActiveProvider ?? stickyActiveProvider;
            // Account concurrency is live inherited policy, never draft intent.
            // Preserve old explicit numbers and empty resets without copying an
            // account default into an accidental permanent per-chat override.
            if (
              Equal.equals(base.modelSelectionByProvider, nextMap) &&
              base.activeProvider === nextActiveProvider
            ) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              modelSelectionByProvider: nextMap,
              activeProvider: nextActiveProvider,
              ...(base.nativeInstanceId &&
              base.nativeInstanceId !== nextActiveProvider &&
              !base.prompt &&
              !base.images.length &&
              !base.files.length &&
              !base.queueEditingItemId
                ? { nativeInstanceId: undefined, nativeContentScope: undefined }
                : {}),
              ...(nextActiveProvider !== base.activeProvider
                ? {
                    axiomWebEnabled: undefined,
                    axiomMcpRevision: undefined,
                    axiomMcpOwner: undefined,
                    axiomCommand: undefined,
                  }
                : {}),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setAxiomMcpRevision: (threadRef, revision, instanceId, owner) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey || !Number.isSafeInteger(revision) || revision < 0) return;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            if (current.activeProvider !== null && current.activeProvider !== instanceId)
              return state;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...current,
                  nativeInstanceId: instanceId,
                  axiomMcpRevision: revision,
                  axiomMcpOwner: owner,
                  activeProvider: instanceId,
                },
              },
            };
          });
        },
        setAxiomCommand: (threadRef, command, instanceId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey || !isAxiomCommand(command)) return;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            if (
              (current.activeProvider !== null && current.activeProvider !== instanceId) ||
              !matchesAxiomCommand(current.prompt, command)
            )
              return state;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...current,
                  nativeInstanceId: instanceId,
                  activeProvider: instanceId,
                  axiomCommand: { name: command.name },
                },
              },
            };
          });
        },
        setAxiomWebEnabled: (threadRef, enabled, instanceId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            if ((current.axiomWebEnabled === true) === enabled) return state;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...current,
                  axiomWebEnabled: enabled,
                  ...(instanceId
                    ? { activeProvider: instanceId, nativeInstanceId: instanceId }
                    : {}),
                },
              },
            };
          });
        },
        setPrompt: (threadRef, prompt) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              prompt,
              axiomCommand:
                existing.axiomCommand && matchesAxiomCommand(prompt, existing.axiomCommand)
                  ? existing.axiomCommand
                  : undefined,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setModelSelection: (threadRef, modelSelection) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const normalized = normalizeModelSelection(modelSelection);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && normalized === null) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            const nextMap = { ...base.modelSelectionByProvider };
            if (normalized) {
              const current = nextMap[normalized.instanceId];
              if (normalized.options !== undefined) {
                // Explicit options provided → use them
                nextMap[normalized.instanceId] = normalized as ModelSelection;
              } else {
                // A model-only switch inherits ordinary traits, never the
                // previous model's explicit Persistent request.
                nextMap[normalized.instanceId] = createModelSelection(
                  normalized.instanceId,
                  normalized.model,
                  current?.options && current.model !== normalized.model
                    ? withoutInheritedPersistentEffort(current.options)
                    : current?.options,
                );
              }
            }
            const nextActiveProvider = normalized?.instanceId ?? base.activeProvider;
            if (
              Equal.equals(base.modelSelectionByProvider, nextMap) &&
              base.activeProvider === nextActiveProvider
            ) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              modelSelectionByProvider: nextMap,
              activeProvider: nextActiveProvider,
              ...(nextActiveProvider !== base.activeProvider
                ? {
                    axiomWebEnabled: undefined,
                    axiomMcpRevision: undefined,
                    axiomMcpOwner: undefined,
                    axiomCommand: undefined,
                  }
                : {}),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setModelOptions: (threadRef, modelOptions) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && (!modelOptions || Object.keys(modelOptions).length === 0)) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            const nextMap = { ...base.modelSelectionByProvider };
            for (const provider of ["codex", "claudeAgent"] as const) {
              if (!modelOptions || !(provider in modelOptions)) continue;
              const opts = modelOptions[provider];
              const driverKind = ProviderDriverKind.make(provider);
              const instanceKey = defaultInstanceIdForDriver(driverKind);
              const current = nextMap[instanceKey];
              if (opts && opts.length > 0) {
                nextMap[instanceKey] = createModelSelection(
                  instanceKey,
                  current?.model ?? DEFAULT_MODEL_BY_PROVIDER[driverKind] ?? DEFAULT_MODEL,
                  opts,
                );
              } else if (current?.options) {
                const { options: _, ...rest } = current;
                nextMap[instanceKey] = rest as ModelSelection;
              }
            }
            if (Equal.equals(base.modelSelectionByProvider, nextMap)) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              modelSelectionByProvider: nextMap,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setProviderModelOptions: (threadRef, provider, nextProviderOptions, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const normalizedProvider = normalizeProviderDriverKind(provider);
          if (normalizedProvider === null) {
            return;
          }
          // The selected configured instance is the state boundary. Falling
          // back to the default instance keeps legacy callers compatible, but
          // composer trait controls always provide the exact instance id.
          const instanceKey = options?.instanceId ?? defaultInstanceIdForDriver(normalizedProvider);
          const fallbackModel =
            normalizeModelSlug(options?.model, normalizedProvider) ??
            DEFAULT_MODEL_BY_PROVIDER[normalizedProvider] ??
            DEFAULT_MODEL;
          const providerOpts =
            nextProviderOptions && nextProviderOptions.length > 0 ? nextProviderOptions : undefined;

          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            const base = existing ?? createEmptyThreadDraft();

            // Update the map entry for this provider
            const nextMap = { ...base.modelSelectionByProvider };
            const currentForProvider = nextMap[instanceKey];
            if (providerOpts) {
              nextMap[instanceKey] = createModelSelection(
                instanceKey,
                currentForProvider?.model ?? fallbackModel,
                providerOpts,
              );
            } else if (currentForProvider && (currentForProvider.options?.length ?? 0) > 0) {
              const { options: _, ...rest } = currentForProvider;
              nextMap[instanceKey] = rest as ModelSelection;
            }

            // Handle sticky persistence (scoped by environment when known so a
            // remote server's provider options never leak onto another server).
            const targetEnvId = resolveComposerTargetEnvironmentId(state, threadRef, threadKey);
            let nextStickyMap = state.stickyModelSelectionByProvider;
            let nextStickyActiveProvider = state.stickyActiveProvider;
            let nextStickyByEnv = state.stickyByEnvironmentId;
            if (options?.persistSticky === true) {
              const sourceStickyMap =
                targetEnvId && state.stickyByEnvironmentId[targetEnvId]
                  ? state.stickyByEnvironmentId[targetEnvId]!.modelSelectionByProvider
                  : targetEnvId && Object.keys(state.stickyByEnvironmentId).length > 0
                    ? {}
                    : state.stickyModelSelectionByProvider;
              const updatedStickyMap = { ...sourceStickyMap };
              const stickyBase =
                updatedStickyMap[instanceKey] ??
                base.modelSelectionByProvider[instanceKey] ??
                createModelSelection(instanceKey, fallbackModel);
              if (providerOpts) {
                updatedStickyMap[instanceKey] = createModelSelection(
                  instanceKey,
                  stickyBase.model,
                  providerOpts,
                );
              } else if ((stickyBase.options?.length ?? 0) > 0) {
                const { options: _, ...rest } = stickyBase;
                updatedStickyMap[instanceKey] = rest as ModelSelection;
              }
              const updatedActiveProvider = base.activeProvider ?? instanceKey;
              nextStickyMap = updatedStickyMap;
              nextStickyActiveProvider = updatedActiveProvider;
              if (targetEnvId) {
                nextStickyByEnv = {
                  ...state.stickyByEnvironmentId,
                  [targetEnvId]: {
                    modelSelectionByProvider: updatedStickyMap,
                    activeProvider: updatedActiveProvider,
                  },
                };
              }
            }

            if (
              Equal.equals(base.modelSelectionByProvider, nextMap) &&
              Equal.equals(state.stickyModelSelectionByProvider, nextStickyMap) &&
              state.stickyActiveProvider === nextStickyActiveProvider &&
              Equal.equals(state.stickyByEnvironmentId, nextStickyByEnv)
            ) {
              return state;
            }

            const nextDraft: ComposerThreadDraftState = {
              ...base,
              modelSelectionByProvider: nextMap,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }

            return {
              draftsByThreadKey: nextDraftsByThreadKey,
              ...(options?.persistSticky === true
                ? {
                    stickyModelSelectionByProvider: nextStickyMap,
                    stickyActiveProvider: nextStickyActiveProvider,
                    stickyByEnvironmentId: nextStickyByEnv,
                  }
                : {}),
            };
          });
        },
        setSubagentLimits: (threadRef, limits) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey || (limits !== undefined && !isSubagentLimits(limits))) return;
          set((state) => {
            const base = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            if (subagentLimitsEqual(base.subagentLimits, limits)) return state;
            const { subagentLimits: _previous, ...rest } = base;
            const next = {
              ...rest,
              ...(limits !== undefined ? { subagentLimits: { ...limits } } : {}),
            };
            const draftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(next)) delete draftsByThreadKey[threadKey];
            else draftsByThreadKey[threadKey] = next;
            return { draftsByThreadKey };
          });
        },
        setCodexContextWindowOverride: (threadRef, value) =>
          get().setCodexContextPolicy(threadRef, { codexContextWindowOverride: value }),
        setCodexContextPolicy: (threadRef, patch) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          set((state) => {
            const base = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const {
              codexContextWindowOverride: previous,
              codexPostTurnPercent: previousPercent,
              ...rest
            } = base;
            const value = Object.hasOwn(patch, "codexContextWindowOverride")
              ? patch.codexContextWindowOverride
              : previous;
            const percent = Object.hasOwn(patch, "codexPostTurnPercent")
              ? patch.codexPostTurnPercent
              : previousPercent;
            // Reject the whole edit on either invalid input. A first send must
            // never snapshot a half-written pair, even for a policy-only draft.
            if (
              (value === previous && percent === previousPercent) ||
              (value != null && !validCodexContextWindowOverride(value)) ||
              (percent != null && !validCodexPostTurnPercent(percent))
            )
              return state;
            const next = {
              ...rest,
              ...(value !== undefined ? { codexContextWindowOverride: value } : {}),
              ...(percent !== undefined ? { codexPostTurnPercent: percent } : {}),
            };
            const draftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(next)) delete draftsByThreadKey[threadKey];
            else draftsByThreadKey[threadKey] = next;
            return { draftsByThreadKey };
          });
        },
        addImage: (threadRef, image) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          get().addImages(typeof threadRef === "string" ? DraftId.make(threadKey) : threadRef, [
            image,
          ]);
        },
        addImages: (threadRef, images) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0 || images.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const existingIds = new Set(existing.images.map((image) => image.id));
            const existingDedupKeys = new Set(
              existing.images.map((image) => composerImageDedupKey(image)),
            );
            const acceptedPreviewUrls = new Set(existing.images.map((image) => image.previewUrl));
            const dedupedIncoming: ComposerImageAttachment[] = [];
            const rejectedPreviewUrls: string[] = [];
            for (const image of images) {
              const dedupKey = composerImageDedupKey(image);
              if (existingIds.has(image.id) || existingDedupKeys.has(dedupKey)) {
                // Avoid revoking a blob URL that's still referenced by an accepted image.
                if (!acceptedPreviewUrls.has(image.previewUrl)) {
                  rejectedPreviewUrls.push(image.previewUrl);
                }
                continue;
              }
              dedupedIncoming.push(image);
              existingIds.add(image.id);
              existingDedupKeys.add(dedupKey);
              acceptedPreviewUrls.add(image.previewUrl);
            }
            if (dedupedIncoming.length === 0) {
              revokeOrphanedPreviewUrls(rejectedPreviewUrls, state.draftsByThreadKey);
              return state;
            }
            const nextDraftsByThreadKey = {
              ...state.draftsByThreadKey,
              [threadKey]: {
                ...existing,
                images: [...existing.images, ...dedupedIncoming],
              },
            };
            revokeOrphanedPreviewUrls(rejectedPreviewUrls, nextDraftsByThreadKey);
            return {
              draftsByThreadKey: nextDraftsByThreadKey,
            };
          });
        },
        beginQueueEdit: (threadRef, itemId, content) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return false;
          let admitted = false;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            if (existing.queueEditingItemId) return state;
            admitted = true;
            const backupKey = queueEditBackupKey(threadKey);
            const replacedBackup = state.draftsByThreadKey[backupKey];
            // Store the previous draft in the same durable transaction as the
            // editing marker. Reload can therefore still offer Save / Cancel.
            const nextDraftsByThreadKey = {
              ...state.draftsByThreadKey,
              [backupKey]: existing,
              [threadKey]: {
                ...existing,
                prompt: content.prompt,
                axiomWebEnabled: content.axiomWebEnabled,
                axiomMcpRevision: content.axiomMcpRevision,
                axiomMcpOwner: undefined,
                axiomCommand:
                  content.axiomCommand && matchesAxiomCommand(content.prompt, content.axiomCommand)
                    ? content.axiomCommand
                    : undefined,
                images: content.images,
                files: content.files,
                persistedAttachments: [],
                nonPersistedImageIds: [],
                queueEditingItemId: itemId,
                queueEditingOwner: {},
                ...(content.queueEditingRevision !== undefined
                  ? { queueEditingRevision: content.queueEditingRevision }
                  : {}),
                modelSelectionByProvider: {
                  ...existing.modelSelectionByProvider,
                  [content.modelSelection.instanceId]: content.modelSelection,
                },
                activeProvider: content.modelSelection.instanceId,
              },
            };
            revokeOrphanedDraftPreviewUrls([replacedBackup], nextDraftsByThreadKey);
            return {
              draftsByThreadKey: nextDraftsByThreadKey,
            };
          });
          return admitted;
        },
        // Only an acknowledged update can advance the draft's base. Reading
        // the latest projection here could silently adopt a remote edit.
        advanceQueueEditingRevision: (threadRef, itemId, expectedRevision, nextRevision) => {
          const key = resolveComposerDraftKey(get(), threadRef);
          if (!key || nextRevision !== expectedRevision + 1 || !Number.isSafeInteger(nextRevision))
            return;
          set((state) => {
            const draft = state.draftsByThreadKey[key];
            if (
              draft?.queueEditingItemId !== itemId ||
              draft.queueEditingRevision !== expectedRevision
            )
              return state;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [key]: { ...draft, queueEditingRevision: nextRevision },
              },
            };
          });
        },
        finishQueueEdit: (threadRef, retainImages = false) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          set((state) => {
            const editing = state.draftsByThreadKey[threadKey];
            if (!editing?.queueEditingItemId) return state;
            const backupKey = queueEditBackupKey(threadKey);
            const next = {
              ...state.draftsByThreadKey,
              [threadKey]: state.draftsByThreadKey[backupKey] ?? {
                ...createEmptyThreadDraft(),
                activeProvider: editing.nativeInstanceId ?? null,
                nativeInstanceId: editing.nativeInstanceId,
                nativeContentScope: editing.nativeContentScope,
              },
            };
            delete next[backupKey];
            if (!retainImages) {
              revokeOrphanedDraftPreviewUrls([editing], next);
            }
            return { draftsByThreadKey: next };
          });
        },
        updateFile: (threadRef, fileId, patch) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          set((state) => {
            // An upload can settle while its owning draft is temporarily
            // parked behind queue editing. Only those two exact scoped keys
            // are eligible; removal must never resurrect a file elsewhere.
            const key = [threadKey, queueEditBackupKey(threadKey)].find((candidate) =>
              state.draftsByThreadKey[candidate]?.files.some((file) => file.id === fileId),
            );
            if (!key) return state;
            const draft = state.draftsByThreadKey[key]!;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [key]: {
                  ...draft,
                  files: draft.files.map((file) =>
                    file.id === fileId ? Object.assign({}, file, patch) : file,
                  ),
                },
              },
            };
          });
        },
        setFiles: (threadRef, files) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          set((state) => ({
            draftsByThreadKey: {
              ...state.draftsByThreadKey,
              [threadKey]: {
                ...(state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft()),
                files: [...files],
              },
            },
          }));
        },
        removeImage: (threadRef, imageId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const removedPreviewUrls = current.images
              .filter((image) => image.id === imageId)
              .map((image) => image.previewUrl);
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              images: current.images.filter((image) => image.id !== imageId),
              nonPersistedImageIds: current.nonPersistedImageIds.filter((id) => id !== imageId),
              persistedAttachments: current.persistedAttachments.filter(
                (attachment) => attachment.id !== imageId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            revokeOrphanedPreviewUrls(removedPreviewUrls, nextDraftsByThreadKey);
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        clearPersistedAttachments: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              persistedAttachments: [],
              nonPersistedImageIds: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        syncPersistedAttachments: (threadRef, attachments) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) {
            return;
          }
          const attachmentIdSet = new Set(attachments.map((attachment) => attachment.id));
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              // Stage attempted attachments so persist middleware can try writing them.
              persistedAttachments: attachments,
              nonPersistedImageIds: current.nonPersistedImageIds.filter(
                (id) => !attachmentIdSet.has(id),
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          Promise.resolve().then(() => {
            verifyPersistedAttachments(threadKey, attachments, set);
          });
        },
        restoreComposerContentIfEmpty: (threadRef, content) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return false;
          }

          let restored = false;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            // This check and replacement run in one Zustand state transition.
            // A send failure may arrive after navigation or dictation/input on
            // the same thread; never overwrite content authored after dispatch.
            if (
              existing.prompt.length > 0 ||
              existing.images.length > 0 ||
              existing.files.length > 0 ||
              existing.nonPersistedImageIds.length > 0 ||
              existing.persistedAttachments.length > 0
            ) {
              return state;
            }

            restored = true;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  prompt: content.prompt,
                  images: [...content.images],
                  files: [...(content.files ?? [])],
                  axiomMcpRevision:
                    content.axiomWebInstanceId === existing.activeProvider
                      ? content.axiomMcpRevision
                      : undefined,
                  axiomMcpOwner: undefined,
                  axiomCommand:
                    content.axiomWebInstanceId === existing.activeProvider &&
                    content.axiomCommand &&
                    matchesAxiomCommand(content.prompt, content.axiomCommand)
                      ? content.axiomCommand
                      : undefined,
                  axiomWebEnabled: Object.hasOwn(existing, "axiomWebEnabled")
                    ? existing.axiomWebEnabled
                    : content.axiomWebInstanceId === existing.activeProvider
                      ? content.axiomWebEnabled
                      : undefined,
                },
              },
            };
          });
          return restored;
        },
        clearComposerContent: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              prompt: "",
              axiomCommand: undefined,
              images: [],
              files: [],
              nonPersistedImageIds: [],
              persistedAttachments: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
      };
    },
    {
      name: COMPOSER_DRAFT_STORAGE_KEY,
      version: COMPOSER_DRAFT_STORAGE_VERSION,
      storage: createJSONStorage(() => composerDebouncedStorage),
      migrate: migratePersistedComposerDraftStoreState,
      partialize: partializeComposerDraftStoreState,
      merge: (persistedState, currentState) => {
        const normalizedPersisted =
          normalizeCurrentPersistedComposerDraftStoreState(persistedState);
        const draftsByThreadKey = Object.fromEntries(
          Object.entries(normalizedPersisted.draftsByThreadKey).map(([threadKey, draft]) => [
            threadKey,
            toHydratedThreadDraft(draft),
          ]),
        );
        const draftThreadsByThreadKey = Object.fromEntries(
          Object.entries(normalizedPersisted.draftThreadsByThreadKey).map(
            ([threadKey, draftThread]) => [threadKey, toHydratedDraftThreadState(draftThread)],
          ),
        ) as Record<string, DraftThreadState>;
        return {
          ...currentState,
          draftsByThreadKey,
          draftThreadsByThreadKey,
          logicalProjectDraftThreadKeyByLogicalProjectKey:
            normalizedPersisted.logicalProjectDraftThreadKeyByLogicalProjectKey,
          stickyModelSelectionByProvider: normalizedPersisted.stickyModelSelectionByProvider ?? {},
          stickyActiveProvider: normalizedPersisted.stickyActiveProvider ?? null,
          stickyByEnvironmentId: normalizePersistedStickyByEnvironmentId(
            normalizedPersisted.stickyByEnvironmentId,
          ),
        };
      },
    },
  ),
);

export const useComposerDraftStore = composerDraftStore;

function isThreadKeyForPrimaryEnvironment(
  threadKey: string,
  primaryEnvironmentId: EnvironmentId,
): boolean {
  const ownerKey = resolveDraftOwnerKey(threadKey);
  if (ownerKey === null) {
    return false;
  }
  const threadRef = parseScopedThreadKey(ownerKey);
  return threadRef === null || threadRef.environmentId === primaryEnvironmentId;
}

export function removeComposerDraftsForNonPrimaryEnvironment(
  primaryEnvironmentId: EnvironmentId,
): void {
  useComposerDraftStore.setState((state) => {
    const retainedDraftThreadKeys = new Set(
      Object.entries(state.draftThreadsByThreadKey)
        .filter(([, draftThread]) => draftThread.environmentId === primaryEnvironmentId)
        .map(([threadKey]) => threadKey),
    );
    const draftThreadsByThreadKey = Object.fromEntries(
      Object.entries(state.draftThreadsByThreadKey).filter(([threadKey]) =>
        retainedDraftThreadKeys.has(threadKey),
      ),
    ) as Record<string, DraftThreadState>;
    const draftsByThreadKey: Record<string, ComposerThreadDraftState> = {};
    const removedDrafts: ComposerThreadDraftState[] = [];
    for (const [threadKey, draft] of Object.entries(state.draftsByThreadKey)) {
      const ownerKey = resolveDraftOwnerKey(threadKey);
      const retained =
        ownerKey !== null &&
        (retainedDraftThreadKeys.has(ownerKey) ||
          (state.draftThreadsByThreadKey[ownerKey] === undefined &&
            isThreadKeyForPrimaryEnvironment(ownerKey, primaryEnvironmentId)));
      if (retained) {
        draftsByThreadKey[threadKey] = draft;
      } else {
        removedDrafts.push(draft);
      }
    }
    const logicalProjectDraftThreadKeyByLogicalProjectKey = Object.fromEntries(
      Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
        ([, threadKey]) => retainedDraftThreadKeys.has(threadKey),
      ),
    );

    if (
      Object.keys(draftThreadsByThreadKey).length ===
        Object.keys(state.draftThreadsByThreadKey).length &&
      removedDrafts.length === 0 &&
      Object.keys(logicalProjectDraftThreadKeyByLogicalProjectKey).length ===
        Object.keys(state.logicalProjectDraftThreadKeyByLogicalProjectKey).length
    ) {
      return state;
    }

    revokeOrphanedDraftPreviewUrls(removedDrafts, draftsByThreadKey);

    return {
      ...state,
      draftsByThreadKey,
      draftThreadsByThreadKey,
      logicalProjectDraftThreadKeyByLogicalProjectKey,
    };
  });
}

export function useComposerThreadDraft(threadRef: ComposerThreadTarget): ComposerThreadDraftState {
  return useComposerDraftStore((state) => {
    return getComposerDraftState(state, threadRef) ?? EMPTY_THREAD_DRAFT;
  });
}

export function useComposerDraftModelState(
  threadRef: ComposerThreadTarget,
): ComposerDraftModelState {
  return useComposerDraftStore(
    useShallow((state) => {
      const draft = getComposerDraftState(state, threadRef);
      return draft
        ? {
            activeProvider: draft.activeProvider,
            modelSelectionByProvider: draft.modelSelectionByProvider,
          }
        : EMPTY_COMPOSER_DRAFT_MODEL_STATE;
    }),
  );
}

export function useEffectiveComposerModelState(input: {
  threadRef?: ComposerThreadTarget;
  draftId?: DraftId;
  providers: ReadonlyArray<ServerProvider>;
  selectedProvider: ProviderDriverKind;
  /**
   * When supplied, the draft's saved selection for this instance takes
   * precedence over the driver-kind bucket — so a custom `codex_personal`
   * instance reads its own model, not the default Codex's.
   */
  selectedInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  projectModelSelection: ModelSelection | null | undefined;
  settings: UnifiedSettings;
}): EffectiveComposerModelState {
  const draft = useComposerDraftModelState(input.threadRef ?? input.draftId ?? DraftId.make(""));

  return useMemo(
    () =>
      deriveEffectiveComposerModelState({
        draft,
        providers: input.providers,
        selectedProvider: input.selectedProvider,
        selectedInstanceId: input.selectedInstanceId,
        threadModelSelection: input.threadModelSelection,
        projectModelSelection: input.projectModelSelection,
        settings: input.settings,
      }),
    [
      draft,
      input.providers,
      input.settings,
      input.projectModelSelection,
      input.selectedInstanceId,
      input.selectedProvider,
      input.threadModelSelection,
    ],
  );
}

/**
 * Mark a draft thread as promoting once the server has materialized the same thread id.
 *
 * Use the single-thread helper for live `thread.created` events and the
 * iterable helper for bootstrap/recovery paths that discover multiple server
 * threads at once.
 */
export function markPromotedDraftThread(threadId: ThreadId): void {
  const store = useComposerDraftStore.getState();
  const draftThreadTargets: ComposerThreadTarget[] = [];
  for (const [draftId, draftThread] of Object.entries(store.draftThreadsByThreadKey)) {
    if (draftThread.threadId === threadId) {
      draftThreadTargets.push(DraftId.make(draftId));
    }
  }
  if (draftThreadTargets.length === 0) {
    return;
  }
  for (const draftThreadTarget of draftThreadTargets) {
    store.markDraftThreadPromoting(draftThreadTarget);
  }
}

export function markPromotedDraftThreadByRef(threadRef: ScopedThreadRef): void {
  const draftStore = useComposerDraftStore.getState();
  for (const [draftId, draftThread] of Object.entries(draftStore.draftThreadsByThreadKey)) {
    if (
      draftThread.environmentId === threadRef.environmentId &&
      draftThread.threadId === threadRef.threadId
    ) {
      draftStore.markDraftThreadPromoting(DraftId.make(draftId), threadRef);
    }
  }
}

export function markPromotedDraftThreads(serverThreadIds: Iterable<ThreadId>): void {
  for (const threadId of serverThreadIds) {
    markPromotedDraftThread(threadId);
  }
}

export function markPromotedDraftThreadsByRef(serverThreadRefs: Iterable<ScopedThreadRef>): void {
  for (const threadRef of serverThreadRefs) {
    markPromotedDraftThreadByRef(threadRef);
  }
}

export function finalizePromotedDraftThreadByRef(threadRef: ScopedThreadRef): void {
  const draftStore = useComposerDraftStore.getState();
  for (const [draftId, draftThread] of Object.entries(draftStore.draftThreadsByThreadKey)) {
    if (
      draftThread.promotedTo &&
      draftThread.promotedTo.environmentId === threadRef.environmentId &&
      draftThread.promotedTo.threadId === threadRef.threadId
    ) {
      draftStore.finalizePromotedDraftThread(DraftId.make(draftId));
    }
  }
}
