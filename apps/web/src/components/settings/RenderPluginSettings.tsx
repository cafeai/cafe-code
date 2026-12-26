import {
  MAX_INSTALLED_RENDER_PLUGINS,
  MAX_RENDER_PLUGIN_BYTES,
  type DevicePreferencesPatch,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { FileUpIcon, GitBranchIcon, PuzzleIcon, Trash2Icon } from "lucide-react";
import { useMemo, useRef, useState } from "react";

import {
  updateDevicePreferences,
  useDevicePreferences,
  useDevicePreferencesHydrated,
} from "../../hooks/devicePreferencesState";
import { useUiLocale } from "../../i18n";
import { PluginViews } from "../../renderPlugins/PluginViews";
import { PreviewCards } from "../../renderPlugins/PreviewCards";
import { gitPluginEdit, type GitCandidate } from "../../renderPlugins/gitPluginPolicy";
import { AutoUpdate, GitImportForm, GitPluginControls, GitSource } from "./GitPluginSettings";
import { BehaviorPluginSettings } from "./BehaviorPluginSettings";
import { PluginSurface, usePluginLibrary } from "../../renderPlugins/RenderPlugins";
import {
  activeRenderPlugins,
  changePluginLibrary,
  reviewRenderPluginFile,
  type InstalledPlugin,
  type RenderPlugin,
  type RenderPluginReview,
} from "@cafecode/shared/renderPlugins";
import { Button } from "../ui/button";
import { Slider } from "../ui/slider";
import { Switch } from "../ui/switch";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  settingsSearchAnchorProps,
} from "./settingsLayout";

type ImportState =
  | { kind: "idle" | "reading" | "git" }
  | {
      kind: "git-review";
      candidate: GitCandidate;
      previous: string | undefined;
      autoUpdate: boolean;
    }
  | RenderPluginReview;

function Preview() {
  const locale = useUiLocale();
  const [percent, setPercent] = useState(88);
  const label = uiText("Preview", undefined, undefined, locale);
  return (
    <div className="flex items-center gap-4 border-t border-border-subtle px-4 pt-4 pb-7 text-xs text-muted-foreground sm:px-5">
      <span>{label}</span>
      <Slider size="lg" value={percent} onValueChange={setPercent} aria-label={label} />
      <span className="w-10 shrink-0 text-right tabular-nums">
        {uiText("{percent}%", { percent }, undefined, locale)}
      </span>
    </div>
  );
}

function PluginPreview({ plugins }: { readonly plugins: readonly RenderPlugin[] }) {
  const authored = plugins.filter((plugin) => plugin.preview);
  const [selected, select] = useState<string>();
  const current = authored.find((plugin) => plugin.id === selected) ?? authored[0];
  return (
    <>
      {authored.length > 1 && (
        <div className="flex flex-wrap gap-2 border-t p-3">
          {authored.map((plugin) => (
            <Button
              key={plugin.id}
              size="sm"
              aria-pressed={current === plugin}
              onClick={() => select(plugin.id)}
            >
              <bdi>{plugin.name}</bdi>
            </Button>
          ))}
        </div>
      )}
      <PluginSurface scope="preview" plugins={plugins}>
        {current?.preview ? (
          <PreviewCards owner={current.id} key={current.id} preview={current.preview} />
        ) : (
          <>
            <PluginViews />
            <Preview />
          </>
        )}
      </PluginSurface>
    </>
  );
}

function PluginTitle({ plugin }: { plugin: RenderPlugin }) {
  return (
    <span className="min-w-0 wrap-anywhere">
      <bdi>{plugin.name}</bdi>
      {plugin.version && (
        <span className="ms-2 rounded-sm border px-1.5 py-0.5 text-xs font-normal text-muted-foreground tabular-nums">
          {plugin.version}
        </span>
      )}
      {plugin.name.toLowerCase() !== plugin.id && (
        <span className="ms-2 font-mono text-2xs font-normal text-subtle-foreground">
          {plugin.id}
        </span>
      )}
    </span>
  );
}

