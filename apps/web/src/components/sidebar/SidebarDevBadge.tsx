import type { DesktopSourceUpdateState } from "@cafecode/contracts";
import { uiFormatDateTime, uiText } from "@cafecode/shared/i18n";
import { useMutation } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  GitBranchIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { APP_STAGE_LABEL, APP_VERSION } from "../../branding";
import { useUiLocale } from "../../i18n";
import { useDesktopSourceUpdateState } from "../../lib/desktopSourceUpdateReactQuery";
import { cn } from "../../lib/utils";
import { useServerConfig } from "../../rpc/serverState";
import { useWsConnectionStatus } from "../../rpc/wsConnectionState";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import {
  compareDevelopmentBuild,
  resolveDevelopmentBuildBadgeStatus,
  type DevelopmentBuildBadgeStatus,
} from "./developmentBuild";

interface DevelopmentBuildDetailsProps {
  readonly source: {
    readonly data: DesktopSourceUpdateState | null | undefined;
    readonly isFetching?: boolean;
    readonly isError?: boolean;
  };
  readonly badgeStatus: DevelopmentBuildBadgeStatus;
  readonly statusDetail: string | undefined;
}

/**
 * This component mounts only while the disclosure is open. Explicit null
 * selects the primary desktop backend even if the active chat is remote.
 * Reuse the existing native branch checker and its race-safe subscription.
 * Opening this view must never fetch from Git or start a provider.
 */
function DevelopmentBuildDetails({
  source,
  badgeStatus,
  statusDetail,
}: DevelopmentBuildDetailsProps) {
  const locale = useUiLocale();
  const primary = useServerConfig(null);
  const connected = useWsConnectionStatus().phase === "connected";
  const server = connected && primary?.dataProfile === "debug" ? primary : null;
  const { data } = source;
  const { checkout, components, mismatch, complete } = compareDevelopmentBuild(
    data,
    { version: APP_VERSION, revision: import.meta.env.CAFE_SOURCE_REVISION ?? null },
    {
      version: server?.environment.serverVersion ?? null,
      revision: server?.sourceRevision ?? null,
    },
  );
  const refresh = useMutation({
    retry: false,
    mutationFn: async () => {
      const bridge = window.desktopBridge;
      if (!bridge) throw new Error("Desktop unavailable");
      // The native owner publishes its own result. Avoid racing a newer
      // subscription event by never replacing the cache from this promise.
      await bridge.checkSourceUpdate();
    },
  });
  const pending = refresh.isPending || data?.status === "checking" || Boolean(source.isFetching);
  const failed = refresh.isError || Boolean(source.isError) || data?.status === "error";
  const checkedAt = Date.parse(data?.checkedAt ?? "");
  const labels = [
    uiText("Interface", undefined, undefined, locale),
    uiText("Server", undefined, undefined, locale),
    uiText("Provider daemon", undefined, undefined, locale),
  ];
  const summary = pending
    ? uiText("Checking…", undefined, undefined, locale)
    : failed
      ? uiText(
          "Check incomplete. Showing the last available details.",
          undefined,
          undefined,
          locale,
        )
      : mismatch
        ? uiText(
            "Builds differ. Rebuild and relaunch after active work finishes.",
            undefined,
            undefined,
            locale,
          )
        : !complete
          ? uiText("Some components have no reported revision.", undefined, undefined, locale)
          : data?.dirty
            ? uiText("Commits match. Local edits may need a rebuild.", undefined, undefined, locale)
            : uiText("All three commits match the checkout.", undefined, undefined, locale);
  const StatusIcon = pending
    ? RefreshCwIcon
    : failed || (!complete && !mismatch)
      ? CircleHelpIcon
      : mismatch
        ? TriangleAlertIcon
        : CircleCheckIcon;
  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <PopoverTitle className="text-sm">
          {uiText("Development build", undefined, undefined, locale)}
        </PopoverTitle>
        <Button
          size="xs"
          variant="ghost"
          disabled={pending}
          onClick={() => refresh.mutate()}
          className="-mr-1.5 text-muted-foreground hover:text-foreground"
        >
          <RefreshCwIcon className="size-3" aria-hidden />
          {uiText("Refresh", undefined, undefined, locale)}
        </Button>
      </div>
      <div className="flex flex-col gap-1 rounded-md bg-muted/60 px-2.5 py-2">
        <div className="flex items-center gap-1.5">
          <GitBranchIcon className="size-3.5 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate font-medium">
            {uiText("Checkout", undefined, undefined, locale)} ·{" "}
            {data?.trackedBranch ?? uiText("HEAD", undefined, undefined, locale)}
          </span>
          <code className="ml-auto shrink-0" title={checkout ?? undefined}>
            {checkout?.slice(0, 9) ?? "—"}
          </code>
        </div>
        {statusDetail && (badgeStatus.kind === "behind" || !mismatch) && (
          <p className="pl-5 text-2xs text-muted-foreground">{statusDetail}</p>
        )}
      </div>
      <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto] items-baseline gap-x-2 gap-y-2 px-1">
        {components.map(({ hash, version, differs }, index) => (
          <div className="contents" key={labels[index]}>
            <dt>{labels[index]}</dt>
            <dd
              className="truncate text-right text-muted-foreground tabular-nums"
              title={version ?? undefined}
            >
              {version ?? "—"}
            </dd>
            <dd
              className={cn(
                "flex items-center justify-end gap-1 font-mono",
                differs && "text-warning-foreground",
              )}
              title={hash ?? undefined}
            >
              {differs && (
                <TriangleAlertIcon
                  className="size-3"
                  aria-label={uiText("Build mismatch", undefined, undefined, locale)}
                />
              )}
              {hash?.slice(0, 9) ?? "—"}
            </dd>
          </div>
        ))}
      </dl>
      <div className="border-t pt-3">
        <div role="status" className="flex items-start gap-2 leading-relaxed">
          <StatusIcon
            aria-hidden
            className={cn(
              "mt-0.5 size-3.5 shrink-0",
              pending
                ? "motion-safe:animate-spin"
                : failed || mismatch
                  ? "text-warning-foreground"
                  : complete
                    ? "text-success-foreground"
                    : "text-muted-foreground",
            )}
          />
          <p>{summary}</p>
        </div>
        {Number.isFinite(checkedAt) && (
          <p className="mt-1 ml-5.5 text-2xs text-muted-foreground">
            {uiText(
              "Checked {time}",
              {
                time: uiFormatDateTime(
                  checkedAt,
                  { dateStyle: "short", timeStyle: "short" },
                  locale,
                ),
              },
              undefined,
              locale,
            )}
          </p>
        )}
      </div>
    </div>
  );
}

