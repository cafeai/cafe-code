import "../../index.css";

import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { MenuItem } from "../ui/menu";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";

const LEVELS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
];

function Harness(props: {
  start: string;
  chat?: string;
  onChange: (id: string) => void;
  onSend?: (level: string) => void;
}) {
  const [value, setValue] = useState(props.start);
  return (
    <div data-testid="scroller" className="h-40 overflow-y-auto bg-card text-foreground">
      <textarea aria-label="Message" onKeyDown={() => props.onSend?.(value)} />
      <CompactComposerControlsMenu
        showPlanSidebar={false}
        planSidebarOpen={false}
        onTogglePlanSidebar={() => {}}
        traitsMenuContent={<MenuItem>Every option</MenuItem>}
        traitsTriggerLabel={LEVELS.find((level) => level.id === value)?.label ?? null}
        thinkingLevel={{
          levels: LEVELS,
          value,
          ownerKey: props.chat ?? "chat",
          onChange: (id) => {
            props.onChange(id);
            setValue(id);
          },
        }}
      />
      <div className="h-96" />
    </div>
  );
}

const trigger = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="More composer controls"]')!;

/** Native browser input, in the coordinates of the page that owns the test frame. */
async function mouse(
  type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel",
  offset: { x?: number; y?: number; deltaY?: number; held?: boolean } = {},
) {
  const bounds = trigger().getBoundingClientRect();
  let x = bounds.left + 20 + (offset.x ?? 0);
  let y = bounds.top + bounds.height / 2 + (offset.y ?? 0);
  let frame = window.frameElement as HTMLElement | null;
  while (frame) {
    const rect = frame.getBoundingClientRect();
    x = rect.left + (x + frame.clientLeft) * (rect.width / frame.offsetWidth);
    y = rect.top + (y + frame.clientTop) * (rect.height / frame.offsetHeight);
    frame = frame.ownerDocument.defaultView?.frameElement as HTMLElement | null;
  }
  await cdp().send("Input.dispatchMouseEvent", {
    type,
    x,
    y,
    ...(type === "mouseWheel"
      ? { deltaX: 0, deltaY: offset.deltaY ?? 0 }
      : type === "mouseMoved"
        ? offset.held
          ? { button: "left", buttons: 1 }
          : {}
        : { button: "left", clickCount: 1, buttons: type === "mousePressed" ? 1 : 0 }),
  });
}

async function drag(upwardPixels: number) {
  await mouse("mouseMoved");
  await mouse("mousePressed");
  for (let step = 1; step <= 4; step += 1) {
    await mouse("mouseMoved", { y: (-upwardPixels * step) / 4, held: true });
  }
}

const menu = () => page.getByRole("menu");
const settled = () =>
  vi.waitFor(() => expect(trigger()).not.toHaveAttribute("data-dial-turning"), { timeout: 2_000 });

