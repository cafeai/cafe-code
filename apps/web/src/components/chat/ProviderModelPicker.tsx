import {
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
} from "@cafecode/contracts";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { VariantProps } from "class-variance-authority";
import { ChevronDownIcon, ZapIcon } from "lucide-react";
import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
import { useHasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { Button, buttonVariants } from "../ui/button";
import {
  Drawer,
  DrawerDescription,
  DrawerHeader,
  DrawerPopup,
  DrawerTitle,
  DrawerTrigger,
} from "../ui/drawer";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import type { PickerQuotaEnvironment } from "./ModelPickerQuota";
import { ModelPickerContent } from "./ModelPickerContent";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import {
  ModelEsque,
  getTriggerDisplayModelLabel,
  getTriggerDisplayModelName,
} from "./providerIconUtils";
import { setModelPickerOpen } from "../../modelPickerOpenState";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { CelestialPickerState } from "./celestialPicker.logic";
import { CelestialPicker, CelestialTriggerIcon } from "./CelestialPicker";
import { IllustratedModelPicker } from "./IllustratedModelPicker";
import type { ClaudePaperSunState } from "./claudePaperSun.logic";
import type { GrokEventHorizonState } from "./grokEventHorizon.logic";
import { ThinkingLevelDial, useThinkingLevelDial } from "./ThinkingLevelDial";
import type { GeminiCelestialPickerState } from "./geminiCelestial.logic";
import { GeminiCelestialPicker } from "./GeminiCelestialPicker";

export const ProviderModelPicker = memo(function ProviderModelPicker(props: {
  /**
   * The instance currently selected in the composer. Drives the trigger
   * icon, label and the default-highlighted combobox row.
   */
  activeInstanceId: ProviderInstanceId;
  celestial?:
    | CelestialPickerState
    | GeminiCelestialPickerState
    | ClaudePaperSunState
    | GrokEventHorizonState
    | null;
  quotaEnvironment?: PickerQuotaEnvironment | undefined;
  model: string;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  /** Instance entries rendered in the sidebar + used to resolve display name. */
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings?: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  activeProviderIconClassName?: string;
  compact?: boolean;
  disabled?: boolean;
  open?: boolean;
  triggerVariant?: VariantProps<typeof buttonVariants>["variant"];
  triggerClassName?: string;
  onOpenChange?: (open: boolean) => void;
  /** Return the in-flight read to let the picker show a delayed progress line. */
  onRequestModelsRefresh?: (instanceId: ProviderInstanceId) => void | Promise<unknown>;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const uiLocale = useUiLocale();
  const useBottomDrawer = useHasOnScreenKeyboard();
  const [uncontrolledIsMenuOpen, setUncontrolledIsMenuOpen] = useState(false);
  // Explicit /model and keyboard requests still open the searchable list.
  // Only the opt-in composer trigger starts in the illustrated view.
  const [skyInstance, setSkyInstance] = useState<ProviderInstanceId | null>(null);
  const [pendingRefreshes, setPendingRefreshes] = useState(0);
  const requestedInstances = useRef(new Set<ProviderInstanceId>());
  const isMenuOpen = props.open ?? uncontrolledIsMenuOpen;
  const wasMenuOpenRef = useRef(false);
  const isDisabled = props.disabled;
  const requestModelsRefresh = props.onRequestModelsRefresh;

  // Resolve the active instance entry by exact routing key. The composer
  // resolves fallbacks before rendering this component; if the selected
  // instance disappears, do not infer a replacement from its driver kind.
  const activeEntry = useMemo(() => {
    return (
      props.instanceEntries.find((entry) => entry.instanceId === props.activeInstanceId) ?? null
    );
  }, [props.activeInstanceId, props.instanceEntries]);

  const activeInstanceId = props.activeInstanceId;
  const selectedInstanceOptions = props.modelOptionsByInstance.get(activeInstanceId) ?? [];
  // If the current slug belongs to a different instance (for example after
  // a provider switch or disable), prefer the active instance's first
  // option so the trigger icon and label stay in sync instead of showing
  // a stale foreign slug.
  const selectedModel =
    selectedInstanceOptions.find((option) => option.slug === props.model) ??
    (activeEntry?.snapshot.pluginDriver || activeEntry?.isAvailable === false
      ? undefined
      : selectedInstanceOptions[0]);
  const triggerTitle = selectedModel ? getTriggerDisplayModelName(selectedModel) : props.model;
  const triggerSubtitle = selectedModel?.subProvider;
  const triggerLabel = selectedModel ? getTriggerDisplayModelLabel(selectedModel) : props.model;
  const duplicateDriverCount = props.instanceEntries.filter(
    (entry) => activeEntry !== null && entry.driverKind === activeEntry.driverKind,
  ).length;
  const showInstanceBadge = Boolean(activeEntry?.accentColor) || duplicateDriverCount > 1;
  const celestial = props.celestial;
  const showSky = celestial && skyInstance === activeInstanceId;
  const effortLabel =
    celestial?.value === "persistent"
      ? celestial.persistent?.label
      : celestial?.levels.find((level) => level.id === celestial.value)?.label;
  // Moving effort onto the model button preserves the closed-composer
  // vertical drag and wheel shortcuts for Claude and Grok. The
  // popover and the mobile sheet both open on click, after a possible drag.
  const dial =
    (celestial?.provider === "claudeAgent" || celestial?.provider === "grok") &&
    !isDisabled &&
    celestial.value &&
    effortLabel &&
    celestial.levels.length > 1
      ? { ...celestial, value: celestial.value }
      : null;
  const dialProps = useThinkingLevelDial({
    control: dial,
    menuOpen: isMenuOpen,
    opensOnMouseDown: false,
  });

  const setIsMenuOpen = (open: boolean) => {
    props.onOpenChange?.(open);
    if (props.open === undefined) {
      setUncontrolledIsMenuOpen(open);
    }
  };

  useEffect(() => {
    setModelPickerOpen(isMenuOpen);
    return () => {
      setModelPickerOpen(false);
    };
  }, [isMenuOpen]);

  // The account that opens the picker need not own the chosen model. Request
  // each visited account at most once per open, including when the user returns
  // to a row after its request settled. The live provider feed owns the result.
  const refreshOnce = useCallback(
    (instanceId: ProviderInstanceId) => {
      const requested = requestedInstances.current;
      if (!isMenuOpen || isDisabled || !requestModelsRefresh || requested.has(instanceId)) return;
      requested.add(instanceId);
      const pending = requestModelsRefresh(instanceId);
      if (!(pending instanceof Promise)) return;
      setPendingRefreshes((count) => count + 1);
      // Keep progress visible until all overlapping reads settle. A response
      // belonging to a previous opening cannot clear the new indicator.
      const settle = () => {
        if (requestedInstances.current === requested) setPendingRefreshes((count) => count - 1);
      };
      pending.then(settle, settle);
    },
    [isMenuOpen, isDisabled, requestModelsRefresh],
  );

  useEffect(() => {
    const wasOpen = wasMenuOpenRef.current;
    wasMenuOpenRef.current = isMenuOpen;
    if (!wasOpen && isMenuOpen) refreshOnce(activeInstanceId);
    if (wasOpen && !isMenuOpen) {
      setSkyInstance(null);
      requestedInstances.current = new Set();
      setPendingRefreshes(0);
    }
  }, [activeInstanceId, isMenuOpen, refreshOnce]);

  const refreshBrowsedCodex = useCallback(
    (instanceId: ProviderInstanceId) => {
      const entry = props.instanceEntries.find((candidate) => candidate.instanceId === instanceId);
      if (entry?.driverKind === "codex" && entry.enabled && entry.isAvailable)
        refreshOnce(instanceId);
    },
    [props.instanceEntries, refreshOnce],
  );

  const handleInstanceModelChange = (instanceId: ProviderInstanceId, model: string) => {
    if (props.disabled) return;
    // Favorites, search and shortcuts may skip the account rail entirely.
    refreshBrowsedCodex(instanceId);
    props.onInstanceModelChange(instanceId, model);
    setIsMenuOpen(false);
  };

  const triggerButton = (
    <Button
      {...(dial ? dialProps : {})}
      size="sm"
      variant={props.triggerVariant ?? "ghost"}
      data-chat-provider-model-picker="true"
      aria-label={
        celestial
          ? uiText(
              "Celestial mode · {model} · {effort}",
              {
                model: triggerLabel,
                effort: effortLabel ?? uiText("Native default", undefined, undefined, uiLocale),
              },
              undefined,
              uiLocale,
            )
          : undefined
      }
      className={cn(
        "min-w-0 justify-start overflow-hidden whitespace-nowrap px-2 text-muted-foreground hover:text-foreground [&_svg]:mx-0",
        props.compact ? "max-w-64 shrink" : "max-w-48 shrink sm:max-w-56 sm:px-3",
        activeEntry && "@max-[22rem]/composer:shrink-0 @max-[22rem]/composer:px-1",
        celestial && "rounded-full bg-secondary text-secondary-foreground",
        dial && "select-none data-[dial-turning=drag]:cursor-grabbing",
        props.triggerClassName,
      )}
      disabled={props.disabled}
    >
      <span
        className={cn(
          "flex min-w-0 w-full box-border items-center gap-2 overflow-hidden",
          activeEntry && "@max-[22rem]/composer:gap-1",
          props.compact ? "sm:pl-1" : undefined,
        )}
      >
        {activeEntry ? (
          <ProviderInstanceIcon
            driverKind={activeEntry.driverKind}
            displayName={activeEntry.displayName}
            accentColor={activeEntry.accentColor}
            showBadge={showInstanceBadge}
            className={showInstanceBadge ? "size-5" : "size-4"}
            iconClassName={cn("size-4", props.activeProviderIconClassName)}
            badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3 text-[7px]"
          />
        ) : null}
        {celestial?.fast?.enabled ? (
          <ZapIcon aria-hidden="true" className="size-3.5 shrink-0 fill-current text-primary" />
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-provider-model-trigger-title="true"
                className={cn(
                  "min-w-0 flex-1 overflow-hidden",
                  triggerSubtitle
                    ? "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1"
                    : "truncate",
                  // In a tiny composer the label otherwise collapses down to
                  // one letter or clips the caret when Stop appears beside Send.
                  activeEntry && "@max-[22rem]/composer:sr-only",
                )}
              />
            }
          >
            {triggerSubtitle ? (
              <>
                <span className="min-w-0 truncate">{triggerSubtitle}</span>
                <span aria-hidden="true" className="shrink-0 opacity-60">
                  ·
                </span>
                <span className="min-w-0 truncate">{triggerTitle}</span>
              </>
            ) : (
              triggerTitle
            )}
          </TooltipTrigger>
          <TooltipPopup side="top">{triggerLabel}</TooltipPopup>
        </Tooltip>
        {celestial && celestial.provider !== "codex" ? (
          <>
            {dial ? (
              <span className="flex shrink-0 self-stretch border-l border-border pl-2 text-xs text-muted-foreground">
                <ThinkingLevelDial key={dial.ownerKey} control={dial} />
              </span>
            ) : (
              <span className="max-w-20 shrink-0 truncate border-l border-border pl-2 text-xs text-muted-foreground">
                {effortLabel ?? uiText("Native default", undefined, undefined, uiLocale)}
              </span>
            )}
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
          </>
        ) : celestial ? (
          <CelestialTriggerIcon state={celestial} />
        ) : (
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
        )}
      </span>
    </Button>
  );

  const onTriggerChange = (open: boolean) => {
    if (props.disabled) {
      setIsMenuOpen(false);
      return;
    }
    if (open) setSkyInstance(celestial ? activeInstanceId : null);
    setIsMenuOpen(open);
  };

  const pickerContent = (layout: "popover" | "sheet") => {
    if (showSky) {
      const skyProps = {
        active: isMenuOpen,
        onAllModels: () => setSkyInstance(null),
        onModelChange: (model: string) => {
          // Stay open for the orbit transition. Reuse the ordinary selection
          // path and never change accounts through a neighbor.
          if (!props.disabled && isMenuOpen) props.onInstanceModelChange(activeInstanceId, model);
        },
      };
      if (celestial.provider === "claudeAgent" || celestial.provider === "grok") {
        return <IllustratedModelPicker state={celestial} {...skyProps} />;
      }
      return celestial.provider === "gemini" ? (
        <GeminiCelestialPicker state={celestial} {...skyProps} />
      ) : (
        <CelestialPicker state={celestial} {...skyProps} />
      );
    }
    return (
      <ModelPickerContent
        activeInstanceId={activeInstanceId}
        quotaEnvironment={isMenuOpen ? props.quotaEnvironment : undefined}
        model={props.model}
        lockedProvider={props.lockedProvider}
        lockedContinuationGroupKey={props.lockedContinuationGroupKey ?? null}
        instanceEntries={props.instanceEntries}
        {...(props.keybindings ? { keybindings: props.keybindings } : {})}
        modelOptionsByInstance={props.modelOptionsByInstance}
        refreshing={pendingRefreshes > 0}
        onBrowseInstance={refreshBrowsedCodex}
        layout={layout}
        onRequestClose={() => setIsMenuOpen(false)}
        onInstanceModelChange={handleInstanceModelChange}
      />
    );
  };

  if (useBottomDrawer) {
    return (
      <Drawer side="bottom" open={isMenuOpen} onOpenChange={onTriggerChange}>
        <DrawerTrigger render={triggerButton} />
        <DrawerPopup side="bottom" showCloseButton={false} className="max-h-[85dvh] p-0 pb-safe">
          <DrawerHeader className="sr-only">
            <DrawerTitle>{uiText("Model picker", undefined, undefined, uiLocale)}</DrawerTitle>
            <DrawerDescription>
              {uiText("Select a provider and model.", undefined, undefined, uiLocale)}
            </DrawerDescription>
          </DrawerHeader>
          {pickerContent("sheet")}
        </DrawerPopup>
      </Drawer>
    );
  }

  return (
    <Popover open={isMenuOpen} onOpenChange={onTriggerChange}>
      <PopoverTrigger render={triggerButton} />
      <PopoverPopup
        side={showSky ? "top" : "bottom"}
        align="start"
        className="border-0 bg-transparent p-0 shadow-none before:hidden [--viewport-inline-padding:0] *:data-[slot=popover-viewport]:p-0"
      >
        {pickerContent("popover")}
      </PopoverPopup>
    </Popover>
  );
});
