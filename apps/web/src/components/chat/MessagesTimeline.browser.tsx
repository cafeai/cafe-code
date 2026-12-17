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
import { applyInterfaceScalePercent } from "../../interfaceScale";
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
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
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

it("renders template results as text while keeping surrounding Markdown and literal examples", async (context) => {
  const fixture = createPublicSummaryFixture(context);
  const marker =
    '::artifact-template{skill_name="artifact-template-standup" skill_directory="/tmp/private" display_name="Standup" artifact_kind="document"}';
  const text = `See [instructions][guide].\n\n${marker}\n\n~~~md\n${marker}\n~~~\n\n[guide]: https://example.test/guide`;
  await fixture.run(async () => {
    await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildAssistantTimelineEntry({ text })]}
      />,
    );
    const card = document.querySelector('[data-codex-result="template"]');
    expect(card?.textContent).toContain("Standup");
    expect(card?.textContent).toContain("$artifact-template-standup");
    expect(card?.textContent).not.toContain("/tmp/private");
    expect(card?.querySelector("a, button")).toBeNull();
    expect(document.querySelector("pre")?.textContent).toContain(marker);
    expect(page.getByRole("link", { name: "instructions" }).element().getAttribute("href")).toBe(
      "https://example.test/guide",
    );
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

it("keeps a Gemini file link intact across an intervening tool update", async (context) => {
  const fixture = createPublicSummaryFixture(context);
  let phase = "initial-render";
  context.onTestFailed(() => console.info(`Gemini Markdown timeline phase ${phase}`));
  const turnId = TurnId.make("gemini-link-turn");
  const prefix = "assistant:assistant:fixture:runtime:00000000-0000-4000-8000-000000000001";
  const fragment = (index: number, text: string, streaming: boolean) => ({
    ...buildAssistantTimelineEntry({ text, streaming, turnId }).message,
    id: MessageId.make(`${prefix}:segment:${index}`),
    createdAt: `2026-04-13T12:00:0${index * 2 - 1}.000Z`,
  });
  const first = fragment(1, "**[Bridge.lean](file:///Users/example/project/Bridge", false);
  const second = fragment(2, ".lean):** Verified.", true);
  const tool = {
    id: "gemini-link-command",
    turnId,
    createdAt: "2026-04-13T12:00:02.000Z",
    label: "Ran command",
    command: "lake build",
    toolCallId: "gemini-link-command-item",
    itemType: "command_execution" as const,
    tone: "tool" as const,
  };
  const props = {
    ...buildProps(),
    activeProvider: ProviderDriverKind.make("gemini"),
    markdownCwd: "/Users/example/project",
  };
  const timeline = (hasContinuation: boolean) => (
    <MessagesTimeline
      {...props}
      timelineEntries={deriveTimelineEntries(
        hasContinuation ? [first, second] : [first],
        [],
        [tool],
      )}
    />
  );

  await fixture.run(async () => {
    const view = await fixture.render(timeline(false));
    const link = page.getByRole("link", { name: "Bridge.lean", exact: true });
    phase = "partial-link";
    await fixture.own(() => expect.element(link).not.toBeInTheDocument());

    phase = "continuation-render";
    await fixture.own(() => view.rerender(timeline(true)));
    phase = "complete-link";
    await fixture.own(() => expect.element(link).toBeVisible());
    expect(link.element().closest("strong")).not.toBeNull();
    expect(link.elements()).toHaveLength(1);
    phase = "work-log";
    const workLog = document.querySelector('[data-timeline-row-kind="work"]');
    expect(workLog?.textContent).toContain("lake build");
    expect(
      link.element().compareDocumentPosition(workLog!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

it.for([
  {
    item: { type: "mcpToolCall", server: "cafe-code-0123456789abcdef", tool: "list_threads" },
    invocation: 'cafe-code-0123456789abcdef.list_threads: {"state":"active"}',
    heading: "Viewed Cafe Code threads",
    rowLabel: "Viewed Cafe Code threads",
  },
  {
    item: {
      type: "mcpToolCall",
      server: "codex_apps",
      tool: "search_service.web_run",
      arguments: { system2_search_query: [{ q: "Path ORAM" }] },
    },
    invocation: 'codex_apps.search_service.web_run: {"system2_search_query":[{"q":"Path ORAM"}]}',
    heading: "Searched the web",
    rowLabel: "Searched the web - Path ORAM",
  },
  {
    item: {
      type: "mcpToolCall",
      server: "codex_apps",
      tool: "video_understanding.video_view",
      appContext: {
        connectorId: "connector_openai_video_tool",
        appName: "Video Understanding",
        actionName: "video_view",
      },
      arguments: {
        source_ref: "sediment://file_0000000036d482a78e690d713e5a0427",
        start: 0,
        end: 40,
        modalities: ["frames", "audio"],
      },
    },
    invocation:
      'codex_apps.video_understanding.video_view: {"source_ref":"sediment://file_0000000036d482a78e690d713e5a0427","start":0,"end":40,"modalities":["frames","audio"]}',
    heading: "Watched video",
    rowLabel: "Watched video - 0:00–0:40",
  },
  {
    item: {
      type: "mcpToolCall",
      server: "codex_apps",
      tool: "video_understanding.video_view",
      appContext: {
        connectorId: "connector_openai_video_tool",
        appName: "Video Understanding",
        actionName: "video_view",
      },
      arguments: {
        source_ref: "sediment://file_0000000036d482a78e690d713e5a0427",
        start: 24,
        end: 48,
        modalities: ["audio"],
      },
    },
    invocation:
      'codex_apps.video_understanding.video_view: {"source_ref":"sediment://file_0000000036d482a78e690d713e5a0427","start":24,"end":48,"modalities":["audio"]}',
    heading: "Listened to video audio",
    rowLabel: "Listened to video audio - 0:24–0:48",
  },
  {
    item: {
      type: "mcpToolCall",
      server: "codex_apps",
      tool: "video_understanding.get_metadata",
      appContext: {
        connectorId: "connector_openai_video_tool",
        appName: "Video Understanding",
        actionName: "get_metadata",
      },
      arguments: { path: "/tmp/workspace/reference/clip.mp4" },
    },
    invocation:
      'codex_apps.video_understanding.get_metadata: {"path":"/tmp/workspace/reference/clip.mp4"}',
    heading: "Read video metadata",
    rowLabel: "Read video metadata - workspace/reference/clip.mp4",
  },
  {
    item: {
      type: "mcpToolCall",
      server: "cua_repl",
      tool: "js",
      arguments: {},
    },
    invocation: "cua_repl.js",
    heading: "Used computer",
    rowLabel: "Used computer",
  },
  {
    item: {
      type: "mcpToolCall",
      server: "cafe-visualizations-AbCdEfGhIjKlMnOpQrStUv",
      tool: "publish_visualization",
      arguments: { title: "Latency breakdown" },
    },
    invocation:
      'cafe-visualizations-AbCdEfGhIjKlMnOpQrStUv.publish_visualization: {"title":"Latency breakdown"}',
    heading: "Published visualization",
    rowLabel: "Published visualization - Latency breakdown",
  },
])(
  "shows $heading and retains the original MCP invocation in hover details",
  async ({ item, invocation, heading, rowLabel }, context) => {
    const previousLocale = getUiLocale();
    const fixture = createPublicSummaryFixture(context, () => setUiLocale(previousLocale));
    setUiLocale("en");
    const turnId = TurnId.make("cafe-mcp-history-turn");
    const activity: OrchestrationThreadActivity = {
      id: EventId.make("cafe-mcp-history-call"),
      turnId,
      sequence: 1,
      createdAt: MESSAGE_CREATED_AT,
      kind: "tool.completed",
      tone: "tool",
      summary: "MCP tool call completed",
      payload: {
        itemId: "cafe-history-call",
        itemType: "mcp_tool_call",
        title: "MCP tool call",
        status: "completed",
        detail: invocation,
        data: {
          item,
        },
      },
    };
    await fixture.run(async () => {
      await fixture.render(
        <MessagesTimeline
          {...buildProps()}
          workspaceRoot="/tmp/workspace"
          timelineEntries={deriveTimelineEntries([], [], deriveWorkLogEntries([activity], turnId))}
        />,
      );
      const row = page.getByRole("button", { name: rowLabel, exact: true });
      await fixture.own(() => expect.element(row).toBeVisible());
      expect(row.element().textContent).not.toContain("0123456789abcdef");
      expect(row.element().textContent).not.toContain("search_service");
      expect(row.element().textContent).not.toContain("sediment://");
      expect(row.element().textContent).not.toContain("AbCdEfGhIjKlMnOpQrStUv");
      await fixture.own(() => row.hover());
      await fixture.own(() =>
        expect.element(page.getByText(`${heading} - ${invocation}`, { exact: true })).toBeVisible(),
      );
    });
  },
);

it("shows an unconfirmed subagent limit in the primary chat while ordinary work remains folded", async (context) => {
  const previousLocale = getUiLocale();
  const fixture = createPublicSummaryFixture(context, () => setUiLocale(previousLocale));
  setUiLocale("en");
  const turnId = TurnId.make("optional-policy-turn");
  const message = {
    id: MessageId.make("optional-policy-message"),
    role: "user" as const,
    text: "Continue with the current provider",
    turnId,
    createdAt: MESSAGE_CREATED_AT,
    streaming: false,
  };
  const notice: OrchestrationThreadActivity = {
    id: EventId.make("optional-policy-notice"),
    turnId: null,
    sequence: 2,
    createdAt: "2026-04-13T12:00:01.000Z",
    kind: "provider.subagent-limit.not-applied",
    tone: "info",
    summary: "Private native startup description",
    payload: {
      version: 1,
      reason: "support-unconfirmed",
      fallback: "current-provider-policy",
      requestedLimit: 12,
      messageId: message.id,
      intentSequence: 1,
      detail: "Private provider error, configuration and diagnostic JSON",
    },
  };
  const activities = [
    notice,
    { ...notice },
    ...Array.from({ length: 8 }, (_, index): OrchestrationThreadActivity => ({
      id: EventId.make(`optional-policy-work-${index}`),
      turnId,
      sequence: index + 3,
      createdAt: `2026-04-13T12:00:${String(index + 2).padStart(2, "0")}.000Z`,
      kind: "tool.completed",
      tone: "tool",
      summary: `Synthetic command ${index}`,
      payload: {},
    })),
  ];
  await fixture.run(async () => {
    await fixture.render(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={deriveTimelineEntries(
          [message],
          [],
          deriveWorkLogEntries(activities, turnId),
          [],
          activities,
        )}
      />,
    );
    await fixture.own(() =>
      expect
        .element(
          page.getByText(
            "Requested subagent limit: 12. This override was not applied because support could not be confirmed. The chat continues with the current provider policy. Your saved preference is unchanged.",
            { exact: true },
          ),
        )
        .toBeVisible(),
    );
    const warnings = document.querySelectorAll('[data-primary-subagent-limit-warning="true"]');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.closest('[data-timeline-row-kind="work"]')).toBeNull();
    await fixture.own(() =>
      expect.element(page.getByRole("button", { name: /Show .* more/ })).toBeVisible(),
    );
    expect(document.body.textContent).not.toContain("Private");
    expect(document.querySelector("[data-provider-diagnostic]")).toBeNull();
    expect(document.querySelector('[data-message-role="assistant"]')).toBeNull();
  });
});

it("shows exact MCP questions and submitted responses in the primary chat without opening the work log", async (context) => {
  const previousLocale = getUiLocale();
  const fixture = createPublicSummaryFixture(context, () => setUiLocale(previousLocale));
  setUiLocale("en");
  const turnId = TurnId.make("mcp-question-turn");
  const activity: OrchestrationThreadActivity = {
    id: EventId.make("mcp-question-resolution"),
    turnId,
    sequence: 1,
    createdAt: "2026-04-13T12:00:01.000Z",
    kind: "mcp.question.resolved",
    tone: "info",
    summary: "Private question wording",
    payload: {
      version: 2,
      source: "mcp",
      action: "answered",
      questionCount: 2,
      items: [
        {
          question: {
            id: "details",
            header: "Details",
            question: "Which exact text?\nKeep <img data-mcp-exploit> literal.",
          },
          answer: "  Exact answer\n第二行  ",
        },
        {
          question: { id: "choices", header: "Choices", question: "Which two values?" },
          answer: ["First value", "Second value"],
        },
      ],
      rawProviderFields: "Private unrelated provider payload",
    },
  };
  const entries = (activities: OrchestrationThreadActivity[]) =>
    deriveTimelineEntries([], [], deriveWorkLogEntries(activities, turnId), [], activities);

  await fixture.run(async () => {
    const screen = await fixture.render(
      <MessagesTimeline {...buildProps()} timelineEntries={entries([activity])} />,
    );
    await fixture.own(() =>
      expect
        .element(page.getByText("2 questions answered via MCP.", { exact: true }))
        .toBeVisible(),
    );
    const notice = document.querySelector('[data-primary-question-resolution="true"]')!;
    expect(notice.closest('[data-timeline-row-kind="work"]')).toBeNull();
    expect(document.querySelector('[data-message-role="assistant"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Private question wording");
    expect(document.body.textContent).not.toContain("Private unrelated provider payload");
    await fixture.own(() =>
      expect
        .element(
          page.getByText("Which exact text? Keep <img data-mcp-exploit> literal.", { exact: true }),
        )
        .toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Exact answer 第二行", { exact: true })).toBeVisible(),
    );
    expect(page.getByText("Exact answer 第二行", { exact: true }).element().textContent).toBe(
      "  Exact answer\n第二行  ",
    );
    expect(document.querySelector("img[data-mcp-exploit]")).toBeNull();
    await fixture.own(() =>
      expect.element(page.getByText("First value", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Second value", { exact: true })).toBeVisible(),
    );

    const skipped = {
      ...activity,
      id: EventId.make("mcp-question-skipped"),
      sequence: 2,
      createdAt: "2026-04-13T12:00:02.000Z",
      payload: {
        version: 2,
        source: "mcp",
        action: "skipped",
        questionCount: 1,
        items: [
          {
            question: { id: "later", header: "", question: "Which question was skipped?" },
            disposition: "skipped",
          },
        ],
      },
    };
    await fixture.own(() =>
      screen.rerender(
        <MessagesTimeline {...buildProps()} timelineEntries={entries([activity, skipped])} />,
      ),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Question skipped via MCP.", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Which question was skipped?", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Skipped via MCP.", { exact: true })).toBeVisible(),
    );
    const cleared = {
      ...activity,
      id: EventId.make("mcp-question-cleared"),
      sequence: 3,
      createdAt: "2026-04-13T12:00:03.000Z",
      payload: {
        version: 2,
        source: "mcp",
        action: "cleared",
        questionCount: 1,
        items: [
          {
            question: { id: "dismiss", header: "Dismiss", question: "Which question was cleared?" },
            disposition: "dismissed",
          },
        ],
      },
    };
    await fixture.own(() =>
      screen.rerender(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={entries([activity, skipped, cleared, { ...cleared }])}
        />,
      ),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Question cleared via MCP.", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Which question was cleared?", { exact: true })).toBeVisible(),
    );
    await fixture.own(() =>
      expect.element(page.getByText("Cleared via MCP.", { exact: true })).toBeVisible(),
    );
    expect(document.querySelectorAll('[data-primary-question-resolution="true"]')).toHaveLength(3);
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
  ["older", "error", "B"],
  ["all", "success", "B"],
  ["all", "error", "B"],
  ["older", "success", "A"],
  ["older", "error", "A"],
  ["all", "success", "A"],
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

it.each([
  "thread",
  "turn",
  "offset",
  "limit",
  "count",
  "order",
  "duplicate",
  "row-turn",
  "before",
] as const)(
  "refuses historical page %s drift before exposing its retained content",
  async (drift) => {
    const a = historicalOwnerFixture("A");
    const getThreadTurnActivityPage = vi.fn(async (input: HistoryPageInput) => {
      const response = a.response(input);
      if (["order", "duplicate", "row-turn"].includes(drift) && input.limit === 1) return response;
      switch (drift) {
        case "thread":
          return { ...response, threadId: ThreadId.make("foreign-history-thread") };
        case "turn":
          return { ...response, turnId: TurnId.make("foreign-history-turn") };
        case "offset":
          return { ...response, offset: input.offset + 1 };
        case "limit":
          return { ...response, limit: input.limit + 1 };
        case "count":
          return { ...response, totalCount: 0 };
        case "order":
          return { ...response, activities: response.activities.toReversed() };
        case "duplicate":
          return {
            ...response,
            activities: response.activities.map((activity) => ({
              ...activity,
              id: response.activities[0]!.id,
            })),
          };
        case "row-turn":
          return {
            ...response,
            activities: response.activities.map((activity) => ({
              ...activity,
              turnId: TurnId.make("foreign-row-turn"),
            })),
          };
        case "before":
          return {
            ...response,
            before: {
              activityId: response.activities[0]!.id,
              sequence: 1,
              createdAt: response.activities[0]!.createdAt,
            },
          };
      }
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
      expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(
        ["order", "duplicate", "row-turn"].includes(drift) ? 2 : 1,
      );
      expect(document.body.textContent).not.toContain("A received command");
      expect(document.body.textContent).not.toContain("foreign-history");
      await expect.element(page.getByText("Retained final answer.", { exact: true })).toBeVisible();
    } finally {
      await screen.unmount();
      __resetEnvironmentApiOverridesForTests();
    }
  },
);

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

it("shows an accepted Stop without a provider-error badge or private diagnostic reader", async () => {
  const intro = buildAssistantTimelineEntry();
  const turnId = intro.message.turnId!;
  const receipt = {
    id: EventId.make("accepted-stop-receipt"),
    turnId,
    createdAt: "2026-04-13T12:00:01.000Z",
    sequence: 1,
    kind: "provider.turn.interrupt.completed",
    summary: "Provider turn interrupt completed",
    tone: "info" as const,
    payload: {},
  };
  const screen = await render(
    <MessagesTimeline
      {...buildProps()}
      activeProvider={ProviderDriverKind.make("claudeAgent")}
      timelineEntries={deriveTimelineEntries(
        [intro.message],
        [],
        deriveWorkLogEntries([receipt], turnId),
      )}
    />,
  );
  try {
    await expect.element(page.getByText("Response stopped", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain("Provider error");
    expect(document.querySelector("[data-provider-diagnostic]")).toBeNull();
  } finally {
    await screen.unmount();
  }
});

it("keeps a retained provider failure discoverable while historical work and private diagnostics are collapsed", async () => {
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
    await expect.element(page.getByText("Provider error · 1", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain("private");
    expect(getThreadTurnActivityPage).not.toHaveBeenCalled();
    expect(getThreadActivityDiagnostic).not.toHaveBeenCalled();
    await outer.click();
    const inner = page.getByRole("button", {
      name: "Inspect provider diagnostic: Root · Provider error",
      exact: true,
    });
    await expect.element(inner).toHaveAttribute("aria-expanded", "false");
    expect(getThreadActivityDiagnostic).not.toHaveBeenCalled();
    await inner.click();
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
    await expect.element(page.getByText("Provider error · 1", { exact: true })).toBeVisible();
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.textContent).not.toContain("private expanded JSON");
    expect(document.body.textContent).not.toContain("private-native-diagnostic-thread");
  } finally {
    await screen.unmount();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("marks a provider error hidden behind current Work Log overflow without reading private details", async () => {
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
    await expect.element(page.getByText("Provider error · 1", { exact: true })).toBeVisible();
    await expect
      .element(
        page.getByRole("button", {
          name: "Inspect provider diagnostic: Root · Provider error",
          exact: true,
        }),
      )
      .not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("private original error");
    await page.getByRole("button", { name: /Show .* more/ }).click();
    await expect
      .element(
        page.getByRole("button", {
          name: "Inspect provider diagnostic: Root · Provider error",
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

it("retranslates a retained historical page error without restarting the bounded owner query", async () => {
  const locale = getUiLocale();
  setUiLocale("en");
  const threadId = ThreadId.make("locale-history-thread");
  const turnId = TurnId.make("locale-history-turn");
  const getThreadTurnActivityPage = vi.fn(async () => {
    throw new Error("private fixture page detail");
  });
  __setEnvironmentApiOverrideForTests(EnvironmentId.make("environment-local"), {
    orchestration: { getThreadTurnActivityPage },
  } as unknown as EnvironmentApi);
  const screen = await render(
    <MessagesTimeline
      {...buildProps()}
      activeThreadId={threadId}
      timelineEntries={[buildAssistantTimelineEntry({ turnId, text: "Received final answer." })]}
      historicalWorkLogSummariesByTurnId={
        new Map([[turnId, { turnId, previewEntries: [], snapshotEntryCount: 2 }]])
      }
    />,
  );
  try {
    await page.getByRole("button", { name: /Work log/ }).click();
    await expect
      .element(page.getByText("Couldn’t load the work log.", { exact: true }))
      .toBeVisible();
    setUiLocale("ko");
    await expect
      .element(page.getByText("작업 기록을 불러오지 못했습니다.", { exact: true }))
      .toBeVisible();
    expect(getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
    expect(getThreadTurnActivityPage).toHaveBeenCalledWith({
      threadId,
      turnId,
      offset: 0,
      limit: 1,
    });
    expect(document.body.textContent).not.toContain("private fixture page detail");
    await expect.element(page.getByText("Received final answer.", { exact: true })).toBeVisible();
  } finally {
    await screen.unmount();
    __resetEnvironmentApiOverridesForTests();
    setUiLocale(locale);
  }
});

it("shows historical turn settings even when the current provider is different", async () => {
  const turnConfiguration = {
    version: 1 as const,
    provider: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex_original"),
    providerDisplayName: "Original Codex account",
    model: "gpt-6.1-sol",
    modelDisplayName: "GPT-6.1 Sol",
    effort: "ultra",
    fastMode: false,
    runtimeMode: "approval-required" as const,
    interactionMode: "plan" as const,
    settingsSource: "session" as const,
  };
  const entry = {
    id: "old-settings",
    createdAt: MESSAGE_CREATED_AT,
    label: "Turn accepted",
    tone: "info" as const,
    turnConfiguration,
  };
  const view = await render(
    <div style={{ width: 300 }}>
      <MessagesTimeline
        {...buildProps()}
        activeProvider={ProviderDriverKind.make("claudeAgent")}
        timelineEntries={[{ id: entry.id, kind: "work", createdAt: MESSAGE_CREATED_AT, entry }]}
      />
    </div>,
  );
  try {
    await expect
      .element(
        page.getByText(
          "GPT-6.1 Sol · Ultra · Fast off · Original Codex account · Plan · Supervised",
          { exact: true },
        ),
      )
      .toBeVisible();
    const row = document.querySelector<HTMLElement>("[data-turn-configuration-row]")!;
    // Programmatic focus inherits the preceding pointer modality. Exercise
    // actual keyboard navigation, which is what opens the source tooltip.
    const settings = row.querySelector<HTMLElement>("[data-turn-configuration-settings]")!;
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(settings);
    expect(settings.matches(":focus-visible")).toBe(true);
    await expect.element(page.getByText(/^Existing session settings/)).toBeVisible();
    expect(row.textContent).not.toContain("Claude");
    expect(row.textContent).not.toContain("codex_original");
  } finally {
    await view.unmount();
  }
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

it("keeps idle Claude fork actions quiet until message hover or keyboard focus", async () => {
  const onForkMessage = vi.fn();
  const view = await render(
    <MessagesTimeline
      {...buildProps()}
      activeProvider={ProviderDriverKind.make("claudeAgent")}
      onForkMessage={onForkMessage}
      timelineEntries={[buildAssistantTimelineEntry()]}
    />,
  );
  const fork = page.getByRole("button", { name: "Fork from this message", exact: true });
  const button = fork.element();
  await expect.poll(() => getComputedStyle(button).opacity).toBe("0");
  await page.elementLocator(document.querySelector('[data-message-role="assistant"]')!).hover();
  await expect.poll(() => getComputedStyle(button).opacity).toBe("1");
  await page.screenshot({ path: "../../../../../.explorations/claude-fork-hover.png" });
  await page.elementLocator(document.body).hover();
  await expect.poll(() => getComputedStyle(button).opacity).toBe("0");
  // Copy comes first in the real message footer, followed by Fork.
  await userEvent.keyboard("{Tab}{Tab}");
  await expect.element(fork).toHaveFocus();
  await expect.poll(() => getComputedStyle(button).opacity).toBe("1");
  expect(onForkMessage).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(onForkMessage).toHaveBeenCalledExactlyOnceWith(MessageId.make("assistant:item-1"));
  await view.unmount();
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

it("paints live bytes in the existing timeline row and accepts a corrected final message", async (context) => {
  const fixture = createPublicSummaryFixture(context);
  await fixture.run(async () => {
    const props = buildProps();
    const entry = buildAssistantTimelineEntry({ text: "First part", streaming: true });
    const entries = [{ ...entry, id: entry.message.id }];
    const screen = await fixture.render(<MessagesTimeline {...props} timelineEntries={entries} />);
    const live = { ...entry.message, text: "First part and more" };
    await fixture.own(() =>
      screen.rerender(
        <MessagesTimeline {...props} timelineEntries={entries} streamingMessage={live} />,
      ),
    );
    await fixture.own(async () => {
      await expect.element(page.getByText("First part and more")).toBeInTheDocument();
    });
    const final = buildAssistantTimelineEntry({ text: "Corrected final reply" });
    await fixture.own(() =>
      screen.rerender(
        <MessagesTimeline {...props} timelineEntries={[{ ...final, id: final.message.id }]} />,
      ),
    );
    await fixture.own(async () => {
      await expect.element(page.getByText("Corrected final reply")).toBeInTheDocument();
    });
    expect(document.body.textContent).not.toContain(live.text);
  });
});

it.each([80, 100, 130] as const)(
  "keeps short messages compact and hover actions clear of adjacent rows at %i percent",
  async (scale) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1200, 800);
    const wasDark = document.documentElement.classList.contains("dark");
    const previousTheme = localStorage.getItem("cafe-code:theme");
    localStorage.setItem("cafe-code:theme", scale === 80 ? "light" : "dark");
    document.documentElement.classList.toggle("dark", scale !== 80);
    applyInterfaceScalePercent(scale);
    const view = await render(
      <div className="bg-background text-foreground" style={{ width: 900, height: 540 }}>
        <MessagesTimeline
          {...buildProps()}
          activeProvider={ProviderDriverKind.make("claudeAgent")}
          onForkMessage={vi.fn()}
          timelineEntries={[
            buildUserTimelineEntry("Open YouTube and check my subscriber count."),
            buildAssistantTimelineEntry({ text: "I’ll open YouTube and check your channel." }),
            {
              id: "spacing-compaction",
              kind: "work",
              createdAt: "2026-04-13T12:00:02.000Z",
              entry: {
                id: "spacing-compaction",
                createdAt: "2026-04-13T12:00:02.000Z",
                label: "Compacting context",
                tone: "info",
              },
            },
          ]}
        />
      </div>,
    );
    try {
      expect(document.documentElement.classList.contains("dark")).toBe(scale !== 80);
      const user = document.querySelector<HTMLElement>('[data-message-role="user"]')!;
      const body = user.querySelector<HTMLElement>("[data-user-message-body]")!;
      const bubble = body.closest<HTMLElement>(".group")!;
      const assistant = document.querySelector<HTMLElement>('[data-message-role="assistant"]')!;
      const next = document.querySelector<HTMLElement>('[data-timeline-row-kind="work"]')!;
      const userFooter = user.querySelector<HTMLElement>("[data-user-message-footer]")!;
      const assistantFooter = assistant.querySelector<HTMLElement>(
        "[data-assistant-message-footer]",
      )!;
      const bubbleHeight = bubble.getBoundingClientRect().height;
      const assistantHeight = assistant.getBoundingClientRect().height;
      const bubbleStyle = getComputedStyle(bubble);
      const bottomGap = bubble.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
      expect(bottomGap).toBeCloseTo(Number.parseFloat(bubbleStyle.paddingBottom) + 1, 0);
      expect(bottomGap).toBeCloseTo(
        body.getBoundingClientRect().top - bubble.getBoundingClientRect().top,
        0,
      );

      await page.elementLocator(bubble).hover();
      await expect.poll(() => getComputedStyle(userFooter).opacity).toBe("1");
      expect(bubble.getBoundingClientRect().height).toBe(bubbleHeight);
      expect(userFooter.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        assistant.getBoundingClientRect().top,
      );
      // Fractional rem sizes can round adjacent edges by a fraction of a pixel.
      expect(userFooter.getBoundingClientRect().top + 0.1).toBeGreaterThanOrEqual(
        body.getBoundingClientRect().bottom,
      );

      await page.elementLocator(assistant).hover();
      await expect.poll(() => getComputedStyle(assistantFooter).opacity).toBe("1");
      expect(assistant.getBoundingClientRect().height).toBe(assistantHeight);
      expect(assistantFooter.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        next.getBoundingClientRect().top,
      );
      const markdown = assistant.querySelector<HTMLElement>("[data-chat-copy-region]")!;
      const rootSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      expect(
        next.getBoundingClientRect().top - markdown.getBoundingClientRect().bottom,
      ).toBeLessThanOrEqual(rootSize * 2.25);
      await page.screenshot({
        path: `../../../../../.explorations/message-spacing/hover-${scale}.png`,
      });
      await page.elementLocator(document.body).hover();
      const copy = assistantFooter.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy message"]',
      )!;
      copy.focus();
      await expect.poll(() => getComputedStyle(assistantFooter).opacity).toBe("1");
      expect(assistant.getBoundingClientRect().height).toBe(assistantHeight);
    } finally {
      await view.unmount();
      applyInterfaceScalePercent(undefined);
      if (previousTheme === null) localStorage.removeItem("cafe-code:theme");
      else localStorage.setItem("cafe-code:theme", previousTheme);
      document.documentElement.classList.toggle("dark", wasDark);
      await page.viewport(viewport.width, viewport.height);
    }
  },
);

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
    expect(original.textContent).toContain("Failed");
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

  it.each([
    ["codex", "environment-local", false],
    ["codex", "environment-remote", false],
    ["claudeAgent", "environment-local", false],
    ["claudeAgent", "environment-remote", false],
    ["gemini", "environment-remote", true],
    ["grok", "environment-local", false],
    ["grok", "environment-remote", false],
  ] as const)(
    "renders %s image replies through the selected %s server (streaming %s)",
    async (provider, environment, streaming) => {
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
      const entry = buildAssistantTimelineEntry({ text, streaming });
      const screen = await render(
        <MessagesTimeline
          {...props}
          activeProvider={ProviderDriverKind.make(provider)}
          activeThreadEnvironmentId={EnvironmentId.make(environment)}
          activeThreadId={threadId}
          isWorking={streaming}
          activeTurnInProgress={streaming}
          activeTurnId={streaming ? entry.message.turnId : null}
          timelineEntries={[entry]}
        />,
      );
      try {
        await expect.element(page.getByRole("img", { name: "Chart" })).toBeVisible();
        expect(request).toHaveBeenCalledTimes(2);
        for (const [selectedEnvironment, endpoint, , query] of request.mock.calls) {
          expect(selectedEnvironment).toBe(environment);
          expect(endpoint).toBe("/api/chat-images");
          expect(query).toMatchObject({ threadId, messageId: entry.message.id });
        }
        const image = page.getByRole("img", { name: "Chart" }).element() as HTMLImageElement;
        await image.decode();
        const originalSrc = image.src;
        expect(originalSrc).toMatch(/^blob:/);
        const revoke = vi.spyOn(URL, "revokeObjectURL");
        // Current provider is presentation/session selection, not saved-image
        // authority. Exercise both retirement and re-selection without hiding
        // a remount behind a new successful manifest/byte request.
        const completed = streaming ? buildAssistantTimelineEntry({ text }) : entry;
        for (const selectedProvider of [
          provider,
          "grok",
          "axiom",
          "opencode",
          "claudeAgent",
          "codex",
        ]) {
          await screen.rerender(
            <MessagesTimeline
              {...props}
              activeProvider={ProviderDriverKind.make(selectedProvider)}
              activeThreadEnvironmentId={EnvironmentId.make(environment)}
              activeThreadId={threadId}
              timelineEntries={[completed]}
            />,
          );
          await expect.element(page.getByRole("img", { name: "Chart" })).toBeVisible();
          expect(page.getByRole("img", { name: "Chart" }).element()).toBe(image);
          expect(image.src).toBe(originalSrc);
          expect(request).toHaveBeenCalledTimes(2);
          expect(revoke).not.toHaveBeenCalled();
        }
        await page.getByRole("button", { name: "Enlarge Chart" }).click();
        expect(props.onImageExpand).toHaveBeenCalledWith({
          images: [{ src: expect.stringMatching(/^blob:/), name: "Chart" }],
          index: 0,
        });
      } finally {
        await screen.unmount();
      }
    },
  );

  it("mounts inline schedules beneath an empty conversation", async () => {
    const props = buildProps();
    const threadId = ThreadId.make("empty-schedule-chat");
    const screen = await render(
      <MessagesTimeline
        {...props}
        activeThreadId={threadId}
        timelineEntries={[]}
        scheduledFollowups={{
          environmentId: props.activeThreadEnvironmentId,
          threadId,
          provider: null,
          modelSelection: {
            instanceId: ProviderInstanceId.make("schedule-account"),
            model: "gpt-6-astra",
          },
          unavailable: false,
        }}
      />,
    );
    try {
      await expect
        .element(page.getByText("Send a message to start the conversation."))
        .toBeVisible();
      await expect
        .element(page.getByRole("region", { name: "Synthetic inline schedules" }))
        .toBeVisible();
      expect(document.querySelectorAll("[data-timeline-scheduled-followups]")).toHaveLength(1);
    } finally {
      await screen.unmount();
    }
  });

  it("adds the schedule footer without moving a reader who detached from the tail", async () => {
    // Complete the initial alignment frames before clearing the spies. This
    // test observes adding the footer, not the separately tested initial mount.
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(
      (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
    );
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const props = buildProps();
    const threadId = ThreadId.make("detached-schedule-chat");
    const entries = [buildUserTimelineEntry("The earlier message being reviewed")];
    const screen = await render(
      <MessagesTimeline
        {...props}
        activeThreadId={threadId}
        timelineEntries={entries}
        autoFollowTail={false}
      />,
    );
    try {
      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      await screen.rerender(
        <MessagesTimeline
          {...props}
          activeThreadId={threadId}
          timelineEntries={entries}
          autoFollowTail={false}
          scheduledFollowups={{
            environmentId: props.activeThreadEnvironmentId,
            threadId,
            provider: null,
            modelSelection: {
              instanceId: ProviderInstanceId.make("schedule-account"),
              model: "gpt-6-astra",
            },
            unavailable: false,
          }}
        />,
      );
      await expect
        .element(page.getByRole("region", { name: "Synthetic inline schedules" }))
        .toBeVisible();
      expect(legendListPropsSpy.mock.lastCall?.[0].maintainScrollAtEnd).toBe(false);
      expect(scrollToEndSpy).not.toHaveBeenCalled();
      expect(scrollToIndexSpy).not.toHaveBeenCalled();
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

  it("renders activity rows instead of the empty placeholder when a thread has non-message timeline data", async () => {
    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "work-1",
            kind: "work",
            createdAt: "2026-04-13T12:00:00.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-04-13T12:00:00.000Z",
              label: "thinking",
              detail: "Inspecting repository state",
              tone: "thinking",
            },
          },
        ]}
      />,
    );

    try {
      await expect
        .element(page.getByText("Send a message to start the conversation."))
        .not.toBeInTheDocument();
      await expect.element(page.getByText("Thinking - Inspecting repository state")).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("shows a delayed skeleton until an empty chat detail snapshot is conclusive", async () => {
    const props = buildProps();
    const screen = await render(
      <MessagesTimeline {...props} isThreadHistoryHydrating timelineEntries={[]} />,
    );

    try {
      const loadingState = document.querySelector<HTMLElement>(
        '[data-thread-history-loading="true"]',
      );
      expect(loadingState?.getAttribute("role")).toBe("status");
      // Nothing flashes for fast loads: the skeleton waits ~300ms and the
      // short label only appears for waits over ~1.5s.
      expect(document.querySelector('[data-thread-history-skeleton="true"]')).toBeNull();
      await expect
        .element(page.getByText("Send a message to start the conversation."))
        .not.toBeInTheDocument();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-thread-history-skeleton="true"]')).not.toBeNull(),
      );
      // The status text is screen-reader-only until the wait is long enough.
      const label = page.getByText("Loading conversation…", { exact: true }).element();
      expect(label.className).toContain("sr-only");
      await vi.waitFor(() => expect(label.className).not.toContain("sr-only"), {
        timeout: 3_000,
      });
      expect(document.body.textContent).not.toContain("Restoring your conversation");

      await screen.rerender(
        <MessagesTimeline {...props} isThreadHistoryHydrating={false} timelineEntries={[]} />,
      );

      await expect
        .element(page.getByText("Send a message to start the conversation."))
        .toBeVisible();
      expect(document.querySelector('[data-thread-history-loading="true"]')).toBeNull();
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

  it("labels dated final replies and commentary without treating prior finals as live updates", async () => {
    const threadId = ThreadId.make("cafe-thread-dated-detail");
    const turnId = TurnId.make("cafe-turn-dated-detail");
    const priorFinalTimestamp = "2026-04-13T11:15:00.000Z";
    const commentaryTimestamp = "2026-04-13T12:30:00.000Z";
    setSubagentDetailApi(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: [
        {
          key: "prior-final",
          role: "assistant" as const,
          text: "Paused; no owned jobs remain from the earlier turn.",
          phase: "final_answer" as const,
          timestamp: priorFinalTimestamp,
        },
        {
          key: "active-commentary",
          role: "assistant" as const,
          text: "Reviewing the current native recovery boundary.",
          phase: "commentary" as const,
          timestamp: commentaryTimestamp,
        },
      ],
      gaps: [],
      truncated: true,
      historyIncomplete: true,
    }));
    const entry = buildSubagentWorkEntry({
      id: "subagent-dated-detail",
      label: "Dated detail worker",
      subagentId: "codex-child-dated-detail",
      turnId,
      status: "active",
    });
    const screen = await render(
      <MessagesTimeline {...buildProps()} activeThreadId={threadId} timelineEntries={[entry]} />,
    );

    try {
      await page.getByRole("button", { name: /^Dated detail worker, Working\./ }).click();
      await expect
        .element(
          page.getByText("Paused; no owned jobs remain from the earlier turn.", {
            exact: true,
          }),
        )
        .toBeVisible();

      const priorFinal = document.querySelector<HTMLElement>(
        '[data-subagent-detail-message-key="prior-final"]',
      );
      const activeCommentary = document.querySelector<HTMLElement>(
        '[data-subagent-detail-message-key="active-commentary"]',
      );
      expect(priorFinal?.textContent).toContain("Final reply");
      expect(priorFinal?.textContent).not.toContain("Update");
      expect(activeCommentary?.textContent).toContain("Update");
      expect(activeCommentary?.textContent).not.toContain("Final reply");

      const formatter = new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
      const priorFinalTime = priorFinal?.querySelector<HTMLTimeElement>("time");
      const commentaryTime = activeCommentary?.querySelector<HTMLTimeElement>("time");
      expect(priorFinalTime?.dateTime).toBe(priorFinalTimestamp);
      expect(priorFinalTime?.textContent).toBe(formatter.format(new Date(priorFinalTimestamp)));
      expect(commentaryTime?.dateTime).toBe(commentaryTimestamp);
      expect(commentaryTime?.textContent).toBe(formatter.format(new Date(commentaryTimestamp)));

      await expect
        .element(page.getByText("Some messages couldn’t be loaded.", { exact: true }))
        .toBeVisible();
      expect(
        document.querySelector('[data-subagent-detail-history-incomplete="true"]'),
      ).not.toBeNull();
      expect(document.body.textContent).not.toContain("Older messages hidden.");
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

  it("coalesces an initial-history Retry behind an automatic detail refresh", async () => {
    const threadId = ThreadId.make("cafe-thread-initial-overlap-detail");
    const turnId = TurnId.make("cafe-turn-initial-overlap-detail");
    let rejectAutomaticRefresh: ((error: Error) => void) | undefined;
    let rejectTrailingRetry: ((error: Error) => void) | undefined;
    const automaticRefresh = new Promise<never>((_resolve, reject) => {
      rejectAutomaticRefresh = reject;
    });
    const trailingRetry = new Promise<never>((_resolve, reject) => {
      rejectTrailingRetry = reject;
    });
    void automaticRefresh.catch(() => undefined);
    void trailingRetry.catch(() => undefined);
    let readsInFlight = 0;
    let maximumReadsInFlight = 0;
    const getThreadTurnSubagentDetail = vi.fn(async () => {
      const requestNumber = getThreadTurnSubagentDetail.mock.calls.length;
      readsInFlight += 1;
      maximumReadsInFlight = Math.max(maximumReadsInFlight, readsInFlight);
      try {
        if (requestNumber === 1) throw new Error("initial private read failure");
        if (requestNumber === 2) return await automaticRefresh;
        if (requestNumber === 3) return await trailingRetry;
        throw new Error("unexpected extra initial-history read");
      } finally {
        readsInFlight -= 1;
      }
    });
    setSubagentDetailApi(getThreadTurnSubagentDetail);
    const props = buildProps();
    const entry = (revision: number) =>
      buildSubagentWorkEntry({
        id: "subagent-initial-overlap-detail",
        label: "Initial overlap worker",
        subagentId: "codex-child-initial-overlap-detail",
        turnId,
        status: "active",
        lifecycleRevision: `sequence:${revision}:initial-overlap`,
      });
    const screen = await render(
      <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[entry(1)]} />,
    );

    try {
      await page.getByRole("button", { name: /^Initial overlap worker, Working\./ }).click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-subagent-detail-retry="true"]')).not.toBeNull(),
      );
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(1);

      await screen.rerender(
        <MessagesTimeline {...props} activeThreadId={threadId} timelineEntries={[entry(2)]} />,
      );
      await vi.waitFor(() => expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2), {
        timeout: 2_500,
      });
      expect(readsInFlight).toBe(1);

      const retry = document.querySelector<HTMLButtonElement>(
        '[data-subagent-detail-retry="true"]',
      );
      expect(retry).not.toBeNull();
      retry?.click();
      retry?.click();
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("Loading subagent history…"),
      );
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(2);
      expect(maximumReadsInFlight).toBe(1);

      rejectAutomaticRefresh?.(new Error("automatic initial private failure"));
      await vi.waitFor(() => expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(3));
      expect(readsInFlight).toBe(1);
      expect(maximumReadsInFlight).toBe(1);
      expect(document.querySelector('[data-subagent-detail-retry="true"]')).toBeNull();

      rejectTrailingRetry?.(new Error("trailing initial private failure"));
      await vi.waitFor(() => {
        expect(readsInFlight).toBe(0);
        expect(document.querySelector('[data-subagent-detail-retry="true"]')).not.toBeNull();
      });
      expect(getThreadTurnSubagentDetail).toHaveBeenCalledTimes(3);
      expect(maximumReadsInFlight).toBe(1);
      expect(document.body.textContent).not.toContain("private failure");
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

  it("keeps long subagent history internally scrollable without horizontal overflow at 390px", async () => {
    const originalViewport = { height: window.innerHeight, width: window.innerWidth };
    await page.viewport(390, 520);
    const threadId = ThreadId.make("cafe-thread-mobile-1");
    const turnId = TurnId.make("cafe-turn-mobile-1");
    const longMessages = Array.from({ length: 18 }, (_, index) => ({
      key: `message-${index}`,
      role: index === 0 ? ("user" as const) : ("assistant" as const),
      text: `### ${index === 0 ? "Assignment" : `Update ${index}`}\n\n${`Bounded responsive detail ${index} stays readable and wraps inside the chat pane. `.repeat(12)}`,
    }));
    setSubagentDetailApi(async () => ({
      provider: ProviderDriverKind.make("codex"),
      messages: longMessages,
      gaps: [],
      truncated: false,
    }));
    const entry = buildSubagentWorkEntry({
      id: "subagent-mobile-detail",
      label: "Responsive history worker",
      subagentId: "codex-child-mobile-exact",
      turnId,
      status: "active",
      description:
        "A long lifecycle description remains readable while every provider message stays reachable.",
    });
    const host = document.createElement("div");
    Object.assign(host.style, {
      bottom: "0",
      height: "100vh",
      left: "0",
      overflow: "hidden",
      position: "fixed",
      right: "0",
      top: "0",
      width: "100vw",
    });
    document.body.append(host);
    const screen = await render(
      <MessagesTimeline {...buildProps()} activeThreadId={threadId} timelineEntries={[entry]} />,
      { container: host },
    );

    try {
      await page.getByRole("button", { name: /^Responsive history worker, Working\./ }).click();
      await vi.waitFor(() => {
        expect(document.querySelectorAll("[data-subagent-detail-message]")).toHaveLength(
          longMessages.length,
        );
      });

      const detail = document.querySelector<HTMLElement>('[data-subagent-detail-view="true"]');
      const scroller = document.querySelector<HTMLElement>('[data-subagent-detail-scroll="true"]');
      expect(detail).not.toBeNull();
      expect(scroller).not.toBeNull();
      if (!detail || !scroller) throw new Error("Responsive subagent detail did not render");

      expect(getComputedStyle(scroller).overflowY).toBe("auto");
      expect(getComputedStyle(scroller).overflowX).toBe("hidden");
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
      // The detail slides in from the end edge; measure its settled geometry
      // rather than a mid-entrance translate.
      await Promise.all(detail.getAnimations().map((animation) => animation.finished));
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
      const bounds = detail.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(-1);
      expect(bounds.right).toBeLessThanOrEqual(window.innerWidth + 1);
      expect(bounds.top).toBeGreaterThanOrEqual(-1);
      expect(bounds.bottom).toBeLessThanOrEqual(window.innerHeight + 1);

      scroller.scrollTop = scroller.scrollHeight;
      await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      const lastMessage = document.querySelector<HTMLElement>(
        '[data-subagent-detail-message="assistant"]:last-of-type',
      );
      expect(lastMessage).not.toBeNull();
      if (lastMessage) {
        const scrollerBounds = scroller.getBoundingClientRect();
        const lastMessageBounds = lastMessage.getBoundingClientRect();
        expect(lastMessageBounds.bottom).toBeLessThanOrEqual(scrollerBounds.bottom + 1);
      }
    } finally {
      await screen.unmount();
      host.remove();
      await page.viewport(originalViewport.width, originalViewport.height);
    }
  });

  it("snaps to the bottom when timeline rows appear after an initially empty render", async () => {
    const requestAnimationFrameSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const props = buildProps();
    const screen = await render(<MessagesTimeline {...props} timelineEntries={[]} />);

    try {
      await expect
        .element(page.getByText("Send a message to start the conversation."))
        .toBeVisible();

      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={[
            {
              id: "work-1",
              kind: "work",
              createdAt: "2026-04-13T12:00:00.000Z",
              entry: {
                id: "work-1",
                createdAt: "2026-04-13T12:00:00.000Z",
                label: "thinking",
                detail: "Inspecting repository state",
                tone: "thinking",
              },
            },
          ]}
        />,
      );

      await expect.element(page.getByText("Thinking - Inspecting repository state")).toBeVisible();
      expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: false });
      expect(requestAnimationFrameSpy).toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("snaps to the bottom when timeline rows are already present on first render", async () => {
    const requestAnimationFrameSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const props = buildProps();
    const screen = await render(
      <MessagesTimeline
        {...props}
        timelineEntries={[
          {
            id: "work-1",
            kind: "work",
            createdAt: "2026-04-13T12:00:00.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-04-13T12:00:00.000Z",
              label: "thinking",
              detail: "Inspecting repository state",
              tone: "thinking",
            },
          },
        ]}
      />,
    );

    try {
      await expect.element(page.getByText("Thinking - Inspecting repository state")).toBeVisible();
      expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: false });
      expect(requestAnimationFrameSpy).toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("pins appended local messages to the bottom after the submit signal", async () => {
    const requestAnimationFrameSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const props = buildProps();
    const firstEntry = buildUserTimelineEntry("existing conversation tail");
    const screen = await render(
      <MessagesTimeline {...props} timelineEntries={[firstEntry]} stickToEndRevision={0} />,
    );

    try {
      scrollToEndSpy.mockClear();
      const nextEntry = {
        ...buildUserTimelineEntry("new local prompt submitted from the bottom"),
        id: "entry-2",
        message: {
          ...buildUserTimelineEntry("new local prompt submitted from the bottom").message,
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

      await expect
        .element(page.getByText("new local prompt submitted from the bottom"))
        .toBeVisible();
      expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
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

  it("uses data anchoring only while the user is reviewing older content", async () => {
    const props = buildProps();
    const screen = await render(
      <MessagesTimeline
        {...props}
        timelineEntries={[buildUserTimelineEntry("existing conversation tail")]}
      />,
    );

    try {
      const lastProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | { maintainVisibleContentPosition?: unknown }
        | undefined;
      expect(lastProps?.maintainVisibleContentPosition).toEqual({
        data: false,
        size: true,
      });

      await screen.rerender(
        <MessagesTimeline
          {...props}
          autoFollowTail={false}
          timelineEntries={[buildUserTimelineEntry("existing conversation tail")]}
        />,
      );

      const reviewProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | { maintainVisibleContentPosition?: unknown }
        | undefined;
      expect(reviewProps?.maintainVisibleContentPosition).toEqual({
        data: true,
        size: true,
      });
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

  it("controls LegendList tail following from the parent state", async () => {
    const props = buildProps();
    const screen = await render(
      <MessagesTimeline
        {...props}
        autoFollowTail={false}
        timelineEntries={[buildUserTimelineEntry("read older context while output streams")]}
      />,
    );

    try {
      const firstProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | { maintainScrollAtEnd?: boolean; maintainScrollAtEndThreshold?: number }
        | undefined;
      expect(firstProps?.maintainScrollAtEnd).toBe(false);
      expect(firstProps?.maintainScrollAtEndThreshold).toBe(0.01);

      await screen.rerender(
        <MessagesTimeline
          {...props}
          autoFollowTail={true}
          timelineEntries={[buildUserTimelineEntry("read older context while output streams")]}
        />,
      );

      const lastProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | { maintainScrollAtEnd?: boolean }
        | undefined;
      expect(lastProps?.maintainScrollAtEnd).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("does not force-scroll appended streaming rows while tail following is disabled", async () => {
    const requestAnimationFrameSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const props = buildProps();
    const firstEntry = buildUserTimelineEntry("existing conversation tail");
    const screen = await render(
      <MessagesTimeline
        {...props}
        autoFollowTail={false}
        timelineEntries={[firstEntry]}
        isWorking={true}
        activeTurnInProgress={true}
      />,
    );

    try {
      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();

      const streamingEntry = {
        ...buildAssistantTimelineEntry({
          text: "streaming output that should not steal scroll position",
          streaming: true,
        }),
        id: "assistant-entry-streaming",
        message: {
          ...buildAssistantTimelineEntry({
            text: "streaming output that should not steal scroll position",
            streaming: true,
          }).message,
          id: MessageId.make("assistant:item-streaming"),
        },
      };

      await screen.rerender(
        <MessagesTimeline
          {...props}
          autoFollowTail={false}
          timelineEntries={[firstEntry, streamingEntry]}
          isWorking={true}
          activeTurnInProgress={true}
        />,
      );

      await expect
        .element(page.getByText("streaming output that should not steal scroll position"))
        .toBeVisible();
      const lastProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | { maintainScrollAtEnd?: boolean }
        | undefined;
      expect(lastProps?.maintainScrollAtEnd).toBe(false);
      expect(scrollToEndSpy).not.toHaveBeenCalled();
      expect(scrollToIndexSpy).not.toHaveBeenCalled();
      expect(requestAnimationFrameSpy).toHaveBeenCalled();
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

  it("emits scroll diagnostics while submit pinning suppresses stale top scroll reports", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(
      (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
    );
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(1_000);

    const props = buildProps();
    const onDebugScrollEvent = vi.fn();
    const firstEntry = buildUserTimelineEntry("existing conversation tail");
    const screen = await render(
      <MessagesTimeline
        {...props}
        timelineEntries={[firstEntry]}
        stickToEndRevision={0}
        onDebugScrollEvent={onDebugScrollEvent}
      />,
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
          onDebugScrollEvent={onDebugScrollEvent}
        />,
      );

      expect(onDebugScrollEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "MessagesTimeline",
          reason: "submit-stick-immediate",
          metrics: expect.objectContaining({
            rowCount: 2,
            autoFollowTail: true,
            stickToEndRevision: 1,
            submitStickDeadlineRemainingMs: 1_500,
          }),
        }),
      );

      getStateSpy.mockReturnValueOnce({
        isAtEnd: false,
        contentLength: 10_000,
        scroll: 0,
        scrollLength: 400,
      });
      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      const lastProps = legendListPropsSpy.mock.calls.at(-1)?.[0] as
        | { onScroll?: React.UIEventHandler<HTMLDivElement> }
        | undefined;
      lastProps?.onScroll?.({} as React.UIEvent<HTMLDivElement>);

      expect(onDebugScrollEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "scroll-event-ignored-during-submit-stick",
          metrics: expect.objectContaining({
            isAtEnd: false,
            contentLength: 10_000,
            scroll: 0,
            scrollLength: 400,
            remainingScrollDistance: 9_600,
          }),
          details: expect.objectContaining({
            resolvedIsAtEnd: true,
            repinScheduled: true,
          }),
        }),
      );
      expect(onDebugScrollEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "submit-stick-scroll-event-repin",
          details: expect.objectContaining({
            result: "requested",
            targetIndex: 1,
          }),
        }),
      );
      expect(props.onIsAtEndChange).toHaveBeenLastCalledWith(true);
      expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(false);
      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: false });
      expect(scrollToIndexSpy).toHaveBeenCalledWith({
        index: 1,
        animated: false,
        viewPosition: 1,
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps submit pinning active for delayed server row replacement", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(
      (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
    );
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    let nowMs = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const props = buildProps();
    const onDebugScrollEvent = vi.fn();
    const firstEntry = buildUserTimelineEntry("existing conversation tail");
    const submittedEntry = {
      ...buildUserTimelineEntry("queued local prompt submitted from the bottom"),
      id: "entry-2",
      message: {
        ...buildUserTimelineEntry("queued local prompt submitted from the bottom").message,
        id: "message-2" as never,
      },
    };
    const serverAssistantEntry = buildAssistantTimelineEntry({
      text: "server turn acknowledged after a slow projection update",
      streaming: true,
      turnId: TurnId.make("turn-delayed"),
    });
    const screen = await render(
      <MessagesTimeline
        {...props}
        timelineEntries={[firstEntry]}
        stickToEndRevision={0}
        onDebugScrollEvent={onDebugScrollEvent}
      />,
    );

    try {
      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={[firstEntry, submittedEntry]}
          stickToEndRevision={1}
          onDebugScrollEvent={onDebugScrollEvent}
        />,
      );

      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      onDebugScrollEvent.mockClear();
      nowMs = 2_000;

      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={[firstEntry, submittedEntry, serverAssistantEntry]}
          stickToEndRevision={1}
          onDebugScrollEvent={onDebugScrollEvent}
        />,
      );

      expect(scrollToEndSpy).toHaveBeenCalled();
      expect(scrollToIndexSpy).toHaveBeenCalled();
      expect(onDebugScrollEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "submit-stick-row-update",
          metrics: expect.objectContaining({
            submitStickDeadlineRemainingMs: 500,
          }),
          details: expect.objectContaining({
            result: "requested",
          }),
        }),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("reports only upward wheel scrolling as review intent", async () => {
    const props = buildProps();
    const screen = await render(
      <MessagesTimeline
        {...props}
        timelineEntries={[buildUserTimelineEntry("keep position when I intentionally scroll")]}
      />,
    );

    try {
      const list = document.querySelector("[data-testid='legend-list']");
      list?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 120 }));
      expect(props.onUserScrollIntent).not.toHaveBeenCalled();

      list?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));

      expect(props.onUserScrollIntent).toHaveBeenCalled();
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

  it("opens an assistant message context menu without message repair", async () => {
    const threadId = ThreadId.make("thread-1");
    const showContextMenu = vi.fn(
      async (_items: readonly unknown[], _position?: { x: number; y: number }) => null,
    );
    setNativeContextMenuMock(showContextMenu);

    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        activeThreadId={threadId}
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

      await vi.waitFor(() => {
        expect(showContextMenu).toHaveBeenCalledTimes(1);
      });
      expect(showContextMenu).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: "copy-message" })]),
        { x: 25, y: 30 },
      );
      const items = showContextMenu.mock.calls[0]?.[0] as unknown as ReadonlyArray<{ id: string }>;
      expect(items.map((item) => item.id)).not.toContain("repair-from-provider-journal");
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
