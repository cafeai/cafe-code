import { scopeThreadRef } from "@cafecode/client-runtime";
import type {
  BehaviorEntry,
  BehaviorInvocation,
  BehaviorLiveView,
  BehaviorPanel,
  BehaviorTarget,
  EnvironmentId,
  ThreadId,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useSyncExternalStore } from "react";

import { useUiLocale } from "~/i18n";
import type { PanelControls } from "../components/chat/ChatPanelHost";
import { getThreadStatusPill, threadStatusDisplayLabel } from "../components/Sidebar.logic";
import { ThreadStatusLabel } from "../components/ThreadStatusLabel";
import { Button } from "../components/ui/button";
import { Empty, EmptyDescription } from "../components/ui/empty";
import { Spinner } from "../components/ui/spinner";
import { toastManager } from "../components/ui/toast";
import { readEnvironmentConnection } from "../environments/runtime";
import { readWorkspaceEnvironmentId } from "../environments/workspace";
import type { WsRpcClient } from "../rpc/wsRpcClient";
import { selectEnvironmentState, useStore } from "../store";
import { buildThreadRouteParams } from "../threadRoutes";
import BehaviorDrawer from "./BehaviorDrawer";
import type { BehaviorView } from "./catalog";
import type { useBehaviorTarget } from "./commands";
import { dispatchBehavior, matchesTarget } from "./invoke";

// A workspace mounts a single drawer. Keep just the latest frame for that
// drawer. Never allocate subscriptions for closed panels or palette items.
function panelFeed(client: WsRpcClient, target: BehaviorTarget) {
  let frame: BehaviorLiveView | null | undefined;
  return {
    read: () => frame,
    subscribe(notify: () => void) {
      let retired = false;
      const stop = client.server.subscribeBehaviorView(
        target,
        (next) => {
          if (retired || (next && !matchesTarget(target, next))) return;
          // Visibility and corrected outcomes can change at the same version.
          if (frame && next && next.version < frame.version) return;
          frame = next;
          notify();
        },
        {
          retryNonTransportErrors: true,
          onResubscribe: () => {
            if (retired) return;
            frame = undefined;
            notify();
          },
        },
      );
      return () => {
        retired = true;
        frame = undefined;
        stop();
      };
    },
  };
}
const inactive = { read: () => null, subscribe: () => () => {} };

