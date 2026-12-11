import "../../index.css";

import { EnvironmentId, ProviderDriverKind, ThreadId, TurnId } from "@cafecode/contracts";
import { ArchiveIcon, InfoIcon, Trash2Icon } from "lucide-react";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { showContextMenu } from "~/contextMenuView";
import { handleAndroidBackPress } from "~/environments/android/backHandler";
import { SegmentedControl } from "../ui/segmented-control";
import { SwipeableRow } from "../ui/SwipeableRow";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ScrollToBottomControl } from "./ScrollToBottomControl";
import { SubagentDetailView } from "./SubagentDetailView";

const DEFAULT_BROWSER_VIEWPORT = { width: window.innerWidth, height: window.innerHeight };

function dispatchTouch(
  target: EventTarget,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  clientX: number,
  clientY: number,
) {
  const touch = new Touch({
    identifier: 1,
    target,
    clientX,
    clientY,
  });
  const touches = type === "touchend" || type === "touchcancel" ? [] : [touch];
  const changedTouches = [touch];
  target.dispatchEvent(
    new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches,
      targetTouches: touches,
      changedTouches,
    }),
  );
}

describe("Touch gestures and mobile sheets", () => {
  afterEach(async () => {
    await showContextMenu([]);
    await page.viewport(DEFAULT_BROWSER_VIEWPORT.width, DEFAULT_BROWSER_VIEWPORT.height);
  });

  it("dismisses ScrollToBottomControl on downward touch swipe while keeping tap scrolling intact", async () => {
    const onScrollToBottom = vi.fn();
    const onHideUntilBottom = vi.fn();
    const view = await render(
      <div className="p-8">
        <ScrollToBottomControl
          onScrollToBottom={onScrollToBottom}
          onHideUntilBottom={onHideUntilBottom}
        />
      </div>,
    );

    try {
      const control = document.querySelector<HTMLElement>("[data-scroll-to-bottom-control]");
      const primary = document.querySelector<HTMLButtonElement>("[data-scroll-to-bottom-primary]");
      expect(control).not.toBeNull();
      expect(primary).not.toBeNull();

      await page.getByRole("button", { name: "Scroll to bottom", exact: true }).click();
      expect(onScrollToBottom).toHaveBeenCalledTimes(1);
      expect(onHideUntilBottom).not.toHaveBeenCalled();

      dispatchTouch(control!, "touchstart", 100, 100);
      dispatchTouch(control!, "touchmove", 100, 148);
      dispatchTouch(control!, "touchend", 100, 152);

      expect(onHideUntilBottom).toHaveBeenCalledTimes(1);
      expect(onScrollToBottom).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }
  });

  it("swipes away the front banner in ComposerBannerStack and expands stacked notices on cap tap", async () => {
    const onDismissFirst = vi.fn();
    const onDismissSecond = vi.fn();
    const view = await render(
      <div className="p-8 pt-24">
        <ComposerBannerStack
          items={[
            {
              id: "banner-1",
              variant: "warning",
              icon: <InfoIcon className="size-4" />,
              title: "First notice",
              onDismiss: onDismissFirst,
            },
            {
              id: "banner-2",
              variant: "info",
              icon: <InfoIcon className="size-4" />,
              title: "Second notice",
              onDismiss: onDismissSecond,
            },
          ]}
        />
      </div>,
    );

    try {
      const cap = document.querySelector<HTMLButtonElement>(
        '[data-banner-stack-expand-cap="true"]',
      );
      expect(cap).not.toBeNull();
      cap!.click();

      await vi.waitFor(() => {
        const root = document.querySelector<HTMLElement>("[data-banner-stack-expanded]");
        expect(root?.dataset.bannerStackExpanded).toBe("true");
      });

      const title = page.getByText("First notice", { exact: true }).element() as HTMLElement;
      dispatchTouch(title, "touchstart", 80, 120);
      dispatchTouch(title, "touchmove", 170, 120);
      dispatchTouch(title, "touchend", 180, 120);

      await vi.waitFor(() => expect(onDismissFirst).toHaveBeenCalledTimes(1));
      expect(onDismissSecond).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("closes visible SubagentDetailView when Android Back runs", async () => {
    const onBack = vi.fn();
    const view = await render(
      <div className="h-[600px] w-[390px]">
        <SubagentDetailView
          selection={{
            environmentId: EnvironmentId.make("env-1"),
            threadId: ThreadId.make("thread-1"),
            rowId: "work-subagent-1",
            turnId: TurnId.make("turn-1"),
            workEntry: {
              id: "work-subagent-1",
              turnId: TurnId.make("turn-1"),
              createdAt: "2026-09-01T12:00:00.000Z",
              label: "Research agent",
              tone: "info",
              subagent: {
                id: "subagent-1",
                label: "Researcher",
                status: "completed",
                startedAt: "2026-09-01T12:00:00.000Z",
                completedAt: "2026-09-01T12:01:00.000Z",
              },
            },
          }}
          environmentId={EnvironmentId.make("env-1")}
          threadId={ThreadId.make("thread-1")}
          provider={ProviderDriverKind.make("claudeAgent")}
          markdownCwd={undefined}
          additionalWorkspaceRoots={[]}
          skills={[]}
          backButtonRef={createRef<HTMLButtonElement | null>()}
          onBack={onBack}
        />
      </div>,
    );

    try {
      expect(handleAndroidBackPress()).toBe(true);
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }
  });

  it("commits configured swipes, yields unconfigured directions, and prevents fast-flick opposite-side commits in SwipeableRow", async () => {
    const onLeftAction = vi.fn();
    const onRightAction = vi.fn();
    const parentSawLeftMove = vi.fn();
    const view = await render(
      <div
        className="w-[360px] p-4"
        onTouchMove={() => {
          parentSawLeftMove();
        }}
      >
        <div data-testid="row-left-only">
          <SwipeableRow
            forceEnable
            leftAction={{
              label: "Archive",
              icon: ArchiveIcon,
              onTrigger: onLeftAction,
            }}
          >
            <div className="h-10 bg-card px-3 leading-10">Sidebar thread item</div>
          </SwipeableRow>
        </div>
        <div data-testid="row-both">
          <SwipeableRow
            forceEnable
            leftAction={{
              label: "Archive",
              icon: ArchiveIcon,
              onTrigger: onLeftAction,
            }}
            rightAction={{
              label: "Delete",
              icon: Trash2Icon,
              tone: "destructive",
              onTrigger: onRightAction,
            }}
          >
            <div className="h-10 bg-card px-3 leading-10">Both actions item</div>
          </SwipeableRow>
        </div>
      </div>,
    );

    try {
      const leftOnlyTarget = page.getByText("Sidebar thread item", { exact: true }).element();
      // Left swipe on a leftAction-only row must bubble to parent drawer handlers.
      dispatchTouch(leftOnlyTarget, "touchstart", 220, 40);
      dispatchTouch(leftOnlyTarget, "touchmove", 150, 40);
      dispatchTouch(leftOnlyTarget, "touchend", 140, 40);
      expect(parentSawLeftMove).toHaveBeenCalled();
      expect(onLeftAction).not.toHaveBeenCalled();

      // Right swipe past commit threshold fires leftAction.
      dispatchTouch(leftOnlyTarget, "touchstart", 40, 40);
      dispatchTouch(leftOnlyTarget, "touchmove", 170, 40);
      dispatchTouch(leftOnlyTarget, "touchend", 175, 40);
      expect(onLeftAction).toHaveBeenCalledTimes(1);

      // Reveal right-side tray on dual-action row (<40px so 0ms synthetic dispatch doesn't
      // classify as a fast flick), then fast-flick right to close it: baseOffset < 0 must
      // prevent accidentally firing leftAction!
      const bothTarget = page.getByText("Both actions item", { exact: true }).element();
      dispatchTouch(bothTarget, "touchstart", 240, 90);
      dispatchTouch(bothTarget, "touchmove", 206, 90);
      dispatchTouch(bothTarget, "touchend", 206, 90);
      expect(onRightAction).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-swipe-row-actions="right"]')).not.toBeNull();
      });

      dispatchTouch(bothTarget, "touchstart", 120, 90);
      dispatchTouch(bothTarget, "touchmove", 175, 90);
      dispatchTouch(bothTarget, "touchend", 180, 90);
      expect(onLeftAction).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }
  });

  it("drills into MobileContextMenuDrawer submenus and unwinds via Android Back", async () => {
    await page.viewport(390, 800);
    const originalMatchMedia = window.matchMedia.bind(window);
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      if (query === "(hover: none) and (pointer: coarse)") {
        return {
          ...originalMatchMedia(query),
          matches: true,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        } as MediaQueryList;
      }
      return originalMatchMedia(query);
    });
    const menuPromise = showContextMenu<"copy" | "move" | "nested-a">([
      { id: "copy", label: "Copy title" },
      {
        id: "move",
        label: "Move to group",
        children: [{ id: "nested-a", label: "Target Group" }],
      },
    ]);

    try {
      const subTrigger = page.getByRole("menuitem", { name: "Move to group", exact: true });
      await expect.element(subTrigger).toBeVisible();
      await subTrigger.click();

      const childItem = page.getByRole("menuitem", { name: "Target Group", exact: true });
      await expect.element(childItem).toBeVisible();

      // First Android Back unwinds submenu back to root items.
      expect(handleAndroidBackPress()).toBe(true);
      await expect.element(subTrigger).toBeVisible();

      // Second Android Back dismisses the context menu drawer resolving null.
      expect(handleAndroidBackPress()).toBe(true);
      await expect(menuPromise).resolves.toBeNull();
    } finally {
      await showContextMenu([]);
      await menuPromise.catch(() => null);
      matchMediaSpy.mockRestore();
    }
  });

  it("scrubs across SegmentedControl options with touch drag", async () => {
    const onValueChange = vi.fn();
    function Fixture() {
      const [val, setVal] = useState<"a" | "b" | "c">("a");
      return (
        <SegmentedControl
          aria-label="Mode"
          value={val}
          onValueChange={(next) => {
            setVal(next);
            onValueChange(next);
          }}
          options={[
            { value: "a", label: "First" },
            { value: "b", label: "Second" },
            { value: "c", label: "Third" },
          ]}
        />
      );
    }
    const view = await render(<Fixture />);

    try {
      const firstBtn = page.getByRole("button", { name: "First", exact: true }).element();
      const thirdBtn = page.getByRole("button", { name: "Third", exact: true }).element();
      const startRect = firstBtn.getBoundingClientRect();
      const endRect = thirdBtn.getBoundingClientRect();
      const midY = (startRect.top + startRect.bottom) / 2;

      dispatchTouch(firstBtn, "touchstart", startRect.left + 8, midY);
      dispatchTouch(firstBtn, "touchmove", endRect.left + endRect.width / 2, midY);
      dispatchTouch(firstBtn, "touchend", endRect.left + endRect.width / 2, midY);

      expect(onValueChange).toHaveBeenCalledWith("c");
      await expect
        .element(page.getByRole("button", { name: "Third", exact: true }))
        .toHaveAttribute("aria-pressed", "true");
    } finally {
      await view.unmount();
    }
  });
});
