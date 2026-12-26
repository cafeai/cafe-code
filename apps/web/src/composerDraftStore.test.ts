import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@cafecode/client-runtime";
import * as Schema from "effect/Schema";
import {
  defaultInstanceIdForDriver,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ProviderOptionSelection,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";

// The composer draft's `modelSelectionByProvider` and
// `stickyModelSelectionByProvider` maps are keyed by `ProviderInstanceId`
// in production; these aliases keep the legacy-key migration tests concise.
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_AGENT_INSTANCE = ProviderInstanceId.make("claudeAgent");
const EXTERNAL_PROVIDER_INSTANCE = ProviderInstanceId.make("externalDriver");
const CODEX_ZKM_INSTANCE = ProviderInstanceId.make("codex_codex_astrea_zkm");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const EXTERNAL_PROVIDER_DRIVER = ProviderDriverKind.make("externalDriver");

type ProviderOptionSelectionBag = ReadonlyArray<ProviderOptionSelection>;
type ProviderOptionSelectionsByProvider = Partial<Record<string, ProviderOptionSelectionBag>>;

function toSelections(
  options: Record<string, string | boolean | undefined> | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  const result: Array<ProviderOptionSelection> = [];
  if (!options) return result;
  for (const [id, value] of Object.entries(options)) {
    if (typeof value === "string" || typeof value === "boolean") {
      result.push({ id, value });
    }
  }
  return result;
}

function selectionsByProvider(
  options: Partial<Record<ProviderDriverKind, Record<string, string | boolean | undefined>>>,
): ProviderOptionSelectionsByProvider {
  const result: ProviderOptionSelectionsByProvider = {};
  for (const [provider, bag] of Object.entries(options) as Array<
    [ProviderDriverKind, Record<string, string | boolean | undefined>]
  >) {
    result[provider] = toSelections(bag);
  }
  return result;
}
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  canReconcileComposerModelSelectionWithSession,
  deriveEffectiveComposerModelState,
  deriveNewChatComposerDefaults,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThread,
  markPromotedDraftThreadByRef,
  markPromotedDraftThreads,
  markPromotedDraftThreadsByRef,
  removeComposerDraftsForNonPrimaryEnvironment,
  selectStandaloneDraftSessions,
  type ComposerImageAttachment,
  useComposerDraftStore,
  DraftId,
} from "./composerDraftStore";
import { DEFAULT_UNIFIED_SETTINGS } from "@cafecode/contracts/settings";
import { removeLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import { createDebouncedStorage } from "./lib/storage";
import { composerFileFromAttachment } from "./attachments/composerFiles";

function makeImage(input: {
  id: string;
  previewUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  lastModified?: number;
}): ComposerImageAttachment {
  const name = input.name ?? "image.png";
  const mimeType = input.mimeType ?? "image/png";
  const sizeBytes = input.sizeBytes ?? 4;
  const lastModified = input.lastModified ?? 1_700_000_000_000;
  const file = new File([new Uint8Array(sizeBytes).fill(1)], name, {
    type: mimeType,
    lastModified,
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

function resetComposerDraftStore() {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });
}

function modelSelection(
  provider: ProviderDriverKind,
  model: string,
  options?: Record<string, string | boolean | undefined>,
): ModelSelection {
  return createModelSelection(defaultInstanceIdForDriver(provider), model, toSelections(options));
}

function providerModelOptions(
  options: Partial<Record<string, Record<string, string | boolean | undefined>>>,
): ProviderOptionSelectionsByProvider {
  return selectionsByProvider(options);
}

const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const OTHER_TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-remote");
const LEGACY_TEST_ENVIRONMENT_ID = EnvironmentId.make("__legacy__");

function threadKeyFor(
  threadId: ThreadId,
  environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID,
): string {
  if (environmentId === LEGACY_TEST_ENVIRONMENT_ID) {
    return threadId;
  }
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}

function draftFor(threadId: ThreadId, environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID) {
  const store = useComposerDraftStore.getState().draftsByThreadKey;
  return store[threadKeyFor(threadId, environmentId)] ?? store[threadId] ?? undefined;
}

function draftByKey(key: string) {
  return useComposerDraftStore.getState().draftsByThreadKey[key] ?? undefined;
}

describe("composer file and queue edit durability", () => {
  const threadId = ThreadId.make("queue-edit-thread");
  const ref = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const file = composerFileFromAttachment(TEST_ENVIRONMENT_ID, threadId, {
    type: "file",
    id: "copied-tex",
    name: "source.tex",
    mimeType: "text/plain",
    sizeBytes: 0,
  });
  const edit = {
    prompt: "Queued text",
    images: [],
    files: [file],
    modelSelection: modelSelection(CODEX_DRIVER, "gpt-test"),
    runtimeMode: "approval-required" as const,
    interactionMode: "plan" as const,
  };
  beforeEach(resetComposerDraftStore);

  it("keeps web search across sends in the same chat without inheriting it in other chats or accounts", () => {
    const store = useComposerDraftStore.getState();
    const account = ProviderInstanceId.make("axiom-personal");
    store.setModelSelection(ref, createModelSelection(account, "native-model"));
    store.setAxiomWebEnabled(ref, true, account);
    expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(true);
    const other = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("other-web-draft"));
    store.applyStickyState(other);
    expect(store.getComposerDraft(other)?.axiomWebEnabled).not.toBe(true);
    const remote = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId);
    expect(store.getComposerDraft(remote)?.axiomWebEnabled).not.toBe(true);
    store.setPrompt(ref, "First message");
    store.clearComposerContent(ref);
    expect(store.getComposerDraft(ref)?.prompt).toBe("");
    expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(true);
    store.setPrompt(ref, "Second message");
    store.clearComposerContent(ref);
    expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(true);
    store.setModelSelection(
      ref,
      createModelSelection(account, "native-model", [{ id: "thinkingLevel", value: "high" }]),
    );
    expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(true);
    store.setModelSelection(
      ref,
      createModelSelection(ProviderInstanceId.make("axiom-work"), "native-model"),
    );
    expect(store.getComposerDraft(ref)?.axiomWebEnabled).not.toBe(true);
    store.setAxiomWebEnabled(ref, true, ProviderInstanceId.make("axiom-work"));
    store.setAxiomWebEnabled(ref, false);
    store.clearComposerContent(ref);
    expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(false);
  });

  it.each([false, true])(
    "keeps the chat's %s web preference out of browser storage during queue editing",
    (enabled) => {
      const store = useComposerDraftStore.getState();
      const account = ProviderInstanceId.make("axiom-personal");
      store.setAxiomWebEnabled(ref, true, account);
      store.setAxiomWebEnabled(ref, enabled, account);
      store.setPrompt(ref, "Original draft");
      expect(
        store.beginQueueEdit(ref, "web-queue", {
          ...edit,
          modelSelection: createModelSelection(
            ProviderInstanceId.make("axiom-personal"),
            "native-model",
          ),
          axiomWebEnabled: !enabled,
        }),
      ).toBe(true);
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(!enabled);
      const options = useComposerDraftStore.persist.getOptions();
      const persisted = options.partialize!(useComposerDraftStore.getState());
      const serialized = JSON.stringify(persisted);
      expect(serialized).not.toContain("Original draft");
      expect(serialized).not.toContain("web-queue");
      expect(serialized).not.toContain("axiomWebEnabled");
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(!enabled);
      store.finishQueueEdit(ref);
      expect(store.getComposerDraft(ref)?.prompt).toBe("Original draft");
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(enabled);
    },
  );

  it("keeps deliberately selected AstreaAI commands in memory during queue editing", () => {
    const store = useComposerDraftStore.getState();
    const account = ProviderInstanceId.make("axiom-personal");
    store.setModelSelection(ref, createModelSelection(account, "native-model"));
    store.setPrompt(ref, "/help");
    expect(store.getComposerDraft(ref)?.axiomCommand).toBeUndefined();
    store.setAxiomCommand(ref, { name: "help" }, account);
    store.setPrompt(ref, "/help details");
    expect(store.getComposerDraft(ref)?.axiomCommand).toEqual({ name: "help" });
    expect(
      store.beginQueueEdit(ref, "command-queue", {
        ...edit,
        prompt: "/compact focus",
        modelSelection: createModelSelection(account, "native-model"),
        axiomCommand: { name: "compact" },
        axiomMcpRevision: 4,
      }),
    ).toBe(true);
    const options = useComposerDraftStore.persist.getOptions();
    const persisted = options.partialize!(useComposerDraftStore.getState());
    expect(JSON.stringify(persisted)).not.toContain("command-queue");
    expect(JSON.stringify(persisted)).not.toContain("compact");
    expect(JSON.stringify(persisted)).not.toContain("/help");
    expect(store.getComposerDraft(ref)?.axiomCommand).toEqual({ name: "compact" });
    expect(store.getComposerDraft(ref)?.axiomMcpRevision).toBe(4);
    store.finishQueueEdit(ref);
    expect(store.getComposerDraft(ref)?.axiomCommand).toEqual({ name: "help" });
    store.setPrompt(ref, "/helpful");
    expect(store.getComposerDraft(ref)?.axiomCommand).toBeUndefined();
    store.setPrompt(ref, "/help");
    expect(store.getComposerDraft(ref)?.axiomCommand).toBeUndefined();
    store.setAxiomCommand(ref, { name: "help" }, account);
    store.clearComposerContent(ref);
    expect(store.getComposerDraft(ref)?.axiomCommand).toBeUndefined();
    store.setPrompt(ref, "/help");
    store.setAxiomCommand(ref, { name: "help" }, account);
    store.setModelSelection(
      ref,
      createModelSelection(ProviderInstanceId.make("axiom-other"), "native-model"),
    );
    expect(store.getComposerDraft(ref)?.axiomCommand).toBeUndefined();
  });

  it("keeps native MCP review ownership volatile while retaining exact queue message revisions", () => {
    const store = useComposerDraftStore.getState();
    const account = ProviderInstanceId.make("axiom-personal");
    store.setModelSelection(ref, createModelSelection(account, "native-model"));
    store.setAxiomMcpRevision(ref, 7, account, "exact-runtime-model-owner");
    expect(store.getComposerDraft(ref)?.axiomMcpOwner).toBe("exact-runtime-model-owner");
    const options = useComposerDraftStore.persist.getOptions();
    const serialized = JSON.stringify(options.partialize!(useComposerDraftStore.getState()));
    expect(serialized).not.toContain("exact-runtime-model-owner");
    useComposerDraftStore.setState(
      options.merge!(JSON.parse(serialized), useComposerDraftStore.getState()),
    );
    expect(store.getComposerDraft(ref)?.axiomMcpRevision).toBeUndefined();
    expect(store.getComposerDraft(ref)?.axiomMcpOwner).toBeUndefined();
    store.setAxiomMcpRevision(ref, 7, account, "new-owner");
    store.setModelSelection(
      ref,
      createModelSelection(ProviderInstanceId.make("axiom-other"), "native-model"),
    );
    expect(store.getComposerDraft(ref)?.axiomMcpRevision).toBeUndefined();
    expect(store.getComposerDraft(ref)?.axiomMcpOwner).toBeUndefined();
  });

  it("never writes raw Cafe Secret values to browser storage", () => {
    const store = useComposerDraftStore.getState();
    const options = useComposerDraftStore.persist.getOptions();
    const persistedPrompt = (prompt: string) => {
      store.setPrompt(ref, prompt);
      const persisted = JSON.stringify(options.partialize!(useComposerDraftStore.getState()));
      return persisted;
    };
    // Complete marker, still-typed marker, and an escaped literal.
    const complete = persistedPrompt("use [sec:hunter2-complete] now");
    expect(complete).not.toContain("hunter2-complete");
    expect(complete).toContain("use  now");
    const incomplete = persistedPrompt("token [sec:hunter2-partial");
    expect(incomplete).not.toContain("hunter2-partial");
    const literal = persistedPrompt("docs say \\[sec:VALUE] stays literal");
    expect(literal).toContain("[sec:VALUE]");
    // The in-memory editor keeps the user's text until send/prepare.
    expect(store.getComposerDraft(ref)?.prompt).toBe("docs say \\[sec:VALUE] stays literal");
  });

  it("keeps old draft text while discarding saved computer-use grants", () => {
    const state = useComposerDraftStore.getState();
    const key = scopedThreadKey(ref);
    const emptyRef = scopeThreadRef(
      TEST_ENVIRONMENT_ID,
      ThreadId.make("old-permission-only-draft"),
    );
    const oldPermission = { computerUseEnabled: true, computerUseRevision: "7" };
    const options = useComposerDraftStore.persist.getOptions();
    useComposerDraftStore.setState(
      options.merge!(
        {
          draftsByThreadKey: {
            [key]: { prompt: "Keep my draft", attachments: [], ...oldPermission },
            [scopedThreadKey(emptyRef)]: { prompt: "", attachments: [], ...oldPermission },
          },
        },
        state,
      ),
    );
    expect(state.getComposerDraft(ref)?.prompt).toBe("Keep my draft");
    expect(state.getComposerDraft(ref)).not.toHaveProperty("computerUseEnabled");
    expect(state.getComposerDraft(ref)).not.toHaveProperty("computerUseRevision");
    expect(state.getComposerDraft(emptyRef)).toBeNull();
    const persisted = JSON.stringify(options.partialize!(useComposerDraftStore.getState()));
    expect(persisted).toContain("Keep my draft");
    expect(persisted).not.toContain("computerUse");
  });

  it.each([false, true])(
    "persists only the owner of an empty native chat with %s web consent",
    (enabled) => {
      const store = useComposerDraftStore.getState();
      const account = ProviderInstanceId.make("axiom-personal");
      store.setModelSelection(ref, createModelSelection(account, "native-model"));
      store.setAxiomWebEnabled(ref, true, account);
      store.setAxiomWebEnabled(ref, enabled, account);
      store.clearComposerContent(ref);
      const options = useComposerDraftStore.persist.getOptions();
      const persisted = options.partialize!(useComposerDraftStore.getState());
      useComposerDraftStore.setState(
        options.merge!(JSON.parse(JSON.stringify(persisted)), useComposerDraftStore.getState()),
      );
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBeUndefined();
      expect(store.getComposerDraft(ref)?.nativeInstanceId).toBe(account);
      expect(store.getComposerDraft(ref)?.activeProvider).toBe(account);
      expect(
        store.getComposerDraft(scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId))
          ?.axiomWebEnabled,
      ).not.toBe(true);
      store.applyStickyState(ref, {
        activeProvider: ProviderInstanceId.make("axiom-work"),
        modelSelectionByProvider: {},
      });
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).not.toBe(true);
    },
  );

  it.each([false, true])(
    "restores a rejected send while preserving the chat's newer %s web preference",
    (enabled) => {
      const store = useComposerDraftStore.getState();
      const account = ProviderInstanceId.make("axiom-personal");
      store.setModelSelection(ref, createModelSelection(account, "native-model"));
      store.setAxiomWebEnabled(ref, !enabled, account);
      store.setPrompt(ref, "Rejected message");
      store.clearComposerContent(ref);
      store.setAxiomWebEnabled(ref, enabled, account);
      expect(
        store.restoreComposerContentIfEmpty(ref, {
          prompt: "Rejected message",
          images: [],
          axiomWebEnabled: !enabled,
          axiomWebInstanceId: account,
        }),
      ).toBe(true);
      expect(store.getComposerDraft(ref)?.prompt).toBe("Rejected message");
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(enabled);
    },
  );

  it("does not restore old web consent after switching accounts away and back", () => {
    const store = useComposerDraftStore.getState();
    const account = ProviderInstanceId.make("axiom-personal");
    store.setModelSelection(ref, createModelSelection(account, "native-model"));
    store.setAxiomWebEnabled(ref, true, account);
    store.clearComposerContent(ref);
    store.setModelSelection(
      ref,
      createModelSelection(ProviderInstanceId.make("axiom-work"), "native-model"),
    );
    store.setModelSelection(ref, createModelSelection(account, "native-model"));
    expect(
      store.restoreComposerContentIfEmpty(ref, {
        prompt: "Rejected message",
        images: [],
        axiomWebEnabled: true,
        axiomWebInstanceId: account,
      }),
    ).toBe(true);
    expect(store.getComposerDraft(ref)?.axiomWebEnabled).not.toBe(true);
  });

  it("retains file-only drafts and never overwrites a newer file-only draft on rejection", () => {
    const store = useComposerDraftStore.getState();
    store.setFiles(ref, [file]);
    expect(
      store.restoreComposerContentIfEmpty(ref, { prompt: "rejected", images: [], files: [] }),
    ).toBe(false);
    expect(store.getComposerDraft(ref)?.files).toEqual([file]);
    store.clearComposerContent(ref);
    expect(
      store.restoreComposerContentIfEmpty(ref, { prompt: "", images: [], files: [file] }),
    ).toBe(true);
    expect(store.getComposerDraft(ref)?.files).toEqual([file]);
  });

  it("parks the prior draft and model state, prevents nested edits, and restores it on cancel", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(ref, "Work in progress");
    store.setFiles(ref, [file]);
    store.setModelSelection(ref, modelSelection(CLAUDE_AGENT_DRIVER, "claude-test"));
    const original = store.getComposerDraft(ref);
    expect(store.beginQueueEdit(ref, "queue-item", edit)).toBe(true);
    expect(store.beginQueueEdit(ref, "other-item", edit)).toBe(false);
    expect(store.getComposerDraft(ref)?.queueEditingItemId).toBe("queue-item");
    store.setPrompt(ref, "Edited queued text");
    store.finishQueueEdit(ref);
    expect(store.getComposerDraft(ref)).toEqual(original);
  });

  it("keeps a server edit's original revision across reload and advances only its own save", () => {
    const store = useComposerDraftStore.getState();
    store.beginQueueEdit(ref, "queue-item", { ...edit, queueEditingRevision: 4 });
    const original = store.getComposerDraft(ref)?.queueEditingOwner;
    const options = useComposerDraftStore.persist.getOptions();
    const serialized = JSON.stringify(options.partialize!(useComposerDraftStore.getState()));
    expect(serialized).not.toContain("queueEditingOwner");
    useComposerDraftStore.setState(
      options.merge!(JSON.parse(serialized), useComposerDraftStore.getState()),
    );
    expect(store.getComposerDraft(ref)?.queueEditingRevision).toBe(4);
    expect(store.getComposerDraft(ref)?.queueEditingOwner).not.toBe(original);
    store.advanceQueueEditingRevision(ref, "other", 4, 5);
    store.advanceQueueEditingRevision(ref, "queue-item", 3, 4);
    store.advanceQueueEditingRevision(ref, "queue-item", 4, 7);
    expect(store.getComposerDraft(ref)?.queueEditingRevision).toBe(4);
    store.advanceQueueEditingRevision(ref, "queue-item", 4, 5);
    expect(store.getComposerDraft(ref)?.queueEditingRevision).toBe(5);
  });

  it("round-trips the editable queue and previous file draft without serializing file bytes", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(ref, "Prior draft");
    store.setFiles(ref, [file]);
    store.beginQueueEdit(ref, "queue-item", edit);
    const options = useComposerDraftStore.persist.getOptions();
    const persisted = options.partialize!(useComposerDraftStore.getState());
    const merged = options.merge!(
      JSON.parse(JSON.stringify(persisted)),
      useComposerDraftStore.getState(),
    );
    useComposerDraftStore.setState(merged);
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.files).toEqual([file]);
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.queueEditingItemId).toBe(
      "queue-item",
    );
    useComposerDraftStore.getState().finishQueueEdit(ref);
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toBe("Prior draft");
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.files).toEqual([file]);
  });

  it("settles an in-flight upload into the parked draft and does not resurrect removed files", () => {
    const store = useComposerDraftStore.getState();
    store.setFiles(ref, [{ ...file, status: "uploading" }]);
    store.beginQueueEdit(ref, "queue-item", { ...edit, files: [] });
    store.updateFile(ref, file.id, { status: "ready", attachment: file.attachment! });
    store.finishQueueEdit(ref);
    expect(store.getComposerDraft(ref)?.files[0]?.status).toBe("ready");
    store.setFiles(ref, []);
    store.updateFile(ref, file.id, { status: "ready" });
    expect(store.getComposerDraft(ref)?.files).toEqual([]);
  });
  it("removes the parked draft together with its owning thread", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(ref, "Prior draft");
    store.beginQueueEdit(ref, "queue-item", edit);
    store.clearDraftThread(ref);
    expect(Object.keys(useComposerDraftStore.getState().draftsByThreadKey)).toEqual([]);
  });
});

