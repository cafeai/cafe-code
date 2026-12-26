import "../../index.css";

import {
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledFollowupId,
  ThreadId,
  TurnId,
  type EnvironmentApi,
  type ScheduledFollowupRecord,
} from "@cafecode/contracts";
import {
  GeneratedVisualizationReference,
  VisualizationArtifactId,
  VisualizationRevisionId,
} from "@cafecode/contracts/visualizations";
import type { LegendListRef } from "@legendapp/list/react";
import * as Schema from "effect/Schema";
import {
  createRef,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { afterEach, describe, expect, it, onTestFinished, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import { cdp, page } from "vitest/browser";
import { create } from "zustand";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { MessagesTimeline } from "./MessagesTimeline";
import {
  resolveTimelineCurrentMessageTopTarget,
  resolveTimelineScrollControlMode,
} from "./MessagesTimeline.helpers";
import { refreshScheduledFollowups } from "./scheduledFollowupsResource";
import { ScrollToBottomControl } from "./ScrollToBottomControl";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type TimelineEntries = TimelineProps["timelineEntries"];

const CREATED_AT = "2026-09-20T12:00:00.000Z";
const EMPTY_REVERT_COUNTS = new Map<MessageId, number>();
const decodeGeneratedVisualizationReference = Schema.decodeUnknownSync(
  GeneratedVisualizationReference,
);
const ignore = () => undefined;

let activeScrollControlOwner: { cleanup: () => Promise<void> } | undefined;

afterEach(async () => {
  // The shared hook precedes onTestFinished. Join the same exact fixture before
  // the next case can reuse its page; a timed-out body's finally is not enough.
  await activeScrollControlOwner?.cleanup();
});

function createScrollControlOwner(context: TestContext) {
  if (activeScrollControlOwner) throw new Error("A scroll-control fixture is already owned.");
  const signal = context.signal;
  const pending = new Set<Promise<unknown>>();
  let retired = false;
  let host: HTMLElement | undefined;
  let rendering: ReturnType<typeof render> | undefined;
  let completion: Promise<void> | undefined;
  const assertActive = () => {
    if (retired || signal.aborted) throw new Error("The exact scroll-control fixture was retired.");
  };
  const own = async <T,>(start: () => PromiseLike<T>): Promise<T> => {
    assertActive();
    const original = Promise.resolve(start());
    pending.add(original);
    try {
      const value = await original;
      assertActive();
      return value;
    } finally {
      pending.delete(original);
    }
  };
  const cleanup = () => {
    if (completion) return completion;
    retired = true;
    signal.removeEventListener("abort", onAbort);
    completion = Promise.resolve().then(async () => {
      // Retirement fences admission synchronously. Keep each original native
      // operation and even a late render's target alive until they have joined.
      while (pending.size) await Promise.allSettled([...pending]);
      const view = await rendering?.catch(() => undefined);
      await view?.unmount();
      host?.remove();
      if (activeScrollControlOwner?.cleanup === cleanup) activeScrollControlOwner = undefined;
    });
    return completion;
  };
  const onAbort = () => {
    void cleanup().catch(() => undefined);
  };
  activeScrollControlOwner = { cleanup };
  context.onTestFinished(cleanup);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  return {
    assertActive,
    isActive: () => !retired && !signal.aborted,
    own,
    cleanup,
    waitFor(check: () => void) {
      return own(() =>
        vi.waitFor(() => {
          assertActive();
          check();
        }),
      );
    },
    setHost(value: HTMLElement) {
      host = value;
      assertActive();
    },
    setRendering(value: ReturnType<typeof render>) {
      // Retain an admitted render before checking retirement, so its eventual
      // screen cannot escape this owner's exact unmount after a hard timeout.
      rendering = value;
      assertActive();
    },
  };
}

function messages(scope: string, count = 40): TimelineEntries {
  return Array.from({ length: count }, (_, index) => ({
    id: `${scope}-entry-${index}`,
    kind: "message" as const,
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(`${scope}-message-${index}`),
      role: "user" as const,
      text: `${scope} message ${index}\nA bounded synthetic message for the real virtualizer.`,
      createdAt: CREATED_AT,
      streaming: false,
    },
  }));
}

function tallLastMessage(entries: TimelineEntries): TimelineEntries {
  const tallLines = Array.from(
    { length: 60 },
    (_, lineIndex) =>
      `Tall current message paragraph ${lineIndex + 1} for real virtualizer scroll.`,
  ).join("\n\n");
  return entries.map((entry, index) =>
    index === entries.length - 1 && entry.kind === "message"
      ? {
          ...entry,
          message: {
            ...entry.message,
            role: "assistant" as const,
            text: `${entry.message.text}\n\n${tallLines}`,
          },
        }
      : entry,
  );
}

function growLastMessage(entries: TimelineEntries): TimelineEntries {
  return entries.map((entry, index) =>
    index === entries.length - 1 && entry.kind === "message"
      ? {
          ...entry,
          message: {
            ...entry.message,
            text: `${entry.message.text}\nAn additional measured line.\nThe final measured line.`,
          },
        }
      : entry,
  );
}

function compactVisualization(scope: string, index: number): TimelineEntries[number] {
  const identifier = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
  return {
    id: `visualization:${scope}:${index}`,
    kind: "visualization",
    createdAt: CREATED_AT,
    visualization: {
      messageId: MessageId.make(`${scope}-artifact-message-${index}`),
      turnId: TurnId.make(`${scope}-artifact-turn`),
      originItemId: `${scope}-native-${index}`,
      occurredAt: CREATED_AT,
      actor: { type: "root" },
      reference: {
        version: 1,
        purpose: "generated-visualization",
        artifactId: VisualizationArtifactId.make(identifier),
        revisionId: VisualizationRevisionId.make(identifier),
        title: `${scope} chart ${index}`,
        width: 640,
        height: 120,
      },
    },
  };
}

/**
 * Exercise Cafe's real row rendering, ResizeObserver measurements and list ref.
 * Only the parent-owned follow decision is represented here: user review turns
 * it off, and a keyed thread change starts a fresh following view, as ChatView
 * does. No provider, backend transport or LegendList implementation is mocked.
 */
function TimelineFixture({
  entries,
  listRef,
  scope,
  liveTurn = null,
  scheduledFollowups,
  scrollControl = false,
  onReviewScroll,
  stickRevision = 0,
  onBottomObservation,
  onEndChange,
  onDebugScrollEvent,
  hydrating = false,
}: {
  entries: TimelineEntries;
  listRef: TimelineProps["listRef"];
  scope: string;
  liveTurn?: TurnId | null;
  scheduledFollowups?: TimelineProps["scheduledFollowups"];
  scrollControl?: boolean;
  onReviewScroll?: (completion: Promise<void>, offset: number) => void;
  stickRevision?: number;
  onBottomObservation?: () => void;
  onEndChange?: (atEnd: boolean) => void;
  onDebugScrollEvent?: TimelineProps["onDebugScrollEvent"];
  hydrating?: boolean;
}) {
  const [following, setFollowing] = useState(true);
  const [topOffscreenAbove, setTopOffscreenAbove] = useState(false);
  const cancelStickToEndRef = useRef<(() => void) | null>(null);
  const programmaticReviewUntilMsRef = useRef(0);
  const stopFollowing = useCallback(() => setFollowing(false), []);
  const observeBottom = useCallback(() => {
    onBottomObservation?.();
  }, [onBottomObservation]);
  const observeEndChange = useCallback(
    (atEnd: boolean) => {
      onEndChange?.(atEnd);
      if (atEnd && Date.now() <= programmaticReviewUntilMsRef.current) {
        return;
      }
      if (!atEnd) {
        programmaticReviewUntilMsRef.current = 0;
      }
      if (scrollControl) setFollowing(atEnd);
    },
    [onEndChange, scrollControl],
  );
  const scrollControlMode = scrollControl
    ? resolveTimelineScrollControlMode({
        showScrollToBottom: !following,
        currentMessageTopOffscreenAbove: topOffscreenAbove,
        hasMessages: entries.length > 0,
      })
    : null;
  const scrollToCurrentMessageTop = useCallback(() => {
    const list = listRef.current;
    const state = list?.getState?.();
    const scroller = list?.getScrollableNode?.() ?? null;
    const target = state ? resolveTimelineCurrentMessageTopTarget(state, { scroller }) : null;
    if (!target || !list) return;
    const currentScroll =
      scroller && typeof scroller.scrollTop === "number" && Number.isFinite(scroller.scrollTop)
        ? scroller.scrollTop
        : typeof state?.scroll === "number" && Number.isFinite(state.scroll)
          ? state.scroll
          : null;
    if (currentScroll !== null && target.offset >= currentScroll - 8) {
      return;
    }
    cancelStickToEndRef.current?.();
    programmaticReviewUntilMsRef.current = Date.now() + 1_000;
    setFollowing(false);
    const completion = list.scrollToOffset({ offset: target.offset, animated: true });
    onReviewScroll?.(completion, target.offset);
  }, [listRef, onReviewScroll]);

  return (
    <div className="relative h-full min-h-0" data-real-list-following={following}>
      <MessagesTimeline
        activeThreadId={ThreadId.make(scope)}
        activeThreadEnvironmentId={EnvironmentId.make("real-list-fixture")}
        activeProvider={ProviderDriverKind.make("codex")}
        activeTurnId={liveTurn}
        activeTurnInProgress={liveTurn !== null}
        activeTurnStartedAt={null}
        autoFollowTail={following}
        completionDividerAfterEntryId={null}
        completionSummary={null}
        isRevertingCheckpoint={false}
        isThreadHistoryHydrating={hydrating}
        isWorking={liveTurn !== null}
        showWorkingIndicator={false}
        listRef={listRef}
        cancelStickToEndRef={cancelStickToEndRef}
        markdownCwd={undefined}
        onImageExpand={ignore}
        onIsAtEndChange={observeEndChange}
        onCurrentMessageTopOffscreenAboveChange={scrollControl ? setTopOffscreenAbove : undefined}
        onObservedBottom={onBottomObservation ? observeBottom : undefined}
        onRevertUserMessage={ignore}
        onUserScrollIntent={stopFollowing}
        {...(onDebugScrollEvent ? { onDebugScrollEvent } : {})}
        revertTurnCountByUserMessageId={EMPTY_REVERT_COUNTS}
        {...(scheduledFollowups ? { scheduledFollowups } : {})}
        scrollControl={
          scrollControlMode !== null ? (
            <ScrollToBottomControl
              mode={scrollControlMode}
              onScrollToBottom={() => {
                programmaticReviewUntilMsRef.current = 0;
                setFollowing(true);
                void listRef.current?.scrollToEnd({ animated: true });
              }}
              onScrollToCurrentMessageTop={scrollToCurrentMessageTop}
            />
          ) : undefined
        }
        stickToEndRevision={stickRevision}
        timelineEntries={entries}
        timestampFormat="24-hour"
        workspaceRoot={undefined}
      />
    </div>
  );
}

function createHost(): HTMLDivElement {
  const host = document.createElement("div");
  host.style.width = "min(760px, 100vw)";
  host.style.height = "360px";
  document.body.append(host);
  return host;
}

function readScroller(listRef: TimelineProps["listRef"]): HTMLElement {
  const scroller = listRef.current?.getScrollableNode();
  expect(scroller).toBeInstanceOf(HTMLElement);
  return scroller!;
}

function tailDistance(scroller: HTMLElement): number {
  return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
}

/** Read only the exact list's public receipt and its actual mounted geometry.
 * The last-known DOM offset alone does not attest completed list bootstrap or
 * ResizeObserver/recycled-row adoption. No state is changed by this read. */
function readProposalListObservation(
  host: HTMLElement,
  listRef: TimelineProps["listRef"],
  initialLoadObserved: boolean,
) {
  const scroller = readScroller(listRef);
  const state = listRef.current!.getState();
  const viewport = scroller.getBoundingClientRect();
  const mounted = [];
  // This fixed forty-row fixture needs only bounded logical indices and native
  // geometry/size receipts. Never return messages, data objects or DOM nodes.
  for (let index = 0; index < Math.min(state.data.length, 40); index += 1) {
    const row = state.elementAtIndex(index) as HTMLElement | undefined;
    if (!row?.isConnected) continue;
    const bounds = row.getBoundingClientRect();
    const knownSize = state.sizeAtIndex(index);
    mounted.push({
      index,
      rowIdentityMatches:
        row.querySelector<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId ===
          state.data[index]?.id || row.dataset.timelineRowId === state.data[index]?.id,
      knownSize: typeof knownSize === "number" ? knownSize : null,
      measuredSize: Math.round(bounds.height),
      top: bounds.top,
      bottom: bounds.bottom,
    });
  }
  return {
    initialLoadObserved,
    nativeScroll: scroller.scrollTop,
    publicScroll: state.scroll,
    nativeTailDistance: tailDistance(scroller),
    publicAtEnd: state.isAtEnd,
    start: state.start,
    end: state.end,
    startBuffered: state.startBuffered,
    endBuffered: state.endBuffered,
    dataLength: state.data.length,
    nativeScrollHeight: scroller.scrollHeight,
    publicContentLength: state.contentLength,
    nativeViewportHeight: scroller.clientHeight,
    publicViewportHeight: state.scrollLength,
    nativeViewportTop: viewport.top,
    nativeViewportBottom: viewport.bottom,
    proposalPresent: host.querySelector("[data-scheduled-followup-notices] article") !== null,
    mounted,
  };
}

/** Review starts only after this exact list's public load callback and native
 * scroll/measurement receipt. Preserve LegendList's own rounded size contract;
 * a missing size is not an estimated or tolerated successful measurement. */
function isProposalReviewBaselineReady(
  observation: ReturnType<typeof readProposalListObservation>,
): boolean {
  if (
    !observation.initialLoadObserved ||
    observation.publicScroll !== observation.nativeScroll ||
    observation.publicAtEnd ||
    observation.nativeTailDistance <= 400 ||
    !Number.isInteger(observation.start) ||
    !Number.isInteger(observation.end) ||
    !Number.isInteger(observation.startBuffered) ||
    !Number.isInteger(observation.endBuffered) ||
    observation.startBuffered < 0 ||
    observation.start < observation.startBuffered ||
    observation.end < observation.start ||
    observation.endBuffered < observation.end ||
    observation.endBuffered >= observation.dataLength ||
    observation.mounted.length === 0 ||
    !observation.mounted.every(
      (row) => row.rowIdentityMatches && row.measuredSize > 0 && row.knownSize === row.measuredSize,
    )
  )
    return false;
  for (let index = observation.startBuffered; index <= observation.endBuffered; index += 1) {
    if (!observation.mounted.some((row) => row.index === index)) return false;
  }
  return observation.mounted.some(
    (row) =>
      row.index >= observation.start &&
      row.index <= observation.end &&
      row.top >= observation.nativeViewportTop &&
      row.bottom <= observation.nativeViewportBottom,
  );
}

/** Native wheel input only: never change a reused worker's device/media policy. */
async function reviewWithNativeWheel(
  scroller: HTMLElement,
  deltaY = -500,
  assertActive: () => void = ignore,
) {
  assertActive();
  const bounds = scroller.getBoundingClientRect();
  let x = bounds.left + bounds.width / 2;
  let y = bounds.top + Math.min(bounds.height / 2, 100);
  let frame = window.frameElement;
  while (frame) {
    const element = frame as HTMLElement;
    const rect = element.getBoundingClientRect();
    x = rect.left + (x + element.clientLeft) * (rect.width / element.offsetWidth);
    y = rect.top + (y + element.clientTop) * (rect.height / element.offsetHeight);
    frame = frame.ownerDocument.defaultView?.frameElement ?? null;
  }
  assertActive();
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  assertActive();
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x,
    y,
    deltaX: 0,
    deltaY,
  });
  assertActive();
}

