import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@cafecode/client-runtime";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DraftId,
  removeComposerDraftsForNonPrimaryEnvironment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  useComposerDraftStore,
} from "./composerDraftStore";

const PRIMARY_ENVIRONMENT_ID = EnvironmentId.make("env-primary-queue-backup");
const REMOTE_ENVIRONMENT_ID = EnvironmentId.make("env-remote-queue-backup");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");

const EDIT_MODEL: ModelSelection = createModelSelection(CODEX_INSTANCE, "gpt-5.4");

function makeImage(input: {
  id: string;
  previewUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}): ComposerImageAttachment {
  const name = input.name ?? `${input.id}.png`;
  const mimeType = input.mimeType ?? "image/png";
  const sizeBytes = input.sizeBytes ?? 4;
  const file = new File([new Uint8Array(sizeBytes).fill(1)], name, {
    type: mimeType,
    lastModified: 1_700_000_000_000,
  });
  return {
    type: "image",
    id: input.id,
    name,
    mimeType,
    sizeBytes: file.size,
    previewUrl: input.previewUrl,
    file,
  };
}

function makeDraftState(
  overrides: {
    prompt?: string;
    images?: ComposerImageAttachment[];
    queueEditingItemId?: string;
    activeProvider?: ProviderInstanceId | null;
    modelSelectionByProvider?: Partial<Record<ProviderInstanceId, ModelSelection>>;
  } = {},
): ComposerThreadDraftState {
  return {
    prompt: overrides.prompt ?? "",
    images: overrides.images ?? [],
    files: [],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    modelSelectionByProvider: overrides.modelSelectionByProvider ?? {},
    activeProvider: overrides.activeProvider ?? null,
    ...(overrides.queueEditingItemId !== undefined
      ? { queueEditingItemId: overrides.queueEditingItemId }
      : {}),
  };
}

function resetComposerDraftStore(): void {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
    stickyByEnvironmentId: {},
  });
}