export function RenderPluginSettings() {
  const locale = useUiLocale();
  const library = usePluginLibrary();
  const hydrated = useDevicePreferencesHydrated();
  const enabled = useDevicePreferences((prefs) => prefs.enabledRenderPlugins);
  const active = activeRenderPlugins(library, enabled);
  const [pending, setPending] = useState<ImportState>({ kind: "idle" });
  const [removing, setRemoving] = useState<InstalledPlugin | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const canImportGit = !!window.desktopBridge?.reviewGitPlugin;
  const importLabel = uiText("Import plugin ZIP", undefined, undefined, locale);
  const cancel = uiText("Cancel", undefined, undefined, locale);

  function save(patch: DevicePreferencesPatch) {
    setSaveFailed(false);
    updateDevicePreferences(patch, () => setSaveFailed(true));
  }

  async function review(file: File) {
    setRemoving(null);
    setPending({ kind: "reading" });
    setPending(await reviewRenderPluginFile(file));
  }

  function reviewRepository(candidate: GitCandidate) {
    const existing = library.find((entry) => entry.plugin?.id === candidate.plugin.id);
    setRemoving(null);
    setPending({
      kind: "git-review",
      candidate,
      previous: existing?.source,
      autoUpdate: existing?.git?.revision.url === candidate.revision.url && existing.git.autoUpdate,
    });
    scroller.current?.scrollTo({ top: 0 });
  }

  const gitReview = pending.kind === "git-review" ? pending : null;
  const preview = pending.kind === "review" ? pending.plugin : gitReview?.candidate.plugin;
  const existing = preview && library.find((entry) => entry.plugin?.id === preview.id);
  const replacement = existing?.plugin;
  const stale = gitReview && gitReview.previous !== existing?.source;
  const edit = useMemo(
    () =>
      gitReview && !stale
        ? gitPluginEdit(library, enabled, gitReview.candidate, gitReview.autoUpdate)
        : null,
    [gitReview, stale, library, enabled],
  );
  const full = !replacement && library.length >= MAX_INSTALLED_RENDER_PLUGINS;
  const error =
    pending.kind === "invalid"
      ? uiText(
          "Choose a valid Cafe plugin ZIP with a manifest.json and its referenced files.",
          undefined,
          undefined,
          locale,
        )
      : pending.kind === "oversize"
        ? uiText(
            "Choose a plugin ZIP of {limit} MiB or less.",
            { limit: MAX_RENDER_PLUGIN_BYTES / (1024 * 1024) },
            undefined,
            locale,
          )
        : pending.kind === "unreadable"
          ? uiText(
              "Could not read the plugin ZIP. Check that the file is available.",
              undefined,
              undefined,
              locale,
            )
          : null;

  return (
    <SettingsPageContainer
      scrollerRef={scroller}
      title={uiText("Plugins", undefined, undefined, locale)}
      description={
        canImportGit
          ? uiText("Manage themes and visual effects on this device.", undefined, undefined, locale)
          : uiText(
              "Import themes and visual effects from ZIP files on this device.",
              undefined,
              undefined,
              locale,
            )
      }
      actions={
        <>
          <input
            ref={input}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            className="sr-only"
            tabIndex={-1}
            aria-label={uiText("Plugin file", undefined, undefined, locale)}
            disabled={!hydrated || pending.kind === "reading"}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void review(file);
            }}
          />
          {canImportGit && (
            <span {...settingsSearchAnchorProps("plugins.git", "row")}>
              <Button
                disabled={!hydrated || pending.kind === "reading" || pending.kind === "git"}
                onClick={() => {
                  setRemoving(null);
                  setPending({ kind: "git" });
                }}
              >
                <GitBranchIcon aria-hidden />
                {uiText("Import from Git", undefined, undefined, locale)}
              </Button>
            </span>
          )}
          <span {...settingsSearchAnchorProps("plugins.import", "row")}>
            <Button
              variant={canImportGit ? "outline" : "default"}
              disabled={!hydrated || pending.kind === "reading"}
              onClick={() => input.current?.click()}
            >
              <FileUpIcon aria-hidden />
              {importLabel}
            </Button>
          </span>
        </>
      }
    >
      {saveFailed && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {uiText(
            "Could not save this change. Check the current plugin list and try again.",
            undefined,
            undefined,
            locale,
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      )}
      {pending.kind === "git" && (
        <GitImportForm onReview={reviewRepository} cancel={() => setPending({ kind: "idle" })} />
      )}
      {preview && (
        <SettingsSection title={uiText("Review plugin", undefined, undefined, locale)}>
          <SettingsRow
            title={<PluginTitle plugin={preview} />}
            description={
              preview.description && <bdi className="wrap-anywhere">{preview.description}</bdi>
            }
            status={
              full
                ? uiText("Remove a plugin before installing another.", undefined, undefined, locale)
                : stale
                  ? uiText(
                      "The installed copy changed. Preview the repository again.",
                      undefined,
                      undefined,
                      locale,
                    )
                  : gitReview && !edit
                    ? uiText(
                        "This revision cannot replace the installed copy.",
                        undefined,
                        undefined,
                        locale,
                      )
                    : edit?.action === "link"
                      ? uiText(
                          "The designs match. Linking keeps your current settings.",
                          undefined,
                          undefined,
                          locale,
                        )
                      : edit?.action === "update"
                        ? uiText(
                            "Updating keeps the current on or off state.",
                            undefined,
                            undefined,
                            locale,
                          )
                        : replacement
                          ? uiText(
                              "This replaces {name} and turns it off.",
                              { name: replacement.name },
                              undefined,
                              locale,
                            )
                          : uiText("New plugins are off by default.", undefined, undefined, locale)
            }
            control={
              <>
                <Button variant="ghost" size="sm" onClick={() => setPending({ kind: "idle" })}>
                  {cancel}
                </Button>
                <Button
                  size="sm"
                  disabled={full || (!!gitReview && !edit)}
                  onClick={() => {
                    const patch =
                      pending.kind === "review"
                        ? changePluginLibrary(library, enabled, {
                            kind: "install",
                            plugin: pending.plugin,
                            source: pending.source,
                          })
                        : edit?.patch;
                    if (!patch) return;
                    save(patch);
                    setPending({ kind: "idle" });
                  }}
                >
                  {edit?.action === "link"
                    ? uiText("Link repository", undefined, undefined, locale)
                    : edit?.action === "update"
                      ? uiText("Update", undefined, undefined, locale)
                      : replacement
                        ? uiText("Replace", undefined, undefined, locale)
                        : uiText("Install", undefined, undefined, locale)}
                </Button>
              </>
            }
          >
            {gitReview && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-3">
                <div className="min-w-0 space-y-1">
                  <GitSource revision={gitReview.candidate.revision} />
                  <p className="text-2xs text-muted-foreground">
                    {uiText(
                      "Cafe checks daily. Auto-update installs compatible minor and patch releases.",
                      undefined,
                      undefined,
                      locale,
                    )}
                  </p>
                  {!gitReview.candidate.revision.tagVersion && (
                    <p className="text-2xs text-muted-foreground">
                      {uiText(
                        "This repository has no stable tags. Branch changes require review.",
                        undefined,
                        undefined,
                        locale,
                      )}
                    </p>
                  )}
                </div>
                <AutoUpdate
                  name={preview.name}
                  checked={gitReview.autoUpdate}
                  onChange={(autoUpdate) => setPending({ ...gitReview, autoUpdate })}
                />
              </div>
            )}
          </SettingsRow>
          <PluginPreview plugins={[preview]} />
        </SettingsSection>
      )}
      {!gitReview && (library.length > 0 || (!preview && pending.kind !== "git")) && (
        <SettingsSection title={uiText("On this device", undefined, undefined, locale)}>
          {!library.length && (
            <div className="flex items-center gap-4 px-5 py-6">
              <PuzzleIcon aria-hidden className="size-6 shrink-0 text-subtle-foreground" />
              <div className="space-y-1">
                <p className="text-ui font-medium">
                  {uiText("No plugins installed", undefined, undefined, locale)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {canImportGit
                    ? uiText(
                        "Import a Git repository or ZIP to preview a plugin.",
                        undefined,
                        undefined,
                        locale,
                      )
                    : uiText(
                        "Import a Cafe plugin ZIP to preview it before installing.",
                        undefined,
                        undefined,
                        locale,
                      )}
                </p>
              </div>
            </div>
          )}
          {library.map((entry, index) => {
            const { plugin } = entry;
            const name = plugin?.name ?? uiText("Unreadable plugin", undefined, undefined, locale);
            const checked = !!plugin && active.includes(plugin);
            const next = checked ? active.filter((item) => item !== plugin) : active;
            const nextIds = next.map((item) => item.id);
            if (!checked && plugin) nextIds.push(plugin.id);
            const otherTheme =
              !checked && !!plugin?.slots.darkTheme && active.some((item) => item.slots.darkTheme);
            const blocked =
              !checked && !!plugin && activeRenderPlugins(library, nextIds).length === 0;
            return (
              <SettingsRow
                key={plugin?.id ?? index}
                title={plugin ? <PluginTitle plugin={plugin} /> : name}
                description={
                  plugin?.description && <bdi className="wrap-anywhere">{plugin.description}</bdi>
                }
                status={
                  otherTheme
                    ? uiText("Turn off the active dark theme first.", undefined, undefined, locale)
                    : blocked
                      ? uiText(
                          "Turn off another plugin to make room for these layers.",
                          undefined,
                          undefined,
                          locale,
                        )
                      : plugin?.slots.darkTheme
                        ? uiText("Applies in dark mode.", undefined, undefined, locale)
                        : undefined
                }
                control={
                  removing === entry ? (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => setRemoving(null)}>
                        {cancel}
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive-outline"
                        onClick={() => {
                          const patch = changePluginLibrary(library, enabled, {
                            kind: "remove",
                            entry,
                          });
                          if (patch) save(patch);
                          setRemoving(null);
                        }}
                      >
                        {uiText("Remove", undefined, undefined, locale)}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={uiText("Remove {name}", { name }, undefined, locale)}
                        onClick={() => setRemoving(entry)}
                      >
                        <Trash2Icon aria-hidden className="size-4 text-muted-foreground" />
                      </Button>
                      {plugin && (
                        <Switch
                          aria-label={name}
                          checked={checked}
                          disabled={blocked}
                          onCheckedChange={() => save({ enabledRenderPlugins: nextIds })}
                        />
                      )}
                    </>
                  )
                }
              >
                {entry.git && plugin && (
                  <GitPluginControls
                    entry={entry}
                    library={library}
                    onReview={reviewRepository}
                    save={save}
                  />
                )}
              </SettingsRow>
            );
          })}
          {library.length > 0 && pending.kind !== "review" && <PluginPreview plugins={active} />}
        </SettingsSection>
      )}
      <BehaviorPluginSettings />
    </SettingsPageContainer>
  );
}