function readMessage(host: HTMLElement, id: string): HTMLElement {
  const row = host.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  expect(row).not.toBeNull();
  return row!;
}

async function expectTail(
  host: HTMLElement,
  listRef: TimelineProps["listRef"],
  lastMessageId: string,
  stage = "initial",
) {
  await vi.waitFor(() => {
    const scroller = readScroller(listRef);
    const row = readMessage(host, lastMessageId);
    const viewport = scroller.getBoundingClientRect();
    const message = row.getBoundingClientRect();
    const spacers = host.querySelectorAll<HTMLElement>("div.h-3.sm\\:h-4");
    expect(spacers).toHaveLength(2);
    const footerHeight = spacers[1]!.getBoundingClientRect().height;
    // Assert physical layout as well as identity. A mocked ref, a zero-height
    // viewport or an offscreen recycled row must not satisfy this smoke test.
    expect(scroller.clientHeight).toBeGreaterThan(200);
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight + 500);
    // Cafe issues both scrollToEnd and last-row scrollToIndex. The latter can
    // align the last row rather than its trailing spacer. Admit only that
    // measured footer, never a viewport-sized threshold hiding missing rows.
    expect(Math.abs(tailDistance(scroller)), `${stage}: ${lastMessageId}`).toBeLessThanOrEqual(
      footerHeight + 4,
    );
    expect(message.bottom).toBeLessThanOrEqual(viewport.bottom + 2);
    expect(message.bottom).toBeGreaterThanOrEqual(viewport.bottom - footerHeight - 4);
  });
}

