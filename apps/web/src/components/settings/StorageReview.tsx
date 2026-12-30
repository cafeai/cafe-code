import type {
  StorageAction,
  StorageCandidate,
  StorageMaintenance,
  StorageOverview,
  StorageWorkspace,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { DatabaseIcon, FilesIcon, FolderOpenIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useUiLocale } from "~/i18n";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { storageSize } from "./storageOverview";

function workspaceLabel(status: StorageWorkspace["status"], locale: UiLocale) {
  switch (status) {
    case "current":
      return uiText("Current", undefined, undefined, locale);
    case "archived":
      return uiText("Archived", undefined, undefined, locale);
    case "trash":
      return uiText("Recently deleted", undefined, undefined, locale);
    case "busy":
      return uiText("Busy", undefined, undefined, locale);
    case "retained":
      return uiText("Retained", undefined, undefined, locale);
    case "unknown":
      return uiText("Unknown", undefined, undefined, locale);
  }
}

function candidateCopy(kind: StorageCandidate["kind"], locale: UiLocale) {
  switch (kind) {
    case "artifact":
      return {
        title: uiText("Build artifacts", undefined, undefined, locale),
        detail: uiText(
          "Moving compiled files to Trash may require a rebuild.",
          undefined,
          undefined,
          locale,
        ),
      };
    case "duplicate":
      return {
        title: uiText("Duplicate archives", undefined, undefined, locale),
        detail: uiText(
          "Move the selected archive to Trash and keep its matching copy.",
          undefined,
          undefined,
          locale,
        ),
      };
    case "log":
      return {
        title: uiText("Diagnostic logs", undefined, undefined, locale),
        detail: uiText(
          "Move older diagnostic logs to Trash. This may limit troubleshooting.",
          undefined,
          undefined,
          locale,
        ),
      };
  }
}

function maintenanceCopy(kind: StorageMaintenance["kind"], locale: UiLocale) {
  switch (kind) {
    case "index":
      return {
        title: uiText("Remove unused index", undefined, undefined, locale),
        detail: uiText(
          "Drop the unused correlation index. Writes may pause briefly.",
          undefined,
          undefined,
          locale,
        ),
      };
    case "compact":
      return {
        title: uiText("Compact event metadata", undefined, undefined, locale),
        detail: uiText(
          "Store repeated correlation IDs once without losing event data.",
          undefined,
          undefined,
          locale,
        ),
      };
    case "journal":
      return {
        title: uiText("Prune retired journal records", undefined, undefined, locale),
        detail: uiText(
          "Permanently remove only eligible retired records from this batch.",
          undefined,
          undefined,
          locale,
        ),
      };
  }
}

function fileSummary(item: StorageWorkspace | StorageCandidate, locale: UiLocale) {
  return uiText(
    "{size} · {count, plural, one {# file} other {# files}}",
    {
      size: storageSize(item.bytes, locale),
      count: item.files,
    },
    undefined,
    locale,
  );
}

function batchSummary(batch: StorageMaintenance, locale: UiLocale) {
  const count = uiText(
    "{count, plural, one {# item in this batch} other {# items in this batch}}",
    { count: batch.count },
    undefined,
    locale,
  );
  return batch.bytes
    ? uiText(
        "{count} · about {size} reusable",
        {
          count,
          size: storageSize(batch.bytes, locale),
        },
        undefined,
        locale,
      )
    : count;
}

// The native inventory may contain thousands of entries. Preserve the
// largest-first order and keep DOM size bounded, including in themed cards.
function ReviewList<T>({
  items,
  renderRow,
}: {
  items: readonly T[];
  renderRow: (item: T) => ReactNode;
}) {
  const locale = useUiLocale();
  const [page, setPage] = useState(0);
  const limit = 8;
  const pages = Math.ceil(items.length / limit);
  return (
    <>
      {items.slice(page * limit, (page + 1) * limit).map(renderRow)}
      {pages > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-5 py-3">
          <Button
            size="xs"
            variant="outline"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            {uiText("Previous", undefined, undefined, locale)}
          </Button>
          <span className="text-xs tabular-nums text-muted-foreground">
            {uiText("Page {page} of {total}", { page: page + 1, total: pages }, undefined, locale)}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={page + 1 >= pages}
            onClick={() => setPage(page + 1)}
          >
            {uiText("Next", undefined, undefined, locale)}
          </Button>
        </div>
      )}
    </>
  );
}

type Selection = StorageCandidate | StorageMaintenance;