describe("composerDraftStore queue edit backup cleanup and orphaned blob URL lifetime", () => {
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    resetComposerDraftStore();
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("revokes orphaned blob URLs and removes paired queue-edit backups when remapping a logical project draft", () => {
    const store = useComposerDraftStore.getState();
    const projectRef = scopeProjectRef(PRIMARY_ENVIRONMENT_ID, ProjectId.make("project-remap"));
    const logicalKey = "repo:remap-backup-cleanup";
    const firstDraft = DraftId.make("draft-remap-1");
    const secondDraft = DraftId.make("draft-remap-2");
    const otherDraft = DraftId.make("draft-other-retained");
    const otherProjectRef = scopeProjectRef(
      PRIMARY_ENVIRONMENT_ID,
      ProjectId.make("project-retained"),
    );

    store.setLogicalProjectDraftThreadId(logicalKey, projectRef, firstDraft, {
      threadId: ThreadId.make("thread-remap-1"),
    });
    store.setLogicalProjectDraftThreadId("repo:other-retained", otherProjectRef, otherDraft, {
      threadId: ThreadId.make("thread-other-retained"),
    });
    store.addImage(otherDraft, makeImage({ id: "img-shared", previewUrl: "blob:shared-retained" }));

    store.setPrompt(firstDraft, "Parked draft");
    store.addImages(firstDraft, [
      makeImage({ id: "img-backup-blob", previewUrl: "blob:first-backup" }),
      makeImage({ id: "img-backup-http", previewUrl: "https://example.invalid/attachments/kept" }),
      makeImage({ id: "img-backup-shared", previewUrl: "blob:shared-retained" }),
    ]);
    expect(
      store.beginQueueEdit(firstDraft, "queued-1", {
        prompt: "Editing queued row",
        images: [
          makeImage({ id: "img-edit-blob", previewUrl: "blob:first-editing" }),
          makeImage({ id: "img-edit-data", previewUrl: "data:image/png;base64,AAAA" }),
        ],
        files: [],
        modelSelection: EDIT_MODEL,
      }),
    ).toBe(true);

    expect(useComposerDraftStore.getState().draftsByThreadKey).toHaveProperty(
      `queue-edit-backup:${firstDraft}`,
    );

    store.setLogicalProjectDraftThreadId(logicalKey, projectRef, secondDraft, {
      threadId: ThreadId.make("thread-remap-2"),
    });

    const state = useComposerDraftStore.getState();
    expect(state.draftThreadsByThreadKey).not.toHaveProperty(firstDraft);
    expect(state.draftsByThreadKey).not.toHaveProperty(firstDraft);
    expect(state.draftsByThreadKey).not.toHaveProperty(`queue-edit-backup:${firstDraft}`);
    expect(state.draftThreadsByThreadKey).toHaveProperty(secondDraft);

    expect(revokeSpy).toHaveBeenCalledTimes(2);
    expect(revokeSpy).toHaveBeenCalledWith("blob:first-editing");
    expect(revokeSpy).toHaveBeenCalledWith("blob:first-backup");
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:shared-retained");
    expect(revokeSpy).not.toHaveBeenCalledWith("https://example.invalid/attachments/kept");
    expect(revokeSpy).not.toHaveBeenCalledWith("data:image/png;base64,AAAA");
  });

  it("cleans up an orphaned backup on logical project remap even when the primary draft entry is absent", () => {
    const store = useComposerDraftStore.getState();
    const projectRef = scopeProjectRef(
      PRIMARY_ENVIRONMENT_ID,
      ProjectId.make("project-backup-only"),
    );
    const firstDraft = DraftId.make("draft-backup-only-1");
    const secondDraft = DraftId.make("draft-backup-only-2");

    store.setProjectDraftThreadId(projectRef, firstDraft, {
      threadId: ThreadId.make("thread-backup-only-1"),
    });
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [`queue-edit-backup:${firstDraft}`]: makeDraftState({
          prompt: "Orphaned parked draft",
          images: [makeImage({ id: "img-orphan-backup", previewUrl: "blob:orphan-backup" })],
        }),
      },
    }));

    store.setProjectDraftThreadId(projectRef, secondDraft, {
      threadId: ThreadId.make("thread-backup-only-2"),
    });

    expect(useComposerDraftStore.getState().draftsByThreadKey).not.toHaveProperty(
      `queue-edit-backup:${firstDraft}`,
    );
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:orphan-backup");
  });

  it("preserves another environment's draft, backup, and blob URLs when remapping a shared logical project key", () => {
    const store = useComposerDraftStore.getState();
    const localProjectRef = scopeProjectRef(
      PRIMARY_ENVIRONMENT_ID,
      ProjectId.make("project-shared"),
    );
    const remoteProjectRef = scopeProjectRef(
      REMOTE_ENVIRONMENT_ID,
      ProjectId.make("project-shared"),
    );
    const localDraft = DraftId.make("draft-local-shared");
    const remoteDraft = DraftId.make("draft-remote-shared");
    const logicalKey = "repo:cross-env-backup";

    store.setLogicalProjectDraftThreadId(logicalKey, localProjectRef, localDraft, {
      threadId: ThreadId.make("thread-local-shared"),
    });
    store.addImage(localDraft, makeImage({ id: "img-local", previewUrl: "blob:local-keep" }));
    store.beginQueueEdit(localDraft, "q-local", {
      prompt: "Local edit",
      images: [makeImage({ id: "img-local-edit", previewUrl: "blob:local-edit-keep" })],
      files: [],
      modelSelection: EDIT_MODEL,
    });

    store.setLogicalProjectDraftThreadId(logicalKey, remoteProjectRef, remoteDraft, {
      threadId: ThreadId.make("thread-remote-shared"),
    });

    const state = useComposerDraftStore.getState();
    expect(state.draftsByThreadKey).toHaveProperty(localDraft);
    expect(state.draftsByThreadKey).toHaveProperty(`queue-edit-backup:${localDraft}`);
    expect(revokeSpy).not.toHaveBeenCalled();
  });

  it("retains primary queue-edit backups while removing non-primary drafts/backups and revoking only orphaned blob URLs", () => {
    const primaryThreadRef = scopeThreadRef(
      PRIMARY_ENVIRONMENT_ID,
      ThreadId.make("primary-thread"),
    );
    const remoteThreadRef = scopeThreadRef(REMOTE_ENVIRONMENT_ID, ThreadId.make("remote-thread"));
    const primaryThreadKey = scopedThreadKey(primaryThreadRef);
    const remoteThreadKey = scopedThreadKey(remoteThreadRef);
    const primaryDraftId = DraftId.make("primary-draft-session");
    const remoteDraftId = DraftId.make("remote-draft-session");
    const legacyThreadKey = "legacy-unscoped-thread";

    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [primaryDraftId]: {
          threadId: ThreadId.make("primary-draft-thread"),
          environmentId: PRIMARY_ENVIRONMENT_ID,
          projectId: ProjectId.make("project-primary"),
          logicalProjectKey: "logical-primary",
          createdAt: "2026-01-01T00:00:00.000Z",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          promotedTo: null,
        },
        [remoteDraftId]: {
          threadId: ThreadId.make("remote-draft-thread"),
          environmentId: REMOTE_ENVIRONMENT_ID,
          projectId: ProjectId.make("project-remote"),
          logicalProjectKey: "logical-remote",
          createdAt: "2026-01-01T00:00:00.000Z",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          promotedTo: null,
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        "logical-primary": primaryDraftId,
        "logical-remote": remoteDraftId,
      },
      draftsByThreadKey: {
        [primaryThreadKey]: makeDraftState({
          prompt: "Editing primary queued item",
          queueEditingItemId: "primary-q-1",
          images: [
            makeImage({ id: "p-edit", previewUrl: "blob:primary-thread-edit" }),
            makeImage({ id: "p-shared", previewUrl: "blob:shared-with-primary" }),
          ],
          activeProvider: CODEX_INSTANCE,
          modelSelectionByProvider: { [CODEX_INSTANCE]: EDIT_MODEL },
        }),
        [`queue-edit-backup:${primaryThreadKey}`]: makeDraftState({
          prompt: "Parked primary thread draft",
          images: [makeImage({ id: "p-backup", previewUrl: "blob:primary-thread-backup" })],
        }),
        [primaryDraftId]: makeDraftState({
          prompt: "Editing primary draft session",
          queueEditingItemId: "primary-draft-q-1",
          images: [makeImage({ id: "pd-edit", previewUrl: "blob:primary-draft-edit" })],
          activeProvider: CODEX_INSTANCE,
          modelSelectionByProvider: { [CODEX_INSTANCE]: EDIT_MODEL },
        }),
        [`queue-edit-backup:${primaryDraftId}`]: makeDraftState({
          prompt: "Parked primary draft session",
          images: [makeImage({ id: "pd-backup", previewUrl: "blob:primary-draft-backup" })],
        }),
        [legacyThreadKey]: makeDraftState({
          prompt: "Legacy editing draft",
          queueEditingItemId: "legacy-q-1",
        }),
        [`queue-edit-backup:${legacyThreadKey}`]: makeDraftState({
          prompt: "Parked legacy draft",
          images: [makeImage({ id: "leg-backup", previewUrl: "blob:legacy-backup" })],
        }),
        [remoteThreadKey]: makeDraftState({
          prompt: "Remote queued edit",
          queueEditingItemId: "remote-q-1",
          images: [
            makeImage({ id: "r-edit", previewUrl: "blob:remote-thread-edit" }),
            makeImage({ id: "r-shared", previewUrl: "blob:shared-with-primary" }),
            makeImage({ id: "r-http", previewUrl: "https://remote.example/attachments/att-1" }),
          ],
          activeProvider: CODEX_INSTANCE,
          modelSelectionByProvider: { [CODEX_INSTANCE]: EDIT_MODEL },
        }),
        [`queue-edit-backup:${remoteThreadKey}`]: makeDraftState({
          prompt: "Parked remote thread draft",
          images: [
            makeImage({ id: "r-backup", previewUrl: "blob:remote-thread-backup" }),
            makeImage({ id: "r-dup", previewUrl: "blob:remote-thread-edit" }),
          ],
        }),
        [remoteDraftId]: makeDraftState({
          prompt: "Remote draft session edit",
          queueEditingItemId: "remote-draft-q-1",
          images: [makeImage({ id: "rd-edit", previewUrl: "blob:remote-draft-edit" })],
          activeProvider: CODEX_INSTANCE,
          modelSelectionByProvider: { [CODEX_INSTANCE]: EDIT_MODEL },
        }),
        [`queue-edit-backup:${remoteDraftId}`]: makeDraftState({
          prompt: "Parked remote draft session",
          images: [makeImage({ id: "rd-backup", previewUrl: "blob:remote-draft-backup" })],
        }),
        "queue-edit-backup:": makeDraftState({
          prompt: "Corrupted empty backup key",
          images: [makeImage({ id: "bad-empty", previewUrl: "blob:corrupted-empty-backup" })],
        }),
        [`queue-edit-backup:queue-edit-backup:${primaryThreadKey}`]: makeDraftState({
          prompt: "Corrupted double-prefixed backup key",
          images: [makeImage({ id: "bad-double", previewUrl: "blob:corrupted-double-backup" })],
        }),
      },
    });

    removeComposerDraftsForNonPrimaryEnvironment(PRIMARY_ENVIRONMENT_ID);

    const state = useComposerDraftStore.getState();
    // Primary thread, primary draft session, legacy unscoped thread, and ALL of their backups survive.
    expect(state.draftsByThreadKey).toHaveProperty(primaryThreadKey);
    expect(state.draftsByThreadKey).toHaveProperty(`queue-edit-backup:${primaryThreadKey}`);
    expect(state.draftsByThreadKey).toHaveProperty(primaryDraftId);
    expect(state.draftsByThreadKey).toHaveProperty(`queue-edit-backup:${primaryDraftId}`);
    expect(state.draftsByThreadKey).toHaveProperty(legacyThreadKey);
    expect(state.draftsByThreadKey).toHaveProperty(`queue-edit-backup:${legacyThreadKey}`);

    // Non-primary real thread, non-primary draft session, their backups, and malformed backup keys are removed.
    expect(state.draftsByThreadKey).not.toHaveProperty(remoteThreadKey);
    expect(state.draftsByThreadKey).not.toHaveProperty(`queue-edit-backup:${remoteThreadKey}`);
    expect(state.draftsByThreadKey).not.toHaveProperty(remoteDraftId);
    expect(state.draftsByThreadKey).not.toHaveProperty(`queue-edit-backup:${remoteDraftId}`);
    expect(state.draftsByThreadKey).not.toHaveProperty("queue-edit-backup:");
    expect(state.draftsByThreadKey).not.toHaveProperty(
      `queue-edit-backup:queue-edit-backup:${primaryThreadKey}`,
    );

    // Every unique orphaned blob URL from removed entries is revoked exactly once;
    // primary URLs, shared URLs, and non-blob URLs are untouched.
    const revokedUrls = revokeSpy.mock.calls.map(([url]) => url).toSorted();
    expect(revokedUrls).toEqual([
      "blob:corrupted-double-backup",
      "blob:corrupted-empty-backup",
      "blob:remote-draft-backup",
      "blob:remote-draft-edit",
      "blob:remote-thread-backup",
      "blob:remote-thread-edit",
    ]);

    // Primary backup remains fully functional after cleanup.
    useComposerDraftStore.getState().finishQueueEdit(primaryThreadRef);
    expect(useComposerDraftStore.getState().getComposerDraft(primaryThreadRef)?.prompt).toBe(
      "Parked primary thread draft",
    );
    expect(useComposerDraftStore.getState().draftsByThreadKey).not.toHaveProperty(
      `queue-edit-backup:${primaryThreadKey}`,
    );
  });

  it("preserves backup keys across persist round-trip and non-primary cleanup", () => {
    const store = useComposerDraftStore.getState();
    const primaryRef = scopeThreadRef(PRIMARY_ENVIRONMENT_ID, ThreadId.make("persisted-primary"));
    const remoteRef = scopeThreadRef(REMOTE_ENVIRONMENT_ID, ThreadId.make("persisted-remote"));

    store.setPrompt(primaryRef, "Primary parked work");
    store.beginQueueEdit(primaryRef, "pq-1", {
      prompt: "Primary editing",
      images: [],
      files: [],
      modelSelection: EDIT_MODEL,
    });
    store.setPrompt(remoteRef, "Remote parked work");
    store.beginQueueEdit(remoteRef, "rq-1", {
      prompt: "Remote editing",
      images: [],
      files: [],
      modelSelection: EDIT_MODEL,
    });

    const options = useComposerDraftStore.persist.getOptions();
    const persisted = options.partialize!(useComposerDraftStore.getState());
    useComposerDraftStore.setState(
      options.merge!(JSON.parse(JSON.stringify(persisted)), useComposerDraftStore.getState()),
    );

    removeComposerDraftsForNonPrimaryEnvironment(PRIMARY_ENVIRONMENT_ID);

    const primaryKey = scopedThreadKey(primaryRef);
    const remoteKey = scopedThreadKey(remoteRef);
    expect(useComposerDraftStore.getState().draftsByThreadKey).toHaveProperty(
      `queue-edit-backup:${primaryKey}`,
    );
    expect(useComposerDraftStore.getState().draftsByThreadKey).not.toHaveProperty(remoteKey);
    expect(useComposerDraftStore.getState().draftsByThreadKey).not.toHaveProperty(
      `queue-edit-backup:${remoteKey}`,
    );

    useComposerDraftStore.getState().finishQueueEdit(primaryRef);
    expect(useComposerDraftStore.getState().getComposerDraft(primaryRef)?.prompt).toBe(
      "Primary parked work",
    );
  });

  it("cleans up an orphaned backup via clearDraftThread and keeps active queue edits alive when text is cleared", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(PRIMARY_ENVIRONMENT_ID, ThreadId.make("orphan-clear-thread"));
    const threadKey = scopedThreadKey(threadRef);

    // Clearing prompt text during queue edit must not drop the editing draft and strand its backup.
    store.setPrompt(threadRef, "Prior draft");
    store.beginQueueEdit(threadRef, "q-clear", {
      prompt: "Queued text",
      images: [],
      files: [],
      modelSelection: EDIT_MODEL,
    });
    store.reconcileServerModelSelection(threadRef, EDIT_MODEL);
    store.setPrompt(threadRef, "");
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.queueEditingItemId).toBe(
      "q-clear",
    );
    expect(useComposerDraftStore.getState().draftsByThreadKey).toHaveProperty(
      `queue-edit-backup:${threadKey}`,
    );

    // Even if only a backup key remains for a thread, clearDraftThread removes it and revokes its blob URLs.
    useComposerDraftStore.setState({
      draftsByThreadKey: {
        [`queue-edit-backup:${threadKey}`]: makeDraftState({
          prompt: "Stranded backup",
          images: [makeImage({ id: "stranded", previewUrl: "blob:stranded-backup" })],
        }),
      },
    });
    store.clearDraftThread(threadRef);
    expect(useComposerDraftStore.getState().draftsByThreadKey).toEqual({});
    expect(revokeSpy).toHaveBeenCalledWith("blob:stranded-backup");
  });

  it("revokes only unreferenced blob URLs on finishQueueEdit and removeImage, while clearComposerContent keeps blob URLs", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(PRIMARY_ENVIRONMENT_ID, ThreadId.make("lifetime-guards"));

    store.setPrompt(threadRef, "Original draft");
    store.addImage(threadRef, makeImage({ id: "parked-img", previewUrl: "blob:parked-shared" }));
    store.beginQueueEdit(threadRef, "q-lifetime", {
      prompt: "Editing queued row",
      images: [
        makeImage({ id: "edit-only", previewUrl: "blob:edit-only" }),
        makeImage({ id: "edit-shared", previewUrl: "blob:parked-shared" }),
      ],
      files: [],
      modelSelection: EDIT_MODEL,
    });

    // Removing an image whose blob URL is still referenced by the parked backup must not revoke it.
    store.removeImage(threadRef, "edit-shared");
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:parked-shared");

    // Cancelling queue edit revokes only the editing draft's own orphaned blob URL.
    store.finishQueueEdit(threadRef, false);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:edit-only");
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:parked-shared");

    // Clearing composer content intentionally transfers blob URL ownership to send flows without revoking.
    revokeSpy.mockClear();
    store.clearComposerContent(threadRef);
    expect(revokeSpy).not.toHaveBeenCalled();
  });
});
