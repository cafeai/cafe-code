import "../../index.css";

import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { cdp, page, userEvent } from "vitest/browser";

import { applyInterfaceScalePercent } from "../../interfaceScale";
import { ComposerActivityStatus } from "./ComposerActivityStatus";
import type { ChatActivityPresentation } from "./chatActivity";

const WORKING: ChatActivityPresentation = {
  label: "Running command…",
  attention: false,
  taskCount: 1,
  agentCount: 0,
  canInspect: true,
};

function Fixture(props: ComponentProps<typeof ComposerActivityStatus>) {
  return (
    <section className="bg-background p-3 text-foreground" style={{ width: 360 }}>
      <button type="button">Before activity</button>
      <div data-activity-fixture>
        <ComposerActivityStatus
          activity={props.activity}
          turnStartedAt={props.turnStartedAt}
          generationRate={props.generationRate}
          onOpenTasks={props.onOpenTasks}
        />
      </div>
      <button type="button">After activity</button>
    </section>
  );
}

function activityElement(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-composer-activity-status="true"]');
  expect(element).not.toBeNull();
  return element!;
}

function elapsedWrapper(): HTMLElement {
  const element = document.querySelector<HTMLElement>("[data-activity-elapsed-revealed]");
  expect(element).not.toBeNull();
  return element!;
}

function elapsedTimer(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[role="timer"]');
  expect(element).not.toBeNull();
  return element!;
}

function elapsedSeconds(): number {
  const text = elapsedTimer().textContent ?? "";
  const parts = [...text.matchAll(/(\d+)(h|m|s)/g)];
  expect(parts.length).toBeGreaterThan(0);
  return parts.reduce(
    (seconds, part) =>
      seconds + Number(part[1]) * (part[2] === "h" ? 3600 : part[2] === "m" ? 60 : 1),
    0,
  );
}

async function expectElapsedDescription(): Promise<void> {
  const line = activityElement();
  const descriptionId = line.getAttribute("aria-describedby");
  expect(descriptionId).not.toBeNull();
  const description = document.getElementById(descriptionId!);
  expect(description).not.toBeNull();
  expect(elapsedTimer().contains(description)).toBe(true);
  expect(description!.textContent).toMatch(/^Elapsed turn time: \d+(?:h|m|s)/);
  // The reference must expose the actual duration, not only the timer's static
  // accessible label. This verifies the browser's accessible description too.
  await expect.element(line).toHaveAccessibleDescription(description!.textContent!);
}

async function expectRevealed(revealed: boolean): Promise<void> {
  // Poll real transition geometry, never advance a fake browser clock or relax
  // the existing fixture deadline to make an incomplete animation pass.
  await vi.waitFor(() => {
    const wrapper = elapsedWrapper();
    expect(wrapper.dataset.activityElapsedRevealed).toBe(String(revealed));
    expect(wrapper.getAttribute("aria-hidden")).toBe(String(!revealed));
    const width = wrapper.getBoundingClientRect().width;
    if (revealed) expect(width).toBeGreaterThan(10);
    else expect(width).toBeLessThanOrEqual(1);
  });
}