describe("composerDraftStore addImages", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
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

  it("deduplicates identical images in one batch by file signature", () => {
    const first = makeImage({
      id: "img-1",
      previewUrl: "blob:first",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 12,
      lastModified: 12345,
    });
    const duplicate = makeImage({
      id: "img-2",
      previewUrl: "blob:duplicate",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 12,
      lastModified: 12345,
    });

    useComposerDraftStore.getState().addImages(threadRef, [first, duplicate]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.images.map((image) => image.id)).toEqual(["img-1"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:duplicate");
  });

  it("deduplicates against existing images across calls by file signature", () => {
    const first = makeImage({
      id: "img-a",
      previewUrl: "blob:a",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      lastModified: 777,
    });
    const duplicateLater = makeImage({
      id: "img-b",
      previewUrl: "blob:b",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      lastModified: 999,
    });

    useComposerDraftStore.getState().addImage(threadRef, first);
    useComposerDraftStore.getState().addImage(threadRef, duplicateLater);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.images.map((image) => image.id)).toEqual(["img-a"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b");
  });

  it("does not revoke blob URLs that are still used by an accepted duplicate image", () => {
    const first = makeImage({
      id: "img-shared",
      previewUrl: "blob:shared",
    });
    const duplicateSameUrl = makeImage({
      id: "img-shared",
      previewUrl: "blob:shared",
    });

    useComposerDraftStore.getState().addImages(threadRef, [first, duplicateSameUrl]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.images.map((image) => image.id)).toEqual(["img-shared"]);
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:shared");
  });
});

describe("composerDraftStore clearComposerContent", () => {
  const threadId = ThreadId.make("thread-clear");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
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

  it("does not revoke blob preview URLs when clearing composer content", () => {
    const first = makeImage({
      id: "img-optimistic",
      previewUrl: "blob:optimistic",
    });
    useComposerDraftStore.getState().addImage(threadRef, first);

    useComposerDraftStore.getState().clearComposerContent(threadRef);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft).toBeUndefined();
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:optimistic");
  });
});

describe("composerDraftStore rejected-send restoration", () => {
  const threadId = ThreadId.make("thread-send-restore");
  const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("atomically restores only the exact scoped empty draft", () => {
    const restoredImage = makeImage({ id: "img-restored", previewUrl: "blob:restored" });
    useComposerDraftStore.getState().setPrompt(remoteThreadRef, "newer remote edit");

    expect(
      useComposerDraftStore.getState().restoreComposerContentIfEmpty(localThreadRef, {
        prompt: "original local draft",
        images: [restoredImage],
      }),
    ).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(localThreadRef)?.prompt).toBe(
      "original local draft",
    );
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(localThreadRef)
        ?.images.map((image) => image.id),
    ).toEqual(["img-restored"]);
    expect(useComposerDraftStore.getState().getComposerDraft(remoteThreadRef)?.prompt).toBe(
      "newer remote edit",
    );
  });

  it("preserves content authored after the attempted send", () => {
    useComposerDraftStore.getState().setPrompt(localThreadRef, "newer local edit");

    expect(
      useComposerDraftStore.getState().restoreComposerContentIfEmpty(localThreadRef, {
        prompt: "stale rejected send",
        images: [],
      }),
    ).toBe(false);
    expect(useComposerDraftStore.getState().getComposerDraft(localThreadRef)?.prompt).toBe(
      "newer local edit",
    );
  });
});

