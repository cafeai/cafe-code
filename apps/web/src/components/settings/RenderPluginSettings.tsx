import {
  MAX_INSTALLED_RENDER_PLUGINS,
  MAX_RENDER_PLUGIN_BYTES,
  type DevicePreferencesPatch,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { FileUpIcon, PuzzleIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import {
  updateDevicePreferences,
  useDevicePreferences,
  useDevicePreferencesHydrated,
} from "../../hooks/devicePreferencesState";
import { useUiLocale } from "../../i18n";
import { PreviewCards } from "../../renderPlugins/PreviewCards";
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

type ImportState = { kind: "idle" } | { kind: "reading" } | RenderPluginReview;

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
          <PreviewCards key={current.id} preview={current.preview} />
        ) : (
          <Preview />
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

  const replacement =
    pending.kind === "review" &&
    library.find((entry) => entry.plugin?.id === pending.plugin.id)?.plugin;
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
      title={uiText("Plugins", undefined, undefined, locale)}
      description={uiText(
        "Import themes and visual effects from ZIP files on this device.",
        undefined,
        undefined,
        locale,
      )}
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
          <span {...settingsSearchAnchorProps("plugins.import", "row")}>
            <Button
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
      {pending.kind === "review" && (
        <SettingsSection title={uiText("Review plugin", undefined, undefined, locale)}>
          <SettingsRow
            title={<PluginTitle plugin={pending.plugin} />}
            description={
              pending.plugin.description && (
                <bdi className="wrap-anywhere">{pending.plugin.description}</bdi>
              )
            }
            status={
              full
                ? uiText("Remove a plugin before installing another.", undefined, undefined, locale)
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
                  disabled={full}
                  onClick={() => {
                    const patch = changePluginLibrary(library, enabled, {
                      kind: "install",
                      plugin: pending.plugin,
                      source: pending.source,
                    });
                    if (!patch) return;
                    save(patch);
                    setPending({ kind: "idle" });
                  }}
                >
                  {replacement
                    ? uiText("Replace", undefined, undefined, locale)
                    : uiText("Install", undefined, undefined, locale)}
                </Button>
              </>
            }
          />
          <PluginPreview plugins={[pending.plugin]} />
        </SettingsSection>
      )}
      {(library.length > 0 || pending.kind !== "review") && (
        <SettingsSection title={uiText("Visual plugins", undefined, undefined, locale)}>
          {!library.length && (
            <div className="flex items-center gap-4 px-5 py-6">
              <PuzzleIcon aria-hidden className="size-6 shrink-0 text-subtle-foreground" />
              <div className="space-y-1">
                <p className="text-ui font-medium">
                  {uiText("No plugins installed", undefined, undefined, locale)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {uiText(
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
              />
            );
          })}
          {library.length > 0 && pending.kind !== "review" && <PluginPreview plugins={active} />}
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}
