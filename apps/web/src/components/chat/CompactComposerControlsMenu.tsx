import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import type { ProviderThreadGoalStatus } from "@cafecode/contracts";
import { memo, useState, type ReactNode } from "react";
import {
  ChevronDownIcon,
  EllipsisIcon,
  ListTodoIcon,
  SlidersHorizontalIcon,
  TargetIcon,
} from "lucide-react";
import { useHasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Drawer,
  DrawerDescription,
  DrawerHeader,
  DrawerPanel,
  DrawerPopup,
  DrawerTitle,
  DrawerTrigger,
} from "../ui/drawer";
import { Menu, MenuItem, MenuPopup, MenuSeparator as MenuDivider, MenuTrigger } from "../ui/menu";
import { ThinkingLevelDial, useThinkingLevelDial } from "./ThinkingLevelDial";
import type { ThinkingLevelControl } from "./thinkingLevelDial.logic";
import { threadGoalStatusLabel } from "./ThreadGoalControl";

export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(props: {
  showPlanSidebar: boolean;
  planSidebarOpen: boolean;
  showGoalControl?: boolean;
  goalStatus?: ProviderThreadGoalStatus | null;
  traitsMenuContent?: ReactNode;
  daybreakMenuContent?: ReactNode;
  subagentConcurrencyControl?: ReactNode;
  codexContextWindowControl?: ReactNode;
  /** Provider-specific actions stay inside this menu in every footer layout. */
  providerActions?: ReactNode;
  traitsTriggerLabel?: string | null;
  /** Lets the button itself be scrolled or dragged between thinking levels. */
  thinkingLevel?: ThinkingLevelControl | null;
  /** The sky already shows effort. Keep the full controls menu next to it. */
  celestial?: boolean;
  onTogglePlanSidebar: () => void;
  onOpenGoal?: () => void;
  /** Optional controlled state so explicit shortcuts can open this menu. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const useBottomDrawer = useHasOnScreenKeyboard();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = props.open ?? uncontrolledOpen;
  const setOpen = (nextOpen: boolean) => {
    props.onOpenChange?.(nextOpen);
    if (props.open === undefined) {
      setUncontrolledOpen(nextOpen);
    }
  };

  const thinkingLevel = props.thinkingLevel ?? null;
  const dialProps = useThinkingLevelDial({
    control: thinkingLevel,
    menuOpen: isOpen,
    opensOnMouseDown: !useBottomDrawer,
  });

  const hasTraits = props.traitsMenuContent !== null && props.traitsMenuContent !== undefined;
  const hasDaybreak = props.daybreakMenuContent !== null && props.daybreakMenuContent !== undefined;
  const hasSecondaryControls = Boolean(
    props.subagentConcurrencyControl || props.codexContextWindowControl || props.providerActions,
  );
  if (
    !hasTraits &&
    !hasDaybreak &&
    !hasSecondaryControls &&
    !props.showGoalControl &&
    !props.showPlanSidebar
  )
    return null;

  const triggerButton = (
    <Button
      {...dialProps}
      size="sm"
      variant="ghost"
      className={cn(
        "max-w-40 shrink-0 justify-start gap-1.5 px-2 text-muted-foreground hover:text-foreground",
        thinkingLevel &&
          "select-none data-dial-turning:text-foreground data-[dial-turning=drag]:cursor-grabbing",
      )}
      aria-label={uiText("More composer controls", undefined, undefined, uiLocale)}
      title={
        props.celestial
          ? uiText("More composer controls", undefined, undefined, uiLocale)
          : thinkingLevel && props.traitsTriggerLabel
            ? uiText(
                "{level}. Scroll or drag to change it, or click for all options.",
                { level: props.traitsTriggerLabel },
                undefined,
                uiLocale,
              )
            : (props.traitsTriggerLabel ?? undefined)
      }
    >
      {props.celestial ? (
        <SlidersHorizontalIcon aria-hidden="true" className="size-4 shrink-0" />
      ) : thinkingLevel ? (
        <>
          <ThinkingLevelDial key={thinkingLevel.ownerKey} control={thinkingLevel} />
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
        </>
      ) : props.traitsTriggerLabel ? (
        <>
          <span data-compact-composer-controls-label="true" className="min-w-0 truncate">
            {props.traitsTriggerLabel}
          </span>
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
        </>
      ) : (
        <>
          <EllipsisIcon aria-hidden="true" className="size-4" />
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
        </>
      )}
    </Button>
  );

  const menuEntries = (
    <>
      {props.traitsMenuContent}
      {props.subagentConcurrencyControl ? (
        <>
          {hasTraits ? <MenuDivider /> : null}
          {props.subagentConcurrencyControl}
        </>
      ) : null}
      {props.codexContextWindowControl ? (
        <>
          {hasTraits && !props.subagentConcurrencyControl ? <MenuDivider /> : null}
          {props.codexContextWindowControl}
        </>
      ) : null}
      {props.providerActions ? (
        <>
          {hasTraits || props.subagentConcurrencyControl || props.codexContextWindowControl ? (
            <MenuDivider />
          ) : null}
          {props.providerActions}
        </>
      ) : null}
      {hasDaybreak ? (
        <>
          {hasTraits || hasSecondaryControls ? <MenuDivider /> : null}
          {props.daybreakMenuContent}
        </>
      ) : null}
      {props.showGoalControl ? (
        <>
          {hasTraits || hasSecondaryControls || hasDaybreak ? <MenuDivider /> : null}
          <MenuItem className="[&>svg]:mx-0" onClick={props.onOpenGoal}>
            <TargetIcon className="size-4 shrink-0" />
            {props.goalStatus == null
              ? uiText("Goal", undefined, undefined, uiLocale)
              : uiText(
                  "Goal: {value0}",
                  { value0: uiPresentation.threadGoalStatusLabel(props.goalStatus) },
                  undefined,
                  uiLocale,
                )}
          </MenuItem>
        </>
      ) : null}
      {props.showPlanSidebar ? (
        <>
          {hasTraits || hasSecondaryControls || props.showGoalControl || hasDaybreak ? (
            <MenuDivider />
          ) : null}
          <MenuItem className="[&>svg]:mx-0" onClick={props.onTogglePlanSidebar}>
            <ListTodoIcon className="size-4 shrink-0" />
            {props.planSidebarOpen
              ? uiText("Hide plan sidebar", undefined, undefined, uiLocale)
              : uiText("Show plan sidebar", undefined, undefined, uiLocale)}
          </MenuItem>
        </>
      ) : null}
    </>
  );

  if (useBottomDrawer) {
    return (
      <Drawer side="bottom" open={isOpen} onOpenChange={setOpen}>
        <DrawerTrigger render={triggerButton} />
        <DrawerPopup side="bottom" showCloseButton={false} className="pb-safe">
          <DrawerHeader className="sr-only">
            <DrawerTitle>
              {uiText("More composer controls", undefined, undefined, uiLocale)}
            </DrawerTitle>
            <DrawerDescription>
              {uiText("Composer options and provider controls.", undefined, undefined, uiLocale)}
            </DrawerDescription>
          </DrawerHeader>
          <DrawerPanel className="px-3 pt-1 pb-4">
            <Menu
              open={isOpen}
              onOpenChange={(nextOpen) => {
                if (!nextOpen) setOpen(false);
              }}
              modal={false}
            >
              <div className="space-y-0.5 [&_[role='menuitem']]:min-h-11 [&_[role='menuitem']]:text-sm [&_[role='menuitemradio']]:min-h-11 [&_[role='menuitemradio']]:text-sm">
                {menuEntries}
              </div>
            </Menu>
          </DrawerPanel>
        </DrawerPopup>
      </Drawer>
    );
  }

  return (
    <Menu open={isOpen} onOpenChange={setOpen}>
      <MenuTrigger render={triggerButton} />
      <MenuPopup align="start" className="w-[min(18rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)]">
        {menuEntries}
      </MenuPopup>
    </Menu>
  );
});

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  threadGoalStatusLabel,
};