describe("composerDraftStore syncPersistedAttachments", () => {
  const threadId = ThreadId.make("thread-sync-persisted");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    removeLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY);
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  afterEach(() => {
    removeLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY);
  });

  it("treats malformed persisted draft storage as empty", async () => {
    const image = makeImage({
      id: "img-persisted",
      previewUrl: "blob:persisted",
    });
    useComposerDraftStore.getState().addImage(threadRef, image);
    setLocalStorageItem(
      COMPOSER_DRAFT_STORAGE_KEY,
      {
        version: 2,
        state: {
          draftsByThreadId: {
            [threadId]: {
              attachments: "not-an-array",
            },
          },
        },
      },
      Schema.Unknown,
    );

    useComposerDraftStore.getState().syncPersistedAttachments(threadRef, [
      {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: image.previewUrl,
      },
    ]);
    await Promise.resolve();

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.persistedAttachments).toEqual([]);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.nonPersistedImageIds).toEqual([image.id]);
  });
});

describe("composerDraftStore environment cleanup", () => {
  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("drops draft sessions and server drafts for non-primary environments", () => {
    const primaryThreadId = ThreadId.make("thread-primary-draft-cleanup");
    const staleThreadId = ThreadId.make("thread-stale-draft-cleanup");
    const legacyThreadId = ThreadId.make("thread-legacy-draft-cleanup");
    const primaryThreadKey = scopedThreadKey(scopeThreadRef(TEST_ENVIRONMENT_ID, primaryThreadId));
    const staleThreadKey = scopedThreadKey(
      scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, staleThreadId),
    );
    const emptyDraft = {
      prompt: "",
      images: [],
      files: [],
      nonPersistedImageIds: [],
      persistedAttachments: [],
      modelSelectionByProvider: {},
      activeProvider: null,
      runtimeMode: null,
    };

    useComposerDraftStore.setState({
      draftsByThreadKey: {
        [primaryThreadKey]: { ...emptyDraft, prompt: "primary" },
        [staleThreadKey]: { ...emptyDraft, prompt: "stale" },
        [legacyThreadId]: { ...emptyDraft, prompt: "legacy" },
      },
      draftThreadsByThreadKey: {
        [primaryThreadKey]: {
          threadId: primaryThreadId,
          environmentId: TEST_ENVIRONMENT_ID,
          projectId: ProjectId.make("project-primary-draft-cleanup"),
          logicalProjectKey: "primary-logical",
          createdAt: "2026-01-01T00:00:00.000Z",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
        [staleThreadKey]: {
          threadId: staleThreadId,
          environmentId: OTHER_TEST_ENVIRONMENT_ID,
          projectId: ProjectId.make("project-stale-draft-cleanup"),
          logicalProjectKey: "stale-logical",
          createdAt: "2026-01-01T00:00:00.000Z",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        "primary-logical": primaryThreadKey,
        "stale-logical": staleThreadKey,
      },
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });

    removeComposerDraftsForNonPrimaryEnvironment(TEST_ENVIRONMENT_ID);

    expect(useComposerDraftStore.getState().draftsByThreadKey).toHaveProperty(primaryThreadKey);
    expect(useComposerDraftStore.getState().draftsByThreadKey).toHaveProperty(legacyThreadId);
    expect(useComposerDraftStore.getState().draftsByThreadKey).not.toHaveProperty(staleThreadKey);
    expect(useComposerDraftStore.getState().draftThreadsByThreadKey).toHaveProperty(
      primaryThreadKey,
    );
    expect(useComposerDraftStore.getState().draftThreadsByThreadKey).not.toHaveProperty(
      staleThreadKey,
    );
    expect(
      useComposerDraftStore.getState().logicalProjectDraftThreadKeyByLogicalProjectKey,
    ).toEqual({
      "primary-logical": primaryThreadKey,
    });
  });
});

describe("composerDraftStore project draft thread mapping", () => {
  const projectId = ProjectId.make("project-a");
  const otherProjectId = ProjectId.make("project-b");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, otherProjectId);
  const remoteProjectRef = scopeProjectRef(OTHER_TEST_ENVIRONMENT_ID, projectId);
  const threadId = ThreadId.make("thread-a");
  const otherThreadId = ThreadId.make("thread-b");
  const draftId = DraftId.make("draft-a");
  const otherDraftId = DraftId.make("draft-b");
  const sharedDraftId = DraftId.make("draft-shared");
  const localDraftId = DraftId.make("draft-local");
  const remoteDraftId = DraftId.make("draft-remote");

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("keeps independent standalone drafts outside project mappings and fences exact promotion", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "project work");
    const first = DraftId.make("standalone-first");
    const second = DraftId.make("standalone-second");
    store.createStandaloneDraftSession(first, TEST_ENVIRONMENT_ID, ThreadId.make("first"));
    store.createStandaloneDraftSession(second, TEST_ENVIRONMENT_ID, ThreadId.make("second"));
    store.setPrompt(first, "first chat");
    store.setPrompt(second, "second chat");
    const catalogBeforeRead = selectStandaloneDraftSessions(
      useComposerDraftStore.getState(),
      TEST_ENVIRONMENT_ID,
    );
    const catalogAfterRead = selectStandaloneDraftSessions(
      useComposerDraftStore.getState(),
      TEST_ENVIRONMENT_ID,
    );
    expect(catalogAfterRead[0]).toBe(catalogBeforeRead[0]);
    expect(catalogAfterRead[1]).toBe(catalogBeforeRead[1]);
    expect(
      selectStandaloneDraftSessions(useComposerDraftStore.getState(), TEST_ENVIRONMENT_ID).map(
        (draft) => draft.draftId,
      ),
    ).toEqual([first, second]);
    expect(store.getDraftSession(first)).toMatchObject({
      projectId: null,
      logicalProjectKey: null,
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
    });
    expect(store.getDraftSessionByProjectRef(projectRef)?.draftId).toBe(draftId);
    store.createStandaloneDraftSession(
      first,
      OTHER_TEST_ENVIRONMENT_ID,
      ThreadId.make("collision"),
    );
    expect(store.getDraftSession(first)?.environmentId).toBe(TEST_ENVIRONMENT_ID);
    store.markDraftThreadPromoting(
      first,
      scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, ThreadId.make("first")),
    );
    expect(store.getDraftSession(first)?.promotedTo).toBeNull();
    store.markDraftThreadPromoting(
      first,
      scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("first")),
    );
    expect(
      selectStandaloneDraftSessions(useComposerDraftStore.getState()).map((draft) => draft.draftId),
    ).toEqual([second]);
    store.finalizePromotedDraftThread(first);
    expect(store.getDraftSession(first)).toBeNull();
    expect(store.getComposerDraft(second)?.prompt).toBe("second chat");
    expect(store.getComposerDraft(draftId)?.prompt).toBe("project work");
  });

  it("ignores project-only branch and worktree mutations for standalone drafts", () => {
    const store = useComposerDraftStore.getState();
    store.createStandaloneDraftSession(draftId, TEST_ENVIRONMENT_ID, threadId);
    store.setDraftThreadContext(draftId, {
      branch: "main",
      worktreePath: "/unrelated",
    });
    store.setDraftThreadContext(draftId, { projectRef: otherProjectRef });
    expect(store.getDraftSession(draftId)).toMatchObject({
      projectId: null,
      logicalProjectKey: null,
      branch: null,
      worktreePath: null,
    });
    expect(
      selectStandaloneDraftSessions(useComposerDraftStore.getState(), OTHER_TEST_ENVIRONMENT_ID),
    ).toEqual([]);
  });

  it("round-trips standalone catalog identities, unsent content, and account selection under the current policy", () => {
    const store = useComposerDraftStore.getState();
    store.createStandaloneDraftSession(draftId, TEST_ENVIRONMENT_ID, threadId);
    store.createStandaloneDraftSession(otherDraftId, TEST_ENVIRONMENT_ID, otherThreadId);
    store.setPrompt(draftId, "kept across reload");
    store.setModelSelection(
      draftId,
      createModelSelection(CODEX_ZKM_INSTANCE, "gpt-private-choice"),
    );
    const persistence = useComposerDraftStore.persist.getOptions();
    const persisted = JSON.parse(
      JSON.stringify(persistence.partialize!(useComposerDraftStore.getState())),
    );
    persisted.draftThreadsByThreadKey[draftId].runtimeMode = "approval-required";
    persisted.draftThreadsByThreadKey[draftId].interactionMode = "plan";
    resetComposerDraftStore();
    useComposerDraftStore.setState(persistence.merge!(persisted, useComposerDraftStore.getState()));
    expect(
      selectStandaloneDraftSessions(useComposerDraftStore.getState()).map((draft) => draft.draftId),
    ).toEqual([draftId, otherDraftId]);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId: null,
      logicalProjectKey: null,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    expect(store.getComposerDraft(draftId)).toMatchObject({
      prompt: "kept across reload",
      activeProvider: CODEX_ZKM_INSTANCE,
    });
    expect(
      useComposerDraftStore.getState().logicalProjectDraftThreadKeyByLogicalProjectKey,
    ).toEqual({});
  });

  it("uses Full access when a persisted standalone draft has no access selection", () => {
    const store = useComposerDraftStore.getState();
    store.createStandaloneDraftSession(draftId, TEST_ENVIRONMENT_ID, threadId);
    const persistence = useComposerDraftStore.persist.getOptions();
    const persisted = JSON.parse(
      JSON.stringify(persistence.partialize!(useComposerDraftStore.getState())),
    );
    delete persisted.draftThreadsByThreadKey[draftId].runtimeMode;
    resetComposerDraftStore();
    useComposerDraftStore.setState(persistence.merge!(persisted, useComposerDraftStore.getState()));
    expect(store.getDraftSession(draftId)?.runtimeMode).toBe("full-access");
  });

  it("does not hydrate stale project workspace authority into a standalone draft", () => {
    const store = useComposerDraftStore.getState();
    store.createStandaloneDraftSession(draftId, TEST_ENVIRONMENT_ID, threadId);
    const persistence = useComposerDraftStore.persist.getOptions();
    const persisted = JSON.parse(
      JSON.stringify(persistence.partialize!(useComposerDraftStore.getState())),
    );
    persisted.draftThreadsByThreadKey[draftId].branch = "stale-main";
    persisted.draftThreadsByThreadKey[draftId].worktreePath = "/unrelated-project";
    persisted.draftThreadsByThreadKey[draftId].envMode = "worktree";
    persisted.draftThreadsByThreadKey[draftId].promotedTo = scopeThreadRef(
      OTHER_TEST_ENVIRONMENT_ID,
      threadId,
    );
    persisted.logicalProjectDraftThreadKeyByLogicalProjectKey[scopedProjectKey(projectRef)] =
      draftId;
    useComposerDraftStore.setState(persistence.merge!(persisted, useComposerDraftStore.getState()));
    expect(store.getDraftSession(draftId)).toMatchObject({
      projectId: null,
      logicalProjectKey: null,
      branch: null,
      worktreePath: null,
      promotedTo: null,
    });
    expect(store.getDraftSessionByProjectRef(projectRef)).toBeNull();
    expect(
      useComposerDraftStore.getState().logicalProjectDraftThreadKeyByLogicalProjectKey,
    ).toEqual({});
  });

  it("stores and reads project draft thread ids via actions", () => {
    const store = useComposerDraftStore.getState();
    expect(store.getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(store.getDraftThread(draftId)).toBeNull();

    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toMatchObject({
      threadId,
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      logicalProjectKey: scopedProjectKey(projectRef),
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      logicalProjectKey: scopedProjectKey(projectRef),
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("clears only matching project draft mapping entries", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "hello");

    store.clearProjectDraftThreadById(projectRef, otherDraftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );

    store.clearProjectDraftThreadById(projectRef, draftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("clears project draft mapping by project id", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "hello");
    store.clearProjectDraftThreadId(projectRef);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("revokes draft image blob URLs when clearing a project's draft thread", () => {
    const store = useComposerDraftStore.getState();
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      store.addImage(draftId, makeImage({ id: "img-project-clear", previewUrl: "blob:clear" }));

      store.clearProjectDraftThreadId(projectRef);

      expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
      expect(revokeSpy).toHaveBeenCalledWith("blob:clear");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("revokes draft image blob URLs when clearing a matching project draft thread by id", () => {
    const store = useComposerDraftStore.getState();
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      store.addImage(
        draftId,
        makeImage({ id: "img-project-clear-by-id", previewUrl: "blob:clear-by-id" }),
      );

      store.clearProjectDraftThreadById(projectRef, draftId);

      expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
      expect(revokeSpy).toHaveBeenCalledWith("blob:clear-by-id");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("clears orphaned composer drafts when remapping a project to a new draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "orphan me");

    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("keeps composer drafts when the thread is still mapped by another project", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setProjectDraftThreadId(otherProjectRef, sharedDraftId, { threadId });
    store.setPrompt(sharedDraftId, "keep me");

    store.clearProjectDraftThreadId(projectRef);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(
      useComposerDraftStore.getState().getDraftThreadByProjectRef(otherProjectRef)?.threadId,
    ).toBe(threadId);
    expect(draftByKey(sharedDraftId)?.prompt).toBe("keep me");
  });

  it("clears draft registration independently", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "remove me");
    store.clearDraftThread(draftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("marks a promoted draft by thread id without deleting composer state", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");

    markPromotedDraftThread(threadId);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.promotedTo).toEqual(
      scopeThreadRef(TEST_ENVIRONMENT_ID, threadId),
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
  });

  it("reads local draft composer state through a scoped thread ref", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "scoped access");

    expect(store.getComposerDraft(draftId)?.prompt).toBe("scoped access");
    expect(store.getComposerDraft(threadRef)?.prompt).toBe("scoped access");
  });

  it("does not clear composer drafts for existing server threads during promotion cleanup", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    store.setPrompt(threadRef, "keep me");

    markPromotedDraftThread(threadId);

    expect(useComposerDraftStore.getState().getDraftThread(threadRef)).toBeNull();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep me");
  });

  it("marks promoted drafts from an iterable of server thread ids", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");
    store.setProjectDraftThreadId(otherProjectRef, otherDraftId, { threadId: otherThreadId });
    store.setPrompt(otherDraftId, "keep me");

    markPromotedDraftThreads([threadId]);

    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.promotedTo).toEqual(
      scopeThreadRef(TEST_ENVIRONMENT_ID, threadId),
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
    expect(
      useComposerDraftStore.getState().getDraftThreadByProjectRef(otherProjectRef)?.threadId,
    ).toBe(otherThreadId);
    expect(draftByKey(otherDraftId)?.prompt).toBe("keep me");
  });

  it("marks every matching scoped draft when multiple environments share a thread id", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId);

    store.setProjectDraftThreadId(projectRef, localDraftId, { threadId });
    store.setPrompt(localDraftId, "local draft");
    store.setProjectDraftThreadId(remoteProjectRef, remoteDraftId, { threadId });
    store.setPrompt(remoteDraftId, "remote draft");

    markPromotedDraftThread(threadId);

    expect(store.getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(store.getDraftThreadByProjectRef(remoteProjectRef)).toBeNull();
    expect(store.getDraftThreadByRef(localThreadRef)?.promotedTo).toEqual(localThreadRef);
    expect(store.getDraftThreadByRef(remoteThreadRef)?.promotedTo).toEqual(remoteThreadRef);
    expect(draftByKey(localDraftId)?.prompt).toBe("local draft");
    expect(draftByKey(remoteDraftId)?.prompt).toBe("remote draft");
  });

  it("only marks promoted drafts for the matching environment ref", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");

    markPromotedDraftThreadByRef(scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId));

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
  });

  it("only marks iterable promotion cleanup entries for the matching environment refs", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");

    markPromotedDraftThreadsByRef([scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId)]);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
  });

  it("keeps existing server-thread composer drafts during iterable promotion cleanup", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    store.setPrompt(threadRef, "keep me");

    markPromotedDraftThreads([threadId]);

    expect(useComposerDraftStore.getState().getDraftThread(threadRef)).toBeNull();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep me");
  });

  it("finalizes a promoted draft after the canonical thread route is active", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");
    store.setCodexContextPolicy(draftId, {
      codexContextWindowOverride: 500_000,
      codexPostTurnPercent: 50,
    });
    markPromotedDraftThread(threadId);

    expect(draftByKey(draftId)?.codexContextWindowOverride).toBe(500_000);
    expect(draftByKey(draftId)?.codexPostTurnPercent).toBe(50);

    finalizePromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it.each([false, true])(
    "carries web search through the first send while preserving a newer server composer: %s",
    (newerComposer) => {
      const store = useComposerDraftStore.getState();
      const account = ProviderInstanceId.make("axiom-personal");
      const ref = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      store.setAxiomWebEnabled(draftId, true, account);
      store.setPrompt(draftId, "First message");
      store.clearComposerContent(draftId);
      if (newerComposer) {
        useComposerDraftStore.setState((state) => ({
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [scopedThreadKey(ref)]: {
              ...store.getComposerDraft(draftId)!,
              prompt: "Newer draft",
              axiomWebEnabled: false,
            },
          },
        }));
      }
      markPromotedDraftThreadByRef(ref);
      finalizePromotedDraftThreadByRef(ref);
      expect(store.getDraftSession(draftId)).toBeNull();
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(!newerComposer);
      expect(store.getComposerDraft(ref)?.prompt).toBe(newerComposer ? "Newer draft" : "");
      expect(store.getComposerDraft(ref)?.activeProvider).toBe(account);
      expect(
        store.getComposerDraft(scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId)),
      ).toBeNull();
      store.clearComposerContent(ref);
      expect(store.getComposerDraft(ref)?.axiomWebEnabled).toBe(!newerComposer);
    },
  );

  it("updates branch context on an existing draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "main",
      worktreePath: null,
    });
    store.setDraftThreadContext(draftId, {
      branch: "feature/next",
      worktreePath: "/tmp/feature-next",
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      branch: "feature/next",
      worktreePath: "/tmp/feature-next",
    });
  });

  it("preserves existing branch and worktree when setProjectDraftThreadId receives undefined", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "main",
      worktreePath: "/tmp/main-worktree",
    });
    const runtimeUndefinedOptions = {
      branch: undefined,
      worktreePath: undefined,
    } as unknown as {
      branch?: string | null;
      worktreePath?: string | null;
    };
    store.setProjectDraftThreadId(projectRef, draftId, runtimeUndefinedOptions);

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      branch: "main",
      worktreePath: "/tmp/main-worktree",
    });
  });

  it("ignores undefined branch and worktree updates without clearing values", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/base",
      worktreePath: null,
    });
    const runtimeUndefinedOptions = {
      branch: undefined,
      worktreePath: undefined,
    } as unknown as {
      branch?: string | null;
      worktreePath?: string | null;
    };
    store.setProjectDraftThreadId(projectRef, draftId, runtimeUndefinedOptions);

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      branch: "feature/base",
      worktreePath: null,
    });
  });

  it("clears branch and worktree context when remapping a draft to another environment", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/local-only",
      worktreePath: "/tmp/local-worktree",
    });

    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), remoteProjectRef, draftId, {
      threadId,
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      projectId,
      branch: null,
      worktreePath: null,
    });
  });

  it("preserves independent unsent drafts when the same repository is selected on another server", () => {
    const store = useComposerDraftStore.getState();
    const logicalKey = "repo:same-repository";
    const otherDraft = DraftId.make("remote-repository-draft");
    store.setLogicalProjectDraftThreadId(logicalKey, projectRef, draftId, { threadId });
    store.setPrompt(draftId, "Local unsent work");
    store.setLogicalProjectDraftThreadId(logicalKey, remoteProjectRef, otherDraft, { threadId });
    store.setPrompt(otherDraft, "Remote unsent work");
    expect(store.getDraftSessionByProjectRef(projectRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(remoteProjectRef)?.draftId).toBe(otherDraft);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Local unsent work");
    expect(store.getComposerDraft(otherDraft)?.prompt).toBe("Remote unsent work");
  });

  it("clears branch and worktree context when changing a draft thread project ref", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/local-only",
      worktreePath: "/tmp/local-worktree",
    });

    store.setDraftThreadContext(draftId, {
      projectRef: remoteProjectRef,
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      projectId,
      branch: null,
      worktreePath: null,
    });
  });
});