export function StorageReview({
  overview,
  disabled,
  apply,
}: {
  overview: StorageOverview;
  disabled: boolean;
  apply: (action: StorageAction) => Promise<void>;
}) {
  const locale = useUiLocale();
  const [selected, setSelected] = useState<Selection | null>(null);
  const { workspaces, candidates, reviewId, maintenance } = overview;
  const titles = new Map(workspaces.map((item) => [item.id, item.title]));
  const pending =
    selected &&
    ("id" in selected
      ? candidateCopy(selected.kind, locale)
      : maintenanceCopy(selected.kind, locale));

  // Keep untrusted titles/labels in isolated text nodes. Only the opaque
  // selection from this review can be sent to the local native bridge.
  const files = (item: StorageCandidate) => (
    <span className="min-w-0 [overflow-wrap:anywhere]">
      {item.workspaceId && (
        <bdi className="block text-xs text-muted-foreground">{titles.get(item.workspaceId)}</bdi>
      )}
      <bdi className="font-mono text-xs">{item.label}</bdi>
    </span>
  );
  const reviewButton = (item: Selection) => (
    <Button size="sm" variant="outline" disabled={disabled} onClick={() => setSelected(item)}>
      {uiText("Review", undefined, undefined, locale)}
    </Button>
  );
  return (
    <>
      <SettingsSection
        title={uiText("Standalone workspaces", undefined, undefined, locale)}
        icon={<FolderOpenIcon />}
      >
        {workspaces.length === 0 && (
          <SettingsRow title={uiText("No workspaces found", undefined, undefined, locale)} />
        )}
        <ReviewList
          items={workspaces}
          renderRow={(workspace) => (
            <SettingsRow
              key={workspace.id}
              title={<bdi className="[overflow-wrap:anywhere]">{workspace.title}</bdi>}
              description={workspaceLabel(workspace.status, locale)}
              status={
                workspace.partial ? uiText("Partial scan", undefined, undefined, locale) : null
              }
              control={
                <>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {fileSummary(workspace, locale)}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => void apply({ reviewId, kind: "reveal", id: workspace.id })}
                  >
                    <FolderOpenIcon aria-hidden="true" />
                    {uiText("Show folder", undefined, undefined, locale)}
                  </Button>
                </>
              }
            />
          )}
        />
      </SettingsSection>
      {(["artifact", "duplicate", "log"] as const).map((kind) => {
        const items = candidates.filter((item) => item.kind === kind);
        if (items.length === 0) return null;
        return (
          <SettingsSection
            key={kind}
            title={candidateCopy(kind, locale).title}
            icon={<FilesIcon />}
          >
            <ReviewList
              items={items}
              renderRow={(item) => (
                <SettingsRow
                  key={item.id}
                  title={files(item)}
                  description={fileSummary(item, locale)}
                  control={reviewButton(item)}
                />
              )}
            />
          </SettingsSection>
        );
      })}
      {overview.scan === "duplicates" && !candidates.some((item) => item.kind === "duplicate") && (
        <p className="px-1 text-xs text-muted-foreground">
          {uiText("No verified duplicate archives in this scan.", undefined, undefined, locale)}
        </p>
      )}
      <SettingsSection
        title={uiText("Database maintenance", undefined, undefined, locale)}
        icon={<DatabaseIcon />}
      >
        <p className="px-5 py-4 text-xs text-muted-foreground">
          {uiText(
            "Estimates apply to this batch. SQLite can reuse space without shrinking the database file.",
            undefined,
            undefined,
            locale,
          )}
        </p>
        {maintenance.length === 0 && (
          <SettingsRow title={uiText("No maintenance available", undefined, undefined, locale)} />
        )}
        {maintenance.map((batch) => {
          const copy = maintenanceCopy(batch.kind, locale);
          return (
            <SettingsRow
              key={batch.kind}
              title={copy.title}
              description={copy.detail}
              status={batchSummary(batch, locale)}
              control={batch.count > 0 ? reviewButton(batch) : null}
            />
          );
        })}
      </SettingsSection>
      <AlertDialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <AlertDialogPopup>
          {selected && pending && (
            <>
              <AlertDialogHeader className="min-h-0 overflow-y-auto">
                <AlertDialogTitle>{pending.title}</AlertDialogTitle>
                <AlertDialogDescription>{pending.detail}</AlertDialogDescription>
                <div className="space-y-1 rounded-lg bg-muted p-3 text-ui">
                  <strong className="block">
                    {overview.profile === "debug"
                      ? uiText("Debug", undefined, undefined, locale)
                      : uiText("Production", undefined, undefined, locale)}
                  </strong>
                  {"id" in selected && files(selected)}
                  <div>
                    {"id" in selected
                      ? fileSummary(selected, locale)
                      : batchSummary(selected, locale)}
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  {uiText(
                    "Check the exact details in the desktop confirmation before approving.",
                    undefined,
                    undefined,
                    locale,
                  )}
                </p>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  {uiText("Cancel", undefined, undefined, locale)}
                </AlertDialogClose>
                <Button
                  disabled={disabled}
                  onClick={() => {
                    setSelected(null);
                    void apply(
                      "id" in selected
                        ? { reviewId, kind: "trash", id: selected.id }
                        : { reviewId, kind: selected.kind, id: "" },
                    );
                  }}
                >
                  {uiText("Continue to confirmation", undefined, undefined, locale)}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
