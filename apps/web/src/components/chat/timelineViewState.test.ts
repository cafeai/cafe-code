import { describe, expect, it } from "vitest";
import {
  rememberTimelineView,
  resolveInitialTimelinePosition,
  type TimelineViewPosition,
} from "./timelineViewState";

describe("Desk timeline review state", () => {
  it("restores a stable row anchor when earlier rows change", () => {
    const cache = new Map<string, TimelineViewPosition>();
    rememberTimelineView(
      cache,
      "env:thread",
      {
        data: [{ id: "a" }, { id: "b" }],
        start: 1,
        scroll: 215,
        positionAtIndex: () => 200,
      },
      false,
    );
    expect(
      resolveInitialTimelinePosition(cache.get("env:thread")!, [
        { id: "new" },
        { id: "a" },
        { id: "b" },
      ]),
    ).toEqual({
      initialScrollAtEnd: false,
      initialScrollIndex: { index: 2, viewOffset: -15 },
    });
    expect(cache.get("env:thread")?.currentMessageOffscreenBelow).toBe(false);
    rememberTimelineView(
      cache,
      "env:tall-current-onscreen",
      {
        data: [{ id: "a" }, { id: "b" }],
        start: 1,
        scroll: 400,
        contentLength: 3_000,
        scrollLength: 500,
        positionAtIndex: (index) => (index === 1 ? 200 : 0),
      },
      false,
    );
    expect(cache.get("env:tall-current-onscreen")?.currentMessageOffscreenBelow).toBe(false);
    rememberTimelineView(
      cache,
      "env:current-offscreen-below",
      {
        data: [{ id: "a" }, { id: "b" }],
        start: 0,
        scroll: 100,
        contentLength: 2_000,
        scrollLength: 500,
        positionAtIndex: (index) => (index === 1 ? 1_200 : 0),
      },
      false,
    );
    expect(cache.get("env:current-offscreen-below")?.currentMessageOffscreenBelow).toBe(true);
    rememberTimelineView(
      cache,
      "env:explicit-offscreen",
      {
        data: [{ id: "a" }, { id: "b" }],
        start: 0,
        scroll: 100,
        positionAtIndex: () => 0,
      },
      false,
      true,
    );
    expect(cache.get("env:explicit-offscreen")?.currentMessageOffscreenBelow).toBe(true);
    rememberTimelineView(
      cache,
      "env:following",
      {
        data: [{ id: "a" }, { id: "b" }],
        start: 0,
        scroll: 100,
        contentLength: 2_000,
        scrollLength: 500,
        positionAtIndex: (index) => (index === 1 ? 1_200 : 0),
      },
      true,
      true,
    );
    expect(cache.get("env:following")?.currentMessageOffscreenBelow).toBe(false);
    expect(cache.get("env:following")?.currentMessageTopOffscreenAbove).toBe(false);
    rememberTimelineView(
      cache,
      "env:following-tall-current",
      {
        data: [{ id: "a" }, { id: "b" }],
        start: 1,
        scroll: 1_500,
        contentLength: 2_000,
        scrollLength: 500,
        positionAtIndex: (index) => (index === 1 ? 200 : 0),
      },
      true,
    );
    expect(cache.get("env:following-tall-current")?.currentMessageOffscreenBelow).toBe(false);
    expect(cache.get("env:following-tall-current")?.currentMessageTopOffscreenAbove).toBe(true);
    rememberTimelineView(
      cache,
      "env:review-tall-current",
      {
        data: [{ id: "a" }, { id: "b" }],
        start: 1,
        scroll: 600,
        contentLength: 2_000,
        scrollLength: 500,
        positionAtIndex: (index) => (index === 1 ? 200 : 0),
      },
      false,
      false,
      true,
    );
    expect(cache.get("env:review-tall-current")?.currentMessageTopOffscreenAbove).toBe(true);
  });
  it("keeps tail following and uses a bounded offset fallback for a missing row", () => {
    const position = { following: false, rowId: "gone", offset: 10, scroll: 250 };
    expect(resolveInitialTimelinePosition(position, [{ id: "a" }])).toEqual({
      initialScrollAtEnd: false,
      initialScrollOffset: 250,
    });
    expect(resolveInitialTimelinePosition({ ...position, following: true }, [])).toEqual({
      initialScrollAtEnd: true,
    });
    expect(resolveInitialTimelinePosition(null, [])).toEqual({ initialScrollAtEnd: true });
  });
  it("bounds the in-memory cache without mixing environment keys or accepting invalid offsets", () => {
    const cache = new Map<string, TimelineViewPosition>();
    const state = { data: [{ id: "a" }], start: 0, scroll: 3, positionAtIndex: () => 0 };
    for (let index = 0; index < 70; index++)
      rememberTimelineView(cache, `env:${index}`, state, false);
    expect(cache.size).toBe(64);
    expect(cache.has("env:0")).toBe(false);
    rememberTimelineView(cache, "foreign:69", { ...state, scroll: Number.NaN }, false);
    expect(cache.has("foreign:69")).toBe(false);
    expect(cache.has("env:69")).toBe(true);
  });
});