describe("composerDraftStore modelSelection", () => {
  const threadId = ThreadId.make("thread-model-options");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("stores a model selection in the draft", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(
      threadRef,
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "xhigh",
        fastMode: true,
      }),
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_INSTANCE],
    ).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "xhigh",
        fastMode: true,
      }),
    );
  });

  it("keeps default-only model selections on the draft", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_INSTANCE],
    ).toEqual(modelSelection(CODEX_DRIVER, "gpt-5.4"));
  });

  it("replaces only the targeted provider options on the current model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );
    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );

    store.setProviderModelOptions(
      threadRef,
      CLAUDE_AGENT_DRIVER,
      toSelections({ thinking: false }),
      {
        persistSticky: true,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
  });

  it("keeps explicit default-state and reset overrides on the selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(
      threadRef,
      modelSelection(EXTERNAL_PROVIDER_DRIVER, "external-opus-4-6", {
        reasoning: "xhigh",
        fastMode: true,
        thinking: false,
      }),
    );

    store.setProviderModelOptions(
      threadRef,
      EXTERNAL_PROVIDER_DRIVER,
      toSelections({ reasoning: "medium", fastMode: false, thinking: true }),
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[EXTERNAL_PROVIDER_INSTANCE],
    ).toEqual(
      modelSelection(EXTERNAL_PROVIDER_DRIVER, "external-opus-4-6", {
        reasoning: "medium",
        fastMode: false,
        thinking: true,
      }),
    );
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider).toEqual({});
  });

  it("preserves the selected external provider model when only traits change", () => {
    const store = useComposerDraftStore.getState();

    store.setProviderModelOptions(
      threadRef,
      EXTERNAL_PROVIDER_DRIVER,
      toSelections({ reasoning: "high" }),
      {
        model: "external-model",
        persistSticky: true,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[EXTERNAL_PROVIDER_INSTANCE],
    ).toEqual(
      modelSelection(EXTERNAL_PROVIDER_DRIVER, "external-model", {
        reasoning: "high",
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[EXTERNAL_PROVIDER_INSTANCE],
    ).toEqual(
      modelSelection(EXTERNAL_PROVIDER_DRIVER, "external-model", {
        reasoning: "high",
      }),
    );
  });

  it("updates only the draft when sticky persistence is omitted", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );
    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );

    store.setProviderModelOptions(
      threadRef,
      CLAUDE_AGENT_DRIVER,
      toSelections({ thinking: false }),
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }));
  });

  it("does not clear other provider options when setting options for a single provider", () => {
    const store = useComposerDraftStore.getState();

    // Set options for both providers
    store.setModelOptions(
      threadRef,
      providerModelOptions({
        codex: { fastMode: true },
        claudeAgent: { effort: "max" },
      }),
    );

    // Now set options for only codex — claudeAgent should be untouched
    store.setModelOptions(threadRef, providerModelOptions({ codex: { reasoningEffort: "xhigh" } }));

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]?.options).toEqual(
      createModelSelection(CODEX_INSTANCE, "gpt-5.4", toSelections({ reasoningEffort: "xhigh" }))
        .options,
    );
    expect(draft?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]?.options).toEqual(
      createModelSelection(
        CLAUDE_AGENT_INSTANCE,
        "claude-opus-4-6",
        toSelections({ effort: "max" }),
      ).options,
    );
  });

  it("preserves other provider options when switching the active model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelOptions(
      threadRef,
      providerModelOptions({
        codex: { fastMode: true },
        claudeAgent: { effort: "max" },
      }),
    );

    store.setModelSelection(threadRef, modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"));

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]?.options).toEqual(
      createModelSelection(CODEX_INSTANCE, "gpt-5.4", toSelections({ fastMode: true })).options,
    );
    expect(draft?.activeProvider).toBe("claudeAgent");
  });

  it("creates the first sticky snapshot from provider option changes", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));

    store.setProviderModelOptions(threadRef, CODEX_DRIVER, toSelections({ fastMode: true }), {
      persistSticky: true,
    });

    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.4", {
        fastMode: true,
      }),
    );
  });
});

