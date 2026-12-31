import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { CheckIcon } from "lucide-react";
import { useMemo, useState, type CSSProperties } from "react";
import {
  DEFAULT_AMBIANCE_EFFECT,
  DEFAULT_AMBIANCE_INTENSITY,
  DEFAULT_AMBIANCE_OPACITY,
  DEFAULT_AMBIANCE_REACT_MODE,
  DEFAULT_CELESTIAL_MODE,
  DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS,
  DEFAULT_GEMINI_CELESTIAL_MODE,
  DEFAULT_SIDEBAR_STAR_MOTION,
  type AmbianceEffect,
  type SidebarStarMotion,
} from "@cafecode/contracts/settings";

import {
  AMBIANCE_COST_LABEL,
  AMBIANCE_EFFECTS,
  type AmbianceCost,
} from "../../ambiance/ambianceEffects";

import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { normalizeAccentColor } from "../../themeAccent";
import { cn } from "../../lib/utils";
import { InfoTip } from "../ui/info-tip";
import { SegmentedControl } from "../ui/segmented-control";
import { Slider } from "../ui/slider";
import { Switch } from "../ui/switch";
import { ambianceSettingsFromStrength, ambianceStrengthFromSettings } from "./ambianceStrength";
import {
  SettingResetButton,
  SettingsNested,
  SettingsNestedRow,
  SettingsRow,
  SettingsSection,
  settingsSearchAnchorProps,
} from "./settingsLayout";

const EFFECT_TILES = AMBIANCE_EFFECTS;

/** The styles shown before "Show all": a light-to-heavy spread of looks. */
const FEATURED_EFFECTS: ReadonlySet<AmbianceEffect> = new Set<AmbianceEffect>([
  "stars",
  "rain",
  "snow",
  "aurora",
  "blossom",
  "matrix",
  "fire",
  "core",
]);

/**
 * Cost dot colors. The range across the catalog is wide — a 50-node 2D graph up
 * to a per-pixel volumetric orb — so the picker says what a choice costs before
 * someone lands on a heavy one on a machine that will struggle.
 */
const COST_DOT_CLASS: Record<AmbianceCost, string> = {
  light: "bg-status-done",
  medium: "bg-status-attention",
  heavy: "bg-status-error",
};

type StarChoice = "off" | "still" | "drift";

function starChoice(motion: SidebarStarMotion): StarChoice {
  return motion === "drift" || motion === "plugged-in" ? "drift" : motion;
}

function SurfaceChip({
  label,
  accessibleLabel,
  checked,
  onCheckedChange,
}: {
  label: string;
  accessibleLabel: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      aria-label={accessibleLabel}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "focus-ring inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition-colors duration-(--duration-fast)",
        checked
          ? "border-primary/40 bg-primary/10 text-foreground"
          : "border-border-subtle text-muted-foreground hover:border-border-strong",
      )}
    >
      <CheckIcon
        aria-hidden="true"
        className={cn(
          "size-3 transition-[opacity,width] duration-(--duration-fast)",
          checked ? "w-3 opacity-100" : "w-0 opacity-0",
        )}
      />
      {label}
    </button>
  );
}

/**
 * Settings → Appearance → Effects: the optional animated background layer, the
 * sidebar stars and whether decorations keep moving in the background. Effect
 * colors follow the Appearance accent color.
 */
