import "../../index.css";

import { expect, it, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { ScrollToBottomControl } from "./ScrollToBottomControl";

it("exposes hide options through genuine touch without replacing the primary scroll action", async () => {
  expect(window.matchMedia("(hover: none)").matches).toBe(true);
  expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
  expect(window.matchMedia("(hover: hover)").matches).toBe(false);
  expect(navigator.maxTouchPoints).toBeGreaterThan(0);
  expect(window.innerWidth).toBe(430);
  expect(window.innerHeight).toBe(932);

  const scrollBottom = vi.fn();
  const scrollCurrentTop = vi.fn();
  const touchTargets: Element[] = [];
  const observeTouch = (event: PointerEvent) => {
    if (event.isTrusted && event.pointerType === "touch" && event.target instanceof Element) {
      touchTargets.push(event.target);
    }
  };
  document.addEventListener("pointerdown", observeTouch, { capture: true });
  const input = cdp();
  const tap = async (element: Element) => {
    // A locator can return an SVG as well as an HTML element. Only the exact
    // native button is an admitted action target; reject before sending input
    // rather than asserting a narrower TypeScript type or tapping an icon.
    if (!(element instanceof HTMLButtonElement)) {
      throw new Error("The touch action target must be a native HTML button.");
    }
    const rect = element.getBoundingClientRect();
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    // CDP delivers actual touch input in the already-owned mobile context; it
    // never changes device/media emulation. Account for the tester iframe's
    // real placement instead of assuming its local origin is the page origin.
    const testerRect = window.frameElement?.getBoundingClientRect();
    const x = rect.left + rect.width / 2 + (testerRect?.left ?? 0);
    const y = rect.top + rect.height / 2 + (testerRect?.top ?? 0);
    try {
      await input.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y, id: 1 }],
      });
    } finally {
      // A failed response does not prove that the native contact was refused.
      // Release this exact gesture before another action or fixture teardown.
      await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
  };
  let view: Awaited<ReturnType<typeof render>> | undefined;
  const renderControl = (mode: "bottom" | "current-message-top") => (
    <div
      className="bg-background text-foreground"
      style={{ position: "fixed", right: 16, bottom: 24 }}
    >
      <ScrollToBottomControl
        mode={mode}
        onScrollToBottom={scrollBottom}
        onScrollToCurrentMessageTop={scrollCurrentTop}
      />
    </div>
  );
  try {
    view = await render(renderControl("bottom"));
    const primary = page.getByRole("button", { name: "Scroll to bottom", exact: true });
    const primaryElement = primary.element();
    expect(primaryElement.textContent?.trim()).toBe("");
    expect(document.querySelector("[data-scroll-to-bottom-options]")).toBeNull();
    expect(document.querySelector("[data-scroll-to-bottom-popup]")).toBeNull();
    await tap(primaryElement);
    await expect.poll(() => scrollBottom.mock.calls.length).toBe(1);
    expect(scrollCurrentTop).not.toHaveBeenCalled();

    await view.rerender(renderControl("current-message-top"));
    const topButton = page.getByRole("button", {
      name: "Scroll to top of current message",
      exact: true,
    });
    const topButtonElement = topButton.element();
    expect(topButtonElement).toBe(primaryElement);
    expect(topButtonElement.textContent?.trim()).toBe("");
    await tap(topButtonElement);
    await expect.poll(() => scrollCurrentTop.mock.calls.length).toBe(1);
    expect(scrollBottom).toHaveBeenCalledTimes(1);
    await expect.poll(() => document.querySelector("[data-scroll-to-bottom-popup]")).toBeNull();
    expect(touchTargets).toHaveLength(2);
    expect(touchTargets[0]!.closest("[data-scroll-to-bottom-primary]")).toBe(primaryElement);
    expect(touchTargets[1]!.closest("[data-scroll-to-bottom-primary]")).toBe(topButtonElement);
  } finally {
    document.removeEventListener("pointerdown", observeTouch, { capture: true });
    await view?.unmount();
  }
});
