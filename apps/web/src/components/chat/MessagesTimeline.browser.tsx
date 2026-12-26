import "../../index.css";

import {
  EnvironmentId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type EnvironmentApi,
  type LocalApi,
  type OrchestrationThreadActivity,
} from "@cafecode/contracts";
import { createRef } from "react";
import type { LegendListRef } from "@legendapp/list/react";
import { page, userEvent } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { __resetLocalApiForTests } from "../../localApi";
import { notifyCafeSecretsChanged } from "../../cafeSecrets/changes";

const scrollToEndSpy = vi.fn();
const scrollToIndexSpy = vi.fn();
const getStateSpy = vi.fn<
  () => {
    isAtEnd: boolean;
    contentLength?: number;
    scroll?: number;
    scrollLength?: number;
  }
>(() => ({ isAtEnd: true }));
const legendListPropsSpy = vi.fn();
const imageTransport = vi.hoisted(() => ({
  override: undefined as typeof import("../../attachments/fileAttachments").fileRequest | undefined,
}));
vi.mock("../../attachments/fileAttachments", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../attachments/fileAttachments")>();
  return {
    ...original,
    fileRequest: (...args: Parameters<typeof original.fileRequest>) =>
      (imageTransport.override ?? original.fileRequest)(...args),
  };
});

// This suite qualifies the timeline's mount and scroll boundary. The real
// schedule API/editor and real virtualizer each have separate browser coverage.
vi.mock("./ScheduledFollowupConversation", () => ({
  ScheduledFollowupConversation: ({ context }: { context: { threadId: string } }) => (
    <section aria-label="Synthetic inline schedules">Schedules for {context.threadId}</section>
  ),
}));

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");

  function LegendList(props: {
    data: Array<{ id: string }>;
    keyExtractor: (item: { id: string }) => string;
    renderItem: (args: { item: { id: string } }) => React.ReactNode;
    ListHeaderComponent?: React.ReactNode;
    ListFooterComponent?: React.ReactNode;
    onWheel?: React.WheelEventHandler<HTMLDivElement>;
    onTouchStart?: React.TouchEventHandler<HTMLDivElement>;
    onTouchMove?: React.TouchEventHandler<HTMLDivElement>;
    onTouchEnd?: React.TouchEventHandler<HTMLDivElement>;
    onTouchCancel?: React.TouchEventHandler<HTMLDivElement>;
    onPointerDown?: React.PointerEventHandler<HTMLDivElement>;
    onPointerUp?: React.PointerEventHandler<HTMLDivElement>;
    onPointerCancel?: React.PointerEventHandler<HTMLDivElement>;
    onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
    onScroll?: React.UIEventHandler<HTMLDivElement>;
    onItemSizeChanged?: (info: {
      size: number;
      previous: number;
      index: number;
      itemKey: string;
      itemData: { id: string };
    }) => void;
    maintainScrollAtEnd?: boolean;
    maintainScrollAtEndThreshold?: number;
    maintainVisibleContentPosition?: unknown;
    ref?: React.Ref<LegendListRef>;
  }) {
    legendListPropsSpy(props);
    React.useImperativeHandle(
      props.ref,
      () =>
        ({
          scrollToEnd: scrollToEndSpy,
          scrollToIndex: scrollToIndexSpy,
          getState: getStateSpy,
        }) as unknown as LegendListRef,
    );

    return (
      <div
        data-testid="legend-list"
        onKeyDown={props.onKeyDown}
        onPointerCancel={props.onPointerCancel}
        onPointerDown={props.onPointerDown}
        onPointerUp={props.onPointerUp}
        onScroll={props.onScroll}
        onTouchCancel={props.onTouchCancel}
        onTouchEnd={props.onTouchEnd}
        onTouchMove={props.onTouchMove}
        onTouchStart={props.onTouchStart}
        onWheel={props.onWheel}
      >
        {props.ListHeaderComponent}
        {props.data.map((item) => (
          <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
        ))}
        {props.ListFooterComponent}
      </div>
    );
  }

  return { LegendList };
});

import { MessagesTimeline } from "./MessagesTimeline";
import { SubagentDetailView, type SubagentDetailSelection } from "./SubagentDetailView";
import { deriveTimelineEntries, deriveWorkLogEntries } from "../../session-logic";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import { createChatViewFixtureRetirement } from "../chatViewFixtureRetirement.test.fixture";

const publicSummaryFixtureRetirement = createChatViewFixtureRetirement();
beforeEach(() => publicSummaryFixtureRetirement.assertIdle());
afterEach(async () => {
  // These journeys are top-level tests, outside the nested timeline reset
  // hook. Join their exact owner before a successor can reset shared mocks.
  await publicSummaryFixtureRetirement.retire();
});

function createPublicSummaryFixture(
  context: TestContext,
  afterUnmount?: () => void | Promise<void>,
) {
  const pending = new Set<Promise<unknown>>();
  const releases = new Set<() => void>();
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  let retired = false;
  let completion: Promise<void> | undefined;
  const assertActive = () => {
    if (retired || context.signal.aborted) throw new Error("Public summary fixture has retired.");
  };
  const own = async <T,>(operation: () => PromiseLike<T>): Promise<T> => {
    assertActive();
    const original = Promise.resolve(operation());
    pending.add(original);
    try {
      const result = await original;
      assertActive();
      return result;
    } finally {
      pending.delete(original);
    }
  };
  const cleanup = (): Promise<void> => {
    retired = true;
    for (const release of releases) release();
    context.signal.removeEventListener("abort", onAbort);
    return (completion ??= Promise.resolve().then(async () => {
      // Retain late render results and native targets until the exact admitted
      // operations settle. Retirement is never a successful input receipt.
      while (pending.size) await Promise.allSettled([...pending]);
      await mounted?.unmount();
      mounted = undefined;
      await afterUnmount?.();
    }));
  };
  const onAbort = () => {
    // Shared afterEach/onTestFinished still join and report this same promise.
    void cleanup().catch(() => undefined);
  };
  publicSummaryFixtureRetirement.admit(cleanup);
  context.onTestFinished(cleanup);
  context.signal.addEventListener("abort", onAbort, { once: true });
  if (context.signal.aborted) onAbort();
  return {
    assertActive,
    own,
    releaseOnRetirement(release: () => void) {
      releases.add(release);
    },
    async render(...args: Parameters<typeof render>) {
      return own(async () => {
        mounted = await render(...args);
        return mounted;
      });
    },
    async run(body: () => Promise<void>) {
      let failed = false;
      try {
        assertActive();
        await body();
      } catch (failure) {
        failed = true;
        throw failure;
      } finally {
        try {
          await cleanup();
        } catch (failure) {
          // Keep an original assertion/input failure opaque. The registered
          // public/shared completion separately reports any cleanup failure.
          if (!failed) throw failure;
        }
      }
    },
  };
}

const MESSAGE_CREATED_AT = "2026-04-13T12:00:00.000Z";

it("renders and copies Computer Use outcomes without exposing live prefixes or interpreting the title", async (context) => {
  const fixture = createPublicSummaryFixture(context, () => {
    writeText.mockRestore();
  });
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const props = buildProps();
  const title = "Stopped opening VTube Studio";
  const marker = `::browser-complete{title="${title}"}`;
  const timeline = (text: string, streaming: boolean, provider = "codex") => (
    <MessagesTimeline
      {...props}
      activeProvider={ProviderDriverKind.make(provider)}
      timelineEntries={[
        buildUserTimelineEntry(marker),
        buildAssistantTimelineEntry({ text, streaming }),
      ]}
    />
  );
  await fixture.run(async () => {
    const view = await fixture.render(timeline(marker.slice(0, -3), true));
    const assistant = () =>
      view.container.querySelector<HTMLElement>('[data-chat-copy-region="assistant"]')!;
    expect(assistant().textContent).toBe("");
    expect(document.querySelector("[data-user-message-body]")?.textContent).toContain(marker);
    await fixture.own(() => view.rerender(timeline(marker, false)));
    await fixture.own(() => expect.element(page.getByText(title, { exact: true })).toBeVisible());
    expect(assistant().textContent).toContain("Computer Use");
    expect(assistant().textContent).not.toContain("::");
    await fixture.own(() => page.elementLocator(assistant()).hover());
    const row = page.elementLocator(
      assistant().closest<HTMLElement>('[data-message-role="assistant"]')!,
    );
    await fixture.own(() => row.getByRole("button", { name: "Copy message", exact: true }).click());
    expect(writeText).toHaveBeenCalledWith(title);
    const literal = "[report](./report.pdf) ![chart](/repo/chart.png)";
    await fixture.own(() => view.rerender(timeline(marker.replace(title, literal), false)));
    await fixture.own(() => expect.element(page.getByText(literal, { exact: true })).toBeVisible());
    expect(assistant().querySelector("a, img, button")).toBeNull();
    await fixture.own(() => view.rerender(timeline(marker, false, "claudeAgent")));
    await fixture.own(() => vi.waitFor(() => expect(assistant().textContent).toBe(marker)));
  });
});

it("renders complete assistant file citations with the existing file-open consent", async (context) => {
  const previousApi = window.nativeApi;
  const fixture = createPublicSummaryFixture(context, async () => {
    if (previousApi) window.nativeApi = previousApi;
    else Reflect.deleteProperty(window, "nativeApi");
    await __resetLocalApiForTests();
  });
  const confirm = vi.fn(async () => true).mockResolvedValueOnce(false);
  const openPath = vi.fn(async () => undefined);
  const path = "/Users/example/Documents/review (final).pdf";
  const partial = `Page 4 of :codex-file-citation{path="${path}" purpose="source"`;
  const completed = `${partial}} explains the review.`;
  const props = buildProps();
  const timeline = (provider: ProviderDriverKind, streaming: boolean) => (
    <MessagesTimeline
      {...props}
      activeProvider={provider}
      markdownCwd="/Users/example/project"
      timelineEntries={[
        buildUserTimelineEntry(completed),
        buildAssistantTimelineEntry({ text: streaming ? partial : completed, streaming }),
      ]}
    />
  );

  await fixture.run(async () => {
    await fixture.own(__resetLocalApiForTests);
    window.nativeApi = {
      dialogs: { confirm },
      shell: { openPath },
      persistence: {
        getClientSettings: async () => null,
        setClientSettings: async () => undefined,
      },
      server: {
        getConfig: async () => ({
          availableEditors: [],
          clientSettings: { defaultEditor: "system-default" },
        }),
      },
    } as unknown as LocalApi;
    const view = await fixture.render(timeline(ProviderDriverKind.make("codex"), true));
    const link = page.getByRole("link", { name: "review (final).pdf", exact: true });
    await fixture.own(() => expect.element(link).not.toBeInTheDocument());

    await fixture.own(() => view.rerender(timeline(ProviderDriverKind.make("codex"), false)));
    await fixture.own(() => expect.element(link).toBeVisible());
    expect(link.elements()).toHaveLength(1);

    await fixture.own(() => view.rerender(timeline(ProviderDriverKind.make("claude"), false)));
    await fixture.own(() => expect.element(link).toHaveAttribute("data-open-policy", "confirm"));
    expect(openPath).not.toHaveBeenCalled();
    await fixture.own(() => link.click());
    await fixture.own(() => vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1)));
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(path));
    expect(openPath).not.toHaveBeenCalled();

    await fixture.own(() => link.click());
    await fixture.own(() =>
      vi.waitFor(() => expect(openPath).toHaveBeenCalledExactlyOnceWith(path)),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});

type HistoryPageInput = Parameters<EnvironmentApi["orchestration"]["getThreadTurnActivityPage"]>[0];
type HistoryPage = Awaited<
  ReturnType<EnvironmentApi["orchestration"]["getThreadTurnActivityPage"]>
>;

function historicalOwnerFixture(owner: string) {
  // Deliberately reuse both IDs across environments: native/catalog IDs alone
  // cannot confer authority to show another environment's retained details.
  const threadId = ThreadId.make("history-reused-thread");
  const turnId = TurnId.make("history-reused-turn");
  const environmentId = EnvironmentId.make(`history-environment-${owner}`);
  const activities = Array.from({ length: 30 }, (_, index) => ({
    id: EventId.make(`history-${owner}-${index + 1}`),
    sequence: index + 1,
    turnId,
    createdAt: `2026-04-13T12:00:${String(index + 1).padStart(2, "0")}.000Z`,
    kind: "tool.completed",
    summary: `${owner} received command ${index + 1}`,
    tone: "tool" as const,
    payload: {},
  }));
  const response = (input: HistoryPageInput): HistoryPage => ({
    threadId,
    turnId,
    offset: input.offset,
    limit: input.limit,
    totalCount: activities.length,
    activities: activities.slice(input.offset, input.offset + input.limit),
  });
  const props = {
    ...buildProps(),
    activeThreadId: threadId,
    activeThreadEnvironmentId: environmentId,
    timelineEntries: [buildAssistantTimelineEntry({ turnId, text: "Retained final answer." })],
    historicalWorkLogSummariesByTurnId: new Map([
      [turnId, { turnId, previewEntries: [], snapshotEntryCount: activities.length }],
    ]),
  };
  return { environmentId, props, response };
}

function deferredHistoryPage() {
  let resolve!: (page: HistoryPage) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<HistoryPage>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}

