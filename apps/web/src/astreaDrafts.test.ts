import { createDeferredPromise } from "./lib/deferredPromise";
import { scopedThreadKey, scopeThreadRef } from "@cafecode/client-runtime";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type AstreaDraftInput,
  type AstreaDraftResult,
  type ServerProvider,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AstreaDraftSession,
  beginAstreaSubmission,
  bindAstreaDraft,
  flushAstreaDraft,
} from "./astreaDrafts";
import { createAstreaAccountWatcher, retireAstreaAccount } from "./astreaPrivacy";
import { queueEditBackupKey, useComposerDraftStore } from "./composerDraftStore";

const environmentId = EnvironmentId.make("native-remote");
const threadId = ThreadId.make("native-chat");
const instanceId = ProviderInstanceId.make("personal");
const ref = scopeThreadRef(environmentId, threadId);
const key = scopedThreadKey(ref);
const owner = { environmentId, threadId, instanceId, contentScope: "synthetic-scope" };
const store = () => useComposerDraftStore.getState();
const persistence = () => useComposerDraftStore.persist.getOptions();
const saved = () => persistence().partialize!(store());
const blank = (): AstreaDraftResult => ({ revision: 0, draft: null });
type Slot = AstreaDraftInput["slot"];
const sessions: AstreaDraftSession[] = [];
function fixture() {
  const rows: Record<Slot, AstreaDraftResult> = { draft: blank(), queueBackup: blank() };
  const rpc = vi.fn(async (input: AstreaDraftInput): Promise<AstreaDraftResult> => {
    expect(input.contentScope).toBe(owner.contentScope);
    expect(input.threadId).toBe(threadId);
    expect(input.instanceId).toBe(instanceId);
    const current = rows[input.slot];
    if (input.action === "load") return current;
    if (current.revision !== input.revision) throw new Error("conflict");
    const next = {
      revision: input.revision + 1,
      draft: input.action === "save" ? input.draft : null,
    };
    rows[input.slot] = next;
    return next;
  });
  const open = async () => {
    bindAstreaDraft(key, instanceId, owner.contentScope);
    const session = new AstreaDraftSession(key, owner, rpc);
    sessions.push(session);
    await session.open();
    return session;
  };
  return { rows, rpc, open };
}
function reload() {
  const snapshot = JSON.parse(JSON.stringify(saved()));
  useComposerDraftStore.setState(persistence().merge!(snapshot, store()));
}
beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
});
afterEach(() => {
  sessions.splice(0).forEach((session) => session.close());
  vi.useRealTimers();
});