describe("composer activity hover elapsed time", () => {
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  const originalFontSize = document.documentElement.style.fontSize;
  const originalClassName = document.documentElement.className;

  beforeEach(async () => {
    await page.viewport(480, 640);
    document.documentElement.classList.remove("dark");
    applyInterfaceScalePercent(100);
    // A real pointer can otherwise remain over the previous test's status
    // coordinates. Move it outside before mounting, rather than misclassify
    // that genuine initial hover as a hidden timer or mock mouse semantics.
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: window.innerWidth - 1,
      y: window.innerHeight - 1,
    });
  });

  afterEach(async () => {
    // Retire the real component before restoring spies, so cleanup is both
    // observed by its regression and actually delivered to native timers.
    await mounted?.unmount();
    mounted = undefined;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    document.documentElement.className = originalClassName;
    document.documentElement.style.fontSize = originalFontSize;
    await page.viewport(originalViewport.width, originalViewport.height);
  });

  it("reveals on keyboard focus and preserves the existing Tasks action", async () => {
    const onOpenTasks = vi.fn();
    mounted = await render(
      <Fixture
        activity={WORKING}
        turnStartedAt={new Date().toISOString()}
        onOpenTasks={onOpenTasks}
      />,
    );
    const before = page.getByRole("button", { name: "Before activity" });
    await before.hover();
    before.element().focus();
    await userEvent.keyboard("{Tab}");
    const trigger = page.getByRole("button", { name: "Running command…. Show tasks" });
    expect(document.activeElement).toBe(trigger.element());
    await expectRevealed(true);
    await expectElapsedDescription();
    await userEvent.keyboard("{Enter}");
    expect(onOpenTasks).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(
      page.getByRole("button", { name: "After activity" }).element(),
    );
    await expectRevealed(false);
  });

  it("allows non-actionable attention text to reveal on focus without inventing an action", async () => {
    const onOpenTasks = vi.fn();
    mounted = await render(
      <Fixture
        activity={{
          ...WORKING,
          label: "Waiting for your answer",
          attention: true,
          canInspect: false,
        }}
        turnStartedAt={new Date(Date.now() - 20_000).toISOString()}
        onOpenTasks={onOpenTasks}
      />,
    );
    const before = page.getByRole("button", { name: "Before activity" });
    await before.hover();
    before.element().focus();
    await userEvent.keyboard("{Tab}");
    const line = activityElement();
    expect(line.tagName).toBe("DIV");
    expect(line.tabIndex).toBe(0);
    expect(document.activeElement).toBe(line);
    await expectRevealed(true);
    await expectElapsedDescription();
    await userEvent.keyboard("{Enter}");
    expect(onOpenTasks).not.toHaveBeenCalled();
    expect(line.querySelector("button")).toBeNull();
    await userEvent.keyboard("{Tab}");
    await expectRevealed(false);
  });

  it.each([true, false])(
    "clears detached keyboard focus when inspectability changes from %s",
    async (canInspect) => {
      const intervals = vi.spyOn(window, "setInterval");
      const clear = vi.spyOn(window, "clearInterval");
      const onOpenTasks = vi.fn();
      const start = new Date(Date.now() - 45_000).toISOString();
      mounted = await render(
        <Fixture
          activity={{ ...WORKING, canInspect }}
          turnStartedAt={start}
          onOpenTasks={onOpenTasks}
        />,
      );
      const before = page.getByRole("button", { name: "Before activity" });
      // Keep the native pointer outside both branches, so a replacement may
      // reveal only on its own new focus, never the detached node's state.
      await before.hover();
      before.element().focus();
      await userEvent.keyboard("{Tab}");
      const original = activityElement();
      expect(original.tagName).toBe(canInspect ? "BUTTON" : "DIV");
      expect(document.activeElement).toBe(original);
      await expectRevealed(true);
      await expectElapsedDescription();
      const intervalIndex = intervals.mock.calls.findIndex((call) => call[1] === 1000);
      expect(intervalIndex).toBeGreaterThanOrEqual(0);
      const interval = intervals.mock.results[intervalIndex];
      expect(interval?.type).toBe("return");

      await mounted.rerender(
        <Fixture
          activity={{ ...WORKING, canInspect: !canInspect }}
          turnStartedAt={start}
          onOpenTasks={onOpenTasks}
        />,
      );
      const replacement = activityElement();
      expect(replacement).not.toBe(original);
      expect(replacement.tagName).toBe(canInspect ? "DIV" : "BUTTON");
      expect(original.isConnected).toBe(false);
      expect(document.activeElement).not.toBe(replacement);
      await expectRevealed(false);
      expect(replacement.getAttribute("aria-describedby")).toBeNull();
      expect(clear).toHaveBeenCalledWith(interval!.value);
      expect(onOpenTasks).not.toHaveBeenCalled();

      before.element().focus();
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).toBe(replacement);
      await expectRevealed(true);
      await expectElapsedDescription();
      await userEvent.keyboard("{Enter}");
      expect(onOpenTasks).toHaveBeenCalledTimes(canInspect ? 0 : 1);
    },
  );

  it.each([true, false])(
    "immediately preserves elapsed time under a real pointer when inspectability changes from %s",
    async (canInspect) => {
      const onOpenTasks = vi.fn();
      const start = new Date(Date.now() - 91_000).toISOString();
      mounted = await render(
        <Fixture
          activity={{ ...WORKING, canInspect }}
          turnStartedAt={start}
          onOpenTasks={onOpenTasks}
        />,
      );
      const label = page.getByRole("status");
      // This stable left-of-label point lies inside both branches. Hover their
      // shared label rather than the differently sized outer button/div's
      // center, and do not move the native pointer during replacement.
      await label.hover({
        position: { x: 24, y: label.element().getBoundingClientRect().height / 2 },
      });
      await expectRevealed(true);
      const original = activityElement();
      const originalTimer = elapsedTimer();
      const firstElapsed = elapsedSeconds();
      expect(firstElapsed).toBeGreaterThanOrEqual(91);

      await mounted.rerender(
        <Fixture
          activity={{ ...WORKING, canInspect: !canInspect }}
          turnStartedAt={start}
          onOpenTasks={onOpenTasks}
        />,
      );
      expect(activityElement()).not.toBe(original);
      expect(originalTimer.isConnected).toBe(false);
      expect(elapsedTimer()).not.toBe(originalTimer);
      expect(elapsedWrapper().dataset.activityElapsedRevealed).toBe("true");
      // Deliberately assert immediately after the settled React commit. A
      // polling assertion could hide a fresh node stuck at 0s until next tick.
      expect(elapsedSeconds()).toBeGreaterThanOrEqual(firstElapsed);
      await expectElapsedDescription();
      expect(onOpenTasks).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "After activity" }).hover();
      await expectRevealed(false);
    },
  );

  it("omits timing and the extra focus stop for an unavailable start timestamp", async () => {
    const onOpenTasks = vi.fn();
    mounted = await render(
      <Fixture
        activity={{ ...WORKING, canInspect: false }}
        turnStartedAt="not-a-timestamp"
        onOpenTasks={onOpenTasks}
      />,
    );
    const before = page.getByRole("button", { name: "Before activity" });
    await before.hover();
    before.element().focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(
      page.getByRole("button", { name: "After activity" }).element(),
    );
    expect(activityElement().tabIndex).toBe(-1);
    expect(document.querySelector('[role="timer"]')).toBeNull();
    expect(document.querySelector("[data-activity-elapsed-revealed]")).toBeNull();
    expect(onOpenTasks).not.toHaveBeenCalled();
  });
});