describe("composerDraftStore sticky composer settings", () => {
  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("stores a sticky model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "medium",
        fastMode: true,
      }),
    );

    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "medium",
        fastMode: true,
      }),
    );
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBe("codex");
  });

  it("normalizes empty sticky model options by dropping selection options", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(
      modelSelection(EXTERNAL_PROVIDER_DRIVER, "external-model", {
        reasoning: undefined,
        fastMode: undefined,
        thinking: undefined,
        contextWindow: undefined,
      }),
    );

    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[EXTERNAL_PROVIDER_INSTANCE],
    ).toEqual(modelSelection(EXTERNAL_PROVIDER_DRIVER, "external-model"));
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBe("externalDriver");
  });

  it("applies sticky activeProvider to new drafts", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-sticky-active-provider");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setStickyModelSelection(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"));
    store.applyStickyState(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toMatchObject({
      modelSelectionByProvider: {
        claudeAgent: modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"),
      },
      activeProvider: "claudeAgent",
    });
  });

  it("lets explicit new-chat defaults win over sticky state", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-defaults-over-sticky");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setStickyModelSelection(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", { reasoningEffort: "medium" }),
    );
    store.applyStickyState(threadRef, {
      activeProvider: CLAUDE_AGENT_INSTANCE,
      modelSelectionByProvider: {
        [CODEX_INSTANCE]: modelSelection(CODEX_DRIVER, "gpt-5.6-sol", { reasoningEffort: "high" }),
        [CLAUDE_AGENT_INSTANCE]: modelSelection(CLAUDE_AGENT_DRIVER, "claude-fable-5"),
      },
    });

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toMatchObject({
      activeProvider: "claudeAgent",
      modelSelectionByProvider: {
        codex: modelSelection(CODEX_DRIVER, "gpt-5.6-sol", { reasoningEffort: "high" }),
        claudeAgent: modelSelection(CLAUDE_AGENT_DRIVER, "claude-fable-5"),
      },
    });
  });

  it("applies new-chat defaults when no sticky state exists", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-defaults-without-sticky");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.applyStickyState(threadRef, {
      activeProvider: CODEX_INSTANCE,
      modelSelectionByProvider: {
        [CODEX_INSTANCE]: modelSelection(CODEX_DRIVER, "gpt-5.6-sol", { fastMode: true }),
      },
    });

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toMatchObject({
      activeProvider: "codex",
      modelSelectionByProvider: {
        codex: modelSelection(CODEX_DRIVER, "gpt-5.6-sol", { fastMode: true }),
      },
    });
  });

  it("leaves a draft undefined when neither sticky settings nor defaults exist", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-no-sticky-or-defaults");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.applyStickyState(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it("preserves an existing draft model selection over sticky state", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-explicit-over-sticky");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setStickyModelSelection(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", { fastMode: true }),
    );
    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));
    store.applyStickyState(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toMatchObject({
      activeProvider: "codex",
      modelSelectionByProvider: {
        codex: modelSelection(CODEX_DRIVER, "gpt-5.4", { fastMode: true }),
      },
    });
  });
});

