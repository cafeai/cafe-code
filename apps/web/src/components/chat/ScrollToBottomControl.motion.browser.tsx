import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import "../../index.css";
import { TooltipProvider } from "../ui/tooltip";
import { ScrollToBottomControl } from "./ScrollToBottomControl";

it("supports keyboard focus and activation in both modes under reduced motion", async () => {
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  const scrollBottom = vi.fn();
  const scrollCurrentTop = vi.fn();
  const renderView = (mode: "bottom" | "current-message-top") => (
    <TooltipProvider delay={0} closeDelay={0}>
      <button type="button">Before scroll controls</button>
      <ScrollToBottomControl
        mode={mode}
        onScrollToBottom={scrollBottom}
        onScrollToCurrentMessageTop={scrollCurrentTop}
      />
    </TooltipProvider>
  );
  const mounted = await render(renderView("bottom"));
  try {
    await page.getByRole("button", { name: "Before scroll controls", exact: true }).click();
    await userEvent.tab();
    const bottomButton = page.getByRole("button", { name: "Scroll to bottom", exact: true });
    await expect.element(bottomButton).toHaveFocus();
    expect(bottomButton.element().textContent?.trim()).toBe("");
    await userEvent.keyboard("{Enter}");
    expect(scrollBottom).toHaveBeenCalledOnce();
    expect(scrollCurrentTop).not.toHaveBeenCalled();

    await mounted.rerender(renderView("current-message-top"));
    const topButton = page.getByRole("button", {
      name: "Scroll to top of current message",
      exact: true,
    });
    await expect.element(topButton).toHaveFocus();
    expect(topButton.element().textContent?.trim()).toBe("");
    await userEvent.keyboard("{Enter}");
    expect(scrollCurrentTop).toHaveBeenCalledOnce();
    expect(scrollBottom).toHaveBeenCalledOnce();
  } finally {
    await mounted.unmount();
  }
});
