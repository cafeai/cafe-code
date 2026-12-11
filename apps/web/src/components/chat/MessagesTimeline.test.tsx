import {
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderTurnConfiguration,
} from "@cafecode/contracts";
import { createRef, type ReactNode, type Ref } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LegendListRef } from "@legendapp/list/react";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";

vi.mock("@legendapp/list/react", async () => {
  const legendListTestId = "legend-list";

  const LegendList = (props: {
    data: Array<{ id: string }>;
    keyExtractor: (item: { id: string }) => string;
    renderItem: (args: { item: { id: string } }) => ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    ref?: Ref<LegendListRef>;
  }) => (
    <div data-testid={legendListTestId}>
      {props.ListHeaderComponent}
      {props.data.map((item) => (
        <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
      ))}
      {props.ListFooterComponent}
    </div>
  );

  return { LegendList };
});

function matchMedia() {
  return {
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

let messagesTimelineModule: typeof import("./MessagesTimeline") | null = null;

function readMessagesTimelineModule(): typeof import("./MessagesTimeline") {
  if (!messagesTimelineModule) {
    throw new Error("MessagesTimeline test module was not loaded.");
  }
  return messagesTimelineModule;
}

// Keep the synthetic host setup after ordinary imports and the list mock, then
// collect the real module before registering its tests. Module evaluation is
// collection work, not a timed feature-action hook; the individual action
// budgets below remain unchanged.
{
  const classList = {
    add: () => {},
    remove: () => {},
    toggle: () => {},
    contains: () => false,
  };

  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  });
  vi.stubGlobal("window", {
    matchMedia,
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
    desktopBridge: undefined,
  });
  vi.stubGlobal("document", {
    documentElement: {
      classList,
      offsetHeight: 0,
    },
  });

  messagesTimelineModule = await import("./MessagesTimeline");
}

const ACTIVE_THREAD_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const MESSAGE_CREATED_AT = "2026-03-17T19:12:28.000Z";
const DYNAMIC_IMPORT_TEST_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 10_000;

function buildProps() {
  return {
    isWorking: false,
    activeTurnInProgress: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    listRef: createRef<LegendListRef | null>(),
    completionDividerAfterEntryId: null,
    completionSummary: null,
    revertTurnCountByUserMessageId: new Map(),
    onRevertUserMessage: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
    activeProvider: ProviderDriverKind.make("codex"),
    markdownCwd: undefined,
    timestampFormat: "locale" as const,
    workspaceRoot: undefined,
    stickToEndRevision: 0,
    autoFollowTail: true,
    onIsAtEndChange: () => {},
    onUserScrollIntent: () => {},
  };
}

function buildLongUserMessageText(tail = "deep hidden detail only after expand") {
  return Array.from({ length: 9 }, (_, index) =>
    index === 8 ? tail : `Line ${index + 1}: ${"verbose prompt content ".repeat(8).trim()}`,
  ).join("\n");
}

function buildUserTimelineEntry(text: string) {
  return {
    id: "entry-1",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: MessageId.make("message-1"),
      role: "user" as const,
      text,
      createdAt: MESSAGE_CREATED_AT,
      streaming: false,
    },
  };
}

function buildAssistantTimelineEntry(text: string, options?: { streaming?: boolean }) {
  return {
    id: "assistant-entry-1",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: MessageId.make("assistant-message-1"),
      role: "assistant" as const,
      text,
      createdAt: MESSAGE_CREATED_AT,
      completedAt: options?.streaming ? undefined : "2026-03-17T19:13:16.000Z",
      streaming: options?.streaming ?? false,
      turnId: "turn-1" as never,
    },
  };
}