describe("MessagesTimeline with real LegendList", () => {
  it("jumps to the top of a tall current message without snapping back to the tail and returns to bottom", async (context) => {
    const owner = createScrollControlOwner(context);
    const scope = "scroll-control-review";
    owner.assertActive();
    const host = createHost();
    owner.setHost(host);
    const listRef = createRef<LegendListRef>();
    let loadedScroller: HTMLElement | undefined;
    const observeInitialLoad: NonNullable<TimelineProps["onDebugScrollEvent"]> = (event) => {
      if (
        owner.isActive() &&
        event.source === "MessagesTimeline" &&
        event.activeThreadId === ThreadId.make(scope) &&
        event.reason === "initial-list-load"
      )
        loadedScroller = listRef.current?.getScrollableNode() ?? undefined;
    };
    const tallEntries = tallLastMessage(messages(scope));
    let reviewScroll: Promise<void> | undefined;
    let reviewTarget: number | undefined;
    try {
      const view = await owner.own(() => {
        const rendering = render(
          <TimelineFixture
            entries={tallEntries}
            listRef={listRef}
            scope={scope}
            scrollControl
            onReviewScroll={(completion, offset) => {
              reviewScroll = completion;
              reviewTarget = offset;
            }}
            onDebugScrollEvent={observeInitialLoad}
          />,
          { container: host },
        );
        owner.setRendering(rendering);
        return rendering;
      });
      await owner.own(() => expectTail(host, listRef, `${scope}-message-39`));
      // Physical tail pixels can precede LegendList's supported bootstrap
      // completion, during which it still owns its initial target. Admit the
      // original action only after this exact list's public load and
      // actual mounted-size/identity receipts, never after a guessed frame count.
      await owner.waitFor(() => {
        const observation = readProposalListObservation(
          host,
          listRef,
          loadedScroller !== undefined,
        );
        expect(loadedScroller).toBe(readScroller(listRef));
        expect(observation.initialLoadObserved).toBe(true);
        expect(observation.startBuffered).toBeGreaterThanOrEqual(0);
        expect(observation.start).toBeGreaterThanOrEqual(observation.startBuffered);
        expect(observation.end).toBeGreaterThanOrEqual(observation.start);
        expect(observation.endBuffered).toBeGreaterThanOrEqual(observation.end);
        expect(observation.endBuffered).toBeLessThan(observation.dataLength);
        for (let index = observation.startBuffered; index <= observation.endBuffered; index += 1) {
          const row = observation.mounted.find((mounted) => mounted.index === index);
          expect(row).toBeDefined();
          expect(row!.rowIdentityMatches).toBe(true);
          expect(row!.measuredSize).toBeGreaterThan(0);
          expect(row!.knownSize).toBe(row!.measuredSize);
        }
      });
      await owner.own(() => listRef.current!.scrollToEnd({ animated: false }));
      const scroller = readScroller(listRef);
      const assertScrollerActive = () => {
        owner.assertActive();
        if (!scroller.isConnected || listRef.current?.getScrollableNode() !== scroller)
          throw new Error("The exact scroll-control input target was retired.");
      };
      await owner.waitFor(() => expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(8));

      const jumpTop = page.getByRole("button", {
        name: "Scroll to top of current message",
        exact: true,
      });
      const jumpBottom = page.getByRole("button", { name: "Scroll to bottom", exact: true });
      await owner.own(() => expect.element(jumpTop).toBeVisible());
      await owner.own(() => expect.element(jumpBottom).not.toBeInTheDocument());

      // The initial scrollToEnd can leave a queued scrollend. Conversely,
      // LegendList's promise can resolve while Chromium is still scrolling.
      // Require the native end of this button's jump at its requested offset
      // before using that position as the baseline for message growth.
      let landedAt: number | undefined;
      const onJumpEnd = () => {
        if (reviewTarget === undefined || Math.abs(scroller.scrollTop - reviewTarget) > 1) return;
        landedAt = scroller.scrollTop;
        scroller.removeEventListener("scrollend", onJumpEnd);
      };
      scroller.addEventListener("scrollend", onJumpEnd, { signal: context.signal });
      await owner.own(async () => {
        await jumpTop.click();
        if (!reviewScroll) throw new Error("The current-message jump did not start.");
        await reviewScroll;
      });
      await owner.waitFor(() => {
        assertScrollerActive();
        expect(landedAt).toBe(scroller.scrollTop);
        expect(host.querySelector("[data-real-list-following=false]")).not.toBeNull();
        expect(tailDistance(scroller)).toBeGreaterThan(100);
        const lastMessageRect = readMessage(host, `${scope}-message-39`).getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        expect(lastMessageRect.top).toBeGreaterThanOrEqual(scrollerRect.top - 8);
        expect(lastMessageRect.top).toBeLessThanOrEqual(scrollerRect.top + 32);
      });
      await owner.own(() => expect.element(jumpBottom).toBeVisible());
      await owner.own(() => expect.element(jumpTop).not.toBeInTheDocument());

      const topReviewOffset = scroller.scrollTop;
      const grown = growLastMessage(tallEntries);
      await owner.own(() =>
        view.rerender(
          <TimelineFixture
            entries={grown}
            listRef={listRef}
            scope={scope}
            scrollControl
            onDebugScrollEvent={observeInitialLoad}
          />,
        ),
      );
      await owner.waitFor(() =>
        expect(readMessage(host, `${scope}-message-39`).textContent).toContain(
          "The final measured line.",
        ),
      );
      expect(Math.abs(scroller.scrollTop - topReviewOffset)).toBeLessThanOrEqual(4);
      expect(host.querySelector("[data-real-list-following=false]")).not.toBeNull();

      const wheelSettled = new Promise<void>((resolve) => {
        scroller.addEventListener("scrollend", () => resolve(), {
          once: true,
          signal: context.signal,
        });
      });
      await owner.own(() => reviewWithNativeWheel(scroller, -400, assertScrollerActive));
      await owner.own(() => wheelSettled);
      await owner.waitFor(() => {
        expect(scroller.scrollTop).toBeLessThan(topReviewOffset - 50);
        const observation = readProposalListObservation(
          host,
          listRef,
          loadedScroller !== undefined,
        );
        for (let index = observation.startBuffered; index <= observation.endBuffered; index += 1) {
          const row = observation.mounted.find((mounted) => mounted.index === index);
          expect(row).toBeDefined();
          expect(row!.rowIdentityMatches).toBe(true);
          expect(row!.measuredSize).toBeGreaterThan(0);
          expect(row!.knownSize).toBe(row!.measuredSize);
        }
      });
      await owner.own(() => expect.element(jumpBottom).toBeVisible());

      const jumpBottomSettled = new Promise<void>((resolve) => {
        scroller.addEventListener("scrollend", () => resolve(), {
          once: true,
          signal: context.signal,
        });
      });
      await owner.own(() => jumpBottom.click());
      await owner.own(() => jumpBottomSettled);
      await owner.waitFor(() => expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(8));
      await owner.own(() => expect.element(jumpTop).toBeVisible());
      await owner.own(() => expect.element(jumpBottom).not.toBeInTheDocument());

      // Shrinking to short messages at the bottom still shows "Scroll to top of current message"
      // anytime "Scroll to bottom" is not shown, and clicking it stays cleanly at the bottom.
      await owner.own(() =>
        view.rerender(
          <TimelineFixture
            entries={messages(scope, 3)}
            listRef={listRef}
            scope={scope}
            scrollControl
            onDebugScrollEvent={observeInitialLoad}
          />,
        ),
      );
      await owner.waitFor(() => {
        expect(listRef.current!.getState().data.length).toBe(3);
        expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(8);
      });
      await owner.own(() => expect.element(jumpTop).toBeVisible());
      await owner.own(() => expect.element(jumpBottom).not.toBeInTheDocument());
      await owner.own(() => jumpTop.click());
      expect(host.querySelector("[data-real-list-following=true]")).not.toBeNull();
      await owner.own(() => expect.element(jumpTop).toBeVisible());
      await owner.own(() => expect.element(jumpBottom).not.toBeInTheDocument());

      // Empty timeline hides both controls.
      await owner.own(() =>
        view.rerender(
          <TimelineFixture
            entries={[]}
            listRef={listRef}
            scope={scope}
            scrollControl
            onDebugScrollEvent={observeInitialLoad}
          />,
        ),
      );
      await owner.own(() => expect.element(jumpTop).not.toBeInTheDocument());
      await owner.own(() => expect.element(jumpBottom).not.toBeInTheDocument());
    } finally {
      await owner.cleanup();
    }
  });

  it("keeps submit-time optimistic end signals separate from actual native-bottom observations", async () => {
    const scope = "scroll-control-submit";
    const host = createHost();
    const listRef = createRef<LegendListRef>();
    let bottoms = 0;
    const optimistic: Array<{ gap: number; observed: number }> = [];
    const onBottomObservation = () => {
      bottoms += 1;
    };
    const onEndChange = (atEnd: boolean) => {
      if (atEnd && listRef.current)
        optimistic.push({ gap: tailDistance(readScroller(listRef)), observed: bottoms });
    };
    const fixture = (stickRevision: number) => (
      <TimelineFixture
        entries={messages(scope)}
        listRef={listRef}
        scope={scope}
        stickRevision={stickRevision}
        onBottomObservation={onBottomObservation}
        onEndChange={onEndChange}
      />
    );
    const view = await render(fixture(0), { container: host });
    try {
      await expectTail(host, listRef, `${scope}-message-39`);
      await listRef.current!.scrollToEnd({ animated: false });
      const scroller = readScroller(listRef);
      await reviewWithNativeWheel(scroller);
      await vi.waitFor(() => expect(tailDistance(scroller)).toBeGreaterThan(100));
      bottoms = 0;
      optimistic.length = 0;
      await view.rerender(fixture(1));
      await vi.waitFor(() =>
        expect(optimistic.some((value) => value.gap > 100 && value.observed === 0)).toBe(true),
      );
      await vi.waitFor(() => {
        expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(8);
        expect(bottoms).toBeGreaterThan(0);
      });
    } finally {
      await view.unmount();
      host.remove();
    }
  });

  it("preserves an exact overlap anchor when older review slides the 1,000-artifact window", async () => {
    const scope = "artifact-sliding-review";
    const host = createHost();
    const listRef = createRef<LegendListRef>();
    const userRows = messages(scope);
    const windowEntries = (first: number): TimelineEntries => [
      ...Array.from({ length: 1_000 }, (_, index) => compactVisualization(scope, first + index)),
      ...userRows,
    ];
    let initialLoadObserved = false;
    let observeSlideDebug: NonNullable<TimelineProps["onDebugScrollEvent"]> | undefined;
    let retireSlideTrace: () => void = () => undefined;
    let flushSlideTrace: () => void = () => undefined;
    // Register ownership before the first render await. A hard timeout must
    // disconnect the same observations and emit at most one finite receipt.
    onTestFinished(() => {
      try {
        flushSlideTrace();
      } finally {
        retireSlideTrace();
      }
    });
    const observeInitialLoad: NonNullable<TimelineProps["onDebugScrollEvent"]> = (event) => {
      if (event.source !== "MessagesTimeline" || event.activeThreadId !== ThreadId.make(scope))
        return;
      if (event.reason === "initial-list-load") initialLoadObserved = true;
      observeSlideDebug?.(event);
    };
    const view = await render(
      <TimelineFixture
        entries={windowEntries(50)}
        listRef={listRef}
        scope={scope}
        onDebugScrollEvent={observeInitialLoad}
      />,
      { container: host },
    );
    const started = performance.now();
    try {
      await vi.waitFor(() => expect(initialLoadObserved).toBe(true));
      await expectTail(host, listRef, `${scope}-message-39`);
      const scroller = readScroller(listRef);
      const completeReviewGesture = async (delta: number) => {
        const previousScroll = scroller.scrollTop;
        let completed = false;
        const observeScrollEnd = (event: Event) => {
          if (
            event.isTrusted &&
            event.target === scroller &&
            scroller.scrollTop !== previousScroll &&
            tailDistance(scroller) > 400
          )
            completed = true;
        };
        // Dispatch completion is not native scroll completion. Bind this
        // gesture to the exact owning scroll node before issuing real input,
        // then retire its listener before any subsequent gesture or slide.
        const retireScrollEnd = () => scroller.removeEventListener("scrollend", observeScrollEnd);
        onTestFinished(retireScrollEnd);
        scroller.addEventListener("scrollend", observeScrollEnd);
        try {
          await reviewWithNativeWheel(scroller, delta);
          await vi.waitFor(() => expect(completed).toBe(true));
        } finally {
          retireScrollEnd();
        }
      };
      // Traverse with ordinary finite wheel gestures, allowing the real list
      // to measure each newly mounted slice. A single huge synthetic jump can
      // land in an estimated, not yet measured window and is not a review anchor.
      for (let gesture = 0; gesture < 12; gesture += 1) {
        await completeReviewGesture(-1_500);
      }
      await vi.waitFor(() =>
        expect(host.querySelector('[data-real-list-following="false"]')).not.toBeNull(),
      );
      // A finite wheel traversal can stop between cards even after all mounted
      // rows have real measurements. Establish the fully-contained precondition
      // with one measured native gesture, rather than waiting for a stationary
      // partial row to somehow become a valid preservation anchor.
      const viewportBeforeAlignment = scroller.getBoundingClientRect();
      const mountedOverlap = Array.from(
        host.querySelectorAll<HTMLElement>("[data-visualization-card]"),
      ).filter((row) => {
        const bounds = row.getBoundingClientRect();
        return (
          bounds.height > 0 &&
          bounds.height < viewportBeforeAlignment.height &&
          bounds.bottom > viewportBeforeAlignment.top &&
          bounds.top < viewportBeforeAlignment.bottom
        );
      });
      expect(mountedOverlap.length).toBeGreaterThan(0);
      if (
        !mountedOverlap.some((row) => {
          const bounds = row.getBoundingClientRect();
          return (
            bounds.top >= viewportBeforeAlignment.top &&
            bounds.bottom <= viewportBeforeAlignment.bottom
          );
        })
      ) {
        const center = (viewportBeforeAlignment.top + viewportBeforeAlignment.bottom) / 2;
        const candidate = mountedOverlap.toSorted((left, right) => {
          const leftBounds = left.getBoundingClientRect();
          const rightBounds = right.getBoundingClientRect();
          return (
            Math.abs((leftBounds.top + leftBounds.bottom) / 2 - center) -
            Math.abs((rightBounds.top + rightBounds.bottom) / 2 - center)
          );
        })[0]!;
        const bounds = candidate.getBoundingClientRect();
        const margin = (viewportBeforeAlignment.height - bounds.height) / 2;
        const delta = bounds.top - viewportBeforeAlignment.top - margin;
        expect(Math.abs(delta)).toBeLessThanOrEqual(viewportBeforeAlignment.height);
        await completeReviewGesture(delta);
      }
      let anchor: HTMLElement | undefined;
      await vi.waitFor(() => {
        const viewport = scroller.getBoundingClientRect();
        const state = listRef.current!.getState();
        expect(state.scroll).toBe(scroller.scrollTop);
        expect(state.start).toBeGreaterThanOrEqual(0);
        expect(state.end).toBeGreaterThanOrEqual(state.start);
        expect(state.end).toBeLessThan(state.data.length);
        anchor = Array.from(host.querySelectorAll<HTMLElement>("[data-visualization-card]")).find(
          (row) => {
            const bounds = row.getBoundingClientRect();
            if (
              bounds.width <= 0 ||
              bounds.height <= 0 ||
              bounds.top < viewport.top ||
              bounds.bottom > viewport.bottom
            )
              return false;
            // A recycled inner card can be physically visible before the
            // public logical slice adopts its new owner. Capture only the
            // exact committed visible row, without pinning size estimates or
            // implementation-specific virtualization coordinates.
            for (let index = state.start; index <= state.end; index += 1) {
              const fullRow = state.elementAtIndex(index);
              if (!fullRow?.contains(row)) continue;
              expect(
                row.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId,
              ).toBe(state.data[index].id);
              return true;
            }
            return false;
          },
        );
        expect(
          anchor,
          JSON.stringify({
            initialLoadObserved,
            scrollTop: scroller.scrollTop,
            publicScroll: state.scroll,
            start: state.start,
            end: state.end,
            scrollHeight: scroller.scrollHeight,
            mountedCards: host.querySelectorAll("[data-visualization-card]").length,
            viewport: { top: viewport.top, bottom: viewport.bottom },
            cards: Array.from(host.querySelectorAll<HTMLElement>("[data-visualization-card]"))
              .slice(0, 25)
              .map((row) => ({
                id: row.dataset.visualizationCard,
                top: row.getBoundingClientRect().top,
                bottom: row.getBoundingClientRect().bottom,
              })),
          }),
        ).toBeDefined();
      });
      const identifier = anchor!.dataset.visualizationCard!;
      const ordinal = Number(identifier.slice(-12));
      expect(ordinal).toBeGreaterThan(50);
      expect(ordinal).toBeLessThanOrEqual(1_000);
      const anchorTop = anchor!.getBoundingClientRect().top;
      const anchorKey = `visualization:${scope}:${ordinal - 1}`;
      const finite = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) ? value : null;
      const ownedKey = (value: unknown): string | null => {
        if (typeof value !== "string") return null;
        const visualizationPrefix = `visualization:${scope}:`;
        const messagePrefix = `${scope}-entry-`;
        const suffix = value.startsWith(visualizationPrefix)
          ? value.slice(visualizationPrefix.length)
          : value.startsWith(messagePrefix)
            ? value.slice(messagePrefix.length)
            : "";
        if (!/^\d{1,4}$/.test(suffix)) return null;
        const index = Number(suffix);
        return index < (value.startsWith(visualizationPrefix) ? 1_050 : 40) ? value : null;
      };
      let traceSequence = 0;
      let traceClosed = false;
      let traceEmitted = false;
      type TracePhase =
        | "baseline"
        | "after-rerender"
        | "final"
        | "anchor-position"
        | "native-scroll"
        | "row-resize"
        | "row-mutation"
        | "cafe-scroll";
      const readSlideReceipt = (
        phase: TracePhase,
        extra: Record<string, string | number | boolean | null> = {},
      ) => {
        const base = {
          sequence: ++traceSequence,
          phase,
          ...extra,
          elapsedMs: finite(performance.now() - started),
        };
        try {
          const state = listRef.current?.getState();
          const readRow = (key: string | null) => {
            if (!state || !key) return null;
            // Read only this fixture's bounded row IDs and scalar list metadata,
            // never the message/source fields or arbitrary native payloads.
            const index = state.data.slice(0, 1_040).findIndex((row) => row.id === key);
            if (index < 0) return { key, index: -1 };
            const element = state.elementAtIndex(index);
            const wrapper = element instanceof HTMLElement ? element : null;
            const row = wrapper?.matches("[data-timeline-row-id]")
              ? wrapper
              : wrapper?.querySelector<HTMLElement>("[data-timeline-row-id]");
            const bounds = wrapper?.isConnected ? wrapper.getBoundingClientRect() : null;
            return {
              key,
              index,
              positionByKey: finite(state.positionByKey(key)),
              positionAtIndex: finite(state.positionAtIndex(index)),
              reportedSize: finite(state.sizeAtIndex(index)),
              knownSize: finite(state.sizes.get(key)),
              ownerKey: ownedKey(row?.dataset.timelineRowId),
              connected: wrapper?.isConnected === true,
              wrapper: bounds
                ? {
                    top: finite(bounds.top),
                    bottom: finite(bounds.bottom),
                    height: finite(bounds.height),
                  }
                : null,
            };
          };
          const visible = [];
          if (state) {
            for (
              let index = Math.max(0, state.start);
              index <= Math.min(state.end, state.data.length - 1) && visible.length < 3;
              index += 1
            )
              visible.push(readRow(ownedKey(state.data[index]?.id)));
          }
          return {
            ...base,
            nativeScroll: finite(scroller.scrollTop),
            nativeScrollHeight: finite(scroller.scrollHeight),
            nativeViewportHeight: finite(scroller.clientHeight),
            nativeViewportTop: finite(scroller.getBoundingClientRect().top),
            nativeViewportBottom: finite(scroller.getBoundingClientRect().bottom),
            publicScroll: finite(state?.scroll),
            publicContentLength: finite(state?.contentLength),
            start: finite(state?.start),
            end: finite(state?.end),
            dataLength: finite(state?.data.length),
            anchor: readRow(anchorKey),
            visible,
          };
        } catch {
          // An in-flight partial public receipt is unknown, not test behavior
          // or cause evidence. Never let diagnostics throw into native input.
          return { ...base, receiptUnavailable: true };
        }
      };
      type SlideReceipt = ReturnType<typeof readSlideReceipt>;
      const checkpoints: SlideReceipt[] = [readSlideReceipt("baseline")];
      const events: SlideReceipt[] = [];
      const recordSlideEvent = (
        phase: TracePhase,
        extra: Record<string, string | number | boolean | null> = {},
      ) => {
        if (traceClosed) return;
        events.push(readSlideReceipt(phase, extra));
        if (events.length > 29) events.shift();
      };
      // These observations do not prepare or change geometry, dispatch work,
      // wait for measurements, or grant any native/provider ownership. Three
      // explicit checkpoints plus a 29-entry event ring cap output at 32.
      flushSlideTrace = () => {
        if (traceEmitted) return;
        traceEmitted = true;
        checkpoints.push(readSlideReceipt("final"));
        console.info(
          "visualization-sliding-list-diagnostic",
          JSON.stringify({
            events: [...checkpoints, ...events].toSorted((a, b) => a.sequence - b.sequence),
          }),
        );
      };
      const observeNativeScroll = (event: Event) => {
        if (event.target === scroller)
          recordSlideEvent("native-scroll", { trusted: event.isTrusted });
      };
      const resizeObserver = new ResizeObserver(() => recordSlideEvent("row-resize"));
      const mutationObserver = new MutationObserver(() => recordSlideEvent("row-mutation"));
      let unsubscribePosition: () => void = () => undefined;
      retireSlideTrace = () => {
        if (traceClosed) return;
        traceClosed = true;
        observeSlideDebug = undefined;
        unsubscribePosition();
        scroller.removeEventListener("scroll", observeNativeScroll);
        resizeObserver.disconnect();
        mutationObserver.disconnect();
      };
      observeSlideDebug = (event) => {
        // The caller already bound source and exact thread. Admit only finite
        // code-owned reason labels; do not serialize details or raw payloads.
        if (!/^[a-z][a-z0-9-]{0,79}$/.test(event.reason)) return;
        recordSlideEvent("cafe-scroll", {
          reason: event.reason,
          autoFollowTail: event.metrics?.autoFollowTail ?? null,
          scroll: finite(event.metrics?.scroll),
          remainingScrollDistance: finite(event.metrics?.remainingScrollDistance),
        });
      };
      const stateBeforeSlide = listRef.current!.getState();
      unsubscribePosition = stateBeforeSlide.listenToPosition(anchorKey, (position) =>
        recordSlideEvent("anchor-position", { reportedPosition: finite(position) }),
      );
      scroller.addEventListener("scroll", observeNativeScroll);
      resizeObserver.observe(scroller);
      const observedWrappers = new Set<HTMLElement>();
      const anchorIndex = stateBeforeSlide.data.findIndex((row) => row.id === anchorKey);
      for (const index of [
        anchorIndex,
        stateBeforeSlide.start,
        stateBeforeSlide.start + 1,
        stateBeforeSlide.start + 2,
      ]) {
        if (index < 0 || index >= stateBeforeSlide.data.length) continue;
        const wrapper = stateBeforeSlide.elementAtIndex(index);
        if (!wrapper || observedWrappers.has(wrapper)) continue;
        observedWrappers.add(wrapper);
        resizeObserver.observe(wrapper);
      }
      mutationObserver.observe(scroller, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-timeline-row-id", "data-visualization-card", "style"],
      });
      await view.rerender(
        <TimelineFixture
          entries={windowEntries(0)}
          listRef={listRef}
          scope={scope}
          onDebugScrollEvent={observeInitialLoad}
        />,
      );
      checkpoints.push(readSlideReceipt("after-rerender"));
      await vi.waitFor(() => {
        const currentAnchor = host.querySelector<HTMLElement>(
          `[data-visualization-card="${identifier}"]`,
        );
        const state = listRef.current!.getState();
        expect(
          currentAnchor,
          JSON.stringify({
            identifier,
            anchorTop,
            scrollTop: scroller.scrollTop,
            publicScroll: state.scroll,
            start: state.start,
            end: state.end,
            dataLength: state.data.length,
            cards: Array.from(host.querySelectorAll<HTMLElement>("[data-visualization-card]"))
              .slice(0, 25)
              .map((row) => ({
                id: row.dataset.visualizationCard,
                top: row.getBoundingClientRect().top,
                bottom: row.getBoundingClientRect().bottom,
              })),
          }),
        ).not.toBeNull();
        expect(currentAnchor!.getBoundingClientRect().top).toBeCloseTo(anchorTop, 0);
        expect(host.querySelector('[data-real-list-following="false"]')).not.toBeNull();
      });
      const mountedCards = host.querySelectorAll("[data-visualization-card]").length;
      expect(mountedCards).toBeGreaterThan(0);
      expect(mountedCards).toBeLessThan(25);
      expect(host.querySelector("iframe")).toBeNull();
      console.info(
        "visualization-sliding-list-qualification",
        JSON.stringify({
          compactReferences: 1_000,
          mountedCards,
          overlapOrdinal: ordinal,
          anchorDeltaPx: Number(
            (
              host
                .querySelector<HTMLElement>(`[data-visualization-card="${identifier}"]`)!
                .getBoundingClientRect().top - anchorTop
            ).toFixed(3),
          ),
          observedMs: Number((performance.now() - started).toFixed(2)),
        }),
      );
    } finally {
      flushSlideTrace();
      retireSlideTrace();
      await view.unmount();
      host.remove();
    }
  });
  it.each([true, false])(
    "keeps 1,000 compact artifacts virtualized with reserved geometry and tail following %s",
    async (following) => {
      const scope = following ? "artifact-follow" : "artifact-review";
      const host = createHost();
      const listRef = createRef<LegendListRef>();
      const userRows = messages(scope);
      let entries: TimelineEntries = Array.from({ length: 1_000 }, (_, index) => [
        compactVisualization(scope, index),
        ...(index >= 960 ? [userRows[index - 960]!] : []),
      ]).flat();
      const started = performance.now();
      const view = await render(
        <TimelineFixture entries={entries} listRef={listRef} scope={scope} />,
        { container: host },
      );
      try {
        await expectTail(host, listRef, `${scope}-message-39`);
        for (let frame = 0; frame < 4; frame += 1) {
          await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        }
        const scroller = readScroller(listRef);
        // Complete the list's supported end preparation, including any
        // data/MVCP settlement, rather than only changing native pixels while
        // an earlier imperative end operation may still be queued.
        await listRef.current!.scrollToEnd({ animated: false });
        await vi.waitFor(() => expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(2));
        const mountedCards = host.querySelectorAll("[data-visualization-card]").length;
        expect(mountedCards).toBeGreaterThan(0);
        expect(mountedCards).toBeLessThan(25);
        expect(
          host.querySelector('[data-visualization-card="00000000-0000-4000-8000-000000000001"]'),
        ).toBeNull();
        const lastCard = host.querySelector<HTMLElement>(
          '[data-visualization-card="00000000-0000-4000-8000-000000001000"]',
        )!;
        const surface = lastCard.querySelector<HTMLElement>("[data-visualization-inline-surface]")!;
        const reservedHeight = surface.getBoundingClientRect().height;
        const reservedWidth = surface.getBoundingClientRect().width;
        expect(reservedWidth).toBeGreaterThan(200);
        // Compact history has no Full-access/source grant in this fixture.
        // Its public 120px extent reserves flow until an actual admitted frame
        // reports natural height; width and old bitmap aspect ratio do not
        // determine the current live-only reservation.
        expect(reservedHeight).toBe(120);
        // Legacy immutable poster metadata is inert and ignored by current
        // charts. Its arrival cannot fetch a preview, collapse the reservation,
        // or take over the actual list's physical tail/review ownership.
        entries = entries.map((value) =>
          value.kind === "visualization" && value.id === `visualization:${scope}:999`
            ? {
                ...value,
                visualization: {
                  ...value.visualization,
                  reference: decodeGeneratedVisualizationReference({
                    ...value.visualization.reference,
                    poster: { id: "945c84d1-2b36-4ff2-a6e5-554fa5df36cd", width: 640, height: 120 },
                  }),
                },
              }
            : value,
        );
        await view.rerender(<TimelineFixture entries={entries} listRef={listRef} scope={scope} />);
        await vi.waitFor(() =>
          expect(surface.getBoundingClientRect().height).toBeCloseTo(reservedHeight, 1),
        );
        await expectTail(host, listRef, `${scope}-message-39`, "late poster metadata");
        if (!following) {
          // Preserve the automatic late-metadata follow assertion above before
          // completing initial tail preparation for the separate review gesture.
          await listRef.current!.scrollToEnd({ animated: false });
          await vi.waitFor(() => expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(2));
          let completedReviewScroll = false;
          const observeReviewScrollEnd = (event: Event) => {
            if (event.isTrusted && event.target === scroller && tailDistance(scroller) > 400)
              completedReviewScroll = true;
          };
          // Visibility/follow intent and a fixed number of frames do not
          // attest that a native gesture has completed. Observe this exact
          // scroller's genuine completion before capturing its review anchor;
          // this strengthens readiness, not a claim about the old failure's
          // unobserved origin or permission to change production scrolling.
          scroller.addEventListener("scrollend", observeReviewScrollEnd);
          try {
            await reviewWithNativeWheel(scroller);
            await vi.waitFor(() => {
              expect(host.querySelector('[data-real-list-following="false"]')).not.toBeNull();
              expect(tailDistance(scroller)).toBeGreaterThan(400);
              expect(completedReviewScroll).toBe(true);
            });
          } finally {
            scroller.removeEventListener("scrollend", observeReviewScrollEnd);
          }
        }
        let anchor: HTMLElement | undefined;
        await vi.waitFor(() => {
          const viewport = scroller.getBoundingClientRect(),
            state = listRef.current!.getState();
          // Native review pixels can move before the public recycled slice and
          // its ResizeObserver measurements commit. The review append must start
          // from an exact visible, measured logical row, not a transient occupant.
          // Programmatic tail mode retains its existing physical-layout proof:
          // the public end target need not equal the native clamped scroll offset.
          if (!following) {
            expect(state.scroll).toBe(scroller.scrollTop);
            expect(state.start).toBeGreaterThanOrEqual(0);
            expect(state.end).toBeGreaterThanOrEqual(state.start);
            expect(state.end).toBeLessThan(state.data.length);
          }
          anchor = Array.from(
            host.querySelectorAll<HTMLElement>("[data-message-id], [data-visualization-card]"),
          ).find((row) => {
            const bounds = row.getBoundingClientRect();
            if (
              bounds.width <= 0 ||
              bounds.height <= 0 ||
              bounds.top < viewport.top ||
              bounds.bottom > viewport.bottom
            )
              return false;
            if (following) return true;
            for (let index = state.start; index <= state.end; index += 1) {
              const fullRow = state.elementAtIndex(index);
              if (!fullRow?.contains(row)) continue;
              expect(
                row.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId,
              ).toBe(state.data[index].id);
              // The public size measures the whole row container, including
              // parent padding; an inner chart's reserved height is not enough.
              // Pinned LegendList stores Math.round(size), so require that
              // exact measured quantization rather than an arbitrary tolerance.
              const fullRowHeight = fullRow.getBoundingClientRect().height;
              expect(fullRowHeight).toBeGreaterThan(0);
              expect(state.sizeAtIndex(index)).toBe(Math.round(fullRowHeight));
              return true;
            }
            return false;
          });
          expect(anchor).toBeDefined();
        });
        const anchorSelector = anchor!.dataset.messageId
          ? `[data-message-id="${anchor!.dataset.messageId}"]`
          : `[data-visualization-card="${anchor!.dataset.visualizationCard}"]`;
        const previousTop = scroller.scrollTop;
        const previousAnchorTop = anchor!.getBoundingClientRect().top;
        entries = [...entries, compactVisualization(scope, 1_000), messages(scope, 41)[40]!];
        await view.rerender(<TimelineFixture entries={entries} listRef={listRef} scope={scope} />);
        if (following) await expectTail(host, listRef, `${scope}-message-40`, "artifact append");
        else
          await vi.waitFor(() => {
            // Recycled rows may replace their DOM node while keeping the same
            // logical item. Bind review preservation to that exact item and
            // physical pixels, not the obsolete node or estimated scroll sum.
            const currentAnchor = host.querySelector<HTMLElement>(anchorSelector);
            expect(currentAnchor).not.toBeNull();
            expect(
              currentAnchor!.getBoundingClientRect().top,
              JSON.stringify({
                previousTop,
                currentTop: scroller.scrollTop,
                previousAnchorTop,
                currentAnchorTop: currentAnchor!.getBoundingClientRect().top,
              }),
            ).toBeCloseTo(previousAnchorTop, 0);
            expect(host.querySelector('[data-real-list-following="false"]')).not.toBeNull();
            expect(tailDistance(scroller)).toBeGreaterThan(400);
          });
        expect(host.querySelector("iframe")).toBeNull();
        expect(host.textContent).not.toContain("private-json-marker");
        console.info(
          "visualization-real-list-qualification",
          JSON.stringify({
            following,
            compactReferences: 1_000,
            mountedCards,
            reservedHeight,
            observedMs: Number((performance.now() - started).toFixed(2)),
          }),
        );
      } finally {
        await view.unmount();
        host.remove();
      }
    },
  );
  it.each([true, false])(
    "preserves the real scroll position when a proposal arrives with tail following %s",
    async (following) => {
      const scope = following ? "schedule-follow" : "schedule-review";
      const environmentId = EnvironmentId.make("real-list-fixture");
      const threadId = ThreadId.make(scope);
      const instanceId = ProviderInstanceId.make("real-list-schedule-account");
      const context = {
        environmentId,
        threadId,
        provider: null,
        modelSelection: { instanceId, model: "gpt-6-astra" },
        unavailable: false,
      };
      let records: readonly ScheduledFollowupRecord[] = [];
      const list = vi.fn(async () => ({ schedules: records, backendOnline: true }));
      __setEnvironmentApiOverrideForTests(environmentId, {
        scheduledFollowups: { list },
      } as unknown as EnvironmentApi);
      const host = createHost();
      const listRef = createRef<LegendListRef>();
      let initialLoadObserved = false;
      const scrollEvents: {
        reason: string;
        scroll: number | null;
        remainingScrollDistance: number | null;
        autoFollowTail: boolean | null;
      }[] = [];
      const observeScrollDebug: NonNullable<TimelineProps["onDebugScrollEvent"]> = (event) => {
        if (event.source !== "MessagesTimeline" || event.activeThreadId !== threadId) return;
        if (event.reason === "initial-list-load") initialLoadObserved = true;
        scrollEvents.push({
          reason: event.reason,
          scroll: event.metrics?.scroll ?? null,
          remainingScrollDistance: event.metrics?.remainingScrollDistance ?? null,
          autoFollowTail: event.metrics?.autoFollowTail ?? null,
        });
        if (scrollEvents.length > 32) scrollEvents.shift();
      };
      const observeProposalLayout = (
        stage: "before-tail-preparation" | "before-baseline" | "before-final-assertion",
      ) => {
        const observation = readProposalListObservation(host, listRef, initialLoadObserved);
        console.info(
          "proposal-real-list-observation",
          JSON.stringify({
            stage,
            following,
            ...observation,
            scrollEvents: [...scrollEvents],
          }),
        );
        return observation;
      };
      const view = await render(
        <TimelineFixture
          entries={messages(scope)}
          listRef={listRef}
          scope={scope}
          scheduledFollowups={context}
          onDebugScrollEvent={observeScrollDebug}
        />,
        { container: host },
      );
      try {
        await vi.waitFor(() => {
          expect(list).toHaveBeenCalledTimes(1);
          expect(host.querySelector("[data-scheduled-followup-notices]")).toBeNull();
        });
        await expectTail(host, listRef, `${scope}-message-39`);
        // The original physical tail and fixed frames can precede LegendList's
        // public bootstrap completion. A later footer must not be introduced
        // into that initial interval and mistaken for independent review growth.
        await vi.waitFor(() => expect(initialLoadObserved).toBe(true));
        observeProposalLayout("before-tail-preparation");
        const scroller = readScroller(listRef);
        scroller.scrollTop = scroller.scrollHeight;
        await vi.waitFor(() => expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(2));
        if (!following) {
          scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
          scroller.scrollTop -= 500;
          await vi.waitFor(() => {
            expect(host.querySelector('[data-real-list-following="false"]')).not.toBeNull();
            expect(tailDistance(scroller)).toBeGreaterThan(400);
            const observation = readProposalListObservation(host, listRef, initialLoadObserved);
            expect(isProposalReviewBaselineReady(observation), JSON.stringify(observation)).toBe(
              true,
            );
          });
        }
        const baseline = observeProposalLayout("before-baseline");
        const previousTop = scroller.scrollTop;
        const viewportBefore = scroller.getBoundingClientRect();
        const visibleMessage = Array.from(
          host.querySelectorAll<HTMLElement>("[data-message-id]"),
        ).find((row) => {
          const bounds = row.getBoundingClientRect();
          return bounds.top >= viewportBefore.top && bounds.bottom <= viewportBefore.bottom;
        });
        expect(visibleMessage).toBeDefined();
        const visibleMessageId = visibleMessage!.dataset.messageId!;
        const previousMessageTop = visibleMessage!.getBoundingClientRect().top;
        records = [
          {
            id: ScheduledFollowupId.make("11111111-1111-4111-8111-111111111111"),
            threadId,
            revision: 1,
            state: "pending_confirmation",
            name: "Synthetic proposal at the conversation tail",
            prompt: "Check synthetic results only.",
            recurrence: {
              kind: "interval",
              anchorAt: CREATED_AT,
              everyMinutes: 5,
              timeZone: "UTC",
            },
            modelSelection: null,
            notificationPolicy: "changes-and-errors",
            endAt: null,
            maxRuns: null,
            allowAutoFinish: false,
            authorizedInstanceId: instanceId,
            permissionCeiling: "approval-required",
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
            nextRunAt: null,
            runCount: 0,
            lastRun: null,
          },
        ];
        refreshScheduledFollowups(environmentId, threadId);
        await vi.waitFor(() => {
          expect(host.querySelector("[data-scheduled-followup-notices] article")).not.toBeNull();
        });
        // Let actual ResizeObserver/list measurement settle before asserting the
        // anchor: an immediate assertion could pass before the footer was sized.
        for (let frame = 0; frame < 4; frame += 1) {
          await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        }
        observeProposalLayout("before-final-assertion");
        if (following) {
          await vi.waitFor(() => {
            const viewport = scroller.getBoundingClientRect();
            const review = host.querySelector<HTMLButtonElement>(
              'button[aria-label="Review schedule: Synthetic proposal at the conversation tail"]',
            );
            expect(review).not.toBeNull();
            expect(review!.getBoundingClientRect().top).toBeGreaterThanOrEqual(viewport.top);
            expect(review!.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewport.bottom + 2);
            expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(2);
          });
        } else {
          expect(Math.abs(scroller.scrollTop - previousTop)).toBeLessThanOrEqual(2);
          expect(
            Math.abs(
              readMessage(host, visibleMessageId).getBoundingClientRect().top - previousMessageTop,
            ),
          ).toBeLessThanOrEqual(2);
          expect(tailDistance(scroller)).toBeGreaterThan(400);
        }
        expect(list).toHaveBeenCalledTimes(2);
      } finally {
        await view.unmount();
        host.remove();
        __resetEnvironmentApiOverridesForTests();
      }
    },
  );

  it.for(["arrive", "expire"])(
    "keeps the latest replies between tool groups when earlier work rows %s during a refresh",
    async (change, context) => {
      const owner = createScrollControlOwner(context);
      const scope = "work-window";
      const listRef = createRef<LegendListRef>();
      const host = createHost();
      owner.setHost(host);
      host.style.height = "640px";
      const turnId = TurnId.make(scope);
      const work = (id: string, turn = turnId): TimelineEntries[number] => ({
        id,
        kind: "work",
        createdAt: CREATED_AT,
        entry: { id, label: id, tone: "tool", turnId: turn, createdAt: CREATED_AT },
      });
      const reply = (id: string): TimelineEntries[number] => ({
        id,
        kind: "message",
        createdAt: CREATED_AT,
        message: {
          id: MessageId.make(id),
          text: `Update ${id}`,
          role: "assistant",
          createdAt: CREATED_AT,
          turnId,
          streaming: false,
        },
      });

      const earlier = messages(scope, 6);
      const withWork = earlier.flatMap((row, index) =>
        index === earlier.length - 1
          ? [row]
          : [row, work(`old-work-${index}`, TurnId.make(`old-turn-${index}`))],
      );
      const initialHistory = change === "arrive" ? earlier : withWork;
      const nextHistory = change === "arrive" ? withWork : earlier;
      const exchange = () => [
        work("start"),
        reply("one"),
        work("calls"),
        reply("two"),
        work("end"),
      ];
      const useTimeline = create(() => ({ entries: [...initialHistory, ...exchange()] }));
      const refreshed = exchange();
      const snapshot = [...initialHistory, ...refreshed];
      const settled = [
        ...nextHistory,
        ...refreshed.flatMap((row) =>
          row.kind === "work" ? [row, work(`${row.id}-more`)] : [row],
        ),
      ];
      let loaded = false;

      function Refresh() {
        const { entries } = useTimeline();
        // Publish the work window while the list's snapshot updates are still
        // pending. Only the tool groups change again. A stale lookup for
        // either shared reply can stick indefinitely.
        useLayoutEffect(() => {
          if (entries === snapshot) useTimeline.setState({ entries: settled });
        }, [entries]);
        return (
          <TimelineFixture
            scope={scope}
            entries={entries}
            listRef={listRef}
            liveTurn={turnId}
            onDebugScrollEvent={(event) => {
              if (event.reason === "initial-list-load") loaded = true;
            }}
          />
        );
      }

      try {
        await owner.own(() => {
          const rendering = render(<Refresh />, { container: host });
          owner.setRendering(rendering);
          return rendering;
        });
        const scroller = readScroller(listRef);
        const checkExchange = (history: TimelineEntries) => {
          const state = listRef.current!.getState();
          expect(state.data).toHaveLength(history.length + refreshed.length);
          const viewport = scroller.getBoundingClientRect();
          for (const [offset, row] of refreshed.entries()) {
            const index = history.length + offset;
            const cell = state.elementAtIndex(index);
            expect(state.data[index].id).toBe(row.id);
            const rendered = cell?.querySelector("[data-timeline-row-id]");
            expect(rendered?.getAttribute("data-timeline-row-id")).toBe(row.id);
            if (row.kind !== "message") continue;
            const message = readMessage(host, row.message.id);
            expect(cell?.contains(message)).toBe(true);
            expect(message.textContent).toContain(row.message.text);
            // A mounted reply still disappears if the list reserves no space
            // for it between the two adjacent work groups.
            expect(state.sizeAtIndex(index)).toBeGreaterThan(0);
            const bounds = message.getBoundingClientRect();
            expect(bounds.height).toBeGreaterThan(0);
            expect(bounds.top).toBeGreaterThanOrEqual(viewport.top);
            expect(bounds.bottom).toBeLessThanOrEqual(viewport.bottom);
          }
        };
        await owner.waitFor(() => {
          expect(loaded).toBe(true);
          checkExchange(initialHistory);
        });
        owner.assertActive();
        useTimeline.setState({ entries: snapshot });
        await owner.waitFor(() => checkExchange(nextHistory));
      } finally {
        await owner.cleanup();
      }
    },
  );

  it("keeps a steered reply readable between work logs when a pane briefly reports no layout", async (context) => {
    const owner = createScrollControlOwner(context);
    const scope = "steer-layout";
    const listRef = createRef<LegendListRef>();
    const host = createHost();
    owner.setHost(host);
    host.style.width = "480px";
    host.style.height = "820px";
    const turnId = TurnId.make(scope);
    const id = MessageId.make("assistant:call_01234567890123456789012345678901");
    const text =
      "The answer is still here. " + "A longer answer wraps across several lines. ".repeat(10);
    const work = (key: string, label: string, tone: "info" | "tool"): TimelineEntries[number] => ({
      id: key,
      kind: "work",
      createdAt: CREATED_AT,
      entry: { id: key, label, tone, turnId, createdAt: CREATED_AT },
    });
    // The two work groups are distinct because a reply separates them. A
    // text-only assertion passes even if the second group paints over it.
    const history = messages(scope, 2_000);
    const before = [
      ...history,
      work("attempt", "Steer delivery attempted", "info"),
      work("accepted", "Steer accepted", "info"),
    ];
    const reply = (streaming: boolean): TimelineEntries[number] => ({
      id,
      kind: "message",
      createdAt: CREATED_AT,
      message: { id, text, role: "assistant", createdAt: CREATED_AT, turnId, streaming },
    });
    const fixture = (entries: TimelineEntries) => (
      <TimelineFixture scope={scope} entries={entries} listRef={listRef} liveTurn={turnId} />
    );
    try {
      const view = await owner.own(() => {
        const rendering = render(fixture(before), { container: host });
        owner.setRendering(rendering);
        return rendering;
      });
      const scroller = readScroller(listRef);
      await owner.waitFor(() => expect(host.textContent).toContain("Steer accepted"));
      await owner.own(() => view.rerender(fixture([...before.slice(1), reply(true)])));
      await owner.waitFor(() => expect(readMessage(host, id).textContent).toContain(text.trim()));
      await owner.own(() =>
        view.rerender(
          fixture([
            ...before.slice(1),
            reply(false),
            work("next-tool", "Tool updated", "tool"),
            work("command", "Ran command", "tool"),
          ]),
        ),
      );
      await owner.waitFor(() => expect(host.textContent).toContain("Ran command"));
      const state = () => listRef.current!.getState();
      const index = state().data.findIndex((item) => item.id === id);
      const cell = state().elementAtIndex(index) as HTMLElement;
      const body = readMessage(host, id).querySelector<HTMLElement>(
        '[data-chat-copy-region="assistant"]',
      )!;
      expect(cell.contains(body)).toBe(true);

      // Establish a measured, wrapped reply and a native scroll receipt before
      // reflow. Only this cell's deferred read loses its layout. ResizeObserver
      // still provides a real, positive measurement for the new line breaks.
      const bounds = cell.getBoundingClientRect.bind(cell);
      const originalHeight = bounds().height;
      body.style.maxWidth = "300px";
      await owner.waitFor(() => {
        expect(bounds().height).toBeGreaterThan(originalHeight);
        expect(state().sizeAtIndex(index)).toBe(Math.round(bounds().height));
      });
      // A direct scrollTop assignment does not signal review intent. A pending
      // tail alignment can undo it before the list observes the movement.
      // Use the same native gesture as the other review fixtures and require
      // both a physical scroll and the list's receipt before changing layout.
      const previousTop = scroller.scrollTop;
      await owner.own(() =>
        reviewWithNativeWheel(scroller, -120, () => {
          owner.assertActive();
          expect(readScroller(listRef)).toBe(scroller);
        }),
      );
      await owner.waitFor(() => {
        expect(host.querySelector('[data-real-list-following="false"]')).not.toBeNull();
        expect(scroller.scrollTop).toBeLessThan(previousTop);
        expect(state().scroll).toBe(scroller.scrollTop);
      });
      const wrappedHeight = bounds().height;
      let missedLayout = false;
      const measure = vi.spyOn(cell, "getBoundingClientRect").mockImplementation(() => {
        const rect = bounds();
        if (!missedLayout && rect.height < wrappedHeight) {
          missedLayout = true;
          return new DOMRect();
        }
        return rect;
      });
      try {
        body.style.removeProperty("max-width");
        await owner.waitFor(() => {
          expect(missedLayout).toBe(true);
          const list = state();
          const height = Math.round(bounds().height);
          expect(height).toBeGreaterThan(0);
          expect(list.sizeAtIndex(index)).toBe(height);
          expect(list.positionAtIndex(index + 1)).toBeGreaterThanOrEqual(
            list.positionAtIndex(index) + height,
          );
          expect(host.querySelectorAll(`[data-message-id="${id}"]`)).toHaveLength(1);
          expect(readMessage(host, id).textContent).toContain(text.trim());
        });
      } finally {
        measure.mockRestore();
      }
    } finally {
      await owner.cleanup();
    }
  });

  it("opens at the newest message and follows appended rows and row growth", async () => {
    const host = createHost();
    const listRef = createRef<LegendListRef>();
    let entries = messages("follow");
    const view = await render(
      <TimelineFixture entries={entries} listRef={listRef} scope="follow" />,
      { container: host },
    );
    try {
      await expectTail(host, listRef, "follow-message-39");
      // Forty rows exceed both the viewport and the small default buffer: this
      // must be an actual virtualized window, not an eagerly rendered fixture.
      expect(host.querySelector('[data-message-id="follow-message-0"]')).toBeNull();

      // Following is conditional on the physical tail. The initial last-row
      // target can leave its footer below the viewport; explicitly reach that
      // tail before testing the distinct append/measurement-follow contract.
      // Let Cafe's three initial alignment frames finish before this movement.
      for (let frame = 0; frame < 4; frame += 1) {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      }
      const scroller = readScroller(listRef);
      scroller.scrollTop = scroller.scrollHeight;
      await vi.waitFor(() => {
        expect(Math.abs(tailDistance(scroller))).toBeLessThanOrEqual(2);
        expect(listRef.current?.getState().isAtEnd).toBe(true);
      });

      entries = messages("follow", 41);
      await view.rerender(<TimelineFixture entries={entries} listRef={listRef} scope="follow" />);
      await expectTail(host, listRef, "follow-message-40", "append");
      const previousHeight = readMessage(host, "follow-message-40").getBoundingClientRect().height;

      entries = growLastMessage(entries);
      await view.rerender(<TimelineFixture entries={entries} listRef={listRef} scope="follow" />);
      await vi.waitFor(() => {
        expect(
          readMessage(host, "follow-message-40").getBoundingClientRect().height,
        ).toBeGreaterThan(previousHeight + 20);
      });
      await expectTail(host, listRef, "follow-message-40", "row growth");
    } finally {
      await view.unmount();
      host.remove();
    }
  });

  it("reuses the parent ref across keyed thread changes without retaining old rows or scroll targets", async () => {
    const host = createHost();
    const listRef = createRef<LegendListRef>();
    const view = await render(
      <TimelineFixture key="first" entries={messages("first")} listRef={listRef} scope="first" />,
      { container: host },
    );
    try {
      await expectTail(host, listRef, "first-message-39");
      const previousScroller = readScroller(listRef);
      await view.rerender(
        <TimelineFixture
          key="second"
          entries={messages("second", 24)}
          listRef={listRef}
          scope="second"
        />,
      );
      await expectTail(host, listRef, "second-message-23");
      expect(readScroller(listRef)).not.toBe(previousScroller);
      expect(previousScroller.isConnected).toBe(false);
      expect(host.querySelector('[data-message-id^="first-message-"]')).toBeNull();
    } finally {
      await view.unmount();
      host.remove();
    }
  });
});
