import "../../index.css";

import { getUiLocale, setUiLocale, uiText, type UiLocale } from "@cafecode/shared/i18n";
import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { Button } from "../ui/button";
import { TooltipProvider } from "../ui/tooltip";
import { observeNativeInput } from "../nativeInput.browser.fixture";
import type { TimelineScrollControlMode } from "./MessagesTimeline.helpers";
import { ScrollToBottomControl } from "./ScrollToBottomControl";

const tooltipPopup = () => document.querySelector<HTMLDivElement>('[data-slot="tooltip-popup"]');
const primary = () =>
  document.querySelector<HTMLButtonElement>('[data-scroll-to-bottom-primary="true"]');
const options = () =>
  document.querySelector<HTMLButtonElement>('[data-scroll-to-bottom-options="true"]');
const legacyPopup = () =>
  document.querySelector<HTMLDivElement>('[data-scroll-to-bottom-popup="true"]');

async function mountControl(mode: TimelineScrollControlMode = "bottom") {
  const onScrollToBottom = vi.fn();
  const onScrollToCurrentMessageTop = vi.fn();
  const renderControl = (nextMode: TimelineScrollControlMode) => (
    <TooltipProvider delay={0} closeDelay={0}>
      <div className="bg-background text-foreground">
        <Button data-scroll-control-before="true">Before control</Button>
        <div className="fixed top-4 right-4 flex justify-end">
          <ScrollToBottomControl
            mode={nextMode}
            onScrollToBottom={onScrollToBottom}
            onScrollToCurrentMessageTop={onScrollToCurrentMessageTop}
          />
        </div>
        <Button data-scroll-control-after="true">After control</Button>
      </div>
    </TooltipProvider>
  );
  const view = await render(renderControl(mode));
  return {
    view,
    onScrollToBottom,
    onScrollToCurrentMessageTop,
    rerenderMode: (nextMode: TimelineScrollControlMode) => view.rerender(renderControl(nextMode)),
  };
}

/** Observe the primitive's actual finite entrance before strict geometry; no
 * input/motion emulation, arbitrary delay or manual target focus is needed. */
async function settleEntrance(element: HTMLElement) {
  await Promise.all(
    element
      .getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map((animation) => animation.finished),
  );
}

it.each([
  ["light", 80, "bottom"],
  ["light", 130, "current-message-top"],
  ["dark", 80, "current-message-top"],
  ["dark", 130, "bottom"],
] as const)(
  "renders an icon-only square control with tooltip in %s at %i%% for %s mode",
  async (theme, scale, mode) => {
    expect(matchMedia("(hover: hover)").matches).toBe(true);
    expect(matchMedia("(pointer: fine)").matches).toBe(true);
    const root = document.documentElement;
    const previousClass = root.className;
    const previousFont = root.style.getPropertyValue("font-size");
    const previousFontPriority = root.style.getPropertyPriority("font-size");
    const previousLocale = getUiLocale();
    const previousViewport = { width: innerWidth, height: innerHeight };
    setUiLocale("en");
    root.classList.toggle("dark", theme === "dark");
    root.style.setProperty("font-size", `${scale}%`);
    await page.viewport(430, 520);
    const { view, onScrollToBottom, onScrollToCurrentMessageTop } = await mountControl(mode);
    try {
      const expectedLabel =
        mode === "current-message-top" ? "Scroll to top of current message" : "Scroll to bottom";
      const before = page.getByRole("button", { name: "Before control", exact: true });
      const control = page.getByRole("button", { name: expectedLabel, exact: true });
      await before.click();
      await expect.element(before).toHaveFocus();
      await vi.waitFor(() => expect(tooltipPopup()).toBeNull());
      const buttonEl = primary()!;
      expect(buttonEl).toBe(control.element());
      expect(buttonEl.textContent?.trim()).toBe("");
      expect(buttonEl.getAttribute("data-scroll-control-mode")).toBe(mode);
      expect(options()).toBeNull();
      expect(legacyPopup()).toBeNull();
      await settleEntrance(buttonEl);
      const buttonRect = buttonEl.getBoundingClientRect();
      expect(buttonRect.width).toBeGreaterThan(0);
      expect(Math.abs(buttonRect.width - buttonRect.height)).toBeLessThanOrEqual(1);
      expect(getComputedStyle(buttonEl).borderRadius).not.toBe("0px");

      await control.hover();
      const tip = page.getByRole("tooltip");
      await expect.element(tip).toBeVisible();
      await expect.element(tip).toHaveTextContent(expectedLabel);
      await expect.element(before).toHaveFocus();
      const tipPopup = tooltipPopup()!;
      await settleEntrance(tipPopup);
      const tipRect = tipPopup.getBoundingClientRect();
      expect(tipRect.left).toBeGreaterThanOrEqual(0);
      expect(tipRect.right).toBeLessThanOrEqual(innerWidth);
      expect(tipRect.top).toBeGreaterThanOrEqual(buttonRect.bottom);
      expect(tipRect.bottom).toBeLessThanOrEqual(innerHeight);
      expect(onScrollToBottom).not.toHaveBeenCalled();
      expect(onScrollToCurrentMessageTop).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      root.className = previousClass;
      if (previousFont) root.style.setProperty("font-size", previousFont, previousFontPriority);
      else root.style.removeProperty("font-size");
      setUiLocale(previousLocale);
      await page.viewport(previousViewport.width, previousViewport.height);
    }
  },
);

