import { createDeferredPromise } from "./lib/deferredPromise";
import {
  FollowUpQueueItemId,
  type AstreaDraftContent,
  type AstreaDraftInput,
  type AstreaDraftResult,
  type EnvironmentId,
  type ProviderInstanceId,
  type ThreadId,
} from "@cafecode/contracts";
import * as Equal from "effect/Equal";
import { useLayoutEffect, useState } from "react";
import { composerFileFromAttachment, readyComposerFiles } from "./attachments/composerFiles";
import { redactCafeSecretsForPersistence } from "./cafeSecrets/draftRedaction";
import {
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  createEmptyThreadDraft,
  hydrateImagesFromPersisted,
  queueEditBackupKey,
  resolveComposerDraftKey,
  revokeOrphanedDraftPreviewUrls,
  useComposerDraftStore,
} from "./composerDraftStore";
import { requireEnvironmentConnection } from "./environments/runtime";
import {
  buildServerFollowUpUpdateAttachments,
  composerImagesFromQueuedFollowUp,
} from "./lib/serverFollowUpQueue";

type Slot = AstreaDraftInput["slot"];
export type AstreaDraftStatus = "loading" | "ready" | "locked" | "legacy" | "failed" | "conflict";
type DraftTransport = (input: AstreaDraftInput) => Promise<AstreaDraftResult>;

interface Destination {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly contentScope: string;
}

function sameAccount(draft: ComposerThreadDraftState | undefined, owner: Destination) {
  return (
    draft?.nativeInstanceId === owner.instanceId && draft.nativeContentScope === owner.contentScope
  );
}

export function hasComposerPayload(draft: ComposerThreadDraftState | null | undefined) {
  return (
    !!draft &&
    (draft.prompt.length > 0 ||
      draft.images.length > 0 ||
      draft.files.length > 0 ||
      !!draft.queueEditingItemId)
  );
}

function routingDraft(instanceId: ProviderInstanceId, draft?: ComposerThreadDraftState) {
  const selection = draft?.modelSelectionByProvider[instanceId];
  return {
    ...createEmptyThreadDraft(),
    nativeInstanceId: instanceId,
    activeProvider: instanceId,
    modelSelectionByProvider: selection ? { [instanceId]: selection } : {},
  };
}

/** Pin before any content setter or subscription can serialize this composer.
 * A sign-out or account switch retires the old payload, including parked edits. */
export function bindAstreaDraft(
  key: string,
  instanceId: ProviderInstanceId,
  contentScope: string | undefined,
) {
  useComposerDraftStore.setState((state) => {
    const previous = state.draftsByThreadKey[key];
    const backup = queueEditBackupKey(key);
    if (previous?.nativeInstanceId === instanceId && previous.nativeContentScope === contentScope)
      return state;
    const next = { ...state.draftsByThreadKey };
    const changed =
      previous?.nativeContentScope !== undefined ||
      (previous?.nativeInstanceId && previous.nativeInstanceId !== instanceId);
    const pin = (draft?: ComposerThreadDraftState): ComposerThreadDraftState => ({
      ...(draft && !changed ? draft : routingDraft(instanceId, draft)),
      activeProvider: instanceId,
      nativeInstanceId: instanceId,
      nativeContentScope: contentScope,
      nonPersistedImageIds: [],
      persistedAttachments: [],
    });
    next[key] = pin(previous);
    if (changed) delete next[backup];
    else if (next[backup]) next[backup] = pin(next[backup]);
    revokeOrphanedDraftPreviewUrls([previous, state.draftsByThreadKey[backup]], next);
    return { draftsByThreadKey: next };
  });
}