type Collection = BehaviorLiveView["collections"][number];
function CollectionRows({
  environmentId,
  collection,
  controls,
  current,
  dismiss,
}: {
  environmentId: EnvironmentId;
  collection: Collection;
  controls: PanelControls;
  current: () => boolean;
  dismiss: ((row: Collection["rows"][number]) => void) | undefined;
}) {
  const locale = useUiLocale();
  const navigate = useNavigate();
  // Only shell summaries supply titles. Do not subscribe to the active turn's
  // message stream or search other environments for a matching thread ID.
  const summaries = useStore(
    (state) => selectEnvironmentState(state, environmentId).sidebarThreadSummaryById,
  );
  function visible(threadId: ThreadId, table = summaries) {
    const item = table[threadId];
    return item?.environmentId === environmentId && item.id === threadId && item.archivedAt === null
      ? item
      : null;
  }
  function usable(threadId: ThreadId) {
    return (
      current() &&
      visible(
        threadId,
        selectEnvironmentState(useStore.getState(), environmentId).sidebarThreadSummaryById,
      )
    );
  }
  function open(threadId: ThreadId) {
    if (!usable(threadId)) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    }).then(
      () => {
        if (controls.narrow) controls.close();
        else if (controls.expanded) controls.toggleExpanded();
      },
      () =>
        toastManager.add({
          type: "error",
          title: uiText("Unable to open chat", undefined, undefined, locale),
        }),
    );
  }
  const rows = collection.rows.flatMap((row) => {
    const item = visible(row.threadId);
    return item
      ? [{ row, title: item.title || uiText("Untitled chat", undefined, undefined, locale) }]
      : [];
  });
  return (
    <>
      {collection.evictions > 0 ? (
        <p className="text-xs text-muted-foreground tabular-nums">
          {uiText(
            "Older entries removed at the list limit ({count})",
            { count: collection.evictions },
            undefined,
            locale,
          )}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <Empty className="p-4 md:p-4">
          <EmptyDescription>
            {uiText("No chats to show.", undefined, undefined, locale)}
          </EmptyDescription>
        </Empty>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map(({ row, title }) => (
            <li key={row.sequence} className="flex min-w-0 items-center gap-1">
              <Button
                variant="ghost"
                className="h-auto min-h-9 min-w-0 flex-1 shrink flex-col items-start gap-0.5 px-2 py-1.5 text-left sm:h-auto"
                onClick={() => open(row.threadId)}
              >
                <span className="line-clamp-2 w-full shrink-0 text-ui wrap-anywhere whitespace-normal">
                  {title}
                </span>
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {row.outcome === "interrupted" ? (
                    uiText("Interrupted", undefined, undefined, locale)
                  ) : (
                    <>
                      <ThreadStatusLabel
                        status={getThreadStatusPill(
                          row.outcome === "completed" ? "Completed" : "Failed",
                        )}
                      />
                      <span aria-hidden>
                        {threadStatusDisplayLabel(
                          row.outcome === "completed" ? "Completed" : "Failed",
                        )}
                      </span>
                    </>
                  )}
                </span>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                className="text-muted-foreground"
                disabled={!dismiss}
                aria-label={uiText("Dismiss {title}", { title }, undefined, locale)}
                onClick={() => {
                  if (usable(row.threadId)) dismiss?.(row);
                }}
              >
                {uiText("Dismiss", undefined, undefined, locale)}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export default function WorkspacePanel({
  environmentId,
  view,
  controls,
  entry,
  panel,
  bind,
}: {
  environmentId: EnvironmentId;
  view: BehaviorView;
  controls: PanelControls;
  entry: BehaviorEntry;
  panel: BehaviorPanel;
  bind: ReturnType<typeof useBehaviorTarget>["bind"];
}) {
  const locale = useUiLocale();
  const {
    activationId,
    digest,
    plugin: { id },
  } = entry;
  const target = useMemo(
    () => (activationId ? { id, digest, activationId } : null),
    [id, digest, activationId],
  );
  const dynamic = panel.blocks.find(
    (block) => block.type === "collection" || block.type === "program",
  );
  const subscribed =
    !!dynamic ||
    panel.blocks.some(
      (block) =>
        block.type === "command" &&
        entry.plugin.commands.some(
          (command) => command.id === block.commandId && command.action.kind === "invoke",
        ),
    );
  const client =
    subscribed && view.live?.runtime === 1
      ? readEnvironmentConnection(environmentId)?.client
      : null;
  const feed = useMemo(
    () => (client && target ? panelFeed(client, target) : inactive),
    [client, target],
  );
  const state = useSyncExternalStore(feed.subscribe, feed.read);
  const collection =
    dynamic?.type === "collection"
      ? state?.collections.find((item) => item.id === dynamic.collectionId)
      : null;
  const current = () =>
    !!state &&
    feed.read() === state &&
    view.current() &&
    readWorkspaceEnvironmentId() === environmentId &&
    readEnvironmentConnection(environmentId)?.client === client;
  function submit(input: BehaviorInvocation) {
    return dispatchBehavior(environmentId, input, current);
  }

  const notice = !view.live ? (
    <p role="status" className="text-ui text-muted-foreground">
      {uiText("Reconnecting…", undefined, undefined, locale)}
    </p>
  ) : subscribed && state === undefined ? (
    <Spinner />
  ) : subscribed && (!state || (dynamic?.type === "collection" && !collection)) ? (
    <p role="alert" className="text-ui text-muted-foreground">
      {uiText("Panel unavailable", undefined, undefined, locale)}
    </p>
  ) : state && target ? (
    <>
      {state.halted ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 text-ui text-status-error-foreground"
        >
          <p>
            {uiText("The plugin stopped updating after an error.", undefined, undefined, locale)}
          </p>
          {view.live.canManage ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void submit({ ...target, kind: "retry", version: state.version })}
            >
              {uiText("Retry", undefined, undefined, locale)}
            </Button>
          ) : null}
        </div>
      ) : null}
      {state.gaps > 0 ? (
        <p role="status" className="text-xs text-muted-foreground tabular-nums">
          {uiText("Gaps in updates ({count})", { count: state.gaps }, undefined, locale)}
        </p>
      ) : null}
    </>
  ) : null;

  return (
    <BehaviorDrawer
      kind="workspace"
      entry={entry}
      panel={panel}
      controls={controls}
      notice={notice}
      program={state?.blocks}
      content={
        collection && state && target ? (
          <CollectionRows
            environmentId={environmentId}
            controls={controls}
            collection={collection}
            current={current}
            dismiss={
              state.halted
                ? undefined
                : (row) =>
                    void submit({
                      ...target,
                      kind: "dismiss",
                      collectionId: collection.id,
                      threadId: row.threadId,
                      rowSequence: row.sequence,
                    })
            }
          />
        ) : null
      }
      bind={(item, command) => {
        if (command.action.kind !== "invoke") return bind(item, command);
        if (!state || state.halted || !target) return null;
        return () =>
          submit({ ...target, kind: "invoke", commandId: command.id, version: state.version });
      }}
    />
  );
}