export function isSidebarDevBadgeAvailable(isDesktop = true): boolean {
  return (
    isDesktop &&
    APP_STAGE_LABEL === "Dev" &&
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.checkSourceUpdate === "function"
  );
}

export function SidebarDevBadge({ className }: { className?: string }) {
  const locale = useUiLocale();
  const source = useDesktopSourceUpdateState();
  const badgeStatus = resolveDevelopmentBuildBadgeStatus(source.data);
  const label =
    badgeStatus.kind === "rebuild"
      ? uiText("Rebuild to apply ({value0})", { value0: badgeStatus.branch }, undefined, locale)
      : badgeStatus.kind === "behind"
        ? uiText("Newer {value0}", { value0: badgeStatus.branch }, undefined, locale)
        : uiText("Dev", undefined, undefined, locale);
  const statusDetail =
    badgeStatus.kind === "rebuild"
      ? uiText(
          "Current checkout differs from the running Cafe Code build. Rebuild and restart to apply {branch}.",
          { branch: badgeStatus.branch },
          undefined,
          locale,
        )
      : badgeStatus.kind === "behind"
        ? badgeStatus.remoteHash
          ? uiText(
              "Newer origin/{branch} commit available: {hash}",
              {
                branch: badgeStatus.branch,
                hash: badgeStatus.remoteHash.slice(0, 12),
              },
              undefined,
              locale,
            )
          : uiText(
              "Newer origin/{branch} commit available.",
              { branch: badgeStatus.branch },
              undefined,
              locale,
            )
        : undefined;
  const ariaLabel =
    badgeStatus.kind === "dev"
      ? uiText("Dev build details", undefined, undefined, locale)
      : uiText("{value0} — Dev build details", { value0: label }, undefined, locale);

  return (
    <Popover>
      <PopoverTrigger
        aria-label={ariaLabel}
        title={statusDetail}
        data-cafe-dev-badge=""
        data-cafe-source-update-badge={badgeStatus.kind !== "dev" ? "" : undefined}
        className={cn(
          "inline-flex min-w-0 shrink cursor-pointer items-center gap-0.5 rounded-md bg-muted px-1.5 py-1 text-2xs leading-none font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground",
          className,
        )}
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon className="size-2.5 shrink-0" aria-hidden />
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="end"
        sideOffset={7}
        className="w-80 max-w-[calc(100vw-1rem)]"
        viewportClassName="py-3"
      >
        <DevelopmentBuildDetails
          source={source}
          badgeStatus={badgeStatus}
          statusDetail={statusDetail}
        />
      </PopoverPopup>
    </Popover>
  );
}