describe("AstreaAI encrypted drafts", () => {
  it("keeps text, selected commands, media and offline queue editing backups out of the browser projection", async () => {
    const { rows, open } = fixture();
    const session = await open();
    store().setPrompt(ref, "original private text");
    store().setAxiomWebEnabled(ref, true, instanceId);
    store().setFiles(ref, [
      {
        id: "doc",
        environmentId,
        targetThreadId: threadId,
        status: "ready",
        name: "private.pdf",
        sizeBytes: 3,
        mimeType: "application/pdf",
        attachment: {
          type: "file",
          id: "astrea_doc",
          name: "private.pdf",
          sizeBytes: 3,
          mimeType: "application/pdf",
        },
      },
    ]);
    expect(await session.flush()).toBe(true);
    const original = rows.draft.draft;
    expect(original?.attachments[0]).toMatchObject({ id: "astrea_doc", name: "private.pdf" });
    expect(
      store().beginQueueEdit(ref, "private-item", {
        prompt: "/help secret-question",
        images: [],
        files: [],
        modelSelection: { instanceId, model: "model" },
        axiomCommand: { name: "help" },
        axiomWebEnabled: false,
        axiomMcpRevision: 5,
        queueEditingRevision: 2,
      }),
    ).toBe(true);
    expect(await session.flush()).toBe(true);
    expect(rows.queueBackup.draft).toEqual(original);
    expect(rows.draft.draft).toMatchObject({
      prompt: "/help secret-question",
      queueEditingItemId: "private-item",
      queueEditingRevision: 2,
      axiomMcpRevision: 5,
      axiomCommand: { name: "help" },
    });
    const serialized = JSON.stringify(saved());
    expect(serialized).toContain('"nativeInstanceId":"personal"');
    for (const privateValue of [
      "original private text",
      "private.pdf",
      "astrea_doc",
      "secret-question",
      "private-item",
      "axiomCommand",
      "axiomMcpRevision",
      "synthetic-scope",
      "queue-edit-backup",
    ])
      expect(serialized).not.toContain(privateValue);
    session.close();
    reload();
    expect(store().getComposerDraft(ref)?.prompt).toBe("");
    const reopened = await open();
    expect(store().getComposerDraft(ref)).toMatchObject({
      prompt: "/help secret-question",
      queueEditingItemId: "private-item",
      queueEditingRevision: 2,
      axiomWebEnabled: false,
      axiomMcpRevision: 5,
    });
    store().finishQueueEdit(ref);
    expect(store().getComposerDraft(ref)).toMatchObject({
      prompt: "original private text",
      axiomWebEnabled: true,
    });
    expect(await reopened.flush()).toBe(true);
    expect(rows.queueBackup.draft).toBeNull();
    expect(rows.draft.draft).toEqual(original);
  });

  it("retains an upload that finishes after the pane closes without writing any file handles locally", async () => {
    const { open, rows } = fixture();
    const session = await open();
    const leave = session.listen(() => {});
    store().setPrompt(ref, "private caption");
    const attachment = {
      type: "file",
      id: "astrea_doc",
      name: "private.pdf",
      sizeBytes: 3,
      mimeType: "application/pdf",
    } as const;
    store().setFiles(ref, [
      { ...attachment, targetThreadId: threadId, environmentId, status: "uploading" },
    ]);
    leave();
    await Promise.resolve();
    store().updateFile(ref, attachment.id, { status: "ready", attachment });
    await vi.waitFor(() => expect(rows.draft.draft?.attachments[0]).toEqual(attachment));
    expect(JSON.stringify(saved())).not.toContain("private.pdf");
  });

  it("does not resurrect a cleared draft after a failed delete and retry", async () => {
    const { open, rows, rpc } = fixture();
    const session = await open();
    store().setPrompt(ref, "clear me");
    await session.flush();
    rpc.mockRejectedValueOnce(new Error("disconnected"));
    store().clearComposerContent(ref);
    expect(await session.flush()).toBe(false);
    const retry = await open();
    expect(await retry.flush()).toBe(true);
    expect(store().getComposerDraft(ref)?.prompt).toBe("");
    expect(rows.draft.draft).toBeNull();
  });

  it("coalesces in-flight edits and preserves the draft until an acknowledged send", async () => {
    const { rpc, rows, open } = fixture();
    const session = await open();
    const deferred = createDeferredPromise<AstreaDraftResult>();
    rpc.mockImplementationOnce(async (input) => {
      if (input.action !== "save") throw Error();
      rows.draft = { draft: input.draft, revision: 1 };
      return deferred.promise;
    });
    store().setPrompt(ref, "edited [sec:synthetic-secret]");
    const writing = session.flush();
    await vi.waitFor(() => expect(rpc.mock.calls.length).toBe(3));
    expect(rows.draft.draft?.prompt).toBe("edited ");
    store().setPrompt(ref, "second");
    store().setPrompt(ref, "latest");
    deferred.resolve(rows.draft);
    expect(await writing).toBe(true);
    expect(rpc.mock.calls.filter(([input]) => input.action === "save")).toHaveLength(2);
    expect(rows.draft.draft?.prompt).toBe("latest");
    const cancel = beginAstreaSubmission(ref);
    expect(await cancel?.(false)).toBe(true);
    expect(rows.draft.draft?.prompt).toBe("latest");
    const accept = beginAstreaSubmission(ref);
    store().clearComposerContent(ref);
    expect(await accept?.(true)).toBe(true);
    expect(rows.draft).toEqual({ revision: 3, draft: null });
  });

  it("clears exactly the submitted revision even if promotion disposes the old pane", async () => {
    const { rows, open } = fixture();
    const session = await open();
    store().setPrompt(ref, "promoting");
    expect(await flushAstreaDraft(ref)).toBe(true);
    const accept = beginAstreaSubmission(ref);
    session.close();
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    expect(await accept?.(true)).toBe(true);
    expect(rows.draft).toEqual({ revision: 2, draft: null });
  });

  it("does not replace newer remote content during conflict retry", async () => {
    const { rows, open } = fixture();
    const session = await open();
    store().setPrompt(ref, "unacknowledged");
    rows.draft = { revision: 2, draft: { prompt: "newer remote", attachments: [] } };
    expect(await session.flush()).toBe(false);
    const retried = await open();
    const listener = vi.fn();
    const close = retried.listen(listener);
    expect(listener).toHaveBeenCalledWith("conflict");
    expect(await retried.flush()).toBe(false);
    expect(rows.draft.draft?.prompt).toBe("newer remote");
    expect(store().getComposerDraft(ref)?.prompt).toBe("unacknowledged");
    close();
  });

  it("rejects stale account reads and clears both current and parked drafts on sign-out", async () => {
    const { rpc, open } = fixture();
    const deferred = createDeferredPromise<AstreaDraftResult>();
    rpc.mockImplementationOnce(() => deferred.promise);
    const opening = open();
    bindAstreaDraft(key, instanceId, "other-scope");
    deferred.resolve({ revision: 2, draft: { prompt: "other account private", attachments: [] } });
    await opening;
    expect(store().getComposerDraft(ref)?.prompt).toBe("");
    store().setPrompt(ref, "private");
    store().beginQueueEdit(ref, "queued", {
      prompt: "private edit",
      images: [],
      files: [],
      modelSelection: { instanceId, model: "model" },
    });
    const remote = scopeThreadRef(EnvironmentId.make("other"), threadId);
    store().setPrompt(remote, "other environment");
    retireAstreaAccount(environmentId, instanceId);
    expect(store().draftsByThreadKey[queueEditBackupKey(key)]).toBeUndefined();
    expect(store().getComposerDraft(ref)?.prompt).toBe("");
    expect(store().getComposerDraft(remote)?.prompt).toBe("other environment");
  });

  it("locks legacy content until consent and never writes to the old history", async () => {
    const { rpc, open } = fixture();
    rpc.mockResolvedValueOnce({ ...blank(), legacy: true });
    const session = await open();
    const listener = vi.fn();
    const close = session.listen(listener);
    expect(listener).toHaveBeenCalledWith("legacy");
    store().setPrompt(ref, "sensitive");
    expect(await session.flush()).toBe(false);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(saved())).not.toContain("sensitive");
    close();
  });

  it("retires on scope changes and credential expiry without polling or evicting on refresh", () => {
    vi.useFakeTimers();
    const now = Date.now();
    const provider: ServerProvider = {
      driver: ProviderDriverKind.make("axiom"),
      instanceId,
      enabled: true,
      installed: true,
      status: "ready",
      version: "fixture",
      checkedAt: new Date(now).toISOString(),
      models: [],
      skills: [],
      slashCommands: [],
      auth: {
        status: "authenticated",
        credentialExpiry: {
          source: "native-result",
          observedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 1000).toISOString(),
        },
      },
      contentStorage: "astrea-native",
      contentScope: "one",
    };
    const changed = vi.fn();
    const watcher = createAstreaAccountWatcher(changed);
    watcher.update(environmentId, [provider]);
    watcher.update(environmentId, [provider]);
    expect(changed).not.toHaveBeenCalled();
    watcher.update(environmentId, [{ ...provider, contentScope: "two" }]);
    expect(changed).toHaveBeenCalledExactlyOnceWith(environmentId, instanceId, true);
    vi.advanceTimersByTime(1001);
    expect(changed).toHaveBeenLastCalledWith(environmentId, instanceId, false);
    watcher.dispose();
  });
});
