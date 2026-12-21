import { useMemo } from "react";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, type RenderHookResult } from "vitest-browser-react";
import { scopeThreadRef } from "@cafecode/client-runtime";
import { useComposerDraftStore } from "../../composerDraftStore";
import { buildCodexContextWindowEditorKey } from "../../codexContextWindow";
import { useCodexContextWindowOverride } from "./useCodexContextWindowOverride";

const transport = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../environments/runtime", () => ({
  resolveEnvironmentHttpUrl: () => {
    throw new Error(
      "Context metadata fixtures never resolve attachments or contact an HTTP environment",
    );
  },
  requireEnvironmentConnection: (environmentId: string) => ({
    client: {
      orchestration: {
        dispatchCommand: (command: unknown) => transport.dispatch(environmentId, command),
      },
    },
  }),
}));
const local = EnvironmentId.make("context-hook-local");
const remote = EnvironmentId.make("context-hook-remote");
const threadId = ThreadId.make("same-chat-id");
const instanceId = ProviderInstanceId.make("codex");

type HookProps = { environmentId: EnvironmentId };

describe("Codex context ACK scope across environments and unmount", () => {
  let mounted:
    | RenderHookResult<ReturnType<typeof useCodexContextWindowOverride>, HookProps>
    | undefined;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = undefined;
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    transport.dispatch.mockReset();
  });
  it.each(["environment", "unmount"] as const)(
    "does not install a late ACK overlay after %s retirement",
    async (transition) => {
      let release!: (ack: { sequence: number }) => void;
      transport.dispatch.mockImplementation(
        () =>
          new Promise<{ sequence: number }>((resolve) => {
            release = resolve;
          }),
      );
      const onSettled = vi.fn();
      mounted = await renderHook(
        (props?: HookProps) => {
          const environmentId = props?.environmentId ?? local;
          const target = useMemo(() => scopeThreadRef(environmentId, threadId), [environmentId]);
          return useCodexContextWindowOverride({
            environmentId,
            threadId,
            target,
            isServerThread: true,
            supported: true,
            key: buildCodexContextWindowEditorKey({
              environmentId,
              threadId,
              draftId: null,
              instanceId,
              model: "gpt-5",
              isServerThread: true,
            }),
          });
        },
        { initialProps: { environmentId: local } },
      );
      void mounted.result.current(700_000).then(onSettled, onSettled);
      await vi.waitFor(() =>
        expect(transport.dispatch).toHaveBeenCalledExactlyOnceWith(
          local,
          expect.objectContaining({
            type: "thread.meta.update",
            threadId,
            codexContextWindowOverride: 700_000,
          }),
        ),
      );
      if (transition === "unmount") {
        await mounted.unmount();
        mounted = undefined;
      } else {
        await mounted.rerender({ environmentId: remote });
        await mounted.rerender({ environmentId: local });
      }
      release({ sequence: 2 });
      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
      expect(
        useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(local, threadId))
          ?.codexContextWindowOverride,
      ).toBeUndefined();
      expect(
        useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(local, threadId))
          ?.codexPostTurnPercent,
      ).toBeUndefined();
      expect(
        useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(remote, threadId))
          ?.codexContextWindowOverride,
      ).toBeUndefined();
      expect(
        useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(remote, threadId))
          ?.codexPostTurnPercent,
      ).toBeUndefined();
    },
  );
});
