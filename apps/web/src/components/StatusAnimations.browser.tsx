import { afterEach, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import {
  applyCafeBackgroundAnimations,
  CAFE_BACKGROUND_ANIMATIONS_ATTRIBUTE,
  CAFE_DOCUMENT_VISIBILITY_ATTRIBUTE,
  CAFE_WINDOW_FOCUS_ATTRIBUTE,
} from "../documentVisibility";
import { CAFE_POWER_SOURCE_ATTRIBUTE } from "../lib/powerSource";
import { applySidebarStarMotion, CAFE_SIDEBAR_STARS_ATTRIBUTE } from "../themeAccent";
import { ThreadStatusDot } from "./ThreadStatusLabel";
import { Spinner } from "./ui/spinner";
import "../index.css";

const attributes = [
  CAFE_BACKGROUND_ANIMATIONS_ATTRIBUTE,
  CAFE_DOCUMENT_VISIBILITY_ATTRIBUTE,
  CAFE_WINDOW_FOCUS_ATTRIBUTE,
  CAFE_SIDEBAR_STARS_ATTRIBUTE,
  CAFE_POWER_SOURCE_ATTRIBUTE,
];
const original = attributes.map((name) => document.documentElement.getAttribute(name));
let host: HTMLElement | undefined;
afterEach(() => {
  host?.remove();
  host = undefined;
  attributes.forEach((name, index) => {
    const value = original[index];
    if (value == null) document.documentElement.removeAttribute(name);
    else document.documentElement.setAttribute(name, value);
  });
});
it("honors the background animation preference when the document is hidden", () => {
  host = document.createElement("div");
  host.className = "animate-spin";
  document.body.append(host);
  document.documentElement.setAttribute(CAFE_DOCUMENT_VISIBILITY_ATTRIBUTE, "hidden");
  document.documentElement.setAttribute(CAFE_WINDOW_FOCUS_ATTRIBUTE, "blurred");
  applyCafeBackgroundAnimations(false);
  expect(getComputedStyle(host).animationPlayState).toBe("paused");
  applyCafeBackgroundAnimations(true);
  expect(getComputedStyle(host).animationPlayState).toBe("running");
});

// A rotation on an svg, or on anything inside one, runs on the main thread and
// recalculates styles on every display refresh for as long as it is visible.
function spinTargets(): Element[] {
  return document
    .getAnimations()
    .filter((animation) => (animation as CSSAnimation).animationName === "spin")
    .map((animation) => (animation.effect as KeyframeEffect).target)
    .filter((target): target is Element => target !== null);
}

it("spins an HTML wrapper around the loader, never the svg", async () => {
  const mounted = await render(<Spinner />);
  try {
    const targets = spinTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0]).toBeInstanceOf(HTMLElement);
    expect(targets[0]?.getAttribute("data-slot")).toBe("spinner");
    expect(targets[0]?.querySelector("svg")).not.toBeNull();
  } finally {
    await mounted.unmount();
  }
});

it("sweeps the scheduled clock's hands on HTML wrappers", async () => {
  const mounted = await render(
    <ThreadStatusDot status={{ dotClass: "", pulse: false, clock: true }} />,
  );
  try {
    const targets = spinTargets();
    expect(targets).toHaveLength(2);
    for (const target of targets) expect(target).toBeInstanceOf(HTMLElement);
  } finally {
    await mounted.unmount();
  }
});

it("holds the sidebar stars still by setting, and on battery when asked to", () => {
  host = document.createElement("div");
  host.className = "cafe-thread-sidebar";
  const surface = document.createElement("div");
  surface.setAttribute("data-slot", "sidebar-inner");
  host.append(surface);
  document.body.append(host);
  const root = document.documentElement;
  const drifting = () =>
    getComputedStyle(surface, "::before").animationName.includes("cafe-sidebar-star-drift");

  // Before the setting loads, and for a device that reports no power source.
  expect(drifting()).toBe(true);

  applySidebarStarMotion("still");
  expect(drifting()).toBe(false);

  applySidebarStarMotion("plugged-in");
  expect(drifting()).toBe(true);
  root.setAttribute(CAFE_POWER_SOURCE_ATTRIBUTE, "battery");
  expect(drifting()).toBe(false);
  root.setAttribute(CAFE_POWER_SOURCE_ATTRIBUTE, "external");
  expect(drifting()).toBe(true);

  applySidebarStarMotion("drift");
  root.setAttribute(CAFE_POWER_SOURCE_ATTRIBUTE, "battery");
  expect(drifting()).toBe(true);

  applySidebarStarMotion(undefined);
  expect(root.hasAttribute(CAFE_SIDEBAR_STARS_ATTRIBUTE)).toBe(false);
});