describe("deriveNewChatComposerDefaults", () => {
  it("retains post-turn-only drafts across hydration and rejects partial invalid edits", () => {
    resetComposerDraftStore();
    const id = ThreadId.make("post-turn-chat");
    const target = scopeThreadRef(TEST_ENVIRONMENT_ID, id);
    const peer = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, id);
    const store = useComposerDraftStore.getState();
    const options = useComposerDraftStore.persist.getOptions();
    for (const percent of [0, 1, 50, 100, null]) {
      store.setCodexContextPolicy(target, { codexPostTurnPercent: percent });
      const persisted = options.partialize!(useComposerDraftStore.getState());
      // Actually remove the live value so a missing persisted key cannot pass
      // because merge retained the original in-memory state.
      useComposerDraftStore.setState({ draftsByThreadKey: {} });
      useComposerDraftStore.setState(
        options.merge!(JSON.parse(JSON.stringify(persisted)), useComposerDraftStore.getState()),
      );
      expect(store.getComposerDraft(target)?.codexPostTurnPercent).toBe(percent);
      expect(store.getComposerDraft(target)?.codexContextWindowOverride).toBeUndefined();
      expect(store.getComposerDraft(peer)?.codexPostTurnPercent).toBeUndefined();
    }
    store.setCodexContextWindowOverride(target, 500_000);
    const saved = store.getComposerDraft(target);
    expect(saved).toMatchObject({
      codexContextWindowOverride: 500_000,
      codexPostTurnPercent: null,
    });
    for (const invalid of [-1, 101, 1.5, NaN, Infinity]) {
      store.setCodexContextPolicy(target, {
        codexContextWindowOverride: 800_000,
        codexPostTurnPercent: invalid,
      });
      expect(store.getComposerDraft(target)).toBe(saved);
    }
    store.setCodexContextPolicy(target, {
      codexContextWindowOverride: 0,
      codexPostTurnPercent: 50,
    });
    expect(store.getComposerDraft(target)).toBe(saved);
    store.setCodexContextPolicy(target, { codexPostTurnPercent: 0 });
    store.setModelSelection(target, createModelSelection(CLAUDE_AGENT_INSTANCE, "claude-test"));
    expect(store.getComposerDraft(target)).toMatchObject({
      codexContextWindowOverride: 500_000,
      codexPostTurnPercent: 0,
    });
    resetComposerDraftStore();
  });

  it("round-trips chat-local context overrides and resets without sticky/default leakage", () => {
    resetComposerDraftStore();
    const target = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("context-chat"));
    const peer = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("context-peer"));
    const store = useComposerDraftStore.getState();
    const options = useComposerDraftStore.persist.getOptions();
    const defaults = deriveNewChatComposerDefaults({
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [CODEX_INSTANCE]: { driver: CODEX_DRIVER, defaultCodexContextWindowOverride: 500_000 },
      },
    });
    store.applyStickyState(target, defaults);
    expect(store.getComposerDraft(target)?.codexContextWindowOverride).toBeUndefined();
    for (const value of [1_000_000, null]) {
      store.setCodexContextWindowOverride(target, value);
      const persisted = options.partialize!(useComposerDraftStore.getState());
      useComposerDraftStore.setState(
        options.merge!(JSON.parse(JSON.stringify(persisted)), useComposerDraftStore.getState()),
      );
      expect(store.getComposerDraft(target)?.codexContextWindowOverride).toBe(value);
      store.setModelSelection(target, createModelSelection(CLAUDE_AGENT_INSTANCE, "claude-test"));
      expect(store.getComposerDraft(target)?.codexContextWindowOverride).toBe(value);
      store.applyStickyState(peer, defaults);
      expect(store.getComposerDraft(peer)?.codexContextWindowOverride).toBeUndefined();
      expect(
        useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]?.options,
      ).toBeUndefined();
    }
    for (const invalid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      store.setCodexContextWindowOverride(target, invalid);
      expect(store.getComposerDraft(target)?.codexContextWindowOverride).toBeNull();
    }
    resetComposerDraftStore();
  });
  it("does not freeze a project account's live default into new draft metadata", () => {
    resetComposerDraftStore();
    const target = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("project-limit-chat"));
    const projectInstance = ProviderInstanceId.make("claude-project");
    const peerInstance = ProviderInstanceId.make("claude-peer");
    const defaults = deriveNewChatComposerDefaults({
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [CODEX_INSTANCE]: { driver: CODEX_DRIVER, defaultMaxConcurrentSubagents: 3 },
        [projectInstance]: { driver: CLAUDE_AGENT_DRIVER, defaultMaxConcurrentSubagents: 20 },
        [peerInstance]: { driver: CLAUDE_AGENT_DRIVER, defaultMaxConcurrentSubagents: 64 },
      },
    });
    const store = useComposerDraftStore.getState();
    store.applyStickyState(target, defaults);
    expect(store.getComposerDraft(target)?.subagentLimits).toBeUndefined();
    // Both explicit reset and remembered numeric intent remain untouched.
    store.setSubagentLimits(target, {});
    store.applyStickyState(target, defaults);
    expect(store.getComposerDraft(target)?.subagentLimits).toEqual({});
    store.setSubagentLimits(target, { claude: 8 });
    store.applyStickyState(target, defaults);
    expect(store.getComposerDraft(target)?.subagentLimits).toEqual({ claude: 8 });
    resetComposerDraftStore();
  });

  it("leaves fresh drafts inheriting live account defaults and preserves old explicit numbers", () => {
    resetComposerDraftStore();
    const target = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("new-limit-chat"));
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultProviderInstanceId: CODEX_INSTANCE,
      providerInstances: {
        [CODEX_INSTANCE]: { driver: CODEX_DRIVER, defaultMaxConcurrentSubagents: 12 },
      },
    };
    const store = useComposerDraftStore.getState();
    store.applyStickyState(target, deriveNewChatComposerDefaults(settings));
    expect(store.getComposerDraft(target)?.subagentLimits).toBeUndefined();
    store.applyStickyState(
      target,
      deriveNewChatComposerDefaults({
        ...settings,
        providerInstances: {
          [CODEX_INSTANCE]: { driver: CODEX_DRIVER, defaultMaxConcurrentSubagents: 24 },
        },
      }),
    );
    expect(store.getComposerDraft(target)?.subagentLimits).toBeUndefined();
    // Historical copied numbers have no provenance and must be treated as
    // explicit overrides until the user deliberately resets them.
    store.setSubagentLimits(target, { codex: 12 });
    store.applyStickyState(target, deriveNewChatComposerDefaults(settings));
    store.setModelSelection(target, createModelSelection(CLAUDE_AGENT_INSTANCE, "claude-test"));
    expect(store.getComposerDraft(target)?.subagentLimits).toEqual({ codex: 12 });
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]?.options,
    ).toBeUndefined();
  });

  it("round-trips two driver choices and an empty reset even without content", () => {
    resetComposerDraftStore();
    const target = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("persisted-limit-chat"));
    const store = useComposerDraftStore.getState();
    const options = useComposerDraftStore.persist.getOptions();
    for (const limits of [{ codex: 12, claude: 20 }, {}]) {
      store.setSubagentLimits(target, limits);
      const persisted = options.partialize!(useComposerDraftStore.getState());
      useComposerDraftStore.setState(
        options.merge!(JSON.parse(JSON.stringify(persisted)), useComposerDraftStore.getState()),
      );
      expect(store.getComposerDraft(target)?.subagentLimits).toEqual(limits);
    }
    store.setSubagentLimits(target, { codex: 65 });
    expect(store.getComposerDraft(target)?.subagentLimits).toEqual({});
    resetComposerDraftStore();
  });
  it("returns null when nothing is configured", () => {
    expect(deriveNewChatComposerDefaults(DEFAULT_UNIFIED_SETTINGS)).toBeNull();
  });

  it("builds defaults from configured provider instances", () => {
    const defaults = deriveNewChatComposerDefaults({
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultProviderInstanceId: CODEX_INSTANCE,
      providerInstances: {
        [CODEX_INSTANCE]: {
          driver: CODEX_DRIVER,
          defaultModel: "gpt-5.6-sol",
          defaultModelOptions: [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: true },
          ],
        },
      },
    });

    expect(defaults).toEqual({
      activeProvider: "codex",
      modelSelectionByProvider: {
        codex: createModelSelection(CODEX_INSTANCE, "gpt-5.6-sol", [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ]),
      },
    });
  });

  it("resolves a built-in default provider without an instance envelope", () => {
    const defaults = deriveNewChatComposerDefaults({
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultProviderInstanceId: CODEX_INSTANCE,
    });

    expect(defaults).toEqual({
      activeProvider: "codex",
      modelSelectionByProvider: {},
    });
  });

  it("retains an explicitly assigned external account over sticky state through disable", () => {
    const id = ProviderInstanceId.make("lantern");
    const defaults = deriveNewChatComposerDefaults({
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultProviderInstanceId: id,
      providerInstances: {
        [id]: {
          driver: ProviderDriverKind.make(id),
          enabled: false,
          config: { pluginId: id, protocol: "acp" },
          defaultModel: "exact",
        },
      },
    });
    expect(defaults).toEqual({
      activeProvider: id,
      modelSelectionByProvider: { [id]: { instanceId: id, model: "exact" } },
    });
  });
  it("ignores disabled instances and a stale default provider", () => {
    const customInstance = ProviderInstanceId.make("codex_personal");
    const defaults = deriveNewChatComposerDefaults({
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultProviderInstanceId: customInstance,
      providerInstances: {
        [customInstance]: {
          driver: CODEX_DRIVER,
          enabled: false,
          defaultModel: "gpt-5.6-sol",
        },
      },
    });

    expect(defaults).toBeNull();
  });
});