it("keeps native hover tooltip dismissal non-blocking and dispatches each mode on press", async ({
  signal,
  onTestFinished,
}) => {
  let retainedTooltip: HTMLDivElement | null = null;
  const diagnostic = observeNativeInput("scroll-control", () => retainedTooltip);
  const previousLocale = getUiLocale();
  let retired = false;
  let mounting: ReturnType<typeof mountControl> | undefined;
  let entering: Promise<void> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const pendingOperations = new Set<Promise<unknown>>();
  const assertActive = () => {
    if (retired || signal.aborted)
      throw new Error("The exact scroll-control hover fixture was retired.");
    diagnostic.assertActive();
  };
  const cleanup = () => {
    retired = true;
    signal.removeEventListener("abort", onAbort);
    diagnostic.retire();
    return (cleanupPromise ??= (async () => {
      let mounted: Awaited<ReturnType<typeof mountControl>> | undefined;
      try {
        try {
          mounted = await mounting;
        } catch {
          // Preserve original mount failure while still joining admitted operations.
        }
        await Promise.allSettled([...pendingOperations]);
      } finally {
        try {
          await mounted?.view.unmount();
        } finally {
          try {
            if (entering) await Promise.allSettled([entering]);
          } finally {
            setUiLocale(previousLocale);
          }
        }
      }
    })());
  };
  const onAbort = () => {
    void cleanup().catch(() => undefined);
  };
  const owned = async <T,>(operation: () => PromiseLike<T>): Promise<T> => {
    assertActive();
    const pending = Promise.resolve(operation());
    pendingOperations.add(pending);
    try {
      const result = await pending;
      assertActive();
      return result;
    } finally {
      pendingOperations.delete(pending);
    }
  };
  const expectClosedTooltip = () => {
    assertActive();
    expect(retainedTooltip).not.toBeNull();
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')).toBeNull();
    expect(
      !retainedTooltip!.isConnected ||
        (retainedTooltip!.hasAttribute("data-closed") &&
          !retainedTooltip!.hasAttribute("data-open")),
    ).toBe(true);
  };
  onTestFinished(cleanup);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    assertActive();
    setUiLocale("en");
    const { onScrollToBottom, onScrollToCurrentMessageTop, rerenderMode } = await owned(() => {
      mounting = mountControl("bottom");
      return mounting;
    });
    const before = page.getByRole("button", { name: "Before control", exact: true });
    const scrollBottom = page.getByRole("button", { name: "Scroll to bottom", exact: true });
    await owned(() => before.click());
    await owned(() => scrollBottom.hover());
    await owned(() => expect.element(page.getByRole("tooltip")).toBeVisible());
    retainedTooltip = tooltipPopup();
    expect(retainedTooltip).not.toBeNull();
    expect(retainedTooltip!.isConnected).toBe(true);
    expect(retainedTooltip!.hasAttribute("data-open")).toBe(true);
    assertActive();
    entering = settleEntrance(retainedTooltip!);
    await entering;
    assertActive();
    diagnostic.mark("ready");
    diagnostic.mark("before-exit");
    await owned(() => before.hover());
    diagnostic.mark("after-exit");
    await owned(() => vi.waitFor(expectClosedTooltip));
    expect(onScrollToBottom).not.toHaveBeenCalled();
    expect(onScrollToCurrentMessageTop).not.toHaveBeenCalled();

    await owned(() => scrollBottom.click());
    expect(onScrollToBottom).toHaveBeenCalledOnce();
    expect(onScrollToCurrentMessageTop).not.toHaveBeenCalled();
    await owned(() => expect.element(scrollBottom).toHaveFocus());

    await owned(() => rerenderMode("current-message-top"));
    const scrollCurrentTop = page.getByRole("button", {
      name: "Scroll to top of current message",
      exact: true,
    });
    await owned(() => scrollCurrentTop.click());
    expect(onScrollToCurrentMessageTop).toHaveBeenCalledOnce();
    expect(onScrollToBottom).toHaveBeenCalledOnce();
    await owned(() => expect.element(scrollCurrentTop).toHaveFocus());
    diagnostic.complete();
  } catch (error) {
    diagnostic.fail();
    throw error;
  } finally {
    await cleanup();
  }
});

