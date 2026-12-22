import "../../index.css";

import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  type EnvironmentApi,
} from "@cafecode/contracts";
import { ArchiveIcon, InfoIcon, Trash2Icon } from "lucide-react";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { showContextMenu } from "~/contextMenuView";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "~/environmentApi";
import { handleAndroidBackPress } from "~/environments/android/backHandler";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { SegmentedControl } from "../ui/segmented-control";
import { SwipeableRow } from "../ui/SwipeableRow";
import { ComposerBannerStack } from "./ComposerBannerStack";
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
    __resetEnvironmentApiOverridesForTests();
    await showContextMenu([]);
    await page.viewport(DEFAULT_BROWSER_VIEWPORT.width, DEFAULT_BROWSER_VIEWPORT.height);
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

  it("keeps two-button SwipeableRow trays open with both buttons clickable, ignores closing drags, and requires a deliberate outward swipe past rest to commit", async () => {
    const onLeftPrimary = vi.fn();
    const onLeftSecondary = vi.fn();
    const onRightPrimary = vi.fn();
    const onRightSecondary = vi.fn();
    const onSinglePrimary = vi.fn();

    const view = await render(
      <div className="w-[390px] space-y-2 p-4">
        <SwipeableRow
          forceEnable
          leftAction={{
            label: "Archive left",
            icon: ArchiveIcon,
            onTrigger: onLeftPrimary,
            secondaryAction: {
              label: "Rename left",
              icon: InfoIcon,
              onTrigger: onLeftSecondary,
            },
          }}
        >
          <div className="h-10 bg-card px-3 leading-10">Two-button left row</div>
        </SwipeableRow>
        <SwipeableRow
          forceEnable
          rightAction={{
            label: "Archive right",
            icon: ArchiveIcon,
            onTrigger: onRightPrimary,
            secondaryAction: {
              label: "Rename right",
              icon: InfoIcon,
              onTrigger: onRightSecondary,
            },
          }}
        >
          <div className="h-10 bg-card px-3 leading-10">Two-button right row</div>
        </SwipeableRow>
        <SwipeableRow
          forceEnable
          rightAction={{
            label: "Single delete",
            icon: Trash2Icon,
            tone: "destructive",
            onTrigger: onSinglePrimary,
          }}
        >
          <div className="h-10 bg-card px-3 leading-10">Single-button row</div>
        </SwipeableRow>
      </div>,
    );

    try {
      const rightRow = page.getByText("Two-button right row", { exact: true }).element();
      const leftRow = page.getByText("Two-button left row", { exact: true }).element();
      const singleRow = page.getByText("Single-button row", { exact: true }).element();

      // Open right-side two-button tray with a 60px outward swipe (must open, not commit).
      dispatchTouch(rightRow, "touchstart", 240, 80);
      dispatchTouch(rightRow, "touchmove", 180, 80);
      dispatchTouch(rightRow, "touchend", 180, 80);
      expect(onRightPrimary).not.toHaveBeenCalled();

      // Resting open tray must show both buttons and allow tapping the secondary button.
      await expect
        .element(page.getByRole("button", { name: "Archive right", exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Rename right", exact: true }))
        .toBeVisible();

      // Small closing drag from -128px to -110px (dx = +18) must NOT run the main action.
      dispatchTouch(rightRow, "touchstart", 120, 80);
      dispatchTouch(rightRow, "touchmove", 138, 80);
      dispatchTouch(rightRow, "touchend", 138, 80);
      expect(onRightPrimary).not.toHaveBeenCalled();
      expect(onRightSecondary).not.toHaveBeenCalled();

      // Tapping secondary button works and closes the tray.
      await page.getByRole("button", { name: "Rename right", exact: true }).click();
      expect(onRightSecondary).toHaveBeenCalledTimes(1);
      expect(onRightPrimary).not.toHaveBeenCalled();

      // Dragging outward past commit threshold then pulling back toward closed must not commit.
      dispatchTouch(rightRow, "touchstart", 260, 80);
      dispatchTouch(rightRow, "touchmove", 80, 80);
      dispatchTouch(rightRow, "touchmove", 95, 80);
      dispatchTouch(rightRow, "touchend", 95, 80);
      expect(onRightPrimary).not.toHaveBeenCalled();

      // Close tray, then full deliberate outward swipe past the resting two-button tray commits primary once.
      dispatchTouch(rightRow, "touchstart", 100, 80);
      dispatchTouch(rightRow, "touchmove", 240, 80);
      dispatchTouch(rightRow, "touchend", 240, 80);
      dispatchTouch(rightRow, "touchstart", 260, 80);
      dispatchTouch(rightRow, "touchmove", 80, 80);
      dispatchTouch(rightRow, "touchend", 80, 80);
      expect(onRightPrimary).toHaveBeenCalledTimes(1);

      // Mirror behavior on left-side two-button tray.
      dispatchTouch(leftRow, "touchstart", 40, 40);
      dispatchTouch(leftRow, "touchmove", 100, 40);
      dispatchTouch(leftRow, "touchend", 100, 40);
      expect(onLeftPrimary).not.toHaveBeenCalled();
      await expect
        .element(page.getByRole("button", { name: "Archive left", exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Rename left", exact: true }))
        .toBeVisible();

      // Small closing drag from +128px to +110px (dx = -18) runs nothing.
      dispatchTouch(leftRow, "touchstart", 180, 40);
      dispatchTouch(leftRow, "touchmove", 162, 40);
      dispatchTouch(leftRow, "touchend", 162, 40);
      expect(onLeftPrimary).not.toHaveBeenCalled();

      // Further outward swipe from open tray (+128px -> +180px) commits primary once.
      dispatchTouch(leftRow, "touchstart", 140, 40);
      dispatchTouch(leftRow, "touchmove", 192, 40);
      dispatchTouch(leftRow, "touchend", 192, 40);
      expect(onLeftPrimary).toHaveBeenCalledTimes(1);

      // Re-open left tray and tap primary button directly.
      dispatchTouch(leftRow, "touchstart", 40, 40);
      dispatchTouch(leftRow, "touchmove", 100, 40);
      dispatchTouch(leftRow, "touchend", 100, 40);
      await page.getByRole("button", { name: "Archive left", exact: true }).click();
      expect(onLeftPrimary).toHaveBeenCalledTimes(2);

      // One-button row keeps existing reveal and 108px commit behavior.
      dispatchTouch(singleRow, "touchstart", 240, 120);
      dispatchTouch(singleRow, "touchmove", 206, 120);
      dispatchTouch(singleRow, "touchend", 206, 120);
      expect(onSinglePrimary).not.toHaveBeenCalled();
      await expect
        .element(page.getByRole("button", { name: "Single delete", exact: true }))
        .toBeVisible();

      dispatchTouch(singleRow, "touchstart", 240, 120);
      dispatchTouch(singleRow, "touchmove", 125, 120);
      dispatchTouch(singleRow, "touchend", 125, 120);
      expect(onSinglePrimary).toHaveBeenCalledTimes(1);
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

  it("keeps SwipeableRow mounted with state intact when touch media queries flip in both directions", async () => {
    const media = installControllableMatchMedia({
      "(hover: none) and (pointer: coarse)": true,
      "(max-width: 767px)": true,
    });

    const swipeView = await render(<StatefulRowHarness />);
    try {
      await page.getByRole("button", { name: "Parent count: 0", exact: true }).click();
      await page.getByRole("button", { name: "Row count: 0", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "Row count: 1", exact: true }))
        .toBeVisible();
      expect(document.querySelector('[data-swipeable-row="true"]')).not.toBeNull();

      // Phone width + pointer flips true -> false -> true: stays swipeable and preserves child state.
      await media.set("(hover: none) and (pointer: coarse)", false);
      await expect
        .element(page.getByRole("button", { name: "Row count: 1", exact: true }))
        .toBeVisible();
      expect(document.querySelector('[data-swipeable-row="true"]')).not.toBeNull();

      await media.set("(hover: none) and (pointer: coarse)", true);
      await expect
        .element(page.getByRole("button", { name: "Row count: 1", exact: true }))
        .toBeVisible();

      // Tablet width + mouse attached/detached: toggles swipe wrapper without crashing or losing host state.
      await media.set("(max-width: 767px)", false);
      await media.set("(hover: none) and (pointer: coarse)", false);
      expect(document.querySelector('[data-swipeable-row="true"]')).toBeNull();
      await expect
        .element(page.getByRole("button", { name: "Parent count: 1", exact: true }))
        .toBeVisible();

      await media.set("(hover: none) and (pointer: coarse)", true);
      expect(document.querySelector('[data-swipeable-row="true"]')).not.toBeNull();
      await expect
        .element(page.getByRole("button", { name: "Parent count: 1", exact: true }))
        .toBeVisible();
    } finally {
      await swipeView.unmount();
      media.restore();
    }
  });

  it("keeps DialogPopup mounted with state intact when touch media queries flip in both directions", async () => {
    const media = installControllableMatchMedia({
      "(hover: none) and (pointer: coarse)": false,
      "(max-width: 767px)": false,
    });

    const dialogView = await render(
      <Dialog open>
        <DialogPopup>
          <DialogTitle>Media flip dialog</DialogTitle>
          <StatefulDialogCounter />
        </DialogPopup>
      </Dialog>,
    );
    try {
      await page.getByRole("button", { name: "Dialog count: 0", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "Dialog count: 1", exact: true }))
        .toBeVisible();

      await media.set("(hover: none) and (pointer: coarse)", true);
      await expect
        .element(page.getByRole("button", { name: "Dialog count: 1", exact: true }))
        .toBeVisible();

      await media.set("(hover: none) and (pointer: coarse)", false);
      await expect
        .element(page.getByRole("button", { name: "Dialog count: 1", exact: true }))
        .toBeVisible();
    } finally {
      await dialogView.unmount();
      media.restore();
    }
  });

  it("keeps SubagentDetailView mounted with loaded state intact when touch media queries flip in both directions", async () => {
    const media = installControllableMatchMedia({
      "(hover: none) and (pointer: coarse)": true,
      "(max-width: 767px)": false,
    });

    const envId = EnvironmentId.make("env-media-flip");
    const threadId = ThreadId.make("thread-media-flip");
    const readSubagentDetail = vi.fn(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [{ key: "msg-1", role: "assistant" as const, text: "Subagent detail survived" }],
      gaps: [],
      truncated: false,
    }));
    __setEnvironmentApiOverrideForTests(envId, {
      orchestration: { getThreadTurnSubagentDetail: readSubagentDetail },
    } as unknown as EnvironmentApi);

    const subagentView = await render(
      <div className="h-[600px] w-[420px]">
        <SubagentDetailView
          selection={{
            environmentId: envId,
            threadId,
            rowId: "work-subagent-flip",
            turnId: TurnId.make("turn-media-flip"),
            workEntry: {
              id: "work-subagent-flip",
              turnId: TurnId.make("turn-media-flip"),
              createdAt: "2026-09-01T12:00:00.000Z",
              label: "Media agent",
              tone: "info",
              subagent: {
                id: "subagent-flip",
                label: "Media agent",
                status: "completed",
                startedAt: "2026-09-01T12:00:00.000Z",
                completedAt: "2026-09-01T12:01:00.000Z",
              },
            },
          }}
          environmentId={envId}
          threadId={threadId}
          markdownCwd={undefined}
          additionalWorkspaceRoots={[]}
          skills={[]}
          backButtonRef={createRef<HTMLButtonElement | null>()}
          onBack={vi.fn()}
        />
      </div>,
    );
    try {
      await expect.element(page.getByText("Subagent detail survived")).toBeVisible();
      expect(readSubagentDetail).toHaveBeenCalledTimes(1);

      await media.set("(hover: none) and (pointer: coarse)", false);
      await expect.element(page.getByText("Subagent detail survived")).toBeVisible();
      expect(readSubagentDetail).toHaveBeenCalledTimes(1);

      await media.set("(hover: none) and (pointer: coarse)", true);
      await expect.element(page.getByText("Subagent detail survived")).toBeVisible();
      expect(readSubagentDetail).toHaveBeenCalledTimes(1);
    } finally {
      await subagentView.unmount();
      media.restore();
    }
  });
});

function StatefulRowHarness() {
  const [parentCount, setParentCount] = useState(0);
  const [childCount, setChildCount] = useState(0);
  return (
    <div className="w-[360px] p-4">
      <button type="button" onClick={() => setParentCount((c) => c + 1)}>
        {`Parent count: ${parentCount}`}
      </button>
      <SwipeableRow
        leftAction={{
          label: "Archive",
          icon: ArchiveIcon,
          onTrigger: () => {},
        }}
      >
        <button type="button" onClick={() => setChildCount((c) => c + 1)}>
          {`Row count: ${childCount}`}
        </button>
      </SwipeableRow>
    </div>
  );
}

function StatefulDialogCounter() {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount((c) => c + 1)}>
      {`Dialog count: ${count}`}
    </button>
  );
}

function installControllableMatchMedia(initialMatches: Record<string, boolean>) {
  const matchesByQuery = new Map<string, boolean>(Object.entries(initialMatches));
  const listenersByQuery = new Map<string, Set<EventListenerOrEventListenerObject>>(
    Object.keys(initialMatches).map((query) => [query, new Set()]),
  );
  const originalMatchMedia = window.matchMedia.bind(window);
  const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    if (!matchesByQuery.has(query)) {
      return originalMatchMedia(query);
    }
    const listeners = listenersByQuery.get(query)!;
    const mql = {
      get matches() {
        return matchesByQuery.get(query) ?? false;
      },
      media: query,
      onchange: null,
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
        if (type === "change" && listener) listeners.add(listener);
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
        if (type === "change" && listener) listeners.delete(listener);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    };
    return mql as unknown as MediaQueryList;
  });

  return {
    async set(query: string, matches: boolean) {
      matchesByQuery.set(query, matches);
      const event = new MediaQueryListEvent("change", { media: query, matches });
      for (const listener of Array.from(listenersByQuery.get(query) ?? [])) {
        if (typeof listener === "function") {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      }
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });
    },
    restore() {
      matchMediaSpy.mockRestore();
    },
  };
}