it.each([
  ["older", "success", "B"],
  ["all", "error", "A"],
] as const)(
  "binds loaded history and late %s %s after a switch to %s",
  async (operation, outcome, settleOwner) => {
    const a = historicalOwnerFixture("A");
    const b = historicalOwnerFixture("B");
    const held = deferredHistoryPage();
    let heldInput: HistoryPageInput | undefined;
    const getA = vi.fn(async (input: HistoryPageInput) => {
      if (input.limit > 6 && heldInput === undefined) {
        heldInput = input;
        return held.promise;
      }
      return a.response(input);
    });
    const getB = vi.fn(async (input: HistoryPageInput) => b.response(input));
    for (const [owner, getThreadTurnActivityPage] of [
      [a, getA],
      [b, getB],
    ] as const) {
      __setEnvironmentApiOverrideForTests(owner.environmentId, {
        orchestration: { getThreadTurnActivityPage },
      } as unknown as EnvironmentApi);
    }
    const screen = await render(<MessagesTimeline {...a.props} />);
    try {
      const header = page.getByRole("button", { name: /Work log/ });
      await header.click();
      await expect.element(page.getByText("A received command 25", { exact: true })).toBeVisible();
      expect(getA).toHaveBeenCalledTimes(2);
      await page
        .getByRole("button", {
          name: operation === "older" ? "Show older" : "Show all",
          exact: true,
        })
        .click();
      expect(heldInput).toEqual({
        threadId: a.props.activeThreadId,
        turnId: a.props.timelineEntries[0]!.message.turnId,
        offset: 0,
        limit: operation === "older" ? 24 : 30,
      });
      await screen.rerender(<MessagesTimeline {...b.props} />);
      await expect.element(header).toHaveAttribute("aria-expanded", "false");
      expect(document.body.textContent).not.toContain("A received command");
      expect(getB).not.toHaveBeenCalled();
      await header.click();
      await expect.element(page.getByText("B received command 25", { exact: true })).toBeVisible();
      if (settleOwner === "A") {
        await screen.rerender(<MessagesTimeline {...a.props} />);
        await expect.element(header).toHaveAttribute("aria-expanded", "false");
        expect(document.body.textContent).not.toContain("B received command");
        await header.click();
        await expect
          .element(page.getByText("A received command 25", { exact: true }))
          .toBeVisible();
      }
      if (outcome === "success") held.resolve(a.response(heldInput!));
      else held.reject(new Error("private older-owner transport error"));
      await held.promise.catch(() => undefined);
      await expect
        .element(page.getByRole("button", { name: "Show older", exact: true }))
        .toBeEnabled();
      await expect
        .element(page.getByRole("button", { name: "Show all", exact: true }))
        .toBeEnabled();
      expect(document.body.textContent).not.toContain(
        `${settleOwner === "A" ? "B" : "A"} received command`,
      );
      await expect
        .element(page.getByText(`${settleOwner} received command 25`, { exact: true }))
        .toBeVisible();
      // An old complete page must not claim the new reader has reached offset0.
      await expect
        .element(page.getByText(`${settleOwner} received command 1`, { exact: true }))
        .not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain("Couldn’t load");
      expect(document.body.textContent).not.toContain("private older-owner");
      expect(getB).toHaveBeenCalledTimes(2);
      // Return to identical IDs on A: the former mounted generation must not
      // survive either an owner round-trip or a virtualizer remount.
      if (settleOwner === "B") {
        await screen.rerender(<MessagesTimeline {...a.props} />);
        await expect.element(header).toHaveAttribute("aria-expanded", "false");
        expect(document.body.textContent).not.toContain("B received command");
        await header.click();
        await expect
          .element(page.getByText("A received command 25", { exact: true }))
          .toBeVisible();
      }
      expect(getA).toHaveBeenCalledTimes(5);
    } finally {
      await screen.unmount();
      __resetEnvironmentApiOverridesForTests();
    }
  },
);

