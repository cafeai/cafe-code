import type { StorageActionResult, StorageOverview } from "@cafecode/contracts";
import { uiFormatDateTime, uiText, type UiLocale } from "@cafecode/shared/i18n";
import { HardDriveIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import { useUiLocale } from "~/i18n";

import { Button } from "../ui/button";
import { BusyButtonLabel, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { storageSize, type StorageBridge, type StorageHealth } from "./storageOverview";
import { StorageReview } from "./StorageReview";
import { useStorageReview } from "./useStorageReview";

function resultText(result: StorageActionResult, locale: UiLocale) {
  switch (result.status) {
    case "done":
      return uiText("Completed. Refresh to review current sizes.", undefined, undefined, locale);
    case "cancelled":
      return uiText("Cancelled. Refresh before another review.", undefined, undefined, locale);
    case "stale":
      return uiText(
        "This review has expired. Refresh to check again.",
        undefined,
        undefined,
        locale,
      );
    case "failed":
      return uiText(
        "Could not confirm the result. Refresh to check what changed.",
        undefined,
        undefined,
        locale,
      );
    case "partial":
      return uiText(
        "Only part of the request completed. Refresh to check what changed.",
        undefined,
        undefined,
        locale,
      );
    case "busy":
      return uiText(
        "Storage is busy. Refresh when work has stopped.",
        undefined,
        undefined,
        locale,
      );
  }
}

function StorageSummary({
  overview,
  health,
}: {
  overview: StorageOverview;
  health: StorageHealth;
}) {
  const locale = useUiLocale();
  const { freeBytes, volumeBytes, logBytes, databaseBytes, walBytes, attachmentBytes } = overview;
  const metrics = [
    [uiText("Database", undefined, undefined, locale), databaseBytes],
    [uiText("Write-ahead log", undefined, undefined, locale), walBytes],
    [uiText("Standalone workspaces", undefined, undefined, locale), health.workspaceBytes],
    [uiText("Attachments", undefined, undefined, locale), attachmentBytes],
    [uiText("Diagnostic logs", undefined, undefined, locale), logBytes],
  ] as const;
  // The capacity meter is for the whole volume. The categories below are
  // logical file sizes and must never be presented as physical disk usage.
  const notices = [
    health.lowSpace && uiText("Low disk space on this computer", undefined, undefined, locale),
    health.databaseGrowth &&
      uiText(
        "Database grew by {size} in the past week.",
        { size: storageSize(health.databaseGrowth, locale) },
        undefined,
        locale,
      ),
    health.workspaceGrowth &&
      uiText(
        "Standalone workspaces grew by {size} in the past week.",
        { size: storageSize(health.workspaceGrowth, locale) },
        undefined,
        locale,
      ),
    health.overBudget && uiText("Diagnostic logs exceed the budget.", undefined, undefined, locale),
    health.workspacePartial &&
      uiText(
        "The scan was incomplete. Some sizes or review options may be missing.",
        undefined,
        undefined,
        locale,
      ),
  ].filter(Boolean);
  return (
    <SettingsSection
      title={
        overview.profile === "debug"
          ? uiText("Debug", undefined, undefined, locale)
          : uiText("Production", undefined, undefined, locale)
      }
      icon={<HardDriveIcon />}
      headerAction={
        <span className="text-xs text-muted-foreground">
          {uiFormatDateTime(
            overview.scannedAt,
            { dateStyle: "short", timeStyle: "medium" },
            locale,
          )}
        </span>
      }
    >
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-sm font-medium">
            {uiText("Free disk space", undefined, undefined, locale)}
          </span>
          <span className="text-lg font-semibold tabular-nums">
            {freeBytes === null
              ? uiText("Unavailable", undefined, undefined, locale)
              : volumeBytes
                ? uiText(
                    "{free} of {total}",
                    {
                      free: storageSize(freeBytes, locale),
                      total: storageSize(volumeBytes, locale),
                    },
                    undefined,
                    locale,
                  )
                : storageSize(freeBytes, locale)}
          </span>
        </div>
        {freeBytes !== null && volumeBytes ? (
          <div aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className={health.lowSpace ? "h-full bg-warning" : "h-full bg-primary"}
              style={{ width: Math.max(0, (1 - freeBytes / volumeBytes) * 100) + "%" }}
            />
          </div>
        ) : null}
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-4">
          {metrics.map(([label, bytes]) => (
            <div key={label} className="flex flex-col justify-between gap-1">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="text-ui font-semibold tabular-nums">
                {bytes !== null
                  ? storageSize(bytes, locale)
                  : overview.scan === "quick"
                    ? uiText("Not scanned", undefined, undefined, locale)
                    : uiText("Unavailable", undefined, undefined, locale)}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">
          {uiText(
            "Log budget {size}. Nothing is removed automatically.",
            { size: storageSize(overview.logBudgetBytes, locale) },
            undefined,
            locale,
          )}
        </p>
        {notices.length > 0 && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg bg-warning/10 p-3 text-xs text-warning-foreground"
          >
            <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0" />
            <ul className="space-y-1">
              {notices.map((notice) => (
                <li key={String(notice)}>{notice}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </SettingsSection>
  );
}

export function StorageSettingsPanel() {
  return (
    <StorageSettings bridge={typeof window !== "undefined" ? window.desktopBridge : undefined} />
  );
}

export function StorageSettings({ bridge }: { bridge: StorageBridge | undefined }) {
  const locale = useUiLocale();
  const { snapshot, scan, busy, result, apply, disabled, scanFailed } = useStorageReview(bridge);
  const mode = snapshot?.overview.scan ?? "quick";
  const title = uiText("Storage", undefined, undefined, locale);
  if (!bridge?.getStorageOverview) {
    return (
      <SettingsPageContainer title={title}>
        <p className="text-ui text-muted-foreground">
          {uiText("Open the desktop app to review local storage.", undefined, undefined, locale)}
        </p>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer
      title={title}
      width="wide"
      description={uiText(
        "Only the local desktop profile is shown. Remote servers are unaffected.",
        undefined,
        undefined,
        locale,
      )}
      actions={
        <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void scan(mode)}>
          <RefreshCwIcon aria-hidden="true" />
          {uiText("Refresh", undefined, undefined, locale)}
        </Button>
      }
    >
      {snapshot && <StorageSummary {...snapshot} />}
      {snapshot && (
        <div className="flex flex-wrap items-center gap-3 px-1">
          <Button
            size="sm"
            variant={mode === "quick" ? "default" : "outline"}
            disabled={!!busy}
            aria-busy={busy === "files"}
            onClick={() => void scan("files")}
          >
            <BusyButtonLabel busy={busy === "files"}>
              {uiText("Scan files", undefined, undefined, locale)}
            </BusyButtonLabel>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!!busy}
            aria-busy={busy === "duplicates"}
            onClick={() => void scan("duplicates")}
          >
            <BusyButtonLabel busy={busy === "duplicates"}>
              {uiText("Scan with duplicate checks", undefined, undefined, locale)}
            </BusyButtonLabel>
          </Button>
          <p className="min-w-0 flex-auto text-xs text-muted-foreground">
            {uiText(
              "Scan to review workspaces, files and database maintenance. Comparing archives takes longer.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        </div>
      )}
      {busy || result || scanFailed ? (
        <div
          role="status"
          className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-4 text-ui text-card-foreground"
        >
          {scanFailed
            ? uiText("Could not read storage. Try refreshing.", undefined, undefined, locale)
            : result
              ? resultText(result, locale)
              : busy === "action"
                ? uiText("Waiting for the desktop app…", undefined, undefined, locale)
                : uiText("Checking storage…", undefined, undefined, locale)}
        </div>
      ) : null}
      {snapshot && mode !== "quick" && (
        <StorageReview
          key={snapshot.overview.reviewId}
          overview={snapshot.overview}
          disabled={disabled}
          apply={apply}
        />
      )}
    </SettingsPageContainer>
  );
}
