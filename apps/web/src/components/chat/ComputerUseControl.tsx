import type {
  ComputerUseInput,
  ComputerUseReport,
  ComputerUseResult,
  EnvironmentId,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { ChevronUpIcon, MousePointer2Icon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createStore, useStore } from "zustand";
import { useChatPane } from "../../chatPaneContext";
import { requireEnvironmentConnection } from "../../environments/runtime";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { useUiLocale } from "../../i18n";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Popover,
  PopoverDescription,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { ComposerActivityStatus, type ComposerActivityStatusProps } from "./ComposerActivityStatus";
import { subscribeMetadata } from "./metadataSubscription";

// Keep the activity line steady across short gaps in one sequence of actions.
// Stop stays available throughout the gap. A terminal report always wins.
const BETWEEN_ACTIONS_MS = 8_000;

function createSession(environmentId: EnvironmentId, input: ComputerUseInput) {
  return {
    environmentId,
    input,
    key: JSON.stringify([environmentId, input.threadId, input.instanceId, input.runtimeId]),
    reports: createStore<ComputerUseReport | null>(() => null),
  };
}
type Session = ReturnType<typeof createSession>;
const unavailable = createStore<ComputerUseReport | null>(() => null);

// Only the status line observes individual tool calls. The rest of the
// composer cares solely about whether to reserve space for Stop beside Send.
export function useComputerUseSession(
  environmentId: EnvironmentId,
  input: ComputerUseInput | null,
) {
  const { visible } = useChatPane();
  const threadId = input?.threadId;
  const instanceId = input?.instanceId;
  const runtimeId = input?.runtimeId;
  const session = useMemo(
    () =>
      visible && threadId && instanceId && runtimeId
        ? createSession(environmentId, { threadId, instanceId, runtimeId })
        : null,
    [visible, environmentId, threadId, instanceId, runtimeId],
  );
  useEffect(() => {
    if (!session) return;
    return subscribeMetadata<ComputerUseResult>({
      loading: { report: null },
      unavailable: { report: null },
      publish: ({ report }) => session.reports.setState(report, true),
      subscribe: (publish, awaiting) =>
        requireEnvironmentConnection(environmentId).client.server.subscribeComputerUse(
          session.input,
          publish,
          { onResubscribe: awaiting, retryNonTransportErrors: false },
        ),
    });
  }, [session, environmentId]);
  const holdStop = useStore(
    session?.reports ?? unavailable,
    (report) => !!report && report.state !== "idle",
  );
  return { session, holdStop };
}

interface ControlProps {
  session: Session;
  stopInFlight: boolean;
  running: boolean;
  focusComposer: () => void;
}

export function ComputerUseControl({
  activity,
  ...controls
}: ControlProps & {
  activity: ComposerActivityStatusProps | null;
}) {
  const locale = useUiLocale();
  const report = useStore(controls.session.reports);
  const state = report?.state;
  const between = useDelayedFlag(state === "pending", {
    delayMs: BETWEEN_ACTIONS_MS,
    minVisibleMs: 0,
  });

  const usingComputer = state === "active" || (state === "pending" && !between);
  const override = usingComputer && !activity?.activity.attention;
  const status = override
    ? {
        label: uiText("Using computer…", undefined, undefined, locale),
        attention: false,
        taskCount: activity?.activity.taskCount ?? 0,
        agentCount: activity?.activity.agentCount ?? 0,
        canInspect: activity?.activity.canInspect ?? false,
      }
    : activity?.activity;
  return (
    <>
      {status ? (
        <div
          className="min-w-0 flex-1 overflow-hidden pb-1"
          data-computer-use={override ? state : undefined}
        >
          <ComposerActivityStatus
            {...activity}
            usingComputer={override}
            activity={status}
            onOpenTasks={activity?.onOpenTasks ?? (() => {})}
          />
        </div>
      ) : null}
      {report ? (
        <ComputerUseRecovery {...controls} report={report} usingComputer={usingComputer} />
      ) : null}
    </>
  );
}

function recoveryDescription(
  report: ComputerUseReport,
  changed: boolean,
  running: boolean,
  locale: UiLocale,
) {
  if (report.state === "failed" && !report.canClear) {
    return running
      ? uiText(
          "Codex didn’t confirm the release. Stop this turn if you need the computer now.",
          undefined,
          undefined,
          locale,
        )
      : uiText(
          "Codex didn’t confirm the release, and Cafe can’t try again.",
          undefined,
          undefined,
          locale,
        );
  }
  if (changed) {
    return uiText(
      "Computer Use changed. Close this panel and check again.",
      undefined,
      undefined,
      locale,
    );
  }
  if (report.state === "failed") {
    return uiText(
      "Codex didn’t confirm the release. You can reset its computer session without changing your chat or app permissions.",
      undefined,
      undefined,
      locale,
    );
  }
  return report.state === "pending"
    ? uiText("Codex keeps working and may use the computer again.", undefined, undefined, locale)
    : uiText(
        "This resets Codex’s temporary computer session. Your chat and app permissions stay the same.",
        undefined,
        undefined,
        locale,
      );
}

// A disconnect unmounts this boundary. Reconnecting to the same runtime must
// never restore a stale popup or the previous request's success message.
function ComputerUseRecovery({
  session,
  running,
  stopInFlight,
  focusComposer,
  report,
  usingComputer,
}: ControlProps & { report: ComputerUseReport; usingComputer: boolean }) {
  const locale = useUiLocale();
  const { state } = report;
  const cleaning = useDelayedFlag(state === "cleaning");
  const showRecovery = state === "failed" || (report.canClear && !usingComputer);
  // Keep the trigger mounted while the user reads the outcome. Any new
  // action invalidates the old confirmation, including a pending → reset change.
  const [opening, setOpening] = useState<ComputerUseReport | null>(null);
  const [request, setRequest] = useState<"sending" | "error" | { confirmed: string } | null>(null);
  const open = opening !== null;
  const mac = report.platform === "macos";
  const action = mac
    ? uiText("Clear cursor", undefined, undefined, locale)
    : uiText("Release control", undefined, undefined, locale);
  const warning = state === "failed";
  const releasing = uiText("Releasing control…", undefined, undefined, locale);
  const confirmed =
    open &&
    typeof request === "object" &&
    request !== null &&
    request.confirmed === report.revision &&
    state === "idle";
  const changed = opening?.revision !== report.revision;
  const sending = request === "sending";
  const label = warning
    ? uiText("Release not confirmed", undefined, undefined, locale)
    : confirmed
      ? uiText("Released", undefined, undefined, locale)
      : open && (changed || sending)
        ? uiText("Computer Use", undefined, undefined, locale)
        : action;
  const clear = async () => {
    if (
      !report.canClear ||
      changed ||
      sending ||
      stopInFlight ||
      session.reports.getState() !== report
    )
      return;
    setRequest("sending");
    try {
      const result = await requireEnvironmentConnection(
        session.environmentId,
      ).client.server.clearComputerUse({
        ...session.input,
        revision: report.revision,
      });
      // A subscription edge can arrive before the reply. Never replace
      // resumed work or a disconnected session with a late acknowledgement.
      const current = session.reports.getState();
      if (current === report && result.report) session.reports.setState(result.report, true);
      setRequest(result.report?.state === "idle" ? { confirmed: result.report.revision } : "error");
    } catch {
      setRequest("error");
    }
  };
  return (
    <>
      {state === "cleaning" && cleaning && !open ? (
        <span
          data-computer-use="cleaning"
          className="flex h-6 shrink-0 items-center gap-1.5 mb-1 px-1 text-xs text-muted-foreground"
        >
          <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
          {releasing}
        </span>
      ) : null}
      {showRecovery || open ? (
        <div data-computer-use={state} className="flex shrink-0 max-w-full pb-1">
          <Popover
            open={open}
            onOpenChange={(next, details) => {
              if (next) {
                setOpening(report);
                if (!sending) setRequest(null);
              } else {
                setOpening(null);
                if (!showRecovery && details.reason === "escape-key") focusComposer();
              }
            }}
          >
            {warning ? (
              <span className="sr-only" role="alert">
                {label}
              </span>
            ) : null}
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="xs"
                  className={cn(
                    "no-drag h-6 max-w-full gap-1.5 px-1.5 text-xs font-normal sm:text-xs",
                    warning ? "text-status-attention-foreground" : "text-muted-foreground",
                  )}
                />
              }
            >
              {warning ? (
                <TriangleAlertIcon aria-hidden="true" className="size-3.5" />
              ) : (
                <MousePointer2Icon aria-hidden="true" className="size-3.5" />
              )}
              <span className="truncate">{label}</span>
              <ChevronUpIcon aria-hidden="true" className="size-3" />
            </PopoverTrigger>
            <PopoverPopup
              side="top"
              align="end"
              className="no-drag w-72 max-w-(--available-width)"
              viewportClassName="py-3 [--viewport-inline-padding:--spacing(3)]"
            >
              <PopoverTitle className="text-sm font-medium leading-snug">
                {confirmed
                  ? uiText("Release confirmed", undefined, undefined, locale)
                  : usingComputer
                    ? uiText("Codex is using the computer again", undefined, undefined, locale)
                    : state === "cleaning" || sending
                      ? releasing
                      : warning
                        ? uiText("Check the computer", undefined, undefined, locale)
                        : mac
                          ? uiText("Cursor still showing?", undefined, undefined, locale)
                          : uiText("Does Codex still have control?", undefined, undefined, locale)}
              </PopoverTitle>
              {confirmed ? (
                <PopoverDescription role="status" className="mt-1 text-xs leading-relaxed">
                  {mac
                    ? uiText("Check that the cursor is gone.", undefined, undefined, locale)
                    : uiText("Check that you have control back.", undefined, undefined, locale)}
                </PopoverDescription>
              ) : usingComputer || sending || state === "cleaning" ? null : (
                <>
                  <PopoverDescription className="mt-1 text-xs leading-relaxed">
                    {recoveryDescription(report, changed, running, locale)}
                  </PopoverDescription>
                  {request === "error" && !changed ? (
                    <p role="alert" className="mt-2 text-xs text-destructive-foreground">
                      {uiText(
                        "Couldn’t confirm the request. Check the computer before trying again.",
                        undefined,
                        undefined,
                        locale,
                      )}
                    </p>
                  ) : null}
                </>
              )}
              {report.canClear && !changed && !confirmed ? (
                <div className="mt-3 flex justify-end">
                  <Button
                    variant="outline"
                    size="sm"
                    className="text-sm"
                    aria-busy={sending}
                    disabled={sending || stopInFlight}
                    onClick={() => void clear()}
                  >
                    {action}
                  </Button>
                </div>
              ) : null}
            </PopoverPopup>
          </Popover>
        </div>
      ) : null}
    </>
  );
}