function restore(content: AstreaDraftContent, owner: Destination): ComposerThreadDraftState {
  const { instanceId, contentScope, environmentId, threadId } = owner;
  if (content.modelSelection && content.modelSelection.instanceId !== instanceId)
    throw new Error("Wrong account");
  const value: ComposerThreadDraftState = {
    ...routingDraft(instanceId),
    nativeContentScope: contentScope,
    prompt: content.prompt,
    modelSelectionByProvider: content.modelSelection
      ? { [instanceId]: content.modelSelection }
      : {},
    axiomWebEnabled: content.axiomWebEnabled,
    axiomCommand: content.axiomCommand,
    ...(content.queueEditingItemId
      ? {
          queueEditingItemId: content.queueEditingItemId,
          queueEditingOwner: {},
          axiomMcpRevision: content.axiomMcpRevision,
          ...(content.queueEditingRevision !== undefined
            ? { queueEditingRevision: content.queueEditingRevision }
            : {}),
        }
      : {}),
  };
  for (const attachment of content.attachments) {
    if ("id" in attachment && !attachment.id.startsWith("astrea_"))
      throw new Error("Invalid attachment owner");
    if (attachment.type === "file") {
      value.files.push(composerFileFromAttachment(environmentId, threadId, attachment));
    } else if ("dataUrl" in attachment) {
      const images = hydrateImagesFromPersisted([{ ...attachment, id: crypto.randomUUID() }]);
      if (!images.length) throw new Error("Invalid image");
      value.images.push(...images);
    } else {
      value.images.push(...composerImagesFromQueuedFollowUp(environmentId, [attachment]));
    }
  }
  return value;
}

function hasSavedState(
  draft: ComposerThreadDraftState | undefined,
): draft is ComposerThreadDraftState {
  return !!draft && (hasComposerPayload(draft) || draft.axiomWebEnabled === true);
}

const inFlight = new Map<string, AstreaDraftSession>();
const savedRevisions = new WeakMap<ComposerThreadDraftState, number>();
const editBases = new WeakMap<ComposerThreadDraftState, number>();
const sending = new Map<string, Promise<void>>();
const ownerKey = ({ environmentId, threadId, instanceId, contentScope }: Destination) =>
  JSON.stringify([environmentId, threadId, instanceId, contentScope]);

/** One serialized writer per mounted destination, shared by split panes.
 * Only references to the latest immutable drafts and one outgoing write are
 * retained. A stale async result cannot hydrate a different account. */
export class AstreaDraftSession {
  private readonly listeners = new Set<(status: AstreaDraftStatus) => void>();
  private detached = false;
  private readonly occupied = new Set<Slot>();
  private status: AstreaDraftStatus = "loading";
  private readonly revisions: Record<Slot, number> = { draft: 0, queueBackup: 0 };
  private readonly saved: Partial<Record<Slot, ComposerThreadDraftState>> = {};
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe?: () => void;
  private writing: Promise<boolean> | undefined;
  private opened = false;
  private readonly attachmentCache = new WeakMap<
    ComposerThreadDraftState["images"],
    Promise<AstreaDraftContent["attachments"]>
  >();

  constructor(
    readonly key: string,
    readonly owner: Destination,
    private readonly transport: DraftTransport,
  ) {}

  private update(status: AstreaDraftStatus) {
    this.status = status;
    this.listeners.forEach((listener) => listener(status));
  }

  private read(slot: Slot) {
    const drafts = useComposerDraftStore.getState().draftsByThreadKey;
    return drafts[slot === "draft" ? this.key : queueEditBackupKey(this.key)];
  }

  private current() {
    return sameAccount(this.read("draft"), this.owner) && inFlight.get(this.key) === this;
  }

  private address(slot: Slot) {
    const { instanceId, threadId, contentScope } = this.owner;
    return { instanceId, threadId, contentScope, slot };
  }

