import {
  DEFAULT_CELESTIAL_MODE,
  DEFAULT_CLAUDE_PAPER_SUN,
  DEFAULT_GEMINI_CELESTIAL_MODE,
  DEFAULT_GROK_EVENT_HORIZON,
} from "@cafecode/contracts/settings";
import { uiText } from "@cafecode/shared/i18n";
import { SparklesIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useUiLocale } from "~/i18n";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { AntigravityIcon, ClaudeAI, GrokIcon, OpenAI } from "../Icons";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, settingsSearchAnchorProps } from "./settingsLayout";

// Decorative chunks may have expired after a web deployment. Losing an
// illustration must never take the user's local settings controls with it.
function missingScene() {
  return { default: () => <SparklesIcon className="absolute inset-0 m-auto size-7" /> };
}

// Paint stills with the actual picker artwork, never a second set of assets
// or a live account lookup. A sample illustrates the effect independently
// of which models a connected account can use.
const CodexPreview = lazy(() =>
  import("../chat/CelestialScene").then(
    (module) => ({
      default: () => (
        <span className="absolute inset-x-0 top-1/2 aspect-square -translate-y-1/2">
          <module.CelestialScene
            family="astra"
            effort={0.94}
            previous={null}
            next={null}
            persistent={false}
            reducedMotion
          />
        </span>
      ),
    }),
    missingScene,
  ),
);
const ClaudePreview = lazy(() =>
  import("../chat/ClaudePaperSunScene").then(
    (module) => ({
      default: () => <module.ClaudePaperSunScene family="opus" effort={0.5} fast={false} still />,
    }),
    missingScene,
  ),
);
const GeminiPreview = lazy(() =>
  import("../chat/GeminiCelestialScene").then(
    (module) => ({
      default: () => <module.GeminiCelestialScene family="neon" effort={0.75} reducedMotion />,
    }),
    missingScene,
  ),
);

const GrokPreview = lazy(() =>
  import("../chat/GrokEventHorizonScene").then(
    (module) => ({
      default: () => <module.GrokEventHorizonScene model="grok-5-beta" effort={0.78} still />,
    }),
    missingScene,
  ),
);

function PickerArtwork({ children }: { children: ReactNode }) {
  const host = useRef<HTMLSpanElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // Appearance is long. Don't import or rasterize all the scenes just
    // because someone came here to change their theme or language.
    const node = host.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.at(-1)?.isIntersecting || host.current !== node) return;
      observer.disconnect();
      setReady(true);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <span
      aria-hidden="true"
      ref={host}
      className="relative block aspect-[408/256] w-full overflow-hidden bg-[color-mix(in_srgb,var(--color-black)_90%,var(--primary))] text-[color-mix(in_srgb,var(--primary)_37%,var(--color-white))]"
    >
      {ready ? <Suspense fallback={null}>{children}</Suspense> : null}
    </span>
  );
}

/** The preview and caption label one real switch. The reset remains a
 * separate action, and search can focus the switch even before art loads. */
function PickerTile({
  label,
  title,
  provider,
  icon,
  searchId,
  checked,
  defaultChecked,
  onChange,
  children,
}: {
  label: string;
  title: string;
  provider: string;
  icon: ReactNode;
  searchId: string;
  checked: boolean;
  defaultChecked: boolean;
  onChange: (next: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  const caption = useId();
  return (
    <div
      {...settingsSearchAnchorProps(searchId, "row")}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-xl border transition-colors duration-(--duration-fast)",
        checked
          ? "border-primary bg-primary/5"
          : "border-border bg-sunken hover:border-border-strong",
      )}
    >
      <label htmlFor={id} className="flex max-h-40 cursor-pointer items-center overflow-hidden">
        <span className="sr-only" id={caption}>
          {label}
        </span>
        <PickerArtwork>{children}</PickerArtwork>
      </label>
      <div className="flex flex-1 items-center gap-1 px-3 py-2.5">
        <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer space-y-0.5 wrap-anywhere">
          <span className="flex items-center gap-1.5 text-ui font-medium text-foreground">
            {icon}
            {provider}
          </span>
          <span className="block text-xs text-muted-foreground">{title}</span>
        </label>
        {checked !== defaultChecked ? (
          <SettingResetButton label={label} onClick={() => onChange(defaultChecked)} />
        ) : null}
        <span data-settings-row-control="" className="flex shrink-0 items-center">
          <Switch id={id} aria-labelledby={caption} checked={checked} onCheckedChange={onChange} />
        </span>
      </div>
    </div>
  );
}

export function ModelPickerEffects() {
  const locale = useUiLocale();
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const codexLabel = uiText("Celestial mode", undefined, undefined, locale);
  return (
    <SettingsRow
      className="@container"
      title={uiText("Model pickers", undefined, undefined, locale)}
      description={uiText(
        "Use animated controls to choose a model and adjust effort in the composer.",
        undefined,
        undefined,
        locale,
      )}
    >
      <div className="mt-3 grid grid-cols-1 gap-3 @md:grid-cols-2 @4xl:grid-cols-4">
        <PickerTile
          searchId="appearance.celestialMode"
          provider={uiText("Codex", undefined, undefined, locale)}
          icon={<OpenAI aria-hidden className="size-4 shrink-0" />}
          title={codexLabel}
          label={codexLabel}
          checked={settings.celestialMode}
          defaultChecked={DEFAULT_CELESTIAL_MODE}
          onChange={(celestialMode) => updateSettings({ celestialMode })}
        >
          <CodexPreview />
        </PickerTile>
        <PickerTile
          searchId="appearance.claudePaperSun"
          provider={uiText("Claude", undefined, undefined, locale)}
          icon={<ClaudeAI aria-hidden className="size-4 shrink-0" />}
          title={uiText("Paper Sun", undefined, undefined, locale)}
          label={uiText("Paper Sun for Claude", undefined, undefined, locale)}
          checked={settings.claudePaperSun}
          defaultChecked={DEFAULT_CLAUDE_PAPER_SUN}
          onChange={(claudePaperSun) => updateSettings({ claudePaperSun })}
        >
          <ClaudePreview />
        </PickerTile>
        <PickerTile
          searchId="appearance.geminiCelestialMode"
          provider={uiText("Gemini", undefined, undefined, locale)}
          icon={<AntigravityIcon aria-hidden className="size-4 shrink-0" />}
          title={uiText("Twin Suns", undefined, undefined, locale)}
          label={uiText("Twin Suns for Gemini", undefined, undefined, locale)}
          checked={settings.geminiCelestialMode}
          defaultChecked={DEFAULT_GEMINI_CELESTIAL_MODE}
          onChange={(geminiCelestialMode) => updateSettings({ geminiCelestialMode })}
        >
          <GeminiPreview />
        </PickerTile>
        <PickerTile
          searchId="appearance.grokEventHorizon"
          provider={uiText("Grok Build", undefined, undefined, locale)}
          icon={<GrokIcon aria-hidden className="size-4 shrink-0" />}
          title={uiText("Event Horizon", undefined, undefined, locale)}
          label={uiText("Event Horizon for Grok Build", undefined, undefined, locale)}
          checked={settings.grokEventHorizon}
          defaultChecked={DEFAULT_GROK_EVENT_HORIZON}
          onChange={(grokEventHorizon) => updateSettings({ grokEventHorizon })}
        >
          <GrokPreview />
        </PickerTile>
      </div>
    </SettingsRow>
  );
}