describe("MessagesTimeline file open helpers", () => {
  it("keeps secret values out of static history rendering and performs no private read", () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const reference = "[CAFE_SECRET_0123456789abcdef0123456789abcdef]";
    const reveal = vi.fn(async () => ({ value: "synthetic-static-secret" }));
    const list = vi.fn(async () => ({ secrets: [] }));
    __setEnvironmentApiOverrideForTests(ACTIVE_THREAD_ENVIRONMENT_ID, {
      threadSecrets: { reveal, list },
    } as never);
    try {
      const html = renderToStaticMarkup(
        <MessagesTimeline
          {...buildProps()}
          activeThreadId={ThreadId.make("static-secret-history")}
          timelineEntries={[buildUserTimelineEntry(reference)]}
        />,
      );
      expect(html).toContain(reference);
      expect(html).not.toContain("synthetic-static-secret");
      expect(list).not.toHaveBeenCalled();
      expect(reveal).not.toHaveBeenCalled();
    } finally {
      __resetEnvironmentApiOverridesForTests();
    }
  });

  it("renders frozen accepted-turn settings inline rather than in a truncated tooltip", () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const turnConfiguration: ProviderTurnConfiguration = {
      version: 1,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex_personal"),
      providerDisplayName: "Original account <label>",
      model: "gpt-6.1-sol",
      modelDisplayName: "GPT-6.1 Sol",
      effort: "ultra",
      fastMode: true,
      runtimeMode: "full-access",
      interactionMode: "default",
      settingsSource: "submitted",
    };
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "accepted-settings",
            kind: "work",
            createdAt: MESSAGE_CREATED_AT,
            entry: {
              id: "accepted-settings",
              createdAt: MESSAGE_CREATED_AT,
              label: "Turn started",
              tone: "info",
              turnConfiguration,
            },
          },
        ]}
      />,
    );
    expect(markup).toContain('data-turn-configuration-row="true"');
    expect(markup).toContain('data-turn-configuration-settings="true"');
    // One escaped line: model, effort, Fast, exact account label and modes.
    expect(markup).toContain(
      "GPT-6.1 Sol · Ultra · Fast on · Original account &lt;label&gt; · Full access",
    );
    expect(markup).not.toContain("codex_personal");
    expect(markup).not.toContain("Original account <label>");
  });

  it(
    "uses only a small layout-jitter tolerance when resolving the timeline tail",
    async () => {
      const { isTimelineScrolledToEnd } = await import("./MessagesTimeline.helpers");

      expect(isTimelineScrolledToEnd({ isAtEnd: true })).toBe(true);
      expect(
        isTimelineScrolledToEnd({
          isAtEnd: false,
          contentLength: 2_000,
          scroll: 1_494,
          scrollLength: 500,
        }),
      ).toBe(true);
      expect(
        isTimelineScrolledToEnd({
          isAtEnd: false,
          contentLength: 2_000,
          scroll: 1_490,
          scrollLength: 500,
        }),
      ).toBe(false);
      expect(isTimelineScrolledToEnd({ isAtEnd: false })).toBe(false);
    },
    DYNAMIC_IMPORT_TEST_TIMEOUT_MS,
  );

  it(
    "detects when the current message is offscreen below without popping up on tall active reads",
    async () => {
      const { findCurrentTimelineMessageIndex, isTimelineCurrentMessageOffscreenBelow } =
        await import("./MessagesTimeline.helpers");

      const trailingWorkingRows = [
        { kind: "message", id: "m1" },
        { kind: "message", id: "m2" },
        { kind: "completion-divider", id: "divider" },
        { kind: "working", id: "working-indicator-row" },
      ] as const;

      expect(findCurrentTimelineMessageIndex([])).toBe(-1);
      expect(findCurrentTimelineMessageIndex(trailingWorkingRows)).toBe(1);
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "message", id: "m1" },
          { kind: "proposed-plan", id: "plan-1" },
          { kind: "working", id: "working-indicator-row" },
        ]),
      ).toBe(1);
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "work", id: "w1" },
          { kind: "working", id: "working-indicator-row" },
        ]),
      ).toBe(0);

      const tallCurrentData = [
        { kind: "message", id: "older" },
        { kind: "message", id: "current" },
      ];
      // Reading the top of a tall latest message (> 1 page above the bottom): still onscreen.
      expect(
        isTimelineCurrentMessageOffscreenBelow({
          isAtEnd: false,
          data: tallCurrentData,
          contentLength: 3_000,
          scroll: 400,
          scrollLength: 500,
          positionAtIndex: (index) => (index === 1 ? 100 : 0),
        }),
      ).toBe(false);

      // Scrolled above the current message (ignoring trailing completion/working rows): offscreen below.
      expect(
        isTimelineCurrentMessageOffscreenBelow(
          {
            isAtEnd: false,
            data: trailingWorkingRows,
            contentLength: 2_400,
            scroll: 100,
            scrollLength: 500,
            positionAtIndex: (index) => (index === 1 ? 1_200 : 0),
          },
          { headerOffset: 16 },
        ),
      ).toBe(true);

      // Header offset can keep the target below viewportBottom when position sits right at the edge.
      expect(
        isTimelineCurrentMessageOffscreenBelow(
          {
            isAtEnd: false,
            data: tallCurrentData,
            contentLength: 2_000,
            scroll: 100,
            scrollLength: 500,
            positionAtIndex: () => 590,
          },
          { headerOffset: 16 },
        ),
      ).toBe(true);

      // Physical/logical end stays false.
      expect(
        isTimelineCurrentMessageOffscreenBelow({
          isAtEnd: true,
          data: tallCurrentData,
          contentLength: 2_000,
          scroll: 1_500,
          scrollLength: 500,
          positionAtIndex: () => 1_900,
        }),
      ).toBe(false);

      // Fallback when unmeasured index falls beyond LegendList's end window.
      expect(
        isTimelineCurrentMessageOffscreenBelow({
          isAtEnd: false,
          data: tallCurrentData,
          contentLength: 5_000,
          scroll: 100,
          scrollLength: 500,
          end: 0,
          positionAtIndex: () => undefined as unknown as number,
        }),
      ).toBe(true);

      // DOM fast path measures scroller bottom against connected target element top.
      const scroller = {
        getBoundingClientRect: () => ({ top: 0, bottom: 500, height: 500 }) as DOMRect,
      };
      const mountedOnscreen = {
        isConnected: true,
        style: { top: "450px" },
        getBoundingClientRect: () => ({ top: 450, width: 300, height: 800 }) as DOMRect,
      } as unknown as HTMLElement;
      const mountedOffscreen = {
        isConnected: true,
        style: { top: "510px" },
        getBoundingClientRect: () => ({ top: 510, width: 300, height: 120 }) as DOMRect,
      } as unknown as HTMLElement;
      const parkedContainer = {
        isConnected: true,
        style: { top: "-10000000px" },
        getBoundingClientRect: () => ({ top: -10_000_000, width: 300, height: 120 }) as DOMRect,
      } as unknown as HTMLElement;

      expect(
        isTimelineCurrentMessageOffscreenBelow(
          {
            isAtEnd: false,
            data: tallCurrentData,
            contentLength: 3_000,
            scroll: 200,
            scrollLength: 500,
            elementAtIndex: () => mountedOnscreen,
            positionAtIndex: () => 1_200,
          },
          { scroller },
        ),
      ).toBe(false);
      expect(
        isTimelineCurrentMessageOffscreenBelow(
          {
            isAtEnd: false,
            data: tallCurrentData,
            contentLength: 3_000,
            scroll: 100,
            scrollLength: 500,
            elementAtIndex: () => mountedOffscreen,
            positionAtIndex: () => 100,
          },
          { scroller },
        ),
      ).toBe(true);
      // LegendList POSITION_OUT_OF_VIEW (-1e7) container must fall back to virtualized state.
      expect(
        isTimelineCurrentMessageOffscreenBelow(
          {
            isAtEnd: false,
            data: tallCurrentData,
            contentLength: 5_000,
            scroll: 100,
            scrollLength: 500,
            end: 0,
            elementAtIndex: () => parkedContainer,
            positionAtIndex: () => 1_200,
          },
          { scroller },
        ),
      ).toBe(true);

      expect(isTimelineCurrentMessageOffscreenBelow({})).toBe(false);
    },
    DYNAMIC_IMPORT_TEST_TIMEOUT_MS,
  );

  it(
    "anchors multi-row turns on their first generated row, ignores stale recycled containers, and reads header offset",
    async () => {
      const { findCurrentTimelineMessageIndex, isTimelineCurrentMessageOffscreenBelow } =
        await import("./MessagesTimeline.helpers");

      const multiRowStreamingTurn = [
        { kind: "message", id: "u1", message: { role: "user", turnId: null } },
        {
          kind: "message",
          id: "a1",
          message: { role: "assistant", turnId: "t1", streaming: false, text: "Step 1" },
        },
        { kind: "work", id: "w1", groupedEntries: [{ turnId: "t1" }] },
        {
          kind: "message",
          id: "a2",
          message: { role: "assistant", turnId: "t1", streaming: true, text: "Step 2" },
        },
        { kind: "working", id: "working-indicator-row" },
      ] as const;

      // Multi-row active turn anchors at a1 (index 1), not trailing fragment a2 (index 3).
      expect(findCurrentTimelineMessageIndex(multiRowStreamingTurn)).toBe(1);
      // Reading a1/w1 while a2 is offscreen below stays false.
      expect(
        isTimelineCurrentMessageOffscreenBelow({
          isAtEnd: false,
          data: multiRowStreamingTurn,
          contentLength: 3_000,
          scroll: 500,
          scrollLength: 500,
          positionAtIndex: (index) => [0, 300, 900, 1_400, 2_000][index]!,
        }),
      ).toBe(false);
      // Scrolling above a1 flips to true.
      expect(
        isTimelineCurrentMessageOffscreenBelow({
          isAtEnd: false,
          data: multiRowStreamingTurn,
          contentLength: 3_000,
          scroll: 50,
          scrollLength: 250,
          positionAtIndex: (index) => [0, 300, 900, 1_400, 2_000][index]!,
        }),
      ).toBe(true);

      // Empty trailing streaming message still anchors at the start of the same turn.
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "message", id: "u1", message: { role: "user", turnId: null } },
          {
            kind: "message",
            id: "a1",
            message: { role: "assistant", turnId: "t1", streaming: false, text: "Commentary" },
          },
          { kind: "work", id: "w1", groupedEntries: [{ turnId: "t1" }] },
          {
            kind: "message",
            id: "a2",
            message: { role: "assistant", turnId: "t1", streaming: true, text: "" },
          },
          { kind: "working", id: "working-indicator-row" },
        ]),
      ).toBe(1);

      // Turns starting with work / provider-summary / visualization / proposed-plan / historical-work
      // anchor on their first generated row rather than jumping back to the user row.
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "message", id: "u1", message: { role: "user", turnId: null } },
          { kind: "provider-summary", id: "sum1", turnId: "t2" },
          { kind: "work", id: "w2", groupedEntries: [{ turnId: "t2" }] },
          { kind: "visualization", id: "viz1", visualization: { turnId: "t2" } },
          { kind: "proposed-plan", id: "plan2", proposedPlan: { turnId: "t2" } },
        ]),
      ).toBe(1);
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "message", id: "u1", message: { role: "user", turnId: null } },
          { kind: "historical-work", id: "hw1", turnId: "t2" },
          { kind: "message", id: "a2", message: { role: "assistant", turnId: "t2" } },
        ]),
      ).toBe(1);

      // Two assistant turns without an intervening user message stop at the boundary.
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "message", id: "u1", message: { role: "user", turnId: null } },
          { kind: "message", id: "a1", message: { role: "assistant", turnId: "t1" } },
          { kind: "work", id: "w1", groupedEntries: [{ turnId: "t1" }] },
          { kind: "message", id: "a2", message: { role: "assistant", turnId: "t2" } },
          { kind: "work", id: "w2", groupedEntries: [{ turnId: "t2" }] },
        ]),
      ).toBe(3);

      // Metadata notices neither split a turn nor become the anchor when no assistant rows exist.
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "message", id: "u1", message: { role: "user", turnId: null } },
          { kind: "message", id: "a1", message: { role: "assistant", turnId: "t1" } },
          { kind: "question-resolution", id: "qr1", turnId: "t1" },
          { kind: "subagent-limit-warning", id: "slw1", turnId: "t1" },
          { kind: "message", id: "a2", message: { role: "assistant", turnId: "t1" } },
        ]),
      ).toBe(1);
      expect(
        findCurrentTimelineMessageIndex([
          { kind: "message", id: "u1", message: { role: "user", turnId: null } },
          { kind: "subagent-limit-warning", id: "slw1", turnId: "t1" },
          { kind: "working", id: "working-indicator-row" },
        ]),
      ).toBe(0);

      // Recycled container with mismatched row id or data-index is ignored in favor of positionAtIndex.
      const headerNode = {
        getBoundingClientRect: () => ({ height: 16 }) as DOMRect,
      } as HTMLElement;
      const scrollerWithHeader = {
        getBoundingClientRect: () => ({ top: 0, bottom: 500, height: 500 }) as DOMRect,
        querySelector: ((selector: string) =>
          selector === '[data-timeline-list-header="true"]'
            ? headerNode
            : null) as HTMLElement["querySelector"],
      };
      const staleRowIdContainer = {
        isConnected: true,
        style: { top: "600px" },
        getAttribute: (name: string) => (name === "data-index" ? "1" : null),
        querySelector: () =>
          ({ dataset: { timelineRowId: "stale-other-row" } }) as unknown as HTMLElement,
        getBoundingClientRect: () => ({ top: 600, width: 300, height: 100 }) as DOMRect,
      } as unknown as HTMLElement;
      const staleIndexContainer = {
        isConnected: true,
        style: { top: "100px" },
        getAttribute: (name: string) => (name === "data-index" ? "99" : null),
        querySelector: () => ({ dataset: { timelineRowId: "a1" } }) as unknown as HTMLElement,
        getBoundingClientRect: () => ({ top: 100, width: 300, height: 100 }) as DOMRect,
      } as unknown as HTMLElement;

      expect(
        isTimelineCurrentMessageOffscreenBelow(
          {
            isAtEnd: false,
            data: multiRowStreamingTurn,
            contentLength: 3_000,
            scroll: 200,
            scrollLength: 500,
            elementAtIndex: () => staleRowIdContainer,
            positionAtIndex: (index) => [0, 300, 900, 1_400, 2_000][index]!,
          },
          { scroller: scrollerWithHeader },
        ),
      ).toBe(false);
      expect(
        isTimelineCurrentMessageOffscreenBelow(
          {
            isAtEnd: false,
            data: multiRowStreamingTurn,
            contentLength: 3_000,
            scroll: 100,
            scrollLength: 500,
            elementAtIndex: () => staleIndexContainer,
            positionAtIndex: (index) => [0, 590, 900, 1_400, 2_000][index]!,
          },
          { scroller: scrollerWithHeader },
        ),
      ).toBe(true);
    },
    DYNAMIC_IMPORT_TEST_TIMEOUT_MS,
  );

  it(
    "requires finite physical bottom geometry rather than optimistic list state",
    async () => {
      const { isTimelinePhysicallyAtEnd } = await import("./MessagesTimeline.helpers");
      const measured = { scrollHeight: 2_000, clientHeight: 500, scrollTop: 1_500 };
      expect(isTimelinePhysicallyAtEnd(measured)).toBe(true);
      expect(isTimelinePhysicallyAtEnd({ ...measured, scrollTop: 1_492 })).toBe(true);
      expect(isTimelinePhysicallyAtEnd({ ...measured, scrollTop: 1_491 })).toBe(false);
      expect(isTimelinePhysicallyAtEnd({ ...measured, scrollTop: 1_509 })).toBe(false);
      expect(isTimelinePhysicallyAtEnd({ ...measured, scrollTop: -1 })).toBe(false);
      expect(isTimelinePhysicallyAtEnd({ ...measured, scrollHeight: 0 })).toBe(false);
      expect(isTimelinePhysicallyAtEnd({ ...measured, clientHeight: 0 })).toBe(false);
      for (const field of ["scrollHeight", "clientHeight", "scrollTop"] as const) {
        for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
          expect(isTimelinePhysicallyAtEnd({ ...measured, [field]: value })).toBe(false);
        }
      }
      // Shrinking real content below a positive viewport genuinely reaches bottom.
      expect(
        isTimelinePhysicallyAtEnd({ scrollHeight: 100, clientHeight: 500, scrollTop: 0 }),
      ).toBe(true);
      // A virtualizer flag cannot override the actual pixels while submit is pending.
      expect(
        isTimelinePhysicallyAtEnd({
          ...measured,
          scrollTop: 300,
          isAtEnd: true,
        } as typeof measured),
      ).toBe(false);
    },
    DYNAMIC_IMPORT_TEST_TIMEOUT_MS,
  );

  it("preserves an upward review gesture while stale at-bottom reports settle", async () => {
    const { shouldPreserveTimelineScrollReviewIntent } = await import("./MessagesTimeline.helpers");

    expect(
      shouldPreserveTimelineScrollReviewIntent({
        lastKnownAtEnd: true,
        userScrollIntentSinceReset: true,
        userScrollIntentSettleUntilMs: 1_250,
        nowMs: 1_100,
      }),
    ).toBe(true);
    expect(
      shouldPreserveTimelineScrollReviewIntent({
        lastKnownAtEnd: true,
        userScrollIntentSinceReset: true,
        userScrollIntentSettleUntilMs: 1_250,
        nowMs: 1_251,
      }),
    ).toBe(false);
  });

  it("uses the configured editor only when that editor is available", async () => {
    const { resolveFileOpenEditor } = await import("./MessagesTimeline.helpers");

    expect(resolveFileOpenEditor("system-default", ["vscode"])).toBeNull();
    expect(resolveFileOpenEditor("vscode", ["vscode", "antigravity"])).toBe("vscode");
    expect(resolveFileOpenEditor("vscode", ["antigravity"])).toBeNull();
  });

  it("extracts openable command path tokens inside the workspace", async () => {
    const { extractOpenablePathTokens } = await import("./MessagesTimeline.helpers");

    expect(
      extractOpenablePathTokens(
        "sed -n '1,40p' /Users/mike/work/app/src/main.ts ../secret.txt README.md",
        "/Users/mike/work/app",
      ),
    ).toEqual(["/Users/mike/work/app/src/main.ts"]);
  });
});