  async open() {
    inFlight.get(this.key)?.close();
    inFlight.set(this.key, this);
    this.update("loading");
    try {
      const pending = sending.get(ownerKey(this.owner));
      if (pending) await pending;
      if (!this.current()) return;
      const before = this.read("draft");
      const [draft, backup] = await Promise.all([
        this.transport({ ...this.address("draft"), action: "load" }),
        this.transport({ ...this.address("queueBackup"), action: "load" }),
      ]);
      if (!this.current()) return;
      if (draft.legacy || backup.legacy) {
        this.update("legacy");
        return;
      }
      this.revisions.draft = draft.revision;
      this.revisions.queueBackup = backup.revision;
      if (draft.draft) this.occupied.add("draft");
      if (backup.draft) this.occupied.add("queueBackup");
      const local = this.read("draft");
      // Never clobber a local edit that arrived during load (or an unacknowledged
      // edit from another pane) with an older copy on disk.
      if (local !== before && hasComposerPayload(local)) throw new Error("Conflicting draft");
      const clean = local && savedRevisions.has(local);
      const dirty = local && !clean && (editBases.has(local) || hasComposerPayload(local));
      let replay = false;
      if (local && dirty && (editBases.get(local) ?? 0) !== draft.revision) {
        // A lost response may be a committed write. Only accept a replay of
        // exactly our content; never overwrite a newer draft on another device.
        const pendingContent = hasSavedState(local) ? await this.encode(local) : null;
        replay = Equal.equals(pendingContent, draft.draft);
        if (!replay) {
          if (this.current()) this.update("conflict");
          return;
        }
      }
      if (!this.current()) return;
      const backupKey = queueEditBackupKey(this.key);
      if (replay || (draft.draft && !dirty) || clean) {
        const restored = draft.draft
          ? restore(draft.draft, this.owner)
          : {
              ...routingDraft(this.owner.instanceId, local),
              nativeContentScope: this.owner.contentScope,
            };
        const restoredBackup =
          restored.queueEditingItemId && backup.draft
            ? restore(backup.draft, this.owner)
            : undefined;
        const next = {
          ...useComposerDraftStore.getState().draftsByThreadKey,
          [this.key]: restored,
        };
        if (restoredBackup) next[backupKey] = restoredBackup;
        else delete next[backupKey];
        revokeOrphanedDraftPreviewUrls([local, this.read("queueBackup")], next);
        useComposerDraftStore.setState({ draftsByThreadKey: next });
        savedRevisions.set(restored, draft.revision);
        this.saved.draft = restored;
        if (restoredBackup) this.saved.queueBackup = restoredBackup;
      }
      this.opened = true;
      this.unsubscribe = useComposerDraftStore.subscribe((state, previous) => {
        if (
          state.draftsByThreadKey[this.key] !== previous.draftsByThreadKey[this.key] ||
          state.draftsByThreadKey[backupKey] !== previous.draftsByThreadKey[backupKey]
        )
          this.schedule();
      });
      this.update("ready");
      if ((dirty || hasSavedState(local)) && !this.saved.draft) this.schedule();
    } catch {
      if (this.current()) this.update("failed");
    }
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const current = this.read("draft");
    if (current && this.current()) {
      editBases.set(current, this.revisions.draft);
      this.timer = setTimeout(() => void this.flush().finally(() => this.closeIfDetached()), 300);
    } else if (this.detached) this.close();
  }

  private async encode(draft: ComposerThreadDraftState): Promise<AstreaDraftContent> {
    const { instanceId, threadId, environmentId } = this.owner;
    if (
      !sameAccount(draft, this.owner) ||
      (draft.activeProvider && draft.activeProvider !== instanceId)
    )
      throw new Error("Account changed");
    const files = readyComposerFiles(draft.files, environmentId, threadId);
    let images = this.attachmentCache.get(draft.images);
    if (!images) {
      images = buildServerFollowUpUpdateAttachments(draft.images, []).then((items) => {
        // Native drafts must never depend on provisional ordinary storage.
        if (!items.every((item) => item.type !== "image-upload"))
          throw new Error("Invalid attachment owner");
        return items;
      });
      this.attachmentCache.set(draft.images, images);
      void images.catch(() => this.attachmentCache.delete(draft.images));
    }
    const attachments = [...(await images), ...files];
    if (attachments.some((item) => "id" in item && !item.id.startsWith("astrea_")))
      throw new Error("Invalid attachment owner");
    return {
      prompt: redactCafeSecretsForPersistence(draft.prompt),
      attachments,
      modelSelection: draft.modelSelectionByProvider[instanceId],
      axiomWebEnabled: draft.axiomWebEnabled,
      axiomCommand: draft.axiomCommand,
      ...(draft.queueEditingItemId
        ? {
            queueEditingItemId: FollowUpQueueItemId.make(draft.queueEditingItemId),
            queueEditingRevision: draft.queueEditingRevision,
            axiomMcpRevision: draft.axiomMcpRevision,
          }
        : {}),
    };
  }