describe("composerDraftStore provider-scoped option updates", () => {
  const threadId = ThreadId.make("thread-provider");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("keeps a saved Muse model across sign-out without substituting another provider’s default", () => {
    const instanceId = ProviderInstanceId.make("muse_studio");
    const driver = ProviderDriverKind.make("muse");
    const read = (signedIn: boolean) =>
      deriveEffectiveComposerModelState({
        draft: null,
        selectedProvider: driver,
        selectedInstanceId: instanceId,
        threadModelSelection: createModelSelection(instanceId, "muse-ember-1.1"),
        projectModelSelection: null,
        settings: DEFAULT_UNIFIED_SETTINGS,
        providers: [
          {
            driver,
            instanceId,
            enabled: true,
            installed: true,
            version: "1.5.1",
            status: signedIn ? "ready" : "warning",
            checkedAt: "2026-12-20T12:00:00.000Z",
            auth: { status: signedIn ? "authenticated" : "unauthenticated" },
            models: signedIn
              ? [{ slug: "replacement", name: "Replacement", isCustom: false, capabilities: {} }]
              : [],
            skills: [],
            slashCommands: [],
          },
        ],
      }).selectedModel;
    expect(read(false)).toBe("muse-ember-1.1");
    expect(read(true)).toBe("replacement");
  });

  it("keeps Persistent on its saved model and account across hydration and model-only edits", () => {
    const store = useComposerDraftStore.getState();
    const model = "gpt-6.3-astra";
    const options = toSelections({ reasoningEffort: "persistent", fastMode: false });
    const threadModelSelection = createModelSelection(CODEX_ZKM_INSTANCE, model, options);
    const readSelection = (selectedInstanceId: ProviderInstanceId) =>
      deriveEffectiveComposerModelState({
        draft: draftFor(threadId, TEST_ENVIRONMENT_ID),
        providers: [],
        selectedProvider: CODEX_DRIVER,
        selectedInstanceId,
        threadModelSelection,
        projectModelSelection: null,
        settings: DEFAULT_UNIFIED_SETTINGS,
      }).modelOptions?.[selectedInstanceId];
    expect(readSelection(CODEX_ZKM_INSTANCE)).toEqual(options);
    expect(readSelection(CODEX_INSTANCE)).toBeUndefined();

    const switchModel = (slug: string) =>
      store.setModelSelection(threadRef, createModelSelection(CODEX_ZKM_INSTANCE, slug));
    // First exercise a model-only draft falling through to thread settings.
    switchModel("gpt-6.2-sol");
    expect(readSelection(CODEX_ZKM_INSTANCE)).toEqual(toSelections({ fastMode: false }));
    // A draft with its own options must not rebind them to a new model either.
    store.setModelSelection(threadRef, threadModelSelection);
    switchModel(model);
    expect(readSelection(CODEX_ZKM_INSTANCE)).toEqual(options);
    switchModel("gpt-6.2-sol");
    expect(readSelection(CODEX_ZKM_INSTANCE)).toEqual(toSelections({ fastMode: false }));
  });

  it("keeps persisted custom-instance effort when another Codex draft bucket exists", () => {
    const customThreadSelection = createModelSelection(
      CODEX_ZKM_INSTANCE,
      "gpt-5.6-sol",
      toSelections({ reasoningEffort: "ultra" }),
    );
    const resolved = deriveEffectiveComposerModelState({
      draft: {
        activeProvider: CODEX_ZKM_INSTANCE,
        modelSelectionByProvider: {
          [CODEX_INSTANCE]: createModelSelection(
            CODEX_INSTANCE,
            "gpt-5.6-sol",
            toSelections({ reasoningEffort: "low" }),
          ),
        },
      },
      providers: [],
      selectedProvider: CODEX_DRIVER,
      selectedInstanceId: CODEX_ZKM_INSTANCE,
      threadModelSelection: customThreadSelection,
      projectModelSelection: null,
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: {
          [CODEX_ZKM_INSTANCE]: {
            driver: CODEX_DRIVER,
            enabled: true,
          },
        },
      },
    });

    expect(resolved.selectedModel).toBe("gpt-5.6-sol");
    expect(resolved.modelOptions?.[CODEX_ZKM_INSTANCE]).toEqual(
      toSelections({ reasoningEffort: "ultra" }),
    );
    expect(resolved.modelOptions?.[CODEX_INSTANCE]).toEqual(
      toSelections({ reasoningEffort: "low" }),
    );
  });

  it.each([CODEX_INSTANCE, CODEX_ZKM_INSTANCE])(
    "keeps an explicit %s draft model while provider snapshots hydrate",
    (instanceId) => {
      const draftSelection = createModelSelection(instanceId, "gpt-5.6-sol");
      expect(
        deriveEffectiveComposerModelState({
          draft: {
            activeProvider: instanceId,
            modelSelectionByProvider: { [instanceId]: draftSelection },
          },
          providers: [],
          selectedProvider: CODEX_DRIVER,
          selectedInstanceId: instanceId,
          threadModelSelection: createModelSelection(instanceId, "gpt-6-astra"),
          projectModelSelection: null,
          settings: DEFAULT_UNIFIED_SETTINGS,
        }).selectedModel,
      ).toBe("gpt-5.6-sol");
    },
  );

  it("writes trait changes to the exact configured provider instance", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(
      threadRef,
      createModelSelection(
        CODEX_ZKM_INSTANCE,
        "gpt-5.6-sol",
        toSelections({ reasoningEffort: "low" }),
      ),
    );

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "ultra" }),
      {
        instanceId: CODEX_ZKM_INSTANCE,
        model: "gpt-5.6-sol",
        persistSticky: true,
      },
    );

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.modelSelectionByProvider[CODEX_ZKM_INSTANCE]).toEqual(
      createModelSelection(
        CODEX_ZKM_INSTANCE,
        "gpt-5.6-sol",
        toSelections({ reasoningEffort: "ultra" }),
      ),
    );
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]).toBeUndefined();
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_ZKM_INSTANCE],
    ).toEqual(
      createModelSelection(
        CODEX_ZKM_INSTANCE,
        "gpt-5.6-sol",
        toSelections({ reasoningEffort: "ultra" }),
      ),
    );
  });

  it("retains off-provider option memory without changing the active selection", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(
      threadRef,
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "medium",
      }),
    );
    store.setProviderModelOptions(threadRef, CLAUDE_AGENT_DRIVER, toSelections({ effort: "max" }));
    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", { reasoningEffort: "medium" }),
    );
    expect(draft?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]?.options).toEqual(
      createModelSelection(
        CLAUDE_AGENT_INSTANCE,
        "claude-opus-4-6",
        toSelections({ effort: "max" }),
      ).options,
    );
    expect(draft?.activeProvider).toBe("codex");
  });
});

// ---------------------------------------------------------------------------
// createDebouncedStorage
// ---------------------------------------------------------------------------

function createMockStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((name: string) => store.get(name) ?? null),
    setItem: vi.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    removeItem: vi.fn((name: string) => {
      store.delete(name);
    }),
  };
}

describe("createDebouncedStorage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delegates getItem immediately", () => {
    const base = createMockStorage();
    base.getItem.mockReturnValueOnce("value");
    const storage = createDebouncedStorage(base);

    expect(storage.getItem("key")).toBe("value");
    expect(base.getItem).toHaveBeenCalledWith("key");
  });

  it("does not write to base storage until the debounce fires", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    expect(base.setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(299);
    expect(base.setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(base.setItem).toHaveBeenCalledWith("key", "v1");
  });

  it("only writes the last value when setItem is called rapidly", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.setItem("key", "v2");
    storage.setItem("key", "v3");

    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledWith("key", "v3");
  });

  it("removeItem cancels a pending setItem write", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.removeItem("key");

    vi.advanceTimersByTime(300);
    expect(base.setItem).not.toHaveBeenCalled();
    expect(base.removeItem).toHaveBeenCalledWith("key");
  });

  it("flush writes the pending value immediately", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    expect(base.setItem).not.toHaveBeenCalled();

    storage.flush();
    expect(base.setItem).toHaveBeenCalledWith("key", "v1");

    // Timer should be cancelled; no duplicate write.
    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
  });

  it("flush is a no-op when nothing is pending", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.flush();
    expect(base.setItem).not.toHaveBeenCalled();
  });

  it("flush after removeItem is a no-op", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.removeItem("key");
    storage.flush();

    expect(base.setItem).not.toHaveBeenCalled();
  });

  it("setItem works normally after removeItem cancels a pending write", () => {
    const base = createMockStorage();
    const storage = createDebouncedStorage(base);

    storage.setItem("key", "v1");
    storage.removeItem("key");
    storage.setItem("key", "v2");

    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledWith("key", "v2");
  });
});

