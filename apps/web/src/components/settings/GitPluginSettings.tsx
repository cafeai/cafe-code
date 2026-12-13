import {
  pluginRepositoryUrl,
  type GitPluginRevision,
  type DevicePreferencesPatch,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { trackedPluginSource, type InstalledPlugin } from "@cafecode/shared/renderPlugins";
import { GitBranchIcon, UnlinkIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useUiLocale } from "../../i18n";
import { reviewGit, type GitCandidate, type GitCheck } from "../../renderPlugins/gitPluginPolicy";
import { gitPluginUpdates } from "../../renderPlugins/gitPluginUpdates";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { BusyButtonLabel, SettingsSection } from "./settingsLayout";

function checkMessage(status: GitCheck, locale: UiLocale) {
  switch (status.kind) {
    case "address":
      return uiText(
        "Enter a public HTTPS repository URL from GitHub, GitLab or Codeberg.",
        undefined,
        undefined,
        locale,
      );
    case "unavailable":
      return uiText(
        "Could not reach this repository. Check the URL and your connection.",
        undefined,
        undefined,
        locale,
      );
    case "oversize":
      return uiText(
        "The repository exceeds Cafe’s plugin download limits.",
        undefined,
        undefined,
        locale,
      );
    case "invalid":
      return uiText(
        "The plugin package, ID or version does not match this source.",
        undefined,
        undefined,
        locale,
      );
    case "moved":
      return uiText(
        "The installed tag changed or disappeared. Cafe kept your copy.",
        undefined,
        undefined,
        locale,
      );
    case "checking":
      return uiText("Checking for updates…", undefined, undefined, locale);
    case "current":
      return uiText("Up to date", undefined, undefined, locale);
    case "review":
      return uiText(
        "Version {version} available",
        { version: status.plugin.version },
        undefined,
        locale,
      );
    case "saveFailed":
      return uiText(
        "Could not save the update. Cafe kept your copy.",
        undefined,
        undefined,
        locale,
      );
    case "updated":
      return uiText("Updated automatically", undefined, undefined, locale);
  }
}

export function GitImportForm({
  onReview,
  cancel,
}: {
  onReview: (review: GitCandidate) => void;
  cancel: () => void;
}) {
  const locale = useUiLocale();
  const [url, setUrl] = useState("");
  const [status, setStatus] = useState<GitCheck>();
  const busy = status?.kind === "checking";
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function submit() {
    const address = pluginRepositoryUrl(url);
    if (!address) return setStatus({ kind: "address" });
    const owner = new AbortController();
    request.current?.abort();
    request.current = owner;
    setStatus({ kind: "checking" });
    const result = await reviewGit({ kind: "import", url: address });
    if (owner.signal.aborted) return;
    if (result.kind === "review") onReview(result);
    else setStatus(result);
  }
  return (
    <SettingsSection>
      <form
        className="space-y-3 px-4 py-4 sm:px-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) void submit();
        }}
      >
        <div className="space-y-1">
          <label className="text-ui font-medium" htmlFor="plugin-git-url">
            {uiText("Git repository URL", undefined, undefined, locale)}
          </label>
          <p className="text-xs text-muted-foreground">
            {uiText(
              "Use a public GitHub, GitLab or Codeberg repository with manifest.json at its root.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="min-w-40 flex-1 max-sm:basis-full">
            <Input
              id="plugin-git-url"
              value={url}
              autoComplete="off"
              spellCheck={false}
              inputMode="url"
              autoCapitalize="none"
              maxLength={300}
              disabled={busy}
              onChange={(event) => {
                setUrl(event.currentTarget.value);
                setStatus(undefined);
              }}
              placeholder="https://github.com/owner/repo.git"
            />
          </div>
          <Button variant="ghost" onClick={cancel}>
            {uiText("Cancel", undefined, undefined, locale)}
          </Button>
          <Button type="submit" aria-busy={busy} disabled={busy || !url.trim()}>
            <BusyButtonLabel busy={busy}>
              {uiText("Preview plugin", undefined, undefined, locale)}
            </BusyButtonLabel>
          </Button>
        </div>
        {status && !busy && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {checkMessage(status, locale)}
          </p>
        )}
      </form>
    </SettingsSection>
  );
}

export function GitSource({ revision }: { revision: GitPluginRevision }) {
  const locale = useUiLocale();
  const commit = revision.commit.slice(0, 8);
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
      title={revision.commit}
    >
      <GitBranchIcon className="size-3.5 shrink-0" aria-hidden />
      <bdi className="select-text wrap-anywhere">{revision.url.slice(8)}</bdi>
      <span className="shrink-0 font-mono text-2xs">
        {revision.tagVersion
          ? uiText(
              "v{version} · {commit}",
              { version: revision.tagVersion, commit },
              undefined,
              locale,
            )
          : commit}
      </span>
    </span>
  );
}

export function AutoUpdate({
  name,
  checked,
  onChange,
}: {
  name: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  const locale = useUiLocale();
  return (
    <label className="inline-flex shrink-0 items-center gap-2 text-xs">
      {uiText("Auto-update", undefined, undefined, locale)}
      <Switch
        aria-label={uiText("Auto-update {name}", { name }, undefined, locale)}
        checked={checked}
        onCheckedChange={onChange}
      />
    </label>
  );
}

export function GitPluginControls({
  entry,
  library,
  onReview,
  save,
}: {
  entry: InstalledPlugin;
  library: readonly InstalledPlugin[];
  onReview: (review: GitCandidate) => void;
  save: (patch: DevicePreferencesPatch) => void;
}) {
  const locale = useUiLocale();
  const status = useSyncExternalStore(gitPluginUpdates.subscribe, gitPluginUpdates.snapshot).get(
    entry.source,
  );
  const { plugin, git } = entry;
  if (!git || !plugin) return null;
  const busy = status?.kind === "checking";
  const unlink = uiText(
    "Unlink repository and keep installed plugin",
    undefined,
    undefined,
    locale,
  );
  function replace(source: string | null) {
    if (!source) return;
    save({
      installedRenderPlugins: library.map((item) => (item === entry ? source : item.source)),
    });
  }
  return (
    <div className="my-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border-subtle pt-3">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-1">
          <GitSource revision={git.revision} />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={unlink}
            title={unlink}
            onClick={() => replace(JSON.stringify(plugin))}
          >
            <UnlinkIcon aria-hidden className="size-3.5 text-muted-foreground" />
          </Button>
        </div>
        <span role="status" className="text-2xs text-muted-foreground">
          {status
            ? checkMessage(status, locale)
            : uiText("Checks at startup and daily", undefined, undefined, locale)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <AutoUpdate
          name={plugin.name}
          checked={git.autoUpdate}
          onChange={(autoUpdate) => replace(trackedPluginSource(plugin, { ...git, autoUpdate }))}
        />
        {status?.kind === "review" ? (
          <Button size="sm" onClick={() => onReview(status)}>
            {uiText("Review update", undefined, undefined, locale)}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void gitPluginUpdates.check(entry)}
          >
            <BusyButtonLabel busy={busy}>
              {uiText("Check for updates", undefined, undefined, locale)}
            </BusyButtonLabel>
          </Button>
        )}
      </div>
    </div>
  );
}