  private async write(slot: Slot, value: ComposerThreadDraftState | undefined) {
    if (!this.current() || this.saved[slot] === value) return;
    const revision = this.revisions[slot];
    const previous = this.saved[slot];
    // React reconciliation can replace the surrounding store record while
    // leaving every native field identical. Avoid creating phantom revisions.
    if (
      previous &&
      value &&
      previous.prompt === value.prompt &&
      previous.images === value.images &&
      previous.files === value.files &&
      previous.queueEditingItemId === value.queueEditingItemId &&
      previous.queueEditingRevision === value.queueEditingRevision &&
      previous.axiomWebEnabled === value.axiomWebEnabled &&
      previous.axiomCommand?.name === value.axiomCommand?.name &&
      (!value.queueEditingItemId || previous.axiomMcpRevision === value.axiomMcpRevision) &&
      Equal.equals(
        previous.modelSelectionByProvider[this.owner.instanceId],
        value.modelSelectionByProvider[this.owner.instanceId],
      )
    ) {
      this.saved[slot] = value;
      savedRevisions.set(value, revision);
      return;
    }
    const scope = { ...this.address(slot), revision };
    if (hasSavedState(value)) {
      const draft = await this.encode(value);
      if (!this.current()) return;
      const reply = await this.transport({ ...scope, action: "save", draft });
      if (reply.revision !== revision + 1) throw new Error("Stale draft");
      this.revisions[slot] = reply.revision;
      this.occupied.add(slot);
    } else if (this.occupied.has(slot)) {
      const reply = await this.transport({ ...scope, action: "delete" });
      if (reply.revision !== revision + 1) throw new Error("Stale draft");
      this.revisions[slot] = reply.revision;
      this.occupied.delete(slot);
    }
    if (value) {
      this.saved[slot] = value;
      savedRevisions.set(value, this.revisions[slot]);
    } else delete this.saved[slot];
  }

  // Thread promotion may dispose the draft pane before turn.start resolves.
  // Hold successor loads until the exact submitted revision is acknowledged.
  beginSubmission() {
    const id = ownerKey(this.owner);
    const captured = this.saved.draft;
    if (!this.current() || !captured || sending.has(id)) return;
    const revision = this.revisions.draft;
    const barrier = createDeferredPromise<void>();
    sending.set(id, barrier.promise);
    return async (accepted: boolean) => {
      try {
        if (!accepted) return true;
        if (this.current()) return await this.flush();
        if (this.read("draft") && this.read("draft") !== captured) return false;
        const scope = { ...this.address("draft"), revision };
        const reply = await this.transport(
          captured.axiomWebEnabled
            ? {
                ...scope,
                action: "save",
                draft: { prompt: "", attachments: [], axiomWebEnabled: true },
              }
            : { ...scope, action: "delete" },
        );
        return reply.revision === revision + 1;
      } catch {
        return false;
      } finally {
        sending.delete(id);
        barrier.resolve();
      }
    };
  }