describe("composerDraftStore migration and cross-driver fallback", () => {
  beforeEach(() => {
    resetComposerDraftStore();
  });

  it.each([3, 7])(
    "migrates v%i sticky selections, plain-object options, null entries, and missing instanceId to v8",
    (version) => {
      const threadKey = scopedThreadKey(
        scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`thread-v${version}`)),
      );
      const persistOptions = useComposerDraftStore.persist.getOptions();
      const rawPersisted = {
        draftsByThreadKey: {
          [threadKey]: {
            prompt: "hello",
            attachments: [],
            activeProvider: "claudeAgent",
            modelSelectionByProvider: {
              codex: {
                provider: "codex",
                model: "gpt-5.3-codex",
                options: { reasoningEffort: "high", fastMode: true },
              },
              claudeAgent: {
                model: "claude-opus-4-6",
                options: { effort: "max" },
              },
              gemini: null,
              broken: "not-an-object",
            },
          },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        stickyActiveProvider: "codex",
        stickyModelSelectionByProvider: {
          codex: {
            provider: "codex",
            model: "gpt-5.4",
            options: { reasoningEffort: "medium" },
          },
          externalDriver: {
            model: "external-model",
            options: { thinking: true },
          },
          stale: null,
        },
      };

      type PersistedComposerStateShape = {
        readonly stickyActiveProvider?: unknown;
        readonly stickyModelSelectionByProvider?: unknown;
        readonly draftsByThreadKey?: Record<
          string,
          { readonly modelSelectionByProvider?: unknown }
        >;
      };
      const migrated = persistOptions.migrate!(rawPersisted, version);
      const merged = persistOptions.merge!(migrated, useComposerDraftStore.getState());
      useComposerDraftStore.setState(merged);
      const partialized = persistOptions.partialize!(
        useComposerDraftStore.getState(),
      ) as PersistedComposerStateShape;

      expect(merged.stickyActiveProvider).toBe("codex");
      expect(merged.stickyModelSelectionByProvider).toEqual({
        codex: {
          instanceId: "codex",
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "medium" }],
        },
        externalDriver: {
          instanceId: "externalDriver",
          model: "external-model",
          options: [{ id: "thinking", value: true }],
        },
      });
      expect(merged.draftsByThreadKey[threadKey]?.modelSelectionByProvider).toEqual({
        codex: {
          instanceId: "codex",
          model: "gpt-5.3-codex",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: true },
          ],
        },
        claudeAgent: {
          instanceId: "claudeAgent",
          model: "claude-opus-4-6",
          options: [{ id: "effort", value: "max" }],
        },
      });
      expect(partialized.stickyActiveProvider).toBe("codex");
      expect(partialized.stickyModelSelectionByProvider).toEqual(
        merged.stickyModelSelectionByProvider,
      );
      expect(partialized.draftsByThreadKey?.[threadKey]?.modelSelectionByProvider).toEqual(
        merged.draftsByThreadKey[threadKey]?.modelSelectionByProvider,
      );
    },
  );

  it("defensively hydrates v8 payloads with non-array options, null entries, and missing instanceId", () => {
    const threadKey = scopedThreadKey(
      scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-v8-legacy-shape")),
    );
    const persistOptions = useComposerDraftStore.persist.getOptions();
    const rawV8 = {
      draftsByThreadKey: {
        [threadKey]: {
          prompt: "v8",
          attachments: [],
          activeProvider: "codex",
          modelSelectionByProvider: {
            codex: {
              model: "gpt-5.4",
              options: { fastMode: true },
            },
            broken: null,
          },
        },
      },
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyActiveProvider: "claudeAgent",
      stickyModelSelectionByProvider: {
        claudeAgent: {
          provider: "claudeAgent",
          model: "claude-opus-4-6",
          options: { effort: "max" },
        },
        broken: null,
      },
    };

    type PersistedComposerStateShape = {
      readonly stickyModelSelectionByProvider?: unknown;
    };
    const merged = persistOptions.merge!(rawV8, useComposerDraftStore.getState());
    useComposerDraftStore.setState(merged);
    const partialized = persistOptions.partialize!(
      useComposerDraftStore.getState(),
    ) as PersistedComposerStateShape;

    expect(merged.draftsByThreadKey[threadKey]?.modelSelectionByProvider).toEqual({
      codex: {
        instanceId: "codex",
        model: "gpt-5.4",
        options: [{ id: "fastMode", value: true }],
      },
    });
    expect(merged.stickyModelSelectionByProvider).toEqual({
      claudeAgent: {
        instanceId: "claudeAgent",
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "max" }],
      },
    });
    expect(partialized.stickyModelSelectionByProvider).toEqual(
      merged.stickyModelSelectionByProvider,
    );
  });

  it("migrates legacy v2 sticky fields when v3+ sticky keys are absent", () => {
    const persistOptions = useComposerDraftStore.persist.getOptions();
    const rawV2 = {
      draftsByThreadId: {},
      draftThreadsByThreadId: {},
      stickyProvider: "codex",
      stickyModel: "gpt-5.3-codex",
      stickyModelOptions: { codex: { reasoningEffort: "high" } },
    };

    type PersistedComposerStateShape = {
      readonly stickyActiveProvider?: unknown;
      readonly stickyModelSelectionByProvider?: unknown;
    };
    const migrated = persistOptions.migrate!(rawV2, 2) as PersistedComposerStateShape;
    expect(migrated.stickyActiveProvider).toBe("codex");
    expect(migrated.stickyModelSelectionByProvider).toEqual({
      codex: {
        instanceId: "codex",
        model: "gpt-5.3-codex",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    });
  });

  it("does not let a disabled driver threadModelSelection shadow the fallback instance defaultModel", () => {
    const codexWork = ProviderInstanceId.make("codex_work");
    const claudePersonal = ProviderInstanceId.make("claude_personal");
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexWork]: {
          driver: CODEX_DRIVER,
          enabled: true,
          defaultModel: "gpt-6.2-sol",
        },
        [claudePersonal]: {
          driver: CLAUDE_AGENT_DRIVER,
          enabled: false,
          defaultModel: "claude-opus-4-6",
        },
      },
    };
    const codexProvider = {
      instanceId: codexWork,
      driver: CODEX_DRIVER,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: {} },
        { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    };

    for (const threadInstance of [CLAUDE_AGENT_INSTANCE, claudePersonal]) {
      for (const providers of [[], [codexProvider]]) {
        const resolved = deriveEffectiveComposerModelState({
          draft: null,
          providers,
          selectedProvider: CODEX_DRIVER,
          selectedInstanceId: codexWork,
          threadModelSelection: createModelSelection(threadInstance, "claude-opus-4-6"),
          projectModelSelection: createModelSelection(CLAUDE_AGENT_INSTANCE, "claude-opus-4-6"),
          settings,
        });
        expect(resolved.selectedModel).toBe("gpt-6.2-sol");
      }
    }

    const sameDriverResolved = deriveEffectiveComposerModelState({
      draft: null,
      providers: [codexProvider],
      selectedProvider: CODEX_DRIVER,
      selectedInstanceId: codexWork,
      threadModelSelection: createModelSelection(CODEX_INSTANCE, "gpt-6-astra"),
      projectModelSelection: null,
      settings,
    });
    expect(sameDriverResolved.selectedModel).toBe("gpt-6-astra");
  });

  it("defers server model reconciliation while the active session belongs to a different instance", () => {
    const geminiInstance = ProviderInstanceId.make("gemini");
    expect(
      canReconcileComposerModelSelectionWithSession({
        sessionInstanceId: null,
        targetInstanceId: geminiInstance,
      }),
    ).toBe(true);
    expect(
      canReconcileComposerModelSelectionWithSession({
        sessionInstanceId: undefined,
        targetInstanceId: geminiInstance,
      }),
    ).toBe(true);
    expect(
      canReconcileComposerModelSelectionWithSession({
        sessionInstanceId: CODEX_INSTANCE,
        targetInstanceId: geminiInstance,
      }),
    ).toBe(false);
    expect(
      canReconcileComposerModelSelectionWithSession({
        sessionInstanceId: geminiInstance,
        targetInstanceId: geminiInstance,
      }),
    ).toBe(true);
  });

  it("reconciles matching expected model selections and preserves newer local picks", () => {
    const threadRef = scopeThreadRef(
      EnvironmentId.make("env-1"),
      ThreadId.make("thread-reconcile"),
    );
    const threadKey = scopedThreadKey(threadRef);
    const geminiInstance = ProviderInstanceId.make("gemini");
    const geminiSelection = createModelSelection(geminiInstance, "gemini-pro-orchestrator-neon");
    const claudeSelection = createModelSelection(CLAUDE_AGENT_INSTANCE, "claude-opus-4-6");

    useComposerDraftStore.getState().setPrompt(threadRef, "keep me");
    useComposerDraftStore.getState().setModelSelection(threadRef, geminiSelection);
    useComposerDraftStore
      .getState()
      .reconcileServerModelSelection(
        threadRef,
        createModelSelection(geminiInstance, "gemini-pro-orchestrator-neon", []),
      );
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.activeProvider,
    ).toBeNull();
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.modelSelectionByProvider,
    ).toEqual({});

    useComposerDraftStore.getState().setModelSelection(threadRef, claudeSelection);
    useComposerDraftStore.getState().reconcileServerModelSelection(threadRef, geminiSelection);
    expect(useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.activeProvider).toBe(
      CLAUDE_AGENT_INSTANCE,
    );
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.modelSelectionByProvider[
        CLAUDE_AGENT_INSTANCE
      ],
    ).toEqual(claudeSelection);

    useComposerDraftStore.getState().reconcileServerModelSelection(threadRef);
    expect(
      useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.activeProvider,
    ).toBeNull();
    expect(useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.prompt).toBe("keep me");
  });
});