describe("thinking level dial", () => {
  const onChange = vi.fn<(id: string) => void>();
  let view: Awaited<ReturnType<typeof render>> | undefined;

  const mount = async (start: string) => {
    view = await render(<Harness start={start} onChange={onChange} />);
  };

  beforeEach(async () => {
    onChange.mockClear();
    // The previous test's pointer must not already be resting on the button.
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: window.innerWidth - 1,
      y: window.innerHeight - 1,
    });
  });
  afterEach(async () => {
    await view?.unmount();
    view = undefined;
  });

  it("raises the level by dragging up without opening the menu or taking focus", async () => {
    await mount("low");
    const message = page.getByRole("textbox", { name: "Message" });
    await message.click();
    await drag(44);
    // Saving renders the whole chat, so passing Medium must not save it.
    expect(onChange).not.toHaveBeenCalled();
    await mouse("mouseReleased", { y: -44 });
    await settled();

    expect(onChange.mock.calls).toEqual([["high"]]);
    expect(trigger().textContent).toBe("High");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    await expect.element(menu()).not.toBeInTheDocument();
    await expect.element(message).toHaveFocus();
  });

  it("saves the level it shows before a key press can send the message", async () => {
    const onSend = vi.fn<(level: string) => void>();
    view = await render(<Harness start="low" onChange={onChange} onSend={onSend} />);
    await page.getByRole("textbox", { name: "Message" }).click();
    await drag(44);
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(onSend.mock.calls).toEqual([["high"]]);
    await mouse("mouseReleased", { y: -44 });
    await settled();
    expect(onChange.mock.calls).toEqual([["high"]]);
  });

  it("drops an unfinished turn when the button moves on to another chat", async () => {
    await mount("low");
    await drag(44);
    await view!.rerender(<Harness start="low" chat="another" onChange={onChange} />);
    await settled();
    await mouse("mouseReleased", { y: -44 });
    expect(trigger().textContent).toBe("Low");
    expect(trigger().style.getPropertyValue("--thinking-dial-turned")).toBe("");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("still opens every option with a click, immediately after a drag too", async () => {
    await mount("high");
    await drag(-26);
    await mouse("mouseReleased", { y: 26 });
    await settled();
    expect(onChange.mock.calls).toEqual([["medium"]]);

    await mouse("mouseMoved");
    await mouse("mousePressed");
    // A press alone could still become a drag, so nothing opens yet.
    await expect.element(menu()).not.toBeInTheDocument();
    await mouse("mouseReleased");
    await expect.element(page.getByRole("menuitem", { name: "Every option" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(menu()).not.toBeInTheDocument();
    expect(onChange).toHaveBeenCalledOnce();

    // Closing returns focus to the button, which keeps ordinary menu keys.
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger()));
    await userEvent.keyboard("{Enter}");
    await expect.element(menu()).toBeVisible();
  });

  it("counts the whole distance of a fast drag reported as one movement", async () => {
    await mount("low");
    await mouse("mouseMoved");
    await mouse("mousePressed");
    await mouse("mouseMoved", { y: -44, held: true });
    await mouse("mouseReleased", { y: -44 });
    await settled();
    expect(onChange.mock.calls).toEqual([["high"]]);
  });

  it("cancels a press that slides off the button", async () => {
    await mount("low");
    await mouse("mouseMoved");
    await mouse("mousePressed");
    await mouse("mouseMoved", { x: 240, held: true });
    await mouse("mouseReleased", { x: 240 });
    await settled();
    await expect.element(menu()).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("moves one level per wheel notch, stops at the ends and never scrolls the page", async () => {
    await mount("medium");
    const scroller = document.querySelector<HTMLElement>('[data-testid="scroller"]')!;
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    await mouse("mouseMoved");
    for (const expected of ["High", "Extra High", "Extra High"]) {
      await mouse("mouseWheel", { deltaY: 100 });
      await settled();
      expect(trigger().textContent).toBe(expected);
    }
    await mouse("mouseWheel", { deltaY: -100 });
    await settled();
    expect(onChange.mock.calls).toEqual([["high"], ["xhigh"], ["high"]]);
    expect(scroller.scrollTop).toBe(0);
    await expect.element(menu()).not.toBeInTheDocument();
  });

  it("does not shrink away from the pointer while in use", async () => {
    await mount("xhigh");
    // The label is at full width from its first frame instead of growing open.
    const restingWidth = trigger().getBoundingClientRect().width;
    await mouse("mouseMoved");
    for (const expected of ["High", "Medium", "Low"]) {
      await mouse("mouseWheel", { deltaY: -100 });
      await settled();
      expect(trigger().textContent).toBe(expected);
    }
    expect(trigger().getBoundingClientRect().width).toBeCloseTo(restingWidth, 0);
    await mouse("mouseMoved", { x: 260, y: 40 });
    await vi.waitFor(() =>
      expect(trigger().getBoundingClientRect().width).toBeLessThan(restingWidth - 20),
    );
  });
});
