import { describe, expect, it } from "vitest";
import {
  classifyHorizontalSwipeCommit,
  computePinchZoom,
  shouldYieldHorizontalSwipe,
  type HorizontalScrollCapableElement,
} from "./useTouchGestures";

function makeElement(
  overrides: Partial<HorizontalScrollCapableElement> & {
    readonly matchedSelectors?: ReadonlySet<string>;
    readonly closestSelectors?: ReadonlySet<string>;
  } = {},
): HorizontalScrollCapableElement {
  const { matchedSelectors, closestSelectors, ...rest } = overrides;
  return {
    scrollWidth: 100,
    clientWidth: 100,
    scrollLeft: 0,
    parentElement: null,
    ...rest,
    matches: (selector: string) =>
      selector
        .split(",")
        .map((part) => part.trim())
        .some((part) => matchedSelectors?.has(part) ?? false),
    closest: (selector: string) =>
      selector
        .split(",")
        .map((part) => part.trim())
        .some((part) => closestSelectors?.has(part) ?? false)
        ? {}
        : null,
  };
}

describe("useTouchGestures helpers", () => {
  describe("shouldYieldHorizontalSwipe", () => {
    it("yields to interactive elements, dialogs, drawers, and opt-out markers", () => {
      const input = makeElement({ closestSelectors: new Set(["input"]) });
      expect(shouldYieldHorizontalSwipe(input, 40)).toBe(true);

      const segmented = makeElement({
        closestSelectors: new Set(['[data-slot="segmented-control"]']),
      });
      expect(shouldYieldHorizontalSwipe(segmented, -40)).toBe(true);

      const drawer = makeElement({
        closestSelectors: new Set(['[data-slot="drawer-popup"]']),
      });
      expect(shouldYieldHorizontalSwipe(drawer, 40)).toBe(true);
      // Question cards / panels inside a sheet can explicitly opt in to swiping.
      expect(shouldYieldHorizontalSwipe(drawer, 40, { allowInsideDialogOrDrawer: true })).toBe(
        false,
      );

      const explicitOptOut = makeElement({
        closestSelectors: new Set(['[data-cafe-swipe-ignore="true"]']),
      });
      expect(
        shouldYieldHorizontalSwipe(explicitOptOut, 40, { allowInsideDialogOrDrawer: true }),
      ).toBe(true);
    });

    it("yields to horizontally scrollable ancestors only when scroll room exists in that direction", () => {
      const scrollerAtStart = makeElement({
        scrollWidth: 400,
        clientWidth: 150,
        scrollLeft: 0,
      });
      const child = makeElement({ parentElement: scrollerAtStart });
      // Swiping left (negative deltaX) scrolls right into remaining content -> yield.
      expect(shouldYieldHorizontalSwipe(child, -30)).toBe(true);
      // Swiping right at scrollLeft === 0 has no remaining scroll room -> allow drawer swipe.
      expect(shouldYieldHorizontalSwipe(child, 30)).toBe(false);

      const scrollerMid = makeElement({
        scrollWidth: 400,
        clientWidth: 150,
        scrollLeft: 100,
      });
      expect(shouldYieldHorizontalSwipe(makeElement({ parentElement: scrollerMid }), 30)).toBe(
        true,
      );
      expect(shouldYieldHorizontalSwipe(makeElement({ parentElement: scrollerMid }), -30)).toBe(
        true,
      );

      const scrollerAtEnd = makeElement({
        scrollWidth: 400,
        clientWidth: 150,
        scrollLeft: 250,
      });
      expect(shouldYieldHorizontalSwipe(makeElement({ parentElement: scrollerAtEnd }), -30)).toBe(
        false,
      );
      expect(shouldYieldHorizontalSwipe(makeElement({ parentElement: scrollerAtEnd }), 30)).toBe(
        true,
      );
    });
  });

  describe("classifyHorizontalSwipeCommit", () => {
    it("commits on distance threshold or fast flick velocity along the horizontal axis", () => {
      expect(classifyHorizontalSwipeCommit({ dx: 60, dy: 10, durationMs: 400 })).toBe("right");
      expect(classifyHorizontalSwipeCommit({ dx: -60, dy: 5, durationMs: 400 })).toBe("left");
      // Short fast flick (>= 28px and >= 0.45 px/ms)
      expect(classifyHorizontalSwipeCommit({ dx: 32, dy: 4, durationMs: 40 })).toBe("right");
      // Diagonal / vertical dominant or short slow drag does not commit
      expect(classifyHorizontalSwipeCommit({ dx: 40, dy: 40, durationMs: 100 })).toBeNull();
      expect(classifyHorizontalSwipeCommit({ dx: 20, dy: 0, durationMs: 20 })).toBeNull();
    });
  });

  describe("computePinchZoom", () => {
    it("scales proportionally and clamps cleanly within bounds", () => {
      expect(
        computePinchZoom({
          startDistance: 100,
          currentDistance: 150,
          startScale: 1,
          minScale: 0.25,
          maxScale: 4,
        }),
      ).toBe(1.5);
      expect(
        computePinchZoom({
          startDistance: 100,
          currentDistance: 1000,
          startScale: 2,
          minScale: 0.25,
          maxScale: 4,
        }),
      ).toBe(4);
      expect(
        computePinchZoom({
          startDistance: 100,
          currentDistance: 10,
          startScale: 1,
          minScale: 0.25,
          maxScale: 4,
        }),
      ).toBe(0.25);
      expect(
        computePinchZoom({
          startDistance: 0,
          currentDistance: 120,
          startScale: 1.5,
          minScale: 0.25,
          maxScale: 4,
        }),
      ).toBe(1.5);
    });
  });
});