it("preserves completed history on collapse and admits a new older page without an old finalizer", async () => {
  const a = historicalOwnerFixture("A");
  const old = deferredHistoryPage();
  const current = deferredHistoryPage();
  let olderCount = 0;
  let olderInput: HistoryPageInput | undefined;
  const getThreadTurnActivityPage = vi.fn(async (input: HistoryPageInput) => {
    if (input.limit > 6) {
      olderInput = input;
      return ++olderCount === 1 ? old.promise : current.promise;
    }
    return a.response(input);
  });
  __setEnvironmentApiOverrideForTests(a.environmentId, {
    orchestration: { getThreadTurnActivityPage },
  } as unknown as EnvironmentApi);
  const screen = await render(<MessagesTimeline {...a.props} />);
  try {
    const header = page.getByRole("button", { name: /Work log/ });
    await header.click();
    await expect.element(page.getByText("A received command 25", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Show older", exact: true }).click();
    await header.click();
    expect(document.body.textContent).not.toContain("A received command");
    await header.click();
    await expect.element(page.getByText("A received command 25", { exact: true })).toBeVisible();
    expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(3);
    await page.getByRole("button", { name: "Show older", exact: true }).click();
    old.reject(new Error("private superseded read error"));
    await old.promise.catch(() => undefined);
    await expect
      .element(page.getByRole("button", { name: "Loading…", exact: true }))
      .toBeDisabled();
    await expect
      .element(page.getByRole("button", { name: "Show all", exact: true }))
      .toBeDisabled();
    expect(document.body.textContent).not.toContain("Couldn’t load");
    current.resolve(a.response(olderInput!));
    await expect.element(page.getByText("A received command 1", { exact: true })).toBeVisible();
    await expect.element(page.getByText("A received command 30", { exact: true })).toBeVisible();
    for (let index = 1; index <= 30; index++) {
      await expect
        .element(page.getByText(`A received command ${index}`, { exact: true }))
        .toBeVisible();
    }
    await expect
      .element(page.getByRole("button", { name: "Show older", exact: true }))
      .not.toBeInTheDocument();
    expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(4);
  } finally {
    await screen.unmount();
    __resetEnvironmentApiOverridesForTests();
  }
});

it.each(["count", "preview"] as const)(
  "retires a late initial %s on collapse without an eager reload",
  async (phase) => {
    const a = historicalOwnerFixture("A");
    const held = deferredHistoryPage();
    let heldInput: HistoryPageInput | undefined;
    const getThreadTurnActivityPage = vi.fn(async (input: HistoryPageInput) => {
      if (heldInput === undefined && (phase === "count" ? input.limit === 1 : input.limit === 6)) {
        heldInput = input;
        return held.promise;
      }
      return a.response(input);
    });
    __setEnvironmentApiOverrideForTests(a.environmentId, {
      orchestration: { getThreadTurnActivityPage },
    } as unknown as EnvironmentApi);
    const screen = await render(<MessagesTimeline {...a.props} />);
    try {
      const header = page.getByRole("button", { name: /Work log/ });
      await header.click();
      await vi.waitFor(() => expect(heldInput).toBeDefined());
      await header.click();
      held.resolve(a.response(heldInput!));
      await held.promise;
      await expect.element(header).toHaveAttribute("aria-expanded", "false");
      expect(document.body.textContent).not.toContain("A received command");
      expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(phase === "count" ? 1 : 2);
      await header.click();
      await expect.element(page.getByText("A received command 25", { exact: true })).toBeVisible();
      expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(phase === "count" ? 3 : 4);
    } finally {
      await screen.unmount();
      __resetEnvironmentApiOverridesForTests();
    }
  },
);

it("refuses historical page order drift before exposing its retained content", async () => {
  const a = historicalOwnerFixture("A");
  const getThreadTurnActivityPage = vi.fn(async (input: HistoryPageInput) => {
    const response = a.response(input);
    if (input.limit === 1) return response;
    return { ...response, activities: response.activities.toReversed() };
  });
  __setEnvironmentApiOverrideForTests(a.environmentId, {
    orchestration: { getThreadTurnActivityPage },
  } as unknown as EnvironmentApi);
  const screen = await render(<MessagesTimeline {...a.props} />);
  try {
    await page.getByRole("button", { name: /Work log/ }).click();
    await expect
      .element(page.getByText("Couldn’t load the work log.", { exact: true }))
      .toBeVisible();
    expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain("A received command");
    expect(document.body.textContent).not.toContain("foreign-history");
    await expect.element(page.getByText("Retained final answer.", { exact: true })).toBeVisible();
  } finally {
    await screen.unmount();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("allows explicit historical close/reopen after reconnect without eagerly restarting the owner query", async () => {
  const owner = historicalOwnerFixture("disconnected");
  const getThreadTurnActivityPage = vi.fn(async (input: HistoryPageInput) => owner.response(input));
  // This synthetic environment has no connection/override until the user has
  // seen the fixed unavailable state. There is no live transport in this case.
  const screen = await render(<MessagesTimeline {...owner.props} />);
  try {
    const header = page.getByRole("button", { name: /Work log/ });
    await header.click();
    await expect
      .element(page.getByText("Work log unavailable while disconnected.", { exact: true }))
      .toBeVisible();
    __setEnvironmentApiOverrideForTests(owner.environmentId, {
      orchestration: { getThreadTurnActivityPage },
    } as unknown as EnvironmentApi);
    await screen.rerender(<MessagesTimeline {...owner.props} />);
    await expect.element(header).toHaveAttribute("aria-expanded", "true");
    expect(getThreadTurnActivityPage).not.toHaveBeenCalled();
    await header.click();
    await header.click();
    await expect
      .element(page.getByText("Disconnected received command 25", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Work log unavailable while disconnected.", { exact: true }))
      .not.toBeInTheDocument();
    expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(2);
  } finally {
    await screen.unmount();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("distinguishes web searches, page opens and find-in-page in Codex work rows", async () => {
  const turnId = TurnId.make("web-turn");
  const items = [
    {
      query: "packing guide ...",
      action: { type: "search", queries: ["packing guide", "file formats"] },
    },
    { query: "", action: { type: "openPage", url: "https://example.org/packing.md" } },
    { query: "", action: { type: "other" } },
    { query: "'1G+1U'", action: { type: "findInPage", pattern: "1G+1U", url: null } },
  ];
  const activities = items.map((item, index) => ({
    id: EventId.make(`web-${index}`),
    turnId,
    createdAt: `2026-04-13T12:00:0${index + 1}.000Z`,
    sequence: index + 1,
    kind: "tool.completed",
    tone: "tool" as const,
    summary: "Web search",
    payload: {
      itemId: `web-${index}`,
      itemType: "web_search",
      title: "Web search",
      detail: item.query,
      data: { item: { type: "webSearch", ...item } },
    },
  }));
  const root = document.documentElement;
  const previousClass = root.className;
  const previousFont = root.style.fontSize;
  const screen = await render(
    <div style={{ width: 360, maxWidth: "100%" }} className="bg-background">
      <MessagesTimeline
        {...buildProps()}
        activeProvider={ProviderDriverKind.make("codex")}
        timelineEntries={deriveTimelineEntries([], [], deriveWorkLogEntries(activities, turnId))}
      />
    </div>,
  );
  try {
    for (const name of [
      "Searched the web - packing guide · file formats",
      "Opened web page - https://example.org/packing.md",
      "Browsed the web",
      "Searched the page - 1G+1U",
    ]) {
      await expect.element(page.getByRole("button", { name, exact: true })).toBeVisible();
    }
    const card = document.querySelector<HTMLElement>("[data-work-log]")!;
    await document.fonts.ready;
    for (const dark of [false, true]) {
      root.classList.toggle("dark", dark);
      for (const scale of [80, 130]) {
        applyInterfaceScalePercent(scale);
        expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
        const find = page
          .getByRole("button", { name: "Searched the page - 1G+1U" })
          .element()
          .querySelector("p")!;
        expect(find.scrollWidth).toBeLessThanOrEqual(find.clientWidth + 1);
      }
    }
  } finally {
    root.className = previousClass;
    root.style.fontSize = previousFont;
    await screen.unmount();
  }
});

it("names individual Computer Use steps and folds only adjacent repeats", async () => {
  const turnId = TurnId.make("computer-turn");
  const longCaption =
    "Checking the position of the toolbar buttons in the settings menu after resizing the app window to a narrow layout";
  const titles = [
    "Checking the app window",
    "Resizing the window",
    "Inspecting the toolbar",
    "Inspecting the toolbar",
    longCaption,
    longCaption,
    "Opening the settings menu",
  ];
  const activities = titles.map((title, index) => ({
    id: EventId.make(`computer-${index}`),
    turnId,
    createdAt: `2026-04-13T12:00:0${index + 1}.000Z`,
    sequence: index + 1,
    kind: index === titles.length - 1 ? "tool.updated" : "tool.completed",
    tone: "tool" as const,
    summary: "MCP tool call",
    payload: {
      itemId: `computer-${index}`,
      itemType: "mcp_tool_call",
      status: index === titles.length - 1 ? "inProgress" : "completed",
      data: { item: { server: "cua_repl", tool: "js", arguments: title ? { title } : {} } },
    },
  }));
  const screen = await render(
    <div style={{ width: 360, maxWidth: "100%" }}>
      <MessagesTimeline
        {...buildProps()}
        activeProvider={ProviderDriverKind.make("codex")}
        timelineEntries={deriveTimelineEntries([], [], deriveWorkLogEntries(activities, turnId))}
      />
    </div>,
  );
  try {
    await page.getByRole("button", { name: "Show 1 more" }).click();
    await expect.element(page.getByText("Checking the app window")).toBeVisible();
    await expect.element(page.getByText("Opening the settings menu")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Inspecting the toolbar · 2 actions" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Using computer - Opening the settings menu" }))
      .toBeVisible();
    const card = document.querySelector<HTMLElement>("[data-work-log]")!;
    expect(card.querySelectorAll("[data-work-entry-id]")).toHaveLength(5);
    expect(card.textContent).not.toContain("Using computer -");
    const counts = page.getByText("×2", { exact: true }).all();
    expect(counts).toHaveLength(2);
    for (const count of counts) {
      const box = count.element().getBoundingClientRect();
      expect(box.width).toBeGreaterThan(0);
      expect(box.right).toBeLessThanOrEqual(card.getBoundingClientRect().right);
    }
    expect(card.textContent).not.toContain("cua_repl");
    const directory = import.meta.env.VITE_COMPUTER_USE_SCREENSHOT_DIR;
    if (directory) {
      await document.fonts.ready;
      await Promise.allSettled(
        document
          .getAnimations()
          .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
          .map((animation) => animation.finished),
      );
      await page.screenshot({ path: `${directory}/computer-use-work-log.png`, element: card });
    }
  } finally {
    await screen.unmount();
  }
});

it("shows a nonzero command like its successful neighbor until inspected or filtered", async () => {
  const turnId = TurnId.make("quiet-command-turn");
  const activities = ["rg legacy src", "rg current src"].map((command, index) => ({
    id: EventId.make(`search-${index}`),
    turnId,
    createdAt: `2026-04-13T12:00:0${index + 1}.000Z`,
    sequence: index + 1,
    kind: "tool.completed",
    tone: index === 0 ? ("error" as const) : ("tool" as const),
    summary: "Ran command",
    payload: {
      itemId: `command-${index}`,
      itemType: "command_execution",
      status: "completed",
      data: { command, rawOutput: { exit_code: 1 - index, output: "Search result details" } },
    },
  }));
  const screen = await render(
    <div style={{ width: 360, maxWidth: "100%" }}>
      <MessagesTimeline
        {...buildProps()}
        activeProvider={ProviderDriverKind.make("gemini")}
        timelineEntries={deriveTimelineEntries([], [], deriveWorkLogEntries(activities, turnId))}
      />
    </div>,
  );
  try {
    const card = document.querySelector<HTMLElement>("[data-work-log]")!;
    const command = page.getByRole("button", { name: /Ran command - rg legacy/ });
    const next = page.getByRole("button", { name: /Ran command - rg current/ });
    await expect.element(command).toHaveAttribute("aria-expanded", "false");
    await expect.element(next).toBeVisible();
    expect(card.hasAttribute("data-work-log-compact")).toBe(true);
    expect(card.textContent).not.toMatch(/failed|exit|search result details/i);
    expect(card.querySelector('[class*="destructive"], [class*="status-error"]')).toBeNull();
    const headings = card.querySelectorAll("[data-work-entry-id] .truncate");
    expect(headings).toHaveLength(2);
    const styles = [...headings].map((element) => {
      const { color, fontSize, fontWeight } = getComputedStyle(element);
      return { color, fontSize, fontWeight };
    });
    expect(styles[0]).toEqual(styles[1]);
    await command.click();
    await expect.element(page.getByText("Exit code 1", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Search result details", { exact: true })).toBeVisible();
    await command.click();
    await page.getByRole("button", { name: "Filter work log" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Failures only" }).click();
    await expect.element(next).not.toBeInTheDocument();
    await expect.element(page.getByText("Exit code 1", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await expect.element(next).toBeVisible();
    await expect.element(command).toHaveAttribute("aria-expanded", "false");
    expect(card.textContent).not.toMatch(/failed|exit|search result details/i);
  } finally {
    await screen.unmount();
  }
});

it("keeps historical work neutral until the provider diagnostic is opened", async () => {
  const threadId = ThreadId.make("diagnostic-historical-chat");
  const turnId = TurnId.make("diagnostic-historical-turn");
  const activity = {
    id: EventId.make("diagnostic-historical-error"),
    turnId,
    createdAt: "2026-04-13T12:00:01.000Z",
    sequence: 1,
    kind: "runtime.error",
    summary: "private original provider message",
    tone: "error" as const,
    payload: {
      message: "private original provider message",
      providerDiagnostic: { version: 1, status: "error", subject: { kind: "root" } },
    },
  };
  const getThreadTurnActivityPage = vi.fn(async (input: { offset: number; limit: number }) => ({
    threadId,
    turnId,
    offset: input.offset,
    limit: input.limit,
    totalCount: 1,
    activities: [activity],
  }));
  const getThreadActivityDiagnostic = vi.fn(async (input: object) => ({
    ...input,
    diagnostic: {
      version: 1,
      observedAt: activity.createdAt,
      source: "codex.error",
      native: { threadId: "private-native-diagnostic-thread" },
      message: "Private recorded failure details",
      json: '{"error":"private expanded JSON"}',
      redacted: false,
      truncated: false,
      omittedFields: false,
    },
  }));
  __setEnvironmentApiOverrideForTests(EnvironmentId.make("environment-local"), {
    orchestration: { getThreadTurnActivityPage, getThreadActivityDiagnostic },
  } as unknown as EnvironmentApi);
  const screen = await render(
    <MessagesTimeline
      {...buildProps()}
      activeThreadId={threadId}
      timelineEntries={[buildAssistantTimelineEntry({ turnId })]}
      historicalWorkLogSummariesByTurnId={
        new Map([
          [
            turnId,
            {
              turnId,
              previewEntries: deriveWorkLogEntries([activity], turnId),
              snapshotEntryCount: 1,
            },
          ],
        ])
      }
    />,
  );
  try {
    const outer = page.getByRole("button", { name: /Work log/ });
    await expect.element(outer).toHaveAttribute("aria-expanded", "false");
    expect(document.body.textContent).not.toContain("Provider error");
    expect(document.body.textContent).not.toContain("private");
    expect(getThreadTurnActivityPage).not.toHaveBeenCalled();
    expect(getThreadActivityDiagnostic).not.toHaveBeenCalled();
    await outer.click();
    const inner = page.getByRole("button", {
      name: "Inspect provider diagnostic: Root",
      exact: true,
    });
    await expect.element(inner).toHaveAttribute("aria-expanded", "false");
    expect(inner.element().textContent).toContain("Provider diagnostic");
    expect(document.body.textContent).not.toContain("Provider error");
    expect(getThreadActivityDiagnostic).not.toHaveBeenCalled();
    await inner.click();
    await expect.element(page.getByText("Provider error", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Private recorded failure details", { exact: true }))
      .toBeVisible();
    expect(getThreadActivityDiagnostic).toHaveBeenCalledExactlyOnceWith({
      threadId,
      turnId,
      activityId: activity.id,
    });
    await outer.click();
    await expect.element(outer).toHaveAttribute("aria-expanded", "false");
    expect(document.body.textContent).not.toContain("Provider error");
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.textContent).not.toContain("private expanded JSON");
    expect(document.body.textContent).not.toContain("private-native-diagnostic-thread");
  } finally {
    await screen.unmount();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("keeps provider errors quiet behind work log overflow without reading private details", async () => {
  const turnId = TurnId.make("diagnostic-current-turn");
  const activities = Array.from({ length: 9 }, (_, index) => ({
    id: EventId.make(`diagnostic-current-${index}`),
    turnId,
    createdAt: `2026-04-13T12:00:${String(index + 1).padStart(2, "0")}.000Z`,
    sequence: index + 1,
    kind: index === 0 ? "runtime.error" : "tool.completed",
    tone: index === 0 ? ("error" as const) : ("tool" as const),
    summary: index === 0 ? "private original error" : `Command ${index}`,
    payload:
      index === 0
        ? { providerDiagnostic: { version: 1, status: "error", subject: { kind: "root" } } }
        : {},
  }));
  const screen = await render(
    <MessagesTimeline
      {...buildProps()}
      activeThreadId={ThreadId.make("diagnostic-current-chat")}
      timelineEntries={deriveTimelineEntries([], [], deriveWorkLogEntries(activities, turnId))}
    />,
  );
  try {
    expect(document.body.textContent).not.toContain("Provider error");
    await expect
      .element(
        page.getByRole("button", {
          name: "Inspect provider diagnostic: Root",
          exact: true,
        }),
      )
      .not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("private original error");
    await page.getByRole("button", { name: /Show .* more/ }).click();
    await expect
      .element(
        page.getByRole("button", {
          name: "Inspect provider diagnostic: Root",
          exact: true,
        }),
      )
      .toHaveAttribute("aria-expanded", "false");
  } finally {
    await screen.unmount();
  }
});

it("renders public Claude prose in the primary timeline while command inspection stays independently open", async (context) => {
  const fixture = createPublicSummaryFixture(context);
  const turnId = TurnId.make("operation-turn");
  const activities = [
    {
      id: EventId.make("summary-start"),
      turnId,
      createdAt: "2026-04-13T12:00:01.000Z",
      sequence: 1,
      kind: "reasoning.summary",
      tone: "info" as const,
      summary: "Claude summary",
      payload: {
        itemId: "summary-0",
        streamKind: "reasoning_summary_text",
        summaryVersion: 1,
        provider: "claudeAgent",
        detail: "Checking **the repository**. [Blocked action](javascript:alert(1))",
        status: "inProgress",
        truncated: false,
      },
    },
    {
      id: EventId.make("command-start"),
      turnId,
      createdAt: "2026-04-13T12:00:02.000Z",
      sequence: 2,
      kind: "tool.started",
      tone: "tool" as const,
      summary: "Command run",
      payload: {
        itemId: "command-0",
        itemType: "command_execution",
        data: {
          toolName: "Bash",
          commandInspectionVersion: 1,
          inspectionProvider: "claudeAgent",
          input: { command: "yarn test", description: "Run focused checks" },
        },
      },
    },
    {
      id: EventId.make("command-complete"),
      turnId,
      createdAt: "2026-04-13T12:00:03.000Z",
      sequence: 3,
      kind: "tool.completed",
      tone: "tool" as const,
      summary: "Command completed",
      payload: {
        itemId: "command-0",
        itemType: "command_execution",
        status: "failed",
        data: {
          toolName: "Bash",
          commandInspectionVersion: 1,
          inspectionProvider: "claudeAgent",
          output: "Received test failure",
          outputTruncated: false,
        },
      },
    },
  ];
  const intro = buildAssistantTimelineEntry({
    text: "I will check the existing implementation.",
    turnId,
  });
  await fixture.run(async () => {
    const screen = await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        activeProvider={ProviderDriverKind.make("claudeAgent")}
        timelineEntries={deriveTimelineEntries(
          [intro.message],
          [],
          deriveWorkLogEntries(activities.slice(0, 2), turnId),
        )}
      />,
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("I will check the existing implementation.", { exact: true }))
        .toBeVisible(),
    );
    // Public prose is visible before opening any work log or command. Native
    // Markdown receives the text, while the ordinary renderer still refuses
    // an executable link; this does not grant message/attachment authority.
    await fixture.own(() =>
      expect.element(page.getByText("the repository", { exact: true })).toBeVisible(),
    );
    const primarySummary = document.querySelector('[data-primary-provider-summary="true"]')!;
    expect(primarySummary.querySelector("strong")?.textContent).toBe("the repository");
    expect(primarySummary.closest('[data-timeline-row-kind="work"]')).toBeNull();
    expect(primarySummary.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(document.querySelectorAll('[data-message-role="assistant"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-provider-public-summary="claudeAgent"]')).toHaveLength(
      1,
    );
    await fixture.own(() =>
      expect.element(page.getByText("Claude summary", { exact: true })).not.toBeInTheDocument(),
    );
    await fixture.own(() =>
      expect
        .element(page.getByRole("button", { name: "Inspect command: Run focused checks" }))
        .toBeVisible(),
    );
    await fixture.own(() =>
      page.getByRole("button", { name: "Inspect command: Run focused checks" }).click(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("No output received yet.", { exact: true })).toBeVisible(),
    );
    const settled = [
      ...activities,
      {
        ...activities[0]!,
        id: EventId.make("summary-partial"),
        sequence: 4,
        createdAt: "2026-04-13T12:00:04.000Z",
        payload: {
          ...activities[0]!.payload,
          detail: "Checks received before the response stopped.",
          status: "failed",
          truncated: true,
        },
      },
    ];
    await fixture.own(() =>
      screen.rerender(
        <MessagesTimeline
          {...buildProps()}
          activeProvider={ProviderDriverKind.make("claudeAgent")}
          timelineEntries={deriveTimelineEntries(
            [intro.message],
            [],
            deriveWorkLogEntries(settled, turnId),
          )}
        />,
      ),
    );
    await fixture.own(() =>
      expect
        .element(page.getByRole("button", { name: "Inspect command: Run focused checks" }))
        .toHaveAttribute("aria-expanded", "true"),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Partial", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("Checks received before the response stopped.", { exact: true }))
        .toBeVisible(),
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("Summary truncated to the retained preview.", { exact: true }))
        .toBeVisible(),
    );
    expect(document.querySelector('[data-primary-provider-summary="true"]')).toBe(primarySummary);
    expect(document.querySelectorAll('[data-provider-public-summary="claudeAgent"]')).toHaveLength(
      1,
    );
    await fixture.own(() =>
      expect.element(page.getByText("Received test failure", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Observed duration 1s", { exact: true })).toBeVisible(),
    );
    expect(document.querySelectorAll("[data-claude-command-inspection]")).toHaveLength(1);
    expect(intro.message.text).toBe("I will check the existing implementation.");
    const history = document.querySelector('[data-testid="legend-list"]')!;
    const summary = history.querySelector("[data-provider-public-summary]")!;
    const command = history.querySelector("[data-claude-command-inspection]")!;
    expect(
      summary.compareDocumentPosition(command) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Replaying the same received lifecycle reconstructs one unchanged row;
    // inspector state remains local and no fork/revert/provider call occurs.
    await fixture.own(() =>
      screen.rerender(
        <MessagesTimeline
          {...buildProps()}
          activeProvider={ProviderDriverKind.make("claudeAgent")}
          timelineEntries={deriveTimelineEntries(
            [intro.message],
            [],
            deriveWorkLogEntries(settled, turnId),
          )}
        />,
      ),
    );
    await fixture.own(() =>
      expect
        .element(page.getByRole("button", { name: "Inspect command: Run focused checks" }))
        .toHaveAttribute("aria-expanded", "true"),
    );
  });
});

it("keeps retained historical Claude prose primary while paging command history without duplicates", async (context) => {
  const fixture = createPublicSummaryFixture(context, () =>
    __resetEnvironmentApiOverridesForTests(),
  );
  const threadId = ThreadId.make("historical-operation-thread");
  const turnId = TurnId.make("historical-operation-turn");
  const activities = [
    {
      id: EventId.make("historical-summary"),
      turnId,
      createdAt: "2026-04-13T12:00:01.000Z",
      sequence: 1,
      kind: "reasoning.summary",
      tone: "info" as const,
      summary: "Claude summary",
      payload: {
        itemId: "summary-0",
        streamKind: "reasoning_summary_text",
        summaryVersion: 1,
        provider: "claudeAgent",
        detail: "Received historical summary.",
        status: "completed",
        truncated: true,
      },
    },
    {
      id: EventId.make("historical-command"),
      turnId,
      createdAt: "2026-04-13T12:00:03.000Z",
      sequence: 2,
      kind: "tool.completed",
      tone: "tool" as const,
      summary: "Command completed",
      payload: {
        itemId: "command-0",
        itemType: "command_execution",
        status: "completed",
        data: {
          toolName: "Bash",
          commandInspectionVersion: 1,
          inspectionProvider: "claudeAgent",
          input: { description: "Historical check", command: "yarn test" },
          output: "Historical received output",
          outputTruncated: true,
          startedAt: "2026-04-13T12:00:02.000Z",
          completedAt: "2026-04-13T12:00:03.000Z",
        },
      },
    },
  ];
  const getThreadTurnActivityPage = vi.fn((input: { offset: number; limit: number }) =>
    fixture.own(async () => ({
      threadId,
      turnId,
      offset: input.offset,
      limit: input.limit,
      totalCount: activities.length,
      activities: activities.slice(input.offset, input.offset + input.limit),
    })),
  );
  fixture.assertActive();
  __setEnvironmentApiOverrideForTests(EnvironmentId.make("environment-local"), {
    orchestration: { getThreadTurnActivityPage },
  } as unknown as EnvironmentApi);
  await fixture.run(async () => {
    await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={threadId}
        timelineEntries={deriveTimelineEntries(
          [
            buildAssistantTimelineEntry({
              turnId,
              text: "Historical final answer remains separate.",
            }).message,
          ],
          [],
          [],
          [],
          [activities[0]!],
        )}
        historicalWorkLogSummariesByTurnId={
          new Map([[turnId, { turnId, previewEntries: [], snapshotEntryCount: 2 }]])
        }
      />,
    );
    await fixture.own(() =>
      expect.element(page.getByText("Received historical summary.", { exact: true })).toBeVisible(),
    );
    expect(getThreadTurnActivityPage).not.toHaveBeenCalled();
    await fixture.own(() => page.getByRole("button", { name: /Work log/ }).click());
    await fixture.own(() =>
      expect.element(page.getByText("Received historical summary.", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("Summary truncated to the retained preview.", { exact: true }))
        .toBeVisible(),
    );
    await fixture.own(() =>
      page.getByRole("button", { name: "Inspect command: Historical check" }).click(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Historical received output", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("Output truncated to the retained preview.", { exact: true }))
        .toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Observed duration 1s", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("Historical final answer remains separate.", { exact: true }))
        .toBeVisible(),
    );
    expect(document.querySelectorAll('[data-provider-public-summary="claudeAgent"]')).toHaveLength(
      1,
    );
    expect(
      document
        .querySelector('[data-primary-provider-summary="true"]')
        ?.closest('[data-timeline-row-kind="work"]'),
    ).toBeNull();
    expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(2);
    expect(getThreadTurnActivityPage.mock.calls.every(([input]) => input.limit <= 6)).toBe(true);
  });
});

it("keeps a popped-out Gemini thinking dialog live-updating across stream updates and completion", async (context) => {
  const fixture = createPublicSummaryFixture(context);
  const turnId = TurnId.make("gemini-popout-turn");
  const initialLines = Array.from({ length: 24 }, (_, index) => `Step ${index + 1}: checking code`);
  const streamingActivity = {
    id: EventId.make("gemini-thought-1"),
    turnId,
    createdAt: "2026-04-13T12:00:01.000Z",
    sequence: 1,
    kind: "reasoning.summary" as const,
    tone: "info" as const,
    summary: "Gemini thinking",
    payload: {
      itemId: "thought-0",
      streamKind: "reasoning_summary_text",
      summaryVersion: 1,
      provider: "gemini",
      detail: initialLines.join("\n"),
      status: "inProgress",
      truncated: false,
    },
  };
  const updatedActivity = {
    ...streamingActivity,
    id: EventId.make("gemini-thought-2"),
    sequence: 2,
    payload: {
      ...streamingActivity.payload,
      detail: [...initialLines, "Step 25: verifying final patch"].join("\n"),
      status: "completed",
    },
  };

  await fixture.run(async () => {
    const screen = await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        activeProvider={ProviderDriverKind.make("gemini")}
        timelineEntries={deriveTimelineEntries(
          [],
          [],
          deriveWorkLogEntries([streamingActivity], turnId),
        )}
      />,
    );

    const popOutButton = page.getByRole("button", { name: "Pop out full thinking", exact: true });
    await fixture.own(() => expect.element(popOutButton).toBeVisible());
    await fixture.own(() => popOutButton.click());

    const dialog = page.getByRole("dialog");
    await fixture.own(() => expect.element(dialog).toBeVisible());
    await fixture.own(() =>
      expect
        .element(dialog.getByText("Step 1: checking code", { exact: false }))
        .toBeInTheDocument(),
    );
    await fixture.own(() =>
      expect.element(dialog.getByText("Updating…", { exact: true })).toBeVisible(),
    );

    // Rerender with the completed update (new activity id, same itemId).
    // The dialog must stay open, show the new line, and clear "Updating…"
    // even as the inline thinking row auto-collapses behind it.
    await fixture.own(() =>
      screen.rerender(
        <MessagesTimeline
          {...buildProps()}
          activeProvider={ProviderDriverKind.make("gemini")}
          timelineEntries={deriveTimelineEntries(
            [],
            [],
            deriveWorkLogEntries([streamingActivity, updatedActivity], turnId),
          )}
        />,
      ),
    );
    await fixture.own(() =>
      expect
        .element(dialog.getByText("Step 25: verifying final patch", { exact: false }))
        .toBeInTheDocument(),
    );
    await fixture.own(() =>
      expect
        .poll(() =>
          document
            .querySelector('[data-provider-public-summary="gemini"]')
            ?.getAttribute("data-summary-open"),
        )
        .toBe("false"),
    );
    await fixture.own(() => expect.element(dialog).toBeVisible());
  });
});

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
    onRevertUserMessage: vi.fn(),
    isRevertingCheckpoint: false,
    onImageExpand: vi.fn(),
    activeThreadEnvironmentId: EnvironmentId.make("environment-local"),
    activeProvider: ProviderDriverKind.make("codex"),
    subagentRuntimeSession: {
      subagentRuntimeId: "native-runtime-a",
      orchestrationStatus: "ready" as const,
    },
    markdownCwd: undefined,
    timestampFormat: "24-hour" as const,
    workspaceRoot: undefined,
    stickToEndRevision: 0,
    autoFollowTail: true,
    onIsAtEndChange: vi.fn(),
    onUserScrollIntent: vi.fn(),
  };
}

function buildLongUserMessageText(tail = "deep hidden detail only after expand") {
  return Array.from({ length: 9 }, (_, index) =>
    index === 8 ? tail : `Line ${index + 1}: ${"verbose prompt content ".repeat(8).trim()}`,
  ).join("\n");
}

it("shows a Claude policy block and its key once below the Work log without a resend", async () => {
  const turnId = TurnId.make("blocked-turn");
  const user = buildUserTimelineEntry("Fixture");
  const activity = {
    id: EventId.make("blocked-diagnostic"),
    turnId,
    createdAt: "2026-04-13T12:00:02.000Z",
    sequence: 2,
    kind: "runtime.error",
    tone: "error" as const,
    summary: "Private provider message",
    payload: {
      providerDiagnostic: { version: 1, status: "error", subject: { kind: "root" } },
      providerDiagnosticCategory: "usage-policy",
      claudeRefusalKey: "frontier_llm",
    },
  };
  const read = vi.fn();
  __setEnvironmentApiOverrideForTests(EnvironmentId.make("environment-local"), {
    orchestration: { getThreadActivityDiagnostic: read },
  } as unknown as EnvironmentApi);
  const root = document.documentElement;
  const previousClass = root.className;
  const previousFont = root.style.fontSize;
  const screen = await render(
    <div style={{ width: 340, maxWidth: "100%" }}>
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={ThreadId.make("claude-blocked-chat")}
        onResendUserMessage={vi.fn()}
        timelineEntries={[
          { ...user, message: { ...user.message, originatingTurn: { turnId, state: "error" } } },
          ...deriveTimelineEntries([], [], deriveWorkLogEntries([activity], turnId)),
        ]}
      />
    </div>,
  );
  try {
    const status = page.getByRole("status");
    await expect.element(status).toHaveTextContent("Blocked by usage policy [frontier_llm]");
    const key = page.getByText("[frontier_llm]", { exact: true });
    await expect.element(key).toBeVisible();
    expect(status.element().contains(key.element())).toBe(true);
    expect(status.element().closest("[data-work-log]")).toBeNull();
    expect(document.querySelectorAll("[data-response-failure-turn-id]")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("stopped before finishing");
    expect(document.body.textContent).not.toContain("Private provider message");
    expect(document.body.textContent).not.toContain("Retry");
    for (const dark of [false, true]) {
      root.classList.toggle("dark", dark);
      for (const scale of [80, 130]) {
        applyInterfaceScalePercent(scale);
        const row = status.element();
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
        expect(key.element().getBoundingClientRect().right).toBeLessThanOrEqual(
          row.getBoundingClientRect().right + 1,
        );
      }
    }
    expect(read).not.toHaveBeenCalled();
  } finally {
    root.className = previousClass;
    root.style.fontSize = previousFont;
    await screen.unmount();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("names the provider of an interrupted response only from that turn, even after switching", async () => {
  const turnId = TurnId.make("interrupted-gemini-turn");
  const user = buildUserTimelineEntry("Check the parser");
  const retry = vi.fn();
  const props = buildProps();
  const timeline = (recordedTurn: TurnId) => (
    <MessagesTimeline
      {...props}
      activeProvider={ProviderDriverKind.make("codex")}
      onResendUserMessage={retry}
      timelineEntries={[
        { ...user, message: { ...user.message, originatingTurn: { turnId, state: "error" } } },
        {
          kind: "work",
          id: "configuration",
          createdAt: MESSAGE_CREATED_AT,
          entry: {
            id: "configuration",
            createdAt: MESSAGE_CREATED_AT,
            turnId: recordedTurn,
            tone: "info",
            label: "Turn accepted",
            turnConfiguration: {
              version: 1,
              provider: ProviderDriverKind.make("gemini"),
              providerInstanceId: ProviderInstanceId.make("gemini"),
              providerDisplayName: "Personal account",
              runtimeMode: "full-access",
              settingsSource: "submitted",
            },
          },
        },
      ]}
    />
  );
  const screen = await render(timeline(TurnId.make("different-turn")));
  try {
    const status = page.getByRole("status");
    await expect.element(status).toHaveTextContent("The agent stopped before finishing");
    await screen.rerender(timeline(turnId));
    await expect.element(status).toHaveTextContent("Gemini stopped before finishing");
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    expect(retry).toHaveBeenCalledExactlyOnceWith(user.message.id);
  } finally {
    await screen.unmount();
  }
});

it("never invites a blind resend when delivery is uncertain, and shows queued delivery", async () => {
  const onResendUserMessage = vi.fn();
  const onDeleteFailedMessage = vi.fn();
  const entry = buildUserTimelineEntry("Possibly delivered prompt");
  const uncertain = {
    ...entry,
    message: { ...entry.message, sendUncertain: true, sendAttempts: 1 },
  };
  const props = {
    ...buildProps(),
    onResendUserMessage,
    onDeleteFailedMessage,
    failedUserMessageIds: new Set([entry.message.id]),
    timelineEntries: [uncertain],
  };
  const view = await render(<MessagesTimeline {...props} />);
  try {
    const status = () => document.querySelector<HTMLElement>("[data-message-delivery-status]");
    await vi.waitFor(() => expect(status()?.dataset.messageDeliveryStatus).toBe("attention"));
    expect(status()?.textContent).toContain("May not have arrived");
    expect(status()?.textContent).toContain("Check for a reply before sending it again.");
    // Nothing resends on its own; only the explicit action does.
    expect(onResendUserMessage).not.toHaveBeenCalled();
    expect(page.getByRole("button", { name: "Retry", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Send again", exact: true }).click();
    expect(onResendUserMessage).toHaveBeenCalledExactlyOnceWith(entry.message.id);

    // A steer waiting in the queue is not delivered yet; the bubble says so
    // without offering a duplicate send.
    await view.rerender(
      <MessagesTimeline
        {...props}
        failedUserMessageIds={new Set()}
        awaitingDeliveryMessageIds={new Set([entry.message.id])}
        timelineEntries={[entry]}
      />,
    );
    await vi.waitFor(() => expect(status()?.textContent).toContain("Waiting to be delivered"));
    expect(status()?.dataset.messageDeliveryStatus).toBe("muted");
    expect(status()?.querySelector("button")).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("offers exact selected-message forks on finished Claude user and assistant messages only", async () => {
  const onForkMessage = vi.fn();
  const entries = [buildUserTimelineEntry("First prompt"), buildAssistantTimelineEntry()];
  const props = { ...buildProps(), onForkMessage, timelineEntries: entries };
  const view = await render(
    <MessagesTimeline {...props} activeProvider={ProviderDriverKind.make("claudeAgent")} />,
  );
  const buttons = page.getByRole("button", { name: "Fork from this message", exact: true });
  await expect.element(buttons.nth(0)).toBeEnabled();
  await buttons.nth(0).click();
  expect(onForkMessage).toHaveBeenLastCalledWith(entries[0]!.message.id);
  await buttons.nth(1).click();
  expect(onForkMessage).toHaveBeenLastCalledWith(entries[1]!.message.id);
  await view.rerender(
    <MessagesTimeline
      {...props}
      activeProvider={ProviderDriverKind.make("claudeAgent")}
      messageForkDisabled
    />,
  );
  await expect.element(buttons).not.toBeInTheDocument();
  for (const blocked of [
    { isWorking: true },
    { activeTurnInProgress: true, activeTurnId: TurnId.make("turn-1") },
    { isRevertingCheckpoint: true },
  ]) {
    await view.rerender(
      <MessagesTimeline
        {...props}
        {...blocked}
        activeProvider={ProviderDriverKind.make("claudeAgent")}
      />,
    );
    await expect.element(buttons).not.toBeInTheDocument();
  }
  await view.rerender(
    <MessagesTimeline {...props} activeProvider={ProviderDriverKind.make("codex")} />,
  );
  await expect.element(buttons).not.toBeInTheDocument();
  await view.rerender(
    <MessagesTimeline
      {...props}
      activeProvider={ProviderDriverKind.make("claudeAgent")}
      timelineEntries={[buildAssistantTimelineEntry({ streaming: true })]}
    />,
  );
  await expect.element(buttons).not.toBeInTheDocument();
});

it("shows Cafe Secret values only in user-message presentation and refreshes edits/removal", async (context) => {
  const fixture = createPublicSummaryFixture(context, __resetEnvironmentApiOverridesForTests);
  await fixture.run(async () => {
    const props = buildProps();
    const threadId = ThreadId.make("secret-history");
    const id = "0123456789abcdef0123456789abcdef";
    const reference = `[CAFE_SECRET_${id}]`;
    let value: string | null = "synthetic-history-key";
    const reveal = vi.fn(async () => {
      if (value === null) throw new Error("private failure text");
      return { value };
    });
    __setEnvironmentApiOverrideForTests(props.activeThreadEnvironmentId, {
      threadSecrets: { reveal, list: async () => ({ secrets: value === null ? [] : [{ id }] }) },
    } as never);
    const entry = buildUserTimelineEntry(
      `use ${reference} again ${reference}; literal \\${reference}`,
    );
    await fixture.render(
      <MessagesTimeline
        {...props}
        activeThreadId={threadId}
        timelineEntries={[
          entry,
          buildAssistantTimelineEntry({ text: `Model received ${reference}` }),
        ]}
      />,
    );
    const body = () =>
      document.querySelector('[data-message-role="user"] [data-user-message-body]')?.textContent;
    await fixture.own(() =>
      vi.waitFor(() =>
        expect(body()).toBe(
          `use [sec:synthetic-history-key] again [sec:synthetic-history-key]; literal \\${reference}`,
        ),
      ),
    );
    expect(reveal).toHaveBeenCalledExactlyOnceWith({ threadId, id });
    expect(entry.message.text).not.toContain("synthetic-history-key");
    expect(document.querySelector('[data-message-role="assistant"]')?.textContent).toContain(
      reference,
    );
    expect(document.querySelector('[data-message-role="assistant"]')?.textContent).not.toContain(
      "synthetic-history-key",
    );

    value = "edited-history-key";
    notifyCafeSecretsChanged({ environmentId: props.activeThreadEnvironmentId, threadId });
    await fixture.own(() => vi.waitFor(() => expect(body()).toContain("[sec:edited-history-key]")));
    expect(body()).not.toContain("synthetic-history-key");
    value = null;
    notifyCafeSecretsChanged({ environmentId: props.activeThreadEnvironmentId, threadId });
    await fixture.own(() => vi.waitFor(() => expect(body()).toBe(entry.message.text)));
    expect(document.body.textContent).not.toContain("private failure text");
  });
});

it.for(["chat", "connection"] as const)(
  "fences delayed Cafe Secret reads across %s replacement",
  async (change, context) => {
    const fixture = createPublicSummaryFixture(context, __resetEnvironmentApiOverridesForTests);
    let release!: () => void;
    const held = new Promise<{ value: string }>((resolve) => {
      release = () => resolve({ value: "retired-history-value" });
    });
    fixture.releaseOnRetirement(release);
    await fixture.run(async () => {
      const props = buildProps();
      const id = "0123456789abcdef0123456789abcdef";
      const entry = buildUserTimelineEntry(`[CAFE_SECRET_${id}]`);
      const reveal = vi
        .fn(async () => ({ value: "current-history-value" }))
        .mockImplementationOnce(() => fixture.own(() => held));
      __setEnvironmentApiOverrideForTests(props.activeThreadEnvironmentId, {
        threadSecrets: { reveal, list: async () => ({ secrets: [{ id }] }) },
      } as never);
      const view = await fixture.render(
        <MessagesTimeline
          {...props}
          activeThreadId={ThreadId.make("old-secret-chat")}
          timelineEntries={[entry]}
        />,
      );
      await fixture.own(() => vi.waitFor(() => expect(reveal).toHaveBeenCalledTimes(1)));
      const replacement = vi.fn(async () => ({ value: "current-history-value" }));
      if (change === "connection")
        __setEnvironmentApiOverrideForTests(props.activeThreadEnvironmentId, {
          threadSecrets: { reveal: replacement, list: async () => ({ secrets: [{ id }] }) },
        } as never);
      const nextThreadId = ThreadId.make(change === "chat" ? "new-secret-chat" : "old-secret-chat");
      await fixture.own(() =>
        view.rerender(
          <MessagesTimeline {...props} activeThreadId={nextThreadId} timelineEntries={[entry]} />,
        ),
      );
      await fixture.own(() =>
        vi.waitFor(() =>
          expect(document.querySelector("[data-user-message-body]")?.textContent).toBe(
            "[sec:current-history-value]",
          ),
        ),
      );
      release();
      await fixture.own(() => held);
      expect(document.body.textContent).not.toContain("retired-history-value");
      expect((change === "connection" ? replacement : reveal).mock.calls.at(-1)).toEqual([
        { threadId: nextThreadId, id },
      ]);
    });
  },
);

it("bounds Cafe Secret history reads across invalidation and skips removed references", async (context) => {
  const fixture = createPublicSummaryFixture(context, __resetEnvironmentApiOverridesForTests);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.releaseOnRetirement(release);
  await fixture.run(async () => {
    const props = buildProps();
    const threadId = ThreadId.make("bounded-secret-history");
    const ids = Array.from({ length: 70 }, (_, index) => index.toString(16).padStart(32, "0"));
    const entry = buildUserTimelineEntry(ids.map((id) => `[CAFE_SECRET_${id}]`).join(" "));
    let pending = 0;
    let maximumPending = 0;
    const list = vi.fn(async () => ({ secrets: ids.slice(6).map((id) => ({ id })) }));
    const reveal = vi.fn(async ({ id }: { id: string }) => {
      pending++;
      maximumPending = Math.max(maximumPending, pending);
      try {
        await fixture.own(() => gate);
        return { value: `synthetic-${id}` };
      } finally {
        pending--;
      }
    });
    __setEnvironmentApiOverrideForTests(props.activeThreadEnvironmentId, {
      threadSecrets: { list, reveal },
    } as never);
    const content = (
      <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[entry]} />
    );
    const view = await fixture.render(content);
    await fixture.own(() => vi.waitFor(() => expect(reveal).toHaveBeenCalledTimes(4)));
    notifyCafeSecretsChanged({ environmentId: props.activeThreadEnvironmentId, threadId });
    await fixture.own(() => view.rerender(content));
    expect(list).toHaveBeenCalledTimes(1);
    expect(reveal).toHaveBeenCalledTimes(4);
    release();
    await fixture.own(() =>
      vi.waitFor(() =>
        expect(document.querySelector("[data-user-message-body]")?.textContent).toContain(
          `[sec:synthetic-${ids.at(-1)}]`,
        ),
      ),
    );
    expect(list).toHaveBeenCalledTimes(2);
    expect(reveal).toHaveBeenCalledTimes(68);
    expect(maximumPending).toBe(4);
    expect(reveal.mock.calls.every(([input]) => ids.slice(6).includes(input.id))).toBe(true);
    expect(entry.message.text).not.toContain("synthetic-");
  });
});

function buildUserTimelineEntry(text: string) {
  return {
    id: "entry-1",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: "message-1" as never,
      role: "user" as const,
      text,
      createdAt: MESSAGE_CREATED_AT,
      streaming: false,
    },
  };
}

function buildAssistantTimelineEntry(input?: {
  text?: string;
  streaming?: boolean;
  turnId?: TurnId | null;
}) {
  return {
    id: "assistant-entry",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: MessageId.make("assistant:item-1"),
      role: "assistant" as const,
      text: input?.text ?? "assistant answer",
      createdAt: MESSAGE_CREATED_AT,
      completedAt: input?.streaming === true ? undefined : "2026-04-13T12:00:03.000Z",
      streaming: input?.streaming ?? false,
      turnId: input?.turnId === undefined ? TurnId.make("turn-1") : input.turnId,
    },
  };
}

function buildLiveSubagentWorkEntry(id: string, label: string) {
  return {
    id,
    kind: "work" as const,
    createdAt: "2026-04-13T12:00:00.000Z",
    entry: {
      id,
      createdAt: "2026-04-13T12:00:00.000Z",
      label,
      detail: `${label} objective`,
      tone: "thinking" as const,
      itemType: "collab_agent_tool_call" as const,
      subagent: {
        id: `provider-${id}`,
        runtimeId: "native-runtime-a",
        label,
        description: `${label} progress`,
        status: "active" as const,
        startedAt: "2026-04-13T12:00:00.000Z",
      },
    },
  };
}

function buildSubagentWorkEntry(input: {
  id: string;
  label: string;
  subagentId: string;
  turnId: TurnId;
  status: "active" | "waiting" | "completed" | "failed" | "stopped";
  startedAt?: string;
  completedAt?: string;
  updatedAt?: string;
  lifecycleRevision?: string;
  historyId?: string;
  source?: "gemini-subagent-record";
  description?: string;
  objective?: string;
}) {
  const startedAt = input.startedAt ?? "2026-04-13T12:00:00.000Z";
  const objective = input.objective ?? `${input.label} objective`;
  return {
    id: input.id,
    kind: "work" as const,
    createdAt: startedAt,
    entry: {
      id: input.id,
      turnId: input.turnId,
      createdAt: startedAt,
      label: input.label,
      detail: objective,
      tone:
        input.status === "active" || input.status === "waiting"
          ? ("thinking" as const)
          : input.status === "failed"
            ? ("error" as const)
            : ("info" as const),
      itemType: "collab_agent_tool_call" as const,
      subagent: {
        id: input.subagentId,
        runtimeId: "native-runtime-a",
        label: input.label,
        objective,
        description: input.description ?? `${input.label} progress`,
        status: input.status,
        startedAt,
        updatedAt: input.updatedAt ?? startedAt,
        lifecycleRevision: input.lifecycleRevision ?? `revision:${input.id}`,
        ...(input.source ? { source: input.source } : {}),
        ...(input.historyId ? { historyId: input.historyId } : {}),
        ...(input.completedAt ? { completedAt: input.completedAt } : {}),
      },
    },
  };
}

function setSubagentDetailApi(
  getThreadTurnSubagentDetail: EnvironmentApi["orchestration"]["getThreadTurnSubagentDetail"],
) {
  __setEnvironmentApiOverrideForTests(EnvironmentId.make("environment-local"), {
    orchestration: { getThreadTurnSubagentDetail },
  } as unknown as EnvironmentApi);
}

function setNativeContextMenuMock(
  show: (items: readonly unknown[], position?: { x: number; y: number }) => Promise<unknown>,
) {
  (window as typeof window & { nativeApi?: unknown }).nativeApi = {
    contextMenu: { show: show as never },
    persistence: {
      getClientSettings: async () => null,
      setClientSettings: async () => undefined,
    },
  } as unknown as LocalApi;
}

it("keeps a child failure in worker details while the parent continues", async (context) => {
  const fixture = createPublicSummaryFixture(context, __resetEnvironmentApiOverridesForTests);
  await fixture.run(async () => {
    setSubagentDetailApi(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [],
      gaps: [],
      truncated: false,
    }));
    const worker = buildSubagentWorkEntry({
      id: "worker-row",
      turnId: TurnId.make("parent-turn"),
      subagentId: "reviewer",
      label: "Reviewer",
      status: "failed",
    });
    await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeThreadId={ThreadId.make("parent-chat")}
        timelineEntries={[worker]}
      />,
    );
    const row = page.getByRole("button", { name: /^Reviewer, Ended\./ });
    await fixture.own(() => expect.element(row).toBeVisible());
    expect(row.element().textContent).not.toContain("Failed");
    await fixture.own(() => row.click());
    await fixture.own(() =>
      expect.element(page.getByText("Failed", { exact: true })).toBeVisible(),
    );
  });
});

it("only presents Computer Use results for intact Codex assistant updates in subagent history", async (context) => {
  const fixture = createPublicSummaryFixture(context, __resetEnvironmentApiOverridesForTests);
  await fixture.run(async () => {
    const text = '::browser-complete{title="Stopped browser work"}';
    setSubagentDetailApi(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [
        { key: "input", role: "user", text },
        { key: "update", role: "assistant", phase: "commentary", text },
        { key: "cut", role: "assistant", text, omission: { tail: text, omittedUtf8Bytes: 150 } },
        { key: "final", role: "assistant", phase: "final_answer", text },
      ],
      gaps: [],
      truncated: true,
    }));
    const worker = buildSubagentWorkEntry({
      id: "computer-row",
      turnId: TurnId.make("computer-turn"),
      subagentId: "computer-worker",
      label: "Computer worker",
      status: "completed",
    });
    await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={ThreadId.make("computer-chat")}
        timelineEntries={[worker]}
      />,
    );
    await fixture.own(() => page.getByRole("button", { name: /^Computer worker, Done\./ }).click());
    await fixture.own(() =>
      expect.element(page.getByText("Stopped browser work", { exact: true })).toBeVisible(),
    );
    const results = document.querySelectorAll('[data-codex-result="computer-use"]');
    expect(results).toHaveLength(1);
    expect(results[0]?.closest('[data-subagent-detail-message-key="update"]')).not.toBeNull();
    expect(page.getByText(text, { exact: true }).elements()).toHaveLength(4);
  });
});

it("opens an Antigravity worker summary without requesting a transcript or timing its work", async (context) => {
  const fixture = createPublicSummaryFixture(context, __resetEnvironmentApiOverridesForTests);
  await fixture.run(async () => {
    const read = vi.fn(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [],
      gaps: [],
      truncated: false,
    }));
    setSubagentDetailApi(read);
    const threadId = ThreadId.make("team-summary-chat");
    const turnId = TurnId.make("team-summary-turn");
    const worker = buildSubagentWorkEntry({
      id: "team-row",
      turnId,
      subagentId: "team-member",
      label: "Documentation reviewer",
      status: "active",
      source: "gemini-subagent-record",
    });
    const legacy = buildSubagentWorkEntry({
      id: "legacy-row",
      turnId,
      subagentId: "legacy-worker",
      label: "Legacy worker",
      status: "completed",
    });
    await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={threadId}
        timelineEntries={[worker, legacy]}
      />,
    );
    await fixture.own(() =>
      page.getByRole("button", { name: /^Documentation reviewer, Working\./ }).click(),
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("Antigravity reports this worker’s role and status."))
        .toBeVisible(),
    );
    expect(document.querySelector("[data-subagent-detail-status]")?.textContent).toContain(
      "Working",
    );
    expect(document.querySelector("[data-subagent-detail-elapsed]")).toBeNull();
    expect(document.querySelector("[data-subagent-detail-retry]")).toBeNull();
    expect(read).not.toHaveBeenCalled();
    await fixture.own(() => page.getByRole("button", { name: "Back to conversation" }).click());
    await fixture.own(() => page.getByRole("button", { name: /^Legacy worker, Done\./ }).click());
    await fixture.own(() => expect.element(page.getByText("No messages yet.")).toBeVisible());
    expect(read).toHaveBeenCalledExactlyOnceWith({ threadId, turnId, subagentId: "legacy-worker" });
  });
});

describe("MessagesTimeline", () => {
  let retireCommandFixture: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await retireCommandFixture?.();
    retireCommandFixture = undefined;
    scrollToEndSpy.mockReset();
    scrollToIndexSpy.mockReset();
    getStateSpy.mockClear();
    legendListPropsSpy.mockReset();
    imageTransport.override = undefined;
    vi.restoreAllMocks();
    __resetEnvironmentApiOverridesForTests();
    delete (window as typeof window & { nativeApi?: unknown }).nativeApi;
    await __resetLocalApiForTests();
    document.body.innerHTML = "";
  });

  it("keeps one open row per exact Claude command through background task failure and replay", async ({
    signal,
    onTestFinished,
  }) => {
    const turnId = TurnId.make("background-command-turn");
    const command = (
      id: string,
      sequence: number,
      itemId: string,
      kind: string,
      status: string,
      inspected: boolean,
    ): OrchestrationThreadActivity => ({
      id: EventId.make(id),
      turnId,
      sequence,
      createdAt: `2026-10-09T00:00:0${sequence}.000Z`,
      kind,
      tone: "tool",
      summary: "Command run",
      payload: {
        itemId,
        itemType: "command_execution",
        status,
        data: inspected
          ? {
              toolName: "Bash",
              commandInspectionVersion: 1,
              inspectionProvider: "claudeAgent",
              input: {
                description: "Search for the auth file",
                command: itemId === "command-a" ? "rg auth fixture" : "rg auth second-fixture",
              },
              output: "Received command output",
            }
          : {},
      },
    });
    const started = command("command-start", 1, "command-a", "tool.started", "inProgress", true);
    const entries: OrchestrationThreadActivity[] = [
      started,
      command("separate-command", 2, "command-b", "tool.completed", "completed", true),
      command("background-update", 3, "command-a", "tool.updated", "inProgress", false),
      command("background-completion", 4, "command-a", "tool.completed", "failed", false),
      {
        id: EventId.make("task-failure"),
        turnId,
        sequence: 5,
        createdAt: "2026-10-09T00:00:05.000Z",
        kind: "task.completed",
        tone: "error",
        summary: "Task failed",
        payload: {
          taskId: "native-background-task",
          workLogToolCallId: "command-a",
          status: "failed",
          detail: "Native task result echo",
        },
      },
      command("delayed-background-update", 6, "command-a", "tool.updated", "inProgress", false),
    ];
    const props = buildProps();
    const content = (activities: OrchestrationThreadActivity[]) => (
      <MessagesTimeline
        {...props}
        activeProvider={ProviderDriverKind.make("claudeAgent")}
        timelineEntries={deriveTimelineEntries([], [], deriveWorkLogEntries(activities, turnId))}
      />
    );
    let retired = false;
    let pendingRender: ReturnType<typeof render> | undefined;
    let pendingWork: Promise<unknown> | undefined;
    let cleanup: Promise<void> | undefined;
    const retire = () => {
      retired = true;
      cleanup ??= (async () => {
        await Promise.allSettled([pendingWork]);
        const rendered = await pendingRender?.catch(() => undefined);
        await rendered?.unmount();
        signal.removeEventListener("abort", retire);
      })();
      return cleanup;
    };
    const owned = async <T,>(operation: () => Promise<T>): Promise<T> => {
      if (retired) throw new Error("Retired command fixture");
      const pending = operation();
      pendingWork = pending;
      const result = await pending;
      if (retired) throw new Error("Retired command fixture");
      return result;
    };
    retireCommandFixture = retire;
    onTestFinished(retire);
    signal.addEventListener("abort", retire, { once: true });
    pendingRender = render(content([started]));
    const screen = await owned(() => pendingRender!);
    const triggers = page.getByRole("button", {
      name: "Inspect command: Search for the auth file",
      exact: true,
    });
    await owned(() => triggers.click());
    const original = triggers.element();
    await owned(() => expect.element(triggers).toHaveAttribute("aria-expanded", "true"));
    await owned(() => screen.rerender(content(entries)));
    expect(triggers.elements()).toHaveLength(2);
    expect(triggers.nth(0).element()).toBe(original);
    await owned(() => expect.element(triggers.nth(0)).toHaveAttribute("aria-expanded", "true"));
    expect(original.textContent).not.toContain("Failed");
    expect(
      original
        .closest("[data-claude-command-inspection]")
        ?.querySelector("[data-command-inspection-status]")?.textContent,
    ).toBe("Failed");
    expect(document.querySelectorAll("[data-claude-command-inspection]")).toHaveLength(2);
    expect(document.body.textContent).not.toContain("Command run");
    expect(document.body.textContent).not.toContain("Native task result echo");
    await owned(() =>
      expect.element(page.getByText("Received command output", { exact: true })).toBeVisible(),
    );
    await owned(() =>
      expect.element(page.getByText("rg auth fixture", { exact: true })).toBeVisible(),
    );
    await owned(() => triggers.nth(1).click());
    await owned(() =>
      expect.element(page.getByText("rg auth second-fixture", { exact: true })).toBeVisible(),
    );
    const screenshots = import.meta.env.VITE_CLAUDE_OPERATION_SCREENSHOT_DIR;
    if (typeof screenshots === "string" && screenshots.length > 0) {
      await owned(() =>
        page.screenshot({
          path: `${screenshots}/background-command-work-log.png`,
          element: original.closest("[data-claude-command-inspection]")!,
        }),
      );
    }
  });

  it("renders gemini image replies through the selected environment-remote server (streaming true)", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 160;
    canvas.getContext("2d")!.fillRect(0, 0, 320, 160);
    const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]!), (c) =>
      c.charCodeAt(0),
    );
    const request = vi.fn<typeof import("../../attachments/fileAttachments").fileRequest>(
      async (_environment, _path, _init, query) =>
        query?.source
          ? new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } })
          : new Response(
              JSON.stringify([
                {
                  source: "/repo/chart.png",
                  mimeType: "image/png",
                  width: 320,
                  height: 160,
                  sizeBytes: bytes.length,
                },
              ]),
            ),
    );
    imageTransport.override = request;
    const props = buildProps();
    const threadId = ThreadId.make("inline-image-chat");
    const text = "![Chart](/repo/chart.png)";
    const entry = buildAssistantTimelineEntry({ text, streaming: true });
    const screen = await render(
      <MessagesTimeline
        {...props}
        activeProvider={ProviderDriverKind.make("gemini")}
        activeThreadEnvironmentId={EnvironmentId.make("environment-remote")}
        activeThreadId={threadId}
        isWorking={true}
        activeTurnInProgress={true}
        activeTurnId={entry.message.turnId}
        timelineEntries={[entry]}
      />,
    );
    try {
      await expect.element(page.getByRole("img", { name: "Chart" })).toBeVisible();
      expect(request).toHaveBeenCalledTimes(2);
      for (const [selectedEnvironment, endpoint, , query] of request.mock.calls) {
        expect(selectedEnvironment).toBe("environment-remote");
        expect(endpoint).toBe("/api/chat-images");
        expect(query).toMatchObject({ threadId, messageId: entry.message.id });
      }
      const image = page.getByRole("img", { name: "Chart" }).element() as HTMLImageElement;
      await image.decode();
      const originalSrc = image.src;
      expect(originalSrc).toMatch(/^blob:/);
      const revoke = vi.spyOn(URL, "revokeObjectURL");
      const completed = buildAssistantTimelineEntry({ text });
      await screen.rerender(
        <MessagesTimeline
          {...props}
          activeProvider={ProviderDriverKind.make("codex")}
          activeThreadEnvironmentId={EnvironmentId.make("environment-remote")}
          activeThreadId={threadId}
          timelineEntries={[completed]}
        />,
      );
      await expect.element(page.getByRole("img", { name: "Chart" })).toBeVisible();
      expect(page.getByRole("img", { name: "Chart" }).element()).toBe(image);
      expect(image.src).toBe(originalSrc);
      expect(request).toHaveBeenCalledTimes(2);
      expect(revoke).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Enlarge Chart" }).click();
      expect(props.onImageExpand).toHaveBeenCalledWith({
        images: [{ src: expect.stringMatching(/^blob:/), name: "Chart" }],
        index: 0,
      });
    } finally {
      await screen.unmount();
    }
  });

  it("unmounts the parent's schedule footer while the selected subagent detail is shown", async () => {
    const props = buildProps();
    const threadId = ThreadId.make("parent-schedule-chat");
    const turnId = TurnId.make("parent-schedule-turn");
    const entry = buildSubagentWorkEntry({
      id: "schedule-child-row",
      label: "Schedule isolation worker",
      subagentId: "schedule-child",
      turnId,
      status: "completed",
    });
    setSubagentDetailApi(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [],
      gaps: [],
      truncated: false,
    }));
    const scheduleContext = {
      environmentId: props.activeThreadEnvironmentId,
      threadId,
      provider: null,
      modelSelection: {
        instanceId: ProviderInstanceId.make("schedule-account"),
        model: "gpt-6-astra",
      },
      unavailable: false,
    };
    const screen = await render(
      <MessagesTimeline
        {...props}
        activeThreadId={threadId}
        timelineEntries={[entry]}
        scheduledFollowups={scheduleContext}
      />,
    );
    try {
      await expect
        .element(page.getByRole("region", { name: "Synthetic inline schedules" }))
        .toBeVisible();
      await page.getByRole("button", { name: /^Schedule isolation worker, Done\./ }).click();
      await vi.waitFor(() =>
        expect(document.querySelector("[data-subagent-detail-view]")).not.toBeNull(),
      );
      expect(document.querySelector("[data-timeline-scheduled-followups]")).toBeNull();
      expect(document.body.textContent).not.toContain(`Schedules for ${threadId}`);
    } finally {
      await screen.unmount();
    }
  });

  it("shares one visibility-aware clock across live subagents and leaves terminal timing frozen", async () => {
    let now = Date.parse("2026-04-13T12:01:05.000Z");
    let visibility: DocumentVisibilityState = "visible";
    let nextIntervalId = 1;
    const activeIntervals = new Map<number, () => void>();

    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    vi.spyOn(window, "setInterval").mockImplementation((handler) => {
      const intervalId = nextIntervalId;
      nextIntervalId += 1;
      activeIntervals.set(intervalId, () => handler(undefined));
      return intervalId as unknown as ReturnType<typeof window.setInterval>;
    });
    vi.spyOn(window, "clearInterval").mockImplementation((intervalId) => {
      activeIntervals.delete(Number(intervalId));
    });

    const terminalEntry = {
      id: "subagent-terminal",
      kind: "work" as const,
      createdAt: "2026-04-13T12:00:00.000Z",
      entry: {
        id: "subagent-terminal",
        createdAt: "2026-04-13T12:00:00.000Z",
        label: "Finished worker",
        detail: "Finished objective",
        tone: "info" as const,
        itemType: "collab_agent_tool_call" as const,
        subagent: {
          id: "provider-terminal",
          label: "Finished worker",
          description: "Finished progress",
          status: "completed" as const,
          startedAt: "2026-04-13T12:00:00.000Z",
          completedAt: "2026-04-13T12:00:10.000Z",
        },
      },
    };

    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildLiveSubagentWorkEntry("subagent-live-1", "Live worker one"),
          buildLiveSubagentWorkEntry("subagent-live-2", "Live worker two"),
          terminalEntry,
        ]}
      />,
    );
    let mounted = true;

    try {
      await vi.waitFor(() => {
        expect(document.querySelectorAll('[data-subagent-live-elapsed="true"]')).toHaveLength(2);
        expect(activeIntervals.size).toBe(1);
      });
      const terminalElapsed = document.querySelector<HTMLElement>(
        '[data-subagent-terminal-elapsed="true"]',
      );
      expect(terminalElapsed?.textContent).toBe("10s");

      now += 1_000;
      activeIntervals.values().next().value?.();
      await vi.waitFor(() => {
        expect(
          Array.from(
            document.querySelectorAll<HTMLElement>('[data-subagent-live-elapsed="true"]'),
          ).map((element) => element.textContent),
        ).toEqual(["1m 6s", "1m 6s"]);
      });
      expect(terminalElapsed?.textContent).toBe("10s");

      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(activeIntervals.size).toBe(0);

      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(activeIntervals.size).toBe(1);

      await screen.unmount();
      mounted = false;
      expect(activeIntervals.size).toBe(0);
    } finally {
      if (mounted) await screen.unmount();
    }
  });

  it("opens scoped subagent history from semantic active and terminal rows and restores focus", async () => {
    const threadId = ThreadId.make("cafe-thread-detail-1");
    const activeTurnId = TurnId.make("cafe-turn-active-1");
    const terminalTurnId = TurnId.make("cafe-turn-terminal-1");
    const getThreadTurnSubagentDetail = vi.fn(
      async (_input: { threadId: ThreadId; turnId: TurnId; subagentId: string }) => ({
        provider: ProviderDriverKind.make("codex"),
        messages: [
          {
            key: "assignment",
            role: "user" as const,
            text: "Audit **scoped input** and preserve `safe.md`.",
          },
          {
            key: "progress",
            role: "assistant" as const,
            text: "Progress: the bounded provider transcript is available.",
            omission: {
              tail: "Newest progress remains visible after the middle omission.",
              omittedUtf8Bytes: 2_048,
            },
          },
          {
            key: "result",
            role: "assistant" as const,
            text: "## Result\n\nCompleted **safely** with bounded output.",
          },
        ],
        gaps: [
          {
            afterMessageKey: "assignment",
            omittedMessages: 7,
            omittedUtf8Bytes: 4_096,
          },
        ],
        truncated: true,
      }),
    );
    setSubagentDetailApi(getThreadTurnSubagentDetail);

    const activeEntry = buildSubagentWorkEntry({
      id: "subagent-active-detail",
      label: "Active detail worker",
      subagentId: " codex-child-active-exact ",
      turnId: activeTurnId,
      status: "active",
      description: "Indexing the scoped provider transcript",
      historyId: " history  id-preserved-exactly ",
    });
    const terminalEntry = buildSubagentWorkEntry({
      id: "subagent-terminal-detail",
      label: "Terminal detail worker",
      subagentId: "codex-child-terminal-exact",
      turnId: terminalTurnId,
      status: "completed",
      completedAt: "2026-04-13T12:00:10.000Z",
      description: "Saved terminal lifecycle detail",
    });
    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={threadId}
        timelineEntries={[activeEntry, terminalEntry]}
      />,
    );

    try {
      const activeButton = document.querySelector<HTMLButtonElement>(
        'button[data-subagent-work-row="true"][aria-label^="Active detail worker,"]',
      );
      const terminalButton = document.querySelector<HTMLButtonElement>(
        'button[data-subagent-work-row="true"][aria-label^="Terminal detail worker,"]',
      );
      expect(activeButton).not.toBeNull();
      expect(terminalButton).not.toBeNull();
      expect(activeButton?.type).toBe("button");
      expect(terminalButton?.type).toBe("button");
      expect(activeButton?.getAttribute("aria-label")).toContain("Working");
      expect(terminalButton?.getAttribute("aria-label")).toContain("Done");

      await page.getByRole("button", { name: /^Active detail worker, Working\./ }).click();
      await vi.waitFor(() => {
        expect(getThreadTurnSubagentDetail).toHaveBeenCalledWith({
          threadId,
          turnId: activeTurnId,
          subagentId: " codex-child-active-exact ",
          historyId: " history  id-preserved-exactly ",
        });
      });

      await expect
        .element(page.getByRole("region", { name: "Subagent detail: Active detail worker" }))
        .toBeVisible();
      expect(document.querySelectorAll('[data-subagent-detail-message="user"]')).toHaveLength(1);
      expect(document.querySelectorAll('[data-subagent-detail-message="assistant"]')).toHaveLength(
        2,
      );
      await expect.element(page.getByText("scoped input", { exact: true })).toBeVisible();
      await expect.element(page.getByText("safe.md", { exact: true })).toBeVisible();
      await expect.element(page.getByRole("heading", { name: "Result" })).toBeVisible();
      await expect.element(page.getByText("safely", { exact: true })).toBeVisible();
      await expect.element(page.getByText(/7 intermediate updates omitted/)).toBeVisible();
      await expect.element(page.getByText(/2,048 bytes omitted from the middle/)).toBeVisible();
      await expect.element(page.getByText(/Newest progress remains visible/)).toBeVisible();

      const backButton = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Back to conversation"]',
      );
      await vi.waitFor(() => expect(document.activeElement).toBe(backButton));
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(document.querySelector('[data-subagent-detail-view="true"]')).toBeNull();
        expect(document.activeElement).toBe(activeButton);
      });

      await activeButton!.click();
      await vi.waitFor(() => {
        expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2);
        expect(document.querySelector('[data-subagent-detail-view="true"]')).not.toBeNull();
      });
      await page.getByRole("button", { name: "Back to conversation" }).click();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-subagent-detail-view="true"]')).toBeNull();
        expect(document.activeElement).toBe(activeButton);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("refreshes an open live detail on provider lifecycle revisions", async () => {
    const threadId = ThreadId.make("cafe-thread-live-detail");
    const turnId = TurnId.make("cafe-turn-live-detail");
    const getThreadTurnSubagentDetail = vi.fn(async () => {
      const revision = getThreadTurnSubagentDetail.mock.calls.length;
      return {
        provider: ProviderDriverKind.make("codex"),
        messages: [
          {
            key: `update-${revision}`,
            role: "assistant" as const,
            text: revision === 1 ? "Initial live update" : "Latest live update",
          },
        ],
        gaps: [],
        truncated: false,
      };
    });
    setSubagentDetailApi(getThreadTurnSubagentDetail);
    const props = buildProps();
    const first = buildSubagentWorkEntry({
      id: "subagent-live-detail",
      label: "Live detail worker",
      subagentId: "codex-child-live-detail",
      turnId,
      status: "active",
      updatedAt: "2026-04-13T12:00:01.000Z",
      lifecycleRevision: "sequence:1:first",
    });
    const screen = await render(
      <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[first]} />,
    );

    try {
      await page.getByRole("button", { name: /^Live detail worker, Working\./ }).click();
      await expect.element(page.getByText("Initial live update", { exact: true })).toBeVisible();

      const revised = buildSubagentWorkEntry({
        id: "subagent-live-detail",
        label: "Live detail worker",
        subagentId: "codex-child-live-detail",
        turnId,
        status: "active",
        // Wall-clock timestamps can collide across a burst; the durable
        // lifecycle revision must still invalidate the open transcript.
        updatedAt: "2026-04-13T12:00:01.000Z",
        lifecycleRevision: "sequence:2:second",
      });
      await screen.rerender(
        <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[revised]} />,
      );
      const coalesced = buildSubagentWorkEntry({
        id: "subagent-live-detail",
        label: "Live detail worker",
        subagentId: "codex-child-live-detail",
        turnId,
        status: "active",
        updatedAt: "2026-04-13T12:00:01.000Z",
        lifecycleRevision: "sequence:3:third",
      });
      await screen.rerender(
        <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[coalesced]} />,
      );
      await vi.waitFor(() => expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2), {
        timeout: 2_500,
      });
      await expect.element(page.getByText("Latest live update", { exact: true })).toBeVisible();
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2);
    } finally {
      await screen.unmount();
    }
  });

  it("marks a retained transcript stale and retries after a live refresh fails", async () => {
    const threadId = ThreadId.make("cafe-thread-stale-detail");
    const turnId = TurnId.make("cafe-turn-stale-detail");
    let releaseRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    const getThreadTurnSubagentDetail = vi.fn(async () => {
      const requestNumber = getThreadTurnSubagentDetail.mock.calls.length;
      if (requestNumber === 2) {
        throw new Error("private provider refresh failure");
      }
      if (requestNumber === 3) await retryGate;
      return {
        provider: ProviderDriverKind.make("codex"),
        messages: [
          {
            key: requestNumber === 1 ? "safe-initial" : "safe-recovered",
            role: "assistant" as const,
            text:
              requestNumber === 1
                ? "Last authenticated provider update"
                : "Recovered provider update",
          },
        ],
        gaps: [],
        truncated: false,
      };
    });
    setSubagentDetailApi(getThreadTurnSubagentDetail);
    const props = buildProps();
    const initial = buildSubagentWorkEntry({
      id: "subagent-stale-detail",
      label: "Stale detail worker",
      subagentId: "codex-child-stale-detail",
      turnId,
      status: "active",
      lifecycleRevision: "sequence:1:initial",
    });
    const screen = await render(
      <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[initial]} />,
    );

    try {
      await page.getByRole("button", { name: /^Stale detail worker, Working\./ }).click();
      await expect
        .element(page.getByText("Last authenticated provider update", { exact: true }))
        .toBeVisible();

      const revised = buildSubagentWorkEntry({
        id: "subagent-stale-detail",
        label: "Stale detail worker",
        subagentId: "codex-child-stale-detail",
        turnId,
        status: "active",
        lifecycleRevision: "sequence:2:refresh",
      });
      await screen.rerender(
        <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[revised]} />,
      );

      await vi.waitFor(
        () => {
          expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2);
          expect(
            document.querySelector('[data-subagent-detail-refresh-unavailable="true"]'),
          ).not.toBeNull();
        },
        { timeout: 2_500 },
      );
      await expect
        .element(page.getByText("Last authenticated provider update", { exact: true }))
        .toBeVisible();
      await expect
        .element(
          page.getByText("Couldn’t refresh. Showing the last loaded transcript.", { exact: true }),
        )
        .toBeVisible();
      expect(document.body.textContent).not.toContain("private provider refresh failure");

      await page.getByRole("button", { name: "Retry" }).click();
      await expect.element(page.getByText("Retrying…", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("Last authenticated provider update", { exact: true }))
        .toBeVisible();
      releaseRetry?.();
      await expect
        .element(page.getByText("Recovered provider update", { exact: true }))
        .toBeVisible();
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(3);
      expect(
        document.querySelector('[data-subagent-detail-refresh-unavailable="true"]'),
      ).toBeNull();
      expect(document.body.textContent).not.toContain("Last authenticated provider update");
    } finally {
      releaseRetry?.();
      await screen.unmount();
    }
  });

  it("coalesces Retry behind an in-flight automatic detail refresh", async () => {
    const threadId = ThreadId.make("cafe-thread-overlap-detail");
    const turnId = TurnId.make("cafe-turn-overlap-detail");
    let rejectAutomaticRefresh: ((error: Error) => void) | undefined;
    let rejectTrailingRetry: ((error: Error) => void) | undefined;
    const automaticRefresh = new Promise<never>((_resolve, reject) => {
      rejectAutomaticRefresh = reject;
    });
    const trailingRetry = new Promise<never>((_resolve, reject) => {
      rejectTrailingRetry = reject;
    });
    // Both held rejections are observed by the component, but attach fixture
    // handlers too so a failed assertion cannot leave cleanup rejections
    // unhandled after the view unmounts.
    void automaticRefresh.catch(() => undefined);
    void trailingRetry.catch(() => undefined);
    let readsInFlight = 0;
    let maximumReadsInFlight = 0;
    const getThreadTurnSubagentDetail = vi.fn(async () => {
      const requestNumber = getThreadTurnSubagentDetail.mock.calls.length;
      readsInFlight += 1;
      maximumReadsInFlight = Math.max(maximumReadsInFlight, readsInFlight);
      try {
        if (requestNumber === 1) {
          return {
            provider: ProviderDriverKind.make("codex"),
            messages: [
              {
                key: "safe-overlap-snapshot",
                role: "assistant" as const,
                text: "Safe transcript retained across overlapping refresh requests",
              },
            ],
            gaps: [],
            truncated: false,
          };
        }
        if (requestNumber === 2) throw new Error("first private refresh failure");
        if (requestNumber === 3) return await automaticRefresh;
        if (requestNumber === 4) return await trailingRetry;
        throw new Error("unexpected extra provider history read");
      } finally {
        readsInFlight -= 1;
      }
    });
    setSubagentDetailApi(getThreadTurnSubagentDetail);
    const props = buildProps();
    const entry = (revision: number) =>
      buildSubagentWorkEntry({
        id: "subagent-overlap-detail",
        label: "Overlap detail worker",
        subagentId: "codex-child-overlap-detail",
        turnId,
        status: "active",
        lifecycleRevision: `sequence:${revision}:overlap`,
      });
    const screen = await render(
      <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[entry(1)]} />,
    );

    try {
      await page.getByRole("button", { name: /^Overlap detail worker, Working\./ }).click();
      await expect
        .element(
          page.getByText("Safe transcript retained across overlapping refresh requests", {
            exact: true,
          }),
        )
        .toBeVisible();

      await screen.rerender(
        <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[entry(2)]} />,
      );
      await vi.waitFor(
        () =>
          expect(
            document.querySelector('[data-subagent-detail-refresh-unavailable="true"]'),
          ).not.toBeNull(),
        { timeout: 2_500 },
      );
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2);

      await screen.rerender(
        <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[entry(3)]} />,
      );
      await vi.waitFor(() => expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(3), {
        timeout: 2_500,
      });
      expect(readsInFlight).toBe(1);

      const retry = document.querySelector<HTMLButtonElement>(
        '[data-subagent-detail-retry="true"]',
      );
      expect(retry).not.toBeNull();
      // Two activation events before React commits the retrying state must
      // still collapse into the scheduler's one trailing refresh.
      retry?.click();
      retry?.click();
      await vi.waitFor(() => expect(document.body.textContent).toContain("Retrying…"));
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(3);
      expect(maximumReadsInFlight).toBe(1);

      rejectAutomaticRefresh?.(new Error("automatic private refresh failure"));
      await vi.waitFor(() => expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(4));
      expect(readsInFlight).toBe(1);
      expect(maximumReadsInFlight).toBe(1);
      expect(document.querySelector('[data-subagent-detail-retry="true"]')).toBeNull();

      rejectTrailingRetry?.(new Error("retry private refresh failure"));
      await vi.waitFor(() => {
        expect(readsInFlight).toBe(0);
        expect(document.querySelector('[data-subagent-detail-retry="true"]')).not.toBeNull();
      });
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(4);
      expect(maximumReadsInFlight).toBe(1);
      await expect
        .element(
          page.getByText("Safe transcript retained across overlapping refresh requests", {
            exact: true,
          }),
        )
        .toBeVisible();
      expect(document.body.textContent).not.toContain("private refresh failure");
    } finally {
      rejectAutomaticRefresh?.(new Error("fixture cleanup"));
      rejectTrailingRetry?.(new Error("fixture cleanup"));
      await screen.unmount();
    }
  });

  it("remounts detail state when a controlled selection changes between equal-timestamp workers", async () => {
    const environmentId = EnvironmentId.make("environment-local");
    const threadId = ThreadId.make("cafe-thread-switch-detail");
    const turnId = TurnId.make("cafe-turn-switch-detail");
    const first = buildSubagentWorkEntry({
      id: "subagent-switch-first",
      label: "First detail worker",
      subagentId: "child-switch-first",
      turnId,
      status: "completed",
      completedAt: "2026-04-13T12:00:10.000Z",
    });
    const second = buildSubagentWorkEntry({
      id: "subagent-switch-second",
      label: "Second detail worker",
      subagentId: "child-switch-second",
      turnId,
      status: "completed",
      completedAt: "2026-04-13T12:00:10.000Z",
    });
    const selection = (
      entry: ReturnType<typeof buildSubagentWorkEntry>,
    ): SubagentDetailSelection => ({
      environmentId,
      threadId,
      rowId: entry.entry.id,
      turnId,
      workEntry: entry.entry,
    });
    const getThreadTurnSubagentDetail = vi.fn(async (request: { readonly subagentId: string }) => {
      if (request.subagentId === "child-switch-second") {
        throw new Error("second history is transiently unavailable");
      }
      return {
        provider: ProviderDriverKind.make("codex"),
        messages: [
          {
            key: "first-private-result",
            role: "assistant" as const,
            text: "First worker transcript must not leak into the second selection",
          },
        ],
        gaps: [],
        truncated: false,
      };
    });
    setSubagentDetailApi(getThreadTurnSubagentDetail);
    const props = buildProps();
    const screen = await render(
      <MessagesTimeline
        {...props}
        activeThreadId={threadId}
        timelineEntries={[first, second]}
        selectedSubagent={selection(first)}
        onCloseSubagentDetail={vi.fn()}
      />,
    );

    try {
      await expect
        .element(
          page.getByText("First worker transcript must not leak into the second selection", {
            exact: true,
          }),
        )
        .toBeVisible();

      await screen.rerender(
        <MessagesTimeline
          {...props}
          activeThreadId={threadId}
          timelineEntries={[first, second]}
          selectedSubagent={selection(second)}
          onCloseSubagentDetail={vi.fn()}
        />,
      );

      await vi.waitFor(() => {
        expect(document.querySelector('[data-subagent-detail-unavailable="true"]')).not.toBeNull();
      });
      expect(document.body.textContent).not.toContain(
        "First worker transcript must not leak into the second selection",
      );
      expect(
        document.querySelector('[aria-label="Subagent detail: Second detail worker"]'),
      ).not.toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("does not reinterpret Claude private-use text as Codex citations", async () => {
    const threadId = ThreadId.make("cafe-thread-claude-citations");
    const turnId = TurnId.make("cafe-turn-claude-citations");
    const markerText = "Claude literal \uE200cite\uE202turn4search3\uE201 remains provider text.";
    setSubagentDetailApi(async () => ({
      provider: ProviderDriverKind.make("claudeAgent"),
      messages: [{ key: "claude-private-use", role: "assistant", text: markerText }],
      gaps: [],
      truncated: false,
    }));
    const entry = buildSubagentWorkEntry({
      id: "subagent-claude-citations",
      label: "Claude citation worker",
      subagentId: "claude-child-citation",
      turnId,
      status: "completed",
      completedAt: "2026-04-13T12:00:10.000Z",
    });
    const props = buildProps();
    const screen = await render(
      <MessagesTimeline
        {...props}
        activeProvider={ProviderDriverKind.make("claudeAgent")}
        activeThreadId={threadId}
        timelineEntries={[entry]}
      />,
    );

    try {
      await page.getByRole("button", { name: /^Claude citation worker, Done\./ }).click();
      await vi.waitFor(() => {
        const message = document.querySelector<HTMLElement>(
          '[data-subagent-detail-message="assistant"]',
        );
        expect(message?.textContent).toContain(markerText);
        expect(message?.textContent).not.toContain("Claude literal [1]");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the snapshot subagent roster while excluding lifecycle rows from historical Work Log", async () => {
    const threadId = ThreadId.make("cafe-thread-historical-subagents");
    const turnId = TurnId.make("cafe-turn-historical-subagents");
    const snapshotEntry = buildSubagentWorkEntry({
      id: "snapshot-historical-worker",
      label: "Historical roster worker",
      subagentId: "historical-child-exact",
      turnId,
      status: "completed",
      updatedAt: "2026-04-13T12:00:20.000Z",
      completedAt: "2026-04-13T12:00:20.000Z",
      description: "Complete snapshot description survives bounded paging",
    }).entry;
    const rawLifecycleActivity = {
      id: EventId.make("raw-historical-subagent-start"),
      sequence: 1,
      turnId,
      createdAt: "2026-04-13T12:00:01.000Z",
      kind: "task.started",
      summary: "Subagent started",
      tone: "info" as const,
      payload: {
        taskId: "historical-child-exact",
        taskType: "subagent",
        detail: "Older partial lifecycle page",
        subagent: {
          threadId: "historical-child-exact",
          label: "Historical roster worker",
          status: "active",
          startedAt: "2026-04-13T12:00:01.000Z",
        },
      },
    };
    const getThreadTurnActivityPage = vi.fn(async (input: { offset: number; limit: number }) => ({
      threadId,
      turnId,
      offset: input.offset,
      limit: input.limit,
      totalCount: 1,
      activities: [rawLifecycleActivity],
    }));
    __setEnvironmentApiOverrideForTests(EnvironmentId.make("environment-local"), {
      orchestration: { getThreadTurnActivityPage },
    } as unknown as EnvironmentApi);
    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={threadId}
        timelineEntries={[buildAssistantTimelineEntry({ turnId })]}
        historicalWorkLogSummariesByTurnId={
          new Map([
            [
              turnId,
              {
                turnId,
                previewEntries: [],
                snapshotEntryCount: 0,
                subagentEntries: [snapshotEntry],
              },
            ],
          ])
        }
      />,
    );

    try {
      await expect
        .element(
          page.getByText("Complete snapshot description survives bounded paging", {
            exact: true,
          }),
        )
        .toBeVisible();
      await page.getByRole("button", { name: /Work log/ }).click();
      await vi.waitFor(() => expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => {
        expect(document.querySelector("[data-historical-work-log-row]")).toBeNull();
      });
      expect(
        page.getByText("Complete snapshot description survives bounded paging", { exact: true }),
      ).toBeDefined();
      expect(
        document.body.textContent?.match(/Complete snapshot description survives bounded paging/g),
      ).toHaveLength(1);
    } finally {
      await screen.unmount();
    }
  });

  it("closes subagent history when the owning conversation changes without reusing provider ids", async () => {
    const sourceThreadId = ThreadId.make("cafe-thread-detail-source");
    const destinationThreadId = ThreadId.make("cafe-thread-detail-destination");
    const turnId = TurnId.make("cafe-turn-detail-source");
    const getThreadTurnSubagentDetail = vi.fn(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [
        {
          key: "scoped-result",
          role: "assistant" as const,
          text: "Scoped source-thread result.",
        },
      ],
      gaps: [],
      truncated: false,
    }));
    setSubagentDetailApi(getThreadTurnSubagentDetail);

    const sourceEntry = buildSubagentWorkEntry({
      id: "subagent-scoped-detail",
      label: "Scoped detail worker",
      subagentId: "codex-child-scoped-exact",
      turnId,
      status: "completed",
      completedAt: "2026-04-13T12:00:10.000Z",
    });
    const props = buildProps();
    const screen = await render(
      <MessagesTimeline
        {...props}
        activeThreadId={sourceThreadId}
        timelineEntries={[sourceEntry]}
      />,
    );

    try {
      await page.getByRole("button", { name: /^Scoped detail worker, Done\./ }).click();
      await vi.waitFor(() => {
        expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(1);
        expect(document.querySelector('[data-subagent-detail-view="true"]')).not.toBeNull();
      });

      await screen.rerender(
        <MessagesTimeline {...props} activeThreadId={destinationThreadId} timelineEntries={[]} />,
      );

      expect(document.querySelector('[data-subagent-detail-view="true"]')).toBeNull();
      await vi.waitFor(() => expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(1));
      expect(getThreadTurnSubagentDetail).not.toHaveBeenCalledWith(
        expect.objectContaining({ threadId: destinationThreadId }),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("clears reused history immediately and reads historical children after a parent provider switch", async () => {
    const threadId = ThreadId.make("history-binding-parent");
    const turnId = TurnId.make("history-binding-turn");
    let rejectReplacement!: (error: Error) => void;
    const replacement = new Promise<never>((_resolve, reject) => {
      rejectReplacement = reject;
    });
    // Observe the rejection immediately so assertion cleanup cannot leave a
    // deliberately held request as an unhandled promise rejection.
    void replacement.catch(() => undefined);
    const read = vi.fn(async (input: { historyId?: string | undefined }) => {
      if (input.historyId === "history-two") return replacement;
      return {
        provider: ProviderDriverKind.make("claudeAgent"),
        messages: [{ key: "old", role: "assistant" as const, text: "First exact child history" }],
        gaps: [],
        truncated: false,
      };
    });
    setSubagentDetailApi(read);
    const entry = buildSubagentWorkEntry({
      id: "same-row",
      label: "Historical worker",
      subagentId: "same-child",
      turnId,
      status: "completed",
      historyId: "history-one",
    });
    const base = {
      environmentId: EnvironmentId.make("environment-local"),
      threadId,
      markdownCwd: undefined,
      additionalWorkspaceRoots: [],
      skills: [],
      backButtonRef: createRef<HTMLButtonElement>(),
      onBack: vi.fn(),
    };
    const selection = {
      environmentId: base.environmentId,
      threadId,
      rowId: entry.id,
      turnId,
      workEntry: entry.entry,
    };
    const screen = await render(<SubagentDetailView {...base} selection={selection} />);
    try {
      await expect
        .element(page.getByText("First exact child history", { exact: true }))
        .toBeVisible();
      expect(read).toHaveBeenCalledWith({
        threadId,
        turnId,
        subagentId: "same-child",
        historyId: "history-one",
      });
      await screen.rerender(
        <SubagentDetailView
          {...base}
          selection={{
            ...selection,
            workEntry: {
              ...entry.entry,
              subagent: {
                ...entry.entry.subagent,
                label: "Reused worker",
                historyId: "history-two",
                status: "active",
              },
            },
          }}
        />,
      );
      expect(document.body.textContent).not.toContain("First exact child history");
      await vi.waitFor(() =>
        expect(read).toHaveBeenCalledWith({
          threadId,
          turnId,
          subagentId: "same-child",
          historyId: "history-two",
        }),
      );
      rejectReplacement(new Error("private transport failure"));
      await vi.waitFor(() =>
        expect(document.querySelector('[data-subagent-detail-unavailable="true"]')).not.toBeNull(),
      );
      expect(document.body.textContent).not.toContain("First exact child history");
      expect(document.body.textContent).not.toContain("private transport failure");
    } finally {
      rejectReplacement(new Error("fixture cleanup"));
      await screen.unmount();
    }
  });

  it("keeps completed lifecycle detail and frozen timing when provider history is unavailable", async () => {
    const threadId = ThreadId.make("cafe-thread-unavailable-1");
    const turnId = TurnId.make("cafe-turn-unavailable-1");
    const getThreadTurnSubagentDetail = vi.fn(async () => {
      if (getThreadTurnSubagentDetail.mock.calls.length === 1) {
        throw new Error("private provider transport detail");
      }
      return {
        provider: ProviderDriverKind.make("codex"),
        messages: [
          {
            key: "retried-result",
            role: "assistant" as const,
            text: "Recovered bounded transcript",
          },
        ],
        gaps: [],
        truncated: false,
      };
    });
    setSubagentDetailApi(getThreadTurnSubagentDetail);
    const terminalEntry = buildSubagentWorkEntry({
      id: "subagent-unavailable-detail",
      label: "Unavailable history worker",
      subagentId: "codex-child-unavailable-exact",
      turnId,
      status: "completed",
      startedAt: "2026-04-13T12:00:00.000Z",
      completedAt: "2026-04-13T12:00:10.000Z",
      description: "The saved lifecycle progress remains visible",
      objective: "The durable objective remains visible",
    });
    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={threadId}
        timelineEntries={[terminalEntry]}
      />,
    );

    try {
      await page.getByRole("button", { name: /^Unavailable history worker, Done\./ }).click();
      await vi.waitFor(() => {
        expect(getThreadTurnSubagentDetail).toHaveBeenCalledWith({
          threadId,
          turnId,
          subagentId: "codex-child-unavailable-exact",
        });
        expect(document.querySelector('[data-subagent-detail-unavailable="true"]')).not.toBeNull();
      });

      const detail = document.querySelector<HTMLElement>('[data-subagent-detail-view="true"]');
      expect(detail?.textContent).toContain("The saved lifecycle progress remains visible");
      expect(detail?.textContent).toContain("The durable objective remains visible");
      const elapsed = document.querySelector<HTMLElement>('[data-subagent-detail-elapsed="true"]');
      expect(elapsed?.textContent).toBe("Worked for 10s");
      expect(elapsed?.textContent).toBe("Worked for 10s");
      expect(document.body.textContent).not.toContain("private provider transport detail");

      await page.getByRole("button", { name: "Retry" }).click();
      await expect
        .element(page.getByText("Recovered bounded transcript", { exact: true }))
        .toBeVisible();
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2);
    } finally {
      await screen.unmount();
    }
  });

  it("repins live row resizes at the tail and cancels that repin on review intent", async () => {
    const frameCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frameCallbacks.push(callback);
      return frameCallbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const props = buildProps();
    const entry = buildUserTimelineEntry("conversation tail before a live tool update");
    const screen = await render(<MessagesTimeline {...props} timelineEntries={[entry]} />);

    try {
      frameCallbacks.length = 0;
      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();

      const tailProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | {
            onItemSizeChanged?: (info: {
              size: number;
              previous: number;
              index: number;
              itemKey: string;
              itemData: { id: string };
            }) => void;
          }
        | undefined;
      tailProps?.onItemSizeChanged?.({
        size: 180,
        previous: 90,
        index: 0,
        itemKey: entry.id,
        itemData: entry,
      });

      expect(frameCallbacks).toHaveLength(1);
      frameCallbacks.shift()?.(0);
      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: false });
      expect(scrollToIndexSpy).toHaveBeenCalledWith({
        index: 0,
        animated: false,
        viewPosition: 1,
      });

      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      tailProps?.onItemSizeChanged?.({
        size: 240,
        previous: 180,
        index: 0,
        itemKey: entry.id,
        itemData: entry,
      });
      expect(frameCallbacks).toHaveLength(1);

      const list = document.querySelector("[data-testid='legend-list']");
      list?.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      frameCallbacks.shift()?.(0);

      expect(props.onUserScrollIntent).toHaveBeenCalled();
      expect(scrollToEndSpy).not.toHaveBeenCalled();
      expect(scrollToIndexSpy).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("does not report stale virtualizer scroll state away from the bottom during submit pinning", async () => {
    const requestAnimationFrameSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(1_000);

    const props = buildProps();
    const firstEntry = buildUserTimelineEntry("existing conversation tail");
    const screen = await render(
      <MessagesTimeline {...props} timelineEntries={[firstEntry]} stickToEndRevision={0} />,
    );

    try {
      const nextEntry = {
        ...buildUserTimelineEntry("queued local prompt submitted from the bottom"),
        id: "entry-2",
        message: {
          ...buildUserTimelineEntry("queued local prompt submitted from the bottom").message,
          id: "message-2" as never,
        },
      };

      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={[firstEntry, nextEntry]}
          stickToEndRevision={1}
        />,
      );

      getStateSpy.mockReturnValueOnce({
        isAtEnd: false,
        contentLength: 10_000,
        scroll: 0,
        scrollLength: 400,
      });
      getStateSpy.mockClear();
      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      const lastProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | { onScroll?: React.UIEventHandler<HTMLDivElement> }
        | undefined;
      lastProps?.onScroll?.({} as React.UIEvent<HTMLDivElement>);

      expect(props.onIsAtEndChange).toHaveBeenLastCalledWith(true);
      expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(false);
      expect(getStateSpy).toHaveBeenCalledTimes(1);
      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: false });
      expect(scrollToIndexSpy).toHaveBeenCalledWith({
        index: 1,
        animated: false,
        viewPosition: 1,
      });
      expect(requestAnimationFrameSpy).toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("cancels delayed submit pinning when the user starts reviewing output", async () => {
    let nextFrameId = 1;
    const pendingFrames = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const frameId = nextFrameId++;
      pendingFrames.set(frameId, callback);
      return frameId;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frameId) => {
      pendingFrames.delete(frameId);
    });
    const flushFrames = () => {
      while (pendingFrames.size > 0) {
        const frames = [...pendingFrames.entries()];
        pendingFrames.clear();
        for (const [, callback] of frames) {
          callback(0);
        }
      }
    };

    const props = buildProps();
    const firstEntry = buildUserTimelineEntry("existing conversation tail");
    const screen = await render(
      <MessagesTimeline {...props} timelineEntries={[firstEntry]} stickToEndRevision={0} />,
    );

    try {
      flushFrames();
      const submittedEntry = {
        ...buildUserTimelineEntry("new prompt whose output is starting"),
        id: "entry-2",
        message: {
          ...buildUserTimelineEntry("new prompt whose output is starting").message,
          id: "message-2" as never,
        },
      };
      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={[firstEntry, submittedEntry]}
          stickToEndRevision={1}
        />,
      );

      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      document
        .querySelector("[data-testid='legend-list']")
        ?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
      flushFrames();

      expect(props.onUserScrollIntent).toHaveBeenCalled();
      expect(scrollToEndSpy).not.toHaveBeenCalled();
      expect(scrollToIndexSpy).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("collapses the newest long user message and lets the user expand and re-collapse it", async () => {
    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry(buildLongUserMessageText())]}
      />,
    );

    try {
      const expandButton = page.getByRole("button", { name: "Show full message" });
      await expect.element(expandButton).toBeVisible();
      await expect.element(expandButton).toHaveAttribute("aria-expanded", "false");
      const messageBody = document.querySelector<HTMLElement>("[data-user-message-body='true']");
      expect(messageBody).not.toBeNull();
      const collapsedHeight = messageBody!.getBoundingClientRect().height;
      expect(collapsedHeight).toBeGreaterThan(0);
      expect(messageBody!.scrollHeight).toBeGreaterThan(messageBody!.clientHeight);

      await expandButton.click();

      const collapseButton = page.getByRole("button", { name: "Show less" });
      await expect.element(collapseButton).toBeVisible();
      await expect.element(collapseButton).toHaveAttribute("aria-expanded", "true");

      await vi.waitFor(() => {
        expect(messageBody!.getBoundingClientRect().height).toBeGreaterThan(collapsedHeight);
        expect(messageBody!.clientHeight).toBe(messageBody!.scrollHeight);
      });
      const expandedHeight = messageBody!.getBoundingClientRect().height;

      await collapseButton.click();

      const collapsedAgainButton = page.getByRole("button", { name: "Show full message" });
      await expect.element(collapsedAgainButton).toHaveAttribute("aria-expanded", "false");
      await vi.waitFor(() => {
        expect(messageBody!.getBoundingClientRect().height).toBeLessThan(expandedHeight);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("offers Copy link for a web link and copies its URL", async () => {
    const showContextMenu = vi.fn(
      async (
        _items: readonly unknown[],
        _position?: { x: number; y: number },
      ): Promise<string | null> => "copy-link",
    );
    setNativeContextMenuMock(showContextMenu);
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={ThreadId.make("thread-1")}
        timelineEntries={[
          buildAssistantTimelineEntry({
            text: "Read [the release notes](https://example.com/notes?v=2) before updating.",
          }),
        ]}
      />,
    );

    try {
      const link = await vi.waitFor(() => {
        const element = document.querySelector<HTMLAnchorElement>(
          "[data-chat-copy-region='assistant'] a[href]",
        );
        expect(element).not.toBeNull();
        return element!;
      });
      link.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 50,
        }),
      );
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("https://example.com/notes?v=2");
      });
      const items = showContextMenu.mock.calls[0]?.[0] as unknown as ReadonlyArray<{ id: string }>;
      expect(items.map((item) => item.id)).toEqual(["copy-link", "copy-message"]);

      // Plain message text keeps the message-only menu.
      showContextMenu.mockClear();
      showContextMenu.mockResolvedValue(null);
      link.parentElement?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
      );
      await vi.waitFor(() => expect(showContextMenu).toHaveBeenCalledTimes(1));
      const plainItems = showContextMenu.mock.calls[0]?.[0] as unknown as ReadonlyArray<{
        id: string;
      }>;
      expect(plainItems.map((item) => item.id)).toEqual(["copy-message"]);
      expect(writeText).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("does not open the assistant context menu while text is selected", async () => {
    const showContextMenu = vi.fn(
      async (_items: readonly unknown[], _position?: { x: number; y: number }) =>
        "repair-from-provider-journal",
    );
    setNativeContextMenuMock(showContextMenu);
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      toString: () => "selected assistant text",
    } as Selection);

    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={ThreadId.make("thread-1")}
        timelineEntries={[buildAssistantTimelineEntry()]}
      />,
    );

    try {
      const assistantRegion = document.querySelector("[data-chat-copy-region='assistant']");
      assistantRegion?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 25,
          clientY: 30,
        }),
      );

      expect(showContextMenu).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("lets Markdown file links keep their own context menu inside assistant messages", async () => {
    const showContextMenu = vi.fn(
      async (_items: readonly unknown[], _position?: { x: number; y: number }) => null,
    );
    setNativeContextMenuMock(showContextMenu);

    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={ThreadId.make("thread-1")}
        markdownCwd="/tmp/project"
        workspaceRoot="/tmp/project"
        timelineEntries={[
          buildAssistantTimelineEntry({
            text: "Open [App.tsx](file:///tmp/project/src/App.tsx)",
          }),
        ]}
      />,
    );

    try {
      await vi.waitFor(() => {
        expect(document.querySelector("a.chat-markdown-file-link")).not.toBeNull();
      });
      const link = document.querySelector("a.chat-markdown-file-link");
      link?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 11,
        }),
      );

      await vi.waitFor(() => {
        expect(showContextMenu).toHaveBeenCalledTimes(1);
      });
      const items = showContextMenu.mock.calls[0]?.[0] as unknown as ReadonlyArray<{
        id: string;
      }>;
      const itemIds = items.map((item) => item.id);
      expect(itemIds).toContain("copy-relative");
      expect(itemIds).toContain("copy-full");
      expect(itemIds).not.toContain("repair-from-provider-journal");
    } finally {
      await screen.unmount();
    }
  });
});