describe("MessagesTimeline", () => {
  it("renders collapse controls for long user messages", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry(buildLongUserMessageText())]}
      />,
    );

    expect(markup).toContain("Show full message");
    expect(markup).toContain('data-user-message-collapsed="true"');
    expect(markup).toContain('data-user-message-fade="true"');
    expect(markup).toContain('data-user-message-footer="true"');
  });

  it("does not render collapse controls for short user messages", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry("Short prompt.")]}
      />,
    );

    expect(markup).not.toContain("Show full message");
    expect(markup).toContain('data-user-message-collapsible="false"');
  });

  it("keeps the copy button for collapsed long user messages", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry(buildLongUserMessageText())]}
      />,
    );

    expect(markup).toContain('aria-label="Copy message"');
    expect(markup).toContain('data-user-message-collapsed="true"');
    expect(markup).toContain('data-user-message-footer="true"');
  });

  it("renders the copy button for completed assistant output", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildAssistantTimelineEntry("Assistant token output.")]}
      />,
    );

    expect(markup).toContain('aria-label="Copy message"');
    expect(markup).toContain("Assistant token output.");
  });

  it("keeps the assistant copy button while output is still streaming", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        activeTurnInProgress
        activeTurnId={"turn-1" as never}
        timelineEntries={[
          buildAssistantTimelineEntry("Partial assistant output.", { streaming: true }),
        ]}
      />,
    );

    expect(markup).toContain('aria-label="Copy message"');
    expect(markup).toContain("Partial assistant output.");
  });

  it("renders context compaction entries in the normal work log", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Context compacted",
              tone: "info",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Context compacted");
    expect(markup).toContain("Work log");
  });

  it("renders structured subagent identity, objective, live progress, status, and timing", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-17T19:13:33.000Z"));

    try {
      const markup = renderToStaticMarkup(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[
            {
              id: "subagent-start",
              kind: "work",
              createdAt: "2026-03-17T19:12:28.000Z",
              entry: {
                id: "subagent-start",
                createdAt: "2026-03-17T19:12:28.000Z",
                label: "Locate footer label",
                detail: "Find where the footer status label is assembled",
                tone: "thinking",
                itemType: "collab_agent_tool_call",
                subagent: {
                  id: "provider-child-locate-footer",
                  label: "Locate footer label",
                  objective: "Find where the footer status label is assembled",
                  description: "Refining trigger label filtering",
                  status: "active",
                  startedAt: "2026-03-17T19:12:28.000Z",
                },
              },
            },
          ]}
        />,
      );

      expect(markup).toContain('data-subagent-turn-group="true"');
      expect(markup).not.toContain('data-work-log="true"');
      expect(markup).toContain('data-subagent-work-row="true"');
      expect(markup).toContain('data-subagent-description="true"');
      expect(markup).toContain('<button type="button"');
      expect(markup).toContain(
        'aria-label="Locate footer label, Working. Refining trigger label filtering. Open details"',
      );
      expect(markup).toContain("Locate footer label");
      // The provider's latest description stays visible as one line of real
      // row text. The differing original objective moves to the row's
      // focusable tooltip (and the detail screen), never a title attribute.
      expect(markup).toMatch(
        /data-subagent-description="true"[^>]*>Refining trigger label filtering<\/p>/,
      );
      expect(markup).not.toContain(">Find where the footer status label is assembled</p>");
      expect(markup).not.toContain('title="Find where the footer status label is assembled"');
      expect(markup).not.toContain('title="Refining trigger label filtering"');
      expect(markup).toContain("Working");
      expect(markup).toContain("1m 5s");
      expect(markup).toContain("<svg");
      expect(markup).toContain("data-palette=");
      expect(markup).not.toContain('data-work-log-scroll="true"');
      expect(markup).toContain("sm:size-8");
      expect(markup).not.toContain("Subagent task");
      expect(markup).not.toContain("provider-child-locate-footer");
    } finally {
      now.mockRestore();
    }
  });

  it("renders a terminal subagent status with its frozen duration", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "subagent-completed",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "subagent-completed",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Audit chat pipeline",
              detail: "Trace Codex child events",
              tone: "info",
              itemType: "collab_agent_tool_call",
              subagent: {
                id: "provider-child-audit-chat",
                label: "Audit chat pipeline",
                objective: "Trace Codex child events",
                description: "Mapped the ingestion boundary",
                status: "completed",
                startedAt: "2026-03-17T19:12:28.000Z",
                completedAt: "2026-03-17T19:13:33.000Z",
              },
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('<button type="button"');
    expect(markup).toContain(
      'aria-label="Audit chat pipeline, Done. Mapped the ingestion boundary. Open details"',
    );
    expect(markup).toContain("Mapped the ingestion boundary");
    expect(markup).toContain("Done");
    expect(markup).toContain("1m 5s");
  });

  it("uses terminal state copy when a completed subagent has no durable description", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "subagent-completed-without-description",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "subagent-completed-without-description",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Source factory",
              detail: "Completed",
              tone: "info",
              itemType: "collab_agent_tool_call",
              subagent: {
                id: "provider-child-source-factory",
                label: "Source factory",
                status: "completed",
                startedAt: "2026-03-17T19:12:28.000Z",
                completedAt: "2026-03-17T19:12:28.000Z",
              },
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('aria-label="Source factory, Done. Done. Open details"');
    expect(markup).toContain('data-subagent-description="true">Done</p>');
    expect(markup).not.toContain("Working");
  });

  it("formats changed file paths from the workspace root", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Updated files",
              tone: "tool",
              detail: "Applied patch",
              changedFiles: ["C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts"],
            },
          },
        ]}
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup).toContain("t3code/apps/web/src/session-logic.ts");
    expect(markup).not.toContain("C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts");
    expect(markup).toContain('data-work-log-path-pill="changed-file"');
  });

  it("keeps paths named in runtime warning details openable without duplicate chips", async () => {
    const { MessagesTimeline } = readMessagesTimelineModule();
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "runtime-warning",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Runtime warning",
              tone: "info",
              detail: "Reconnecting... cafe-code/2/5",
            },
          },
        ]}
        workspaceRoot="/Users/mike/selia"
      />,
    );

    expect(markup).toContain("Runtime warning");
    // The path already appears in the detail text, so it is not repeated as a
    // chip; a single revealed control keeps the open/copy action.
    expect(markup).not.toContain('data-work-log-path-pill="command-token"');
    expect(markup).toContain('data-work-log-open-path="true"');
    expect(markup).toContain('aria-label="Copy selia/cafe-code/2/5"');
  });

  it("does not add native title tooltips to tool-call summary text", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-command",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-command",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Ran command",
              tone: "tool",
              command: "yarn lint",
            },
          },
          {
            id: "entry-summary",
            kind: "work",
            createdAt: "2026-03-17T19:12:29.000Z",
            entry: {
              id: "work-summary",
              createdAt: "2026-03-17T19:12:29.000Z",
              label: "Read file",
              tone: "tool",
              detail: "apps/web/src/components/chat/MessagesTimeline.tsx",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Ran command");
    expect(markup).toContain("Read file");
    expect(markup).not.toContain('title="Ran command');
    expect(markup).not.toContain('title="Read file');
  });

  it("does not expose truncated JSON fragments as openable path tokens", async () => {
    const { extractOpenablePathTokens } = await import("./MessagesTimeline.helpers");

    expect(
      extractOpenablePathTokens(
        'Write: {"file_path":"/Users/mike/selia/selia/.selene/adrs/0110-deferred-coverage…',
        "/Users/mike/selia",
      ),
    ).toEqual([]);
    expect(
      extractOpenablePathTokens(
        "git add /Users/mike/selia/.../0110-deferred-coverage.md",
        "/Users/mike/selia",
      ),
    ).toEqual([]);
    expect(
      extractOpenablePathTokens(
        "git add /Users/mike/selia/selia/.selene/adrs/0110-deferred-coverage.md",
        "/Users/mike/selia",
      ),
    ).toEqual(["/Users/mike/selia/selia/.selene/adrs/0110-deferred-coverage.md"]);
  });
});