export function EffectsSettingsSection() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const [showAllStyles, setShowAllStyles] = useState(
    () => !FEATURED_EFFECTS.has(settings.ambianceEffect),
  );

  // Tile previews are tinted like the live layer: the accent color, then the
  // theme's own sidebar accent (via the CSS fallback).
  const previewAccent = useMemo(
    () =>
      normalizeAccentColor(settings.appAccentColor) ??
      normalizeAccentColor(settings.themeAccentColor) ??
      undefined,
    [settings.appAccentColor, settings.themeAccentColor],
  );
  const tiles = showAllStyles
    ? uiPresentation.EFFECT_TILES
    : uiPresentation.EFFECT_TILES.filter((tile) => FEATURED_EFFECTS.has(tile.effect));

  const strength = ambianceStrengthFromSettings(settings.ambianceIntensity);
  const strengthChanged =
    settings.ambianceIntensity !== DEFAULT_AMBIANCE_INTENSITY ||
    settings.ambianceOpacity !== DEFAULT_AMBIANCE_OPACITY;
  const stars = starChoice(settings.sidebarStarMotion);

  return (
    <SettingsSection title={uiText("Effects", undefined, undefined, uiLocale)}>
      <SettingsRow
        searchId="appearance.weatherLayer"
        title={
          <>
            {uiText("Background effects", undefined, undefined, uiLocale)}
            <InfoTip>
              {uiText(
                "An animated layer behind the app. Effect colors follow your accent color.",
                undefined,
                undefined,
                uiLocale,
              )}
            </InfoTip>
          </>
        }
        description={uiText("Uses more battery.", undefined, undefined, uiLocale)}
        control={
          <Switch
            checked={settings.ambianceEnabled}
            onCheckedChange={(checked) => updateSettings({ ambianceEnabled: Boolean(checked) })}
            aria-label={uiText("Background effects", undefined, undefined, uiLocale)}
          />
        }
      >
        <SettingsNested open={settings.ambianceEnabled}>
          <div className="py-2" {...settingsSearchAnchorProps("appearance.weatherEffect", "row")}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-ui font-medium text-foreground">
                {uiText("Style", undefined, "background effect", uiLocale)}
                {settings.ambianceEffect !== DEFAULT_AMBIANCE_EFFECT ? (
                  <SettingResetButton
                    label={uiText("effect style", undefined, undefined, uiLocale)}
                    onClick={() => updateSettings({ ambianceEffect: DEFAULT_AMBIANCE_EFFECT })}
                  />
                ) : null}
              </span>
              <button
                type="button"
                aria-expanded={showAllStyles}
                className="focus-ring rounded-sm text-xs text-primary hover:underline"
                onClick={() => setShowAllStyles((value) => !value)}
              >
                {showAllStyles
                  ? uiText("Show fewer", undefined, undefined, uiLocale)
                  : uiText(
                      "Show all {count}",
                      { count: uiPresentation.EFFECT_TILES.length },
                      undefined,
                      uiLocale,
                    )}
              </button>
            </div>
            <div
              className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-8"
              style={
                previewAccent
                  ? ({ "--cafe-ambiance-accent": previewAccent } as CSSProperties)
                  : undefined
              }
            >
              {tiles.map((tile) => {
                const selected = settings.ambianceEffect === tile.effect;
                return (
                  <button
                    key={tile.effect}
                    type="button"
                    aria-pressed={selected}
                    aria-label={uiText(
                      "{value0} effect",
                      { value0: tile.label },
                      undefined,
                      uiLocale,
                    )}
                    className="group focus-ring min-w-0 animate-enter-fade space-y-1 rounded-lg text-left"
                    onClick={() => updateSettings({ ambianceEffect: tile.effect })}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "cafe-ambiance-preview block h-11 rounded-lg border transition-[border-color,box-shadow] duration-(--duration-fast)",
                        tile.previewClass,
                        selected
                          ? "border-primary ring-2 ring-primary/30"
                          : "border-border-subtle group-hover:border-border-strong",
                      )}
                    />
                    <span
                      className={cn(
                        "flex items-center justify-center gap-1 truncate text-2xs",
                        selected ? "text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn("size-1.5 shrink-0 rounded-full", COST_DOT_CLASS[tile.cost])}
                      />
                      <span className="truncate">{tile.label}</span>
                      <span className="sr-only">
                        {AMBIANCE_COST_LABEL[tile.cost]}
                        {tile.backend === "webgl"
                          ? uiText(" · GPU", undefined, undefined, uiLocale)
                          : ""}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-subtle-foreground">
              {(["light", "medium", "heavy"] as const).map((cost) => (
                <span key={cost} className="inline-flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 rounded-full", COST_DOT_CLASS[cost])}
                  />
                  {AMBIANCE_COST_LABEL[cost]}
                </span>
              ))}
            </p>
          </div>

          <SettingsNestedRow
            searchId="appearance.weatherIntensity"
            title={uiText("Strength", undefined, "background effect", uiLocale)}
            resetAction={
              strengthChanged ? (
                <SettingResetButton
                  label={uiText("effect strength", undefined, undefined, uiLocale)}
                  onClick={() =>
                    updateSettings({
                      ambianceIntensity: DEFAULT_AMBIANCE_INTENSITY,
                      ambianceOpacity: DEFAULT_AMBIANCE_OPACITY,
                    })
                  }
                />
              ) : null
            }
            control={
              <div className="flex w-full items-center gap-3 text-2xs text-muted-foreground sm:w-64">
                {uiText("Subtle", undefined, "effect strength", uiLocale)}
                <Slider
                  value={strength}
                  min={0}
                  max={1}
                  step={0.05}
                  aria-label={uiText("Effect strength", undefined, undefined, uiLocale)}
                  onValueChange={(value) => updateSettings(ambianceSettingsFromStrength(value))}
                />
                {uiText("Bold", undefined, "effect strength", uiLocale)}
              </div>
            }
          />

          <SettingsNestedRow
            searchId="appearance.weatherReact"
            title={uiText("React to chat activity", undefined, undefined, uiLocale)}
            resetAction={
              settings.ambianceReactMode !== DEFAULT_AMBIANCE_REACT_MODE ? (
                <SettingResetButton
                  label={uiText("chat activity reaction", undefined, undefined, uiLocale)}
                  onClick={() => updateSettings({ ambianceReactMode: DEFAULT_AMBIANCE_REACT_MODE })}
                />
              ) : null
            }
            control={
              <Switch
                // "session" (lifecycle only) predates this switch; it still
                // counts as reacting, and turning the switch on chooses "live".
                checked={settings.ambianceReactMode !== "off"}
                onCheckedChange={(checked) =>
                  updateSettings({ ambianceReactMode: checked ? "live" : "off" })
                }
                aria-label={uiText("React to chat activity", undefined, undefined, uiLocale)}
              />
            }
          />

          <SettingsNestedRow
            searchId="appearance.weatherSurfaces"
            title={
              <>
                {uiText("Show on", undefined, "effect surfaces", uiLocale)}
                <InfoTip>
                  {uiText(
                    "On the composer, the effect tints the prompt frame instead of drawing over it.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                </InfoTip>
              </>
            }
            control={
              <div className="flex flex-wrap justify-end gap-1.5">
                <SurfaceChip
                  label={uiText("Sidebar", undefined, undefined, uiLocale)}
                  accessibleLabel={uiText(
                    "Show effects on the sidebar",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                  checked={settings.ambianceSurfaceSidebar}
                  onCheckedChange={(checked) => updateSettings({ ambianceSurfaceSidebar: checked })}
                />
                <SurfaceChip
                  label={uiText("Chat", undefined, undefined, uiLocale)}
                  accessibleLabel={uiText(
                    "Show effects on the chat",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                  checked={settings.ambianceSurfaceThread}
                  onCheckedChange={(checked) => updateSettings({ ambianceSurfaceThread: checked })}
                />
                <SurfaceChip
                  label={uiText("Composer", undefined, undefined, uiLocale)}
                  accessibleLabel={uiText(
                    "Show effects on the composer",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                  checked={settings.ambianceSurfaceComposer}
                  onCheckedChange={(checked) =>
                    updateSettings({ ambianceSurfaceComposer: checked })
                  }
                />
              </div>
            }
          />
        </SettingsNested>
      </SettingsRow>

      <SettingsRow
        searchId="appearance.sidebarStarMotion"
        title={uiText("Sidebar stars", undefined, undefined, uiLocale)}
        resetAction={
          settings.sidebarStarMotion !== DEFAULT_SIDEBAR_STAR_MOTION ? (
            <SettingResetButton
              label={uiText("sidebar stars", undefined, undefined, uiLocale)}
              onClick={() => updateSettings({ sidebarStarMotion: DEFAULT_SIDEBAR_STAR_MOTION })}
            />
          ) : null
        }
        control={
          <SegmentedControl<StarChoice>
            aria-label={uiText("Sidebar stars", undefined, undefined, uiLocale)}
            value={stars}
            onValueChange={(value) =>
              updateSettings({
                // Drift keeps the battery-saving behavior unless it was
                // explicitly turned off below.
                sidebarStarMotion:
                  value === "drift"
                    ? settings.sidebarStarMotion === "drift"
                      ? "drift"
                      : "plugged-in"
                    : value,
              })
            }
            options={[
              { value: "off", label: uiText("Off", undefined, undefined, uiLocale) },
              { value: "still", label: uiText("Still", undefined, "sidebar stars", uiLocale) },
              { value: "drift", label: uiText("Drift", undefined, "sidebar stars", uiLocale) },
            ]}
          />
        }
      >
        <SettingsNested open={stars === "drift"}>
          <SettingsNestedRow
            title={uiText("Pause on battery", undefined, undefined, uiLocale)}
            control={
              <Switch
                checked={settings.sidebarStarMotion !== "drift"}
                onCheckedChange={(checked) =>
                  updateSettings({ sidebarStarMotion: checked ? "plugged-in" : "drift" })
                }
                aria-label={uiText(
                  "Pause sidebar stars on battery",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              />
            }
          />
        </SettingsNested>
      </SettingsRow>

      <SettingsRow
        searchId="appearance.celestialMode"
        title={uiText("Celestial mode", undefined, undefined, uiLocale)}
        description={uiText(
          "Choose a Codex model and adjust reasoning effort with an interactive sky.",
          undefined,
          undefined,
          uiLocale,
        )}
        resetAction={
          settings.celestialMode !== DEFAULT_CELESTIAL_MODE ? (
            <SettingResetButton
              label={uiText("Celestial mode", undefined, undefined, uiLocale)}
              onClick={() => updateSettings({ celestialMode: DEFAULT_CELESTIAL_MODE })}
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.celestialMode}
            onCheckedChange={(checked) => updateSettings({ celestialMode: checked })}
            aria-label={uiText("Celestial mode", undefined, undefined, uiLocale)}
          />
        }
      />

      <SettingsRow
        searchId="appearance.geminiCelestialMode"
        title={uiText("Twin Suns for Gemini", undefined, undefined, uiLocale)}
        description={uiText(
          "Choose a Gemini model and adjust thinking effort with two orbiting suns.",
          undefined,
          undefined,
          uiLocale,
        )}
        resetAction={
          settings.geminiCelestialMode !== DEFAULT_GEMINI_CELESTIAL_MODE ? (
            <SettingResetButton
              label={uiText("Twin Suns for Gemini", undefined, undefined, uiLocale)}
              onClick={() => updateSettings({ geminiCelestialMode: DEFAULT_GEMINI_CELESTIAL_MODE })}
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.geminiCelestialMode}
            onCheckedChange={(checked) => updateSettings({ geminiCelestialMode: checked })}
            aria-label={uiText("Twin Suns for Gemini", undefined, undefined, uiLocale)}
          />
        }
      />

      <SettingsRow
        searchId="appearance.animateWhileUnfocused"
        title={uiText("Animate while unfocused", undefined, undefined, uiLocale)}
        description={uiText(
          "Keep decorations moving while Cafe is in the background.",
          undefined,
          undefined,
          uiLocale,
        )}
        resetAction={
          settings.continueBackgroundAnimations !== DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS ? (
            <SettingResetButton
              label={uiText("animations while unfocused", undefined, undefined, uiLocale)}
              onClick={() =>
                updateSettings({
                  continueBackgroundAnimations: DEFAULT_CONTINUE_BACKGROUND_ANIMATIONS,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.continueBackgroundAnimations}
            onCheckedChange={(checked) =>
              updateSettings({ continueBackgroundAnimations: Boolean(checked) })
            }
            aria-label={uiText(
              "Keep animations running in background",
              undefined,
              undefined,
              uiLocale,
            )}
          />
        }
      />
    </SettingsSection>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = { EFFECT_TILES };