  private async drain(): Promise<boolean> {
    while (this.current()) {
      const draft = this.read("draft");
      const backup = this.read("queueBackup");
      if (draft === this.saved.draft && backup === this.saved.queueBackup) return true;
      if ([draft, backup].some((value) => value?.files.some((file) => file.status !== "ready")))
        return false;
      // Save the parked composer before entering an edit. On cancel/save, restore
      // the main composer before retiring its backup.
      if (draft?.queueEditingItemId) await this.write("queueBackup", backup);
      await this.write("draft", draft);
      if (!draft?.queueEditingItemId) await this.write("queueBackup", backup);
    }
    return false;
  }

  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.current() || !this.opened) return Promise.resolve(false);
    if (!this.writing) {
      this.writing = this.drain()
        .then((ok) => {
          if (ok && this.current() && this.status !== "ready") this.update("ready");
          return ok;
        })
        .catch(() => {
          if (this.current()) this.update("failed");
          return false;
        })
        .finally(() => {
          this.writing = undefined;
        });
    }
    return this.writing;
  }

  private closeIfDetached() {
    if (!this.detached) return;
    // A provisional upload can complete after switching tabs. Keep the
    // scoped writer until its final status arrives and is acknowledged.
    const uploading = [this.read("draft"), this.read("queueBackup")].some((draft) =>
      draft?.files.some((file) => file.status === "uploading"),
    );
    // Upload completion can schedule a new write while an older flush settles.
    if (!this.current() || (!uploading && !this.timer && !this.writing)) this.close();
  }

  get bound() {
    return this.revisions.draft > 0 || this.revisions.queueBackup > 0 || !!this.writing;
  }

  close() {
    this.unsubscribe?.();
    clearTimeout(this.timer);
    if (inFlight.get(this.key) === this) inFlight.delete(this.key);
  }

  listen(listener: (status: AstreaDraftStatus) => void) {
    this.detached = false;
    this.listeners.add(listener);
    listener(this.status);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.detached = true;
        void this.flush().finally(() => this.closeIfDetached());
      }
    };
  }
}

export function hasBoundAstreaDraft(target: ComposerThreadTarget) {
  const key = resolveComposerDraftKey(useComposerDraftStore.getState(), target);
  return !!key && inFlight.get(key)?.bound === true;
}

export function beginAstreaSubmission(target: ComposerThreadTarget) {
  const state = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(state, target);
  return key ? inFlight.get(key)?.beginSubmission() : undefined;
}

export function flushAstreaDraft(target: ComposerThreadTarget): Promise<boolean> {
  const state = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(state, target);
  if (!key || !state.draftsByThreadKey[key]?.nativeInstanceId) return Promise.resolve(false);
  return inFlight.get(key)?.flush() ?? Promise.resolve(false);
}

export function useAstreaDraft(
  target: ComposerThreadTarget,
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  instanceId: ProviderInstanceId | undefined,
  contentScope: string | undefined,
) {
  const key = useComposerDraftStore((state) =>
    instanceId ? resolveComposerDraftKey(state, target) : null,
  );
  const [attempt, retry] = useState(0);
  const identity = JSON.stringify([
    key,
    environmentId,
    threadId,
    instanceId,
    contentScope,
    attempt,
  ]);
  const [result, setResult] = useState<{ identity: string; status: AstreaDraftStatus }>();
  useLayoutEffect(() => {
    if (!instanceId || !key) return;
    bindAstreaDraft(key, instanceId, contentScope);
    if (!threadId || !contentScope) return;
    const owner = { environmentId, threadId, instanceId, contentScope };
    const existing = inFlight.get(key);
    let session: AstreaDraftSession;
    if (
      existing &&
      existing.owner.threadId === threadId &&
      existing.owner.environmentId === environmentId &&
      existing.owner.instanceId === instanceId &&
      existing.owner.contentScope === contentScope
    ) {
      session = existing;
    } else {
      session = new AstreaDraftSession(key, owner, (input) =>
        requireEnvironmentConnection(environmentId).client.orchestration.astreaDraft(input),
      );
      void session.open();
    }
    const unlisten = session.listen((status) => setResult({ identity, status }));
    const save = () => void session.flush();
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", save);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", save);
      unlisten();
    };
  }, [identity, key, environmentId, instanceId, threadId, contentScope]);
  const status: AstreaDraftStatus = !instanceId
    ? "ready"
    : !key || !threadId || !contentScope
      ? "locked"
      : result?.identity === identity
        ? result.status
        : "loading";
  return {
    status,
    retry: () => {
      if (key) {
        inFlight.get(key)?.close();
        if (status === "conflict" && instanceId) {
          const before = useComposerDraftStore.getState().draftsByThreadKey;
          const backup = queueEditBackupKey(key);
          const next = {
            ...before,
            [key]: { ...routingDraft(instanceId), nativeContentScope: contentScope },
          };
          delete next[backup];
          revokeOrphanedDraftPreviewUrls([before[key], before[backup]], next);
          useComposerDraftStore.setState({ draftsByThreadKey: next });
        }
      }
      retry((value) => value + 1);
    },
  };
}
