import {
  saveAcknowledgedPolicyOverlay,
  type PolicyOverlayScope,
} from "../../lib/acknowledgedPolicyOverlay";
import { useLayoutEffect, useRef } from "react";
import type { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { validCodexContextWindowOverride, validCodexPostTurnPercent } from "@cafecode/contracts";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { useStore } from "../../store";
import { requireEnvironmentConnection } from "../../environments/runtime";
import { newCommandId } from "../../lib/utils";

const policyFields = ["codexContextWindowOverride", "codexPostTurnPercent"] as const;
type PolicyField = (typeof policyFields)[number];

/**
 * Each scalar can be edited alone, or both can be saved in one command. Give
 * each field its own bounded ACK bridge so a later edit to only one of them
 * neither retires the other nor mistakenly certifies its projection.
 */
export function useCodexContextWindowOverride(input: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly target: ComposerThreadTarget;
  readonly isServerThread: boolean;
  readonly supported: boolean;
}) {
  const latestKey = useRef(input.key);
  latestKey.current = input.key;
  const scopeRef = useRef<Record<PolicyField, PolicyOverlayScope> | null>(null);
  useLayoutEffect(() => {
    if (input.isServerThread && input.threadId) {
      // Reloaded renderer persistence has no surviving ACK owner. Local drafts
      // are different: their stored numeric/reset intent owns first bootstrap.
      useComposerDraftStore.getState().setCodexContextPolicy(input.target, {
        codexContextWindowOverride: undefined,
        codexPostTurnPercent: undefined,
      });
    }
    const scopes: Record<PolicyField, PolicyOverlayScope> = {
      codexContextWindowOverride: { active: true, dispose: null },
      codexPostTurnPercent: { active: true, dispose: null },
    };
    scopeRef.current = scopes;
    return () => {
      if (scopeRef.current === scopes) scopeRef.current = null;
      for (const field of policyFields) {
        scopes[field].active = false;
        scopes[field].dispose?.();
      }
    };
  }, [input.key, input.isServerThread, input.threadId, input.target]);

  return async (value: number | null | undefined, postTurnPercent?: number | null) => {
    if (value != null && (!input.supported || !validCodexContextWindowOverride(value)))
      throw new Error("Unsupported context override");
    if (postTurnPercent != null && !validCodexPostTurnPercent(postTurnPercent))
      throw new Error("Invalid post-turn compaction percentage");
    if (latestKey.current !== input.key) throw new Error("Chat selection changed");
    if (value === undefined && postTurnPercent === undefined) return;
    const patch = {
      ...(value !== undefined ? { codexContextWindowOverride: value } : {}),
      ...(postTurnPercent !== undefined ? { codexPostTurnPercent: postTurnPercent } : {}),
    };
    const store = useComposerDraftStore.getState();
    if (!input.isServerThread || !input.threadId) {
      store.setCodexContextPolicy(input.target, patch);
      return;
    }
    const scopes = scopeRef.current;
    if (!scopes) throw new Error("Chat no longer active");
    const threadId = input.threadId;
    const environment = () => useStore.getState().environmentStateById[input.environmentId];
    // One request, one command ID and one authoritative commit sequence, even
    // when both field subscriptions must bridge delayed server projections.
    const receipt = requireEnvironmentConnection(
      input.environmentId,
    ).client.orchestration.dispatchCommand({
      type: "thread.meta.update",
      commandId: newCommandId(),
      threadId,
      ...patch,
    });
    const saves: Promise<void>[] = [];
    for (const field of policyFields) {
      const requested = patch[field];
      if (requested === undefined) continue;
      const watermark =
        field === "codexContextWindowOverride"
          ? "codexContextPolicySequenceByThreadId"
          : "codexPostTurnPolicySequenceByThreadId";
      saves.push(
        saveAcknowledgedPolicyOverlay<number | null>({
          scope: scopes[field],
          isCurrent: () => scopeRef.current === scopes && latestKey.current === input.key,
          requested,
          readSequence: () => environment()?.[watermark]?.[threadId],
          readCanonical: () => environment()?.threadShellById[threadId]?.[field],
          readOverlay: () => store.getComposerDraft(input.target)?.[field],
          writeOverlay: (next) => store.setCodexContextPolicy(input.target, { [field]: next }),
          equal: Object.is,
          subscribe: (notify) => useStore.subscribe(notify),
          dispatch: () => receipt,
        }),
      );
    }
    await Promise.all(saves);
  };
}