it("supports keyboard focus, visible ring, Escape tooltip dismissal, and Enter activation in both modes", async () => {
  const previousLocale = getUiLocale();
  setUiLocale("en");
  const { view, onScrollToBottom, onScrollToCurrentMessageTop, rerenderMode } =
    await mountControl("bottom");
  try {
    const before = page.getByRole("button", { name: "Before control", exact: true });
    const scrollBottom = page.getByRole("button", { name: "Scroll to bottom", exact: true });
    await before.click();
    await vi.waitFor(() => expect(tooltipPopup()).toBeNull());
    await expect.element(before).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(scrollBottom).toHaveFocus();
    expect(primary()!.matches(":focus-visible")).toBe(true);
    expect(getComputedStyle(primary()!).boxShadow).not.toBe("none");

    await userEvent.keyboard("{Escape}");
    await expect.element(scrollBottom).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onScrollToBottom).toHaveBeenCalledOnce();
    expect(onScrollToCurrentMessageTop).not.toHaveBeenCalled();

    await rerenderMode("current-message-top");
    const scrollCurrentTop = page.getByRole("button", {
      name: "Scroll to top of current message",
      exact: true,
    });
    await expect.element(scrollCurrentTop).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onScrollToCurrentMessageTop).toHaveBeenCalledOnce();
    expect(onScrollToBottom).toHaveBeenCalledOnce();
  } finally {
    await view.unmount();
    setUiLocale(previousLocale);
  }
});

it("retranslates the retained icon button across locales in both modes without replacing the node", async () => {
  const previousLocale = getUiLocale();
  setUiLocale("en");
  const { view, onScrollToBottom, onScrollToCurrentMessageTop, rerenderMode } =
    await mountControl("bottom");
  try {
    const originalPrimary = primary()!;
    for (const mode of ["bottom", "current-message-top"] as const) {
      await rerenderMode(mode);
      const sourceKey =
        mode === "current-message-top" ? "Scroll to top of current message" : "Scroll to bottom";
      for (const locale of ["ja", "ko", "en"] as const satisfies readonly UiLocale[]) {
        setUiLocale(locale);
        await expect
          .element(
            page.getByRole("button", {
              name: uiText(sourceKey, undefined, undefined, locale),
              exact: true,
            }),
          )
          .toBeVisible();
        expect(primary()).toBe(originalPrimary);
        expect(primary()!.textContent?.trim()).toBe("");
      }
    }
    expect(onScrollToBottom).not.toHaveBeenCalled();
    expect(onScrollToCurrentMessageTop).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
    setUiLocale(previousLocale);
  }
});
