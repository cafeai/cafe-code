import "../../index.css";

import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  WORK_LOG_PREVIEW_LIMIT,
  type EnvironmentApi,
  type OrchestrationEvent,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type OrchestrationThreadActivityCursor,
  type OrchestrationThreadTurnActivityPageInput,
  type OrchestrationThreadTurnWorkLogPresenceInput,
  type OrchestrationThreadTurnWorkLogPresenceResult,
  type WorkLogOperationIdentity,
  type WorkLogRange,
} from "@cafecode/contracts";
import { isExcludedWorkLogOperation } from "@cafecode/shared/providerWorkLog";
import { getUiLocale, setUiLocale, uiText } from "@cafecode/shared/i18n";
import type { LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import {
  deriveHistoricalWorkLogSummaries,
  deriveTimelineEntries,
  deriveWorkLogEntries,
} from "../../session-logic";
import { applyOrchestrationEvents, selectThreadByRef, syncServerThreadDetail } from "../../store";
import { MessagesTimeline } from "./MessagesTimeline";
import { createChatViewFixtureRetirement } from "../chatViewFixtureRetirement.test.fixture";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";

// Keep the real timeline, store reducer, derivation, controls and browser input.
// The virtualizer has separate real-list coverage; this deterministic shell
// exposes every derived row so ownership/paging assertions cannot depend on
// unrelated scroll measurement or accidentally inspect an offscreen row.
vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");
  return {
    LegendList: (props: {
      data: Array<{ id: string }>;
      keyExtractor: (item: { id: string }) => string;
      renderItem: (input: { item: { id: string } }) => React.ReactNode;
      ListHeaderComponent?: React.ReactNode;
      ListFooterComponent?: React.ReactNode;
      ref?: React.Ref<LegendListRef>;
    }) => {
      React.useImperativeHandle(
        props.ref,
        () =>
          ({
            scrollToEnd: vi.fn(),
            scrollToIndex: vi.fn(),
            getState: () => ({ isAtEnd: true }),
          }) as unknown as LegendListRef,
      );
      return (
        <div data-earlier-work-list="true">
          {props.ListHeaderComponent}
          {props.data.map((item) => (
            <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
          ))}
          {props.ListFooterComponent}
        </div>
      );
    },
  };
});

type Provider = "codex" | "claudeAgent" | "gemini";
const TURN_ID = TurnId.make("synthetic-long-running-turn");
const BASE_TIME = Date.parse("2026-10-10T12:00:00.000Z");
const time = (sequence: number) => new Date(BASE_TIME + sequence * 1_000).toISOString();

function toolActivity(
  provider: Provider,
  sequence: number,
  label: string,
  itemId: string,
  kind: "tool.updated" | "tool.completed" = "tool.completed",
  failed = false,
): OrchestrationThreadActivity {
  return {
    id: EventId.make(`${itemId}:${sequence}`),
    turnId: TURN_ID,
    sequence,
    createdAt: time(sequence),
    tone: failed ? "error" : "tool",
    kind,
    summary: label,
    payload: {
      itemId,
      itemType: "command_execution",
      status: failed ? "failed" : kind === "tool.completed" ? "completed" : "inProgress",
      title: label,
      data:
        provider === "claudeAgent"
          ? {
              toolName: "Bash",
              commandInspectionVersion: 1,
              inspectionProvider: "claudeAgent",
              input: { description: label, command: `echo ${label}` },
              ...(kind === "tool.completed"
                ? { output: `Synthetic output for ${label}`, outputTruncated: false }
                : {}),
            }
          : { toolCallId: itemId, command: `echo ${label}` },
    },
  };
}

function contextActivity(sequence: number): OrchestrationThreadActivity {
  return {
    id: EventId.make(`synthetic-context-${sequence}`),
    turnId: TURN_ID,
    sequence,
    createdAt: time(sequence),
    tone: "info",
    kind: "context-window.updated",
    summary: "Synthetic context usage",
    payload: { usedTokens: sequence, maxTokens: 200_000 },
  };
}

function eventFor(threadId: ThreadId, activity: OrchestrationThreadActivity): OrchestrationEvent {
  return {
    type: "thread.activity-appended",
    sequence: activity.sequence!,
    eventId: EventId.make(`synthetic-ledger-${activity.sequence}`),
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: activity.createdAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: { threadId, activity },
  };
}

function fixture(
  provider: Provider,
  oldCount = 8,
  owner = "original",
  historicalTurnCount = 0,
  retainConfiguration = false,
) {
  const old = Array.from({ length: oldCount }, (_, index) =>
    toolActivity(
      provider,
      index + 1,
      `${owner} earlier command ${index + 1}`,
      `${owner}-old-${index + 1}`,
    ),
  );
  const hidden = Array.from({ length: 497 }, (_, index) => contextActivity(oldCount + index + 1));
  const recentSequence = oldCount + hidden.length + 1;
  const recent = [
    toolActivity(
      provider,
      recentSequence,
      `${owner} recent command`,
      `${owner}-recent`,
      "tool.updated",
    ),
    toolActivity(provider, recentSequence + 1, `${owner} recent command`, `${owner}-recent`),
  ];
  const configuration: OrchestrationThreadActivity[] = retainConfiguration
    ? [
        {
          id: EventId.make(`${owner}-configuration`),
          turnId: TURN_ID,
          sequence: 0,
          createdAt: time(0),
          tone: "info",
          kind: "provider.turn.configuration",
          summary: "Turn accepted",
          payload: {
            turnConfiguration: {
              version: 1,
              provider,
              providerInstanceId: provider,
              providerDisplayName: "Synthetic provider",
              model: "synthetic-model",
              runtimeMode: DEFAULT_RUNTIME_MODE,
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              settingsSource: "submitted",
            },
          },
        },
      ]
    : [];
  return seedFixture(provider, owner, old, [...configuration, ...old, ...hidden, ...recent], {
    historicalTurnCount,
  });
}

/** The fake server keeps every receipt while the real store retains its bounded tail. */
function seedFixture(
  provider: Provider,
  owner: string,
  old: OrchestrationThreadActivity[],
  allActivities: OrchestrationThreadActivity[],
  { historicalTurnCount = 0, messageTimes = [0, 2, 4, 6, 8] },
) {
  const environmentId = EnvironmentId.make(`earlier-work-${owner}`);
  const threadId = ThreadId.make(`earlier-work-${provider}-${owner}`);
  const thread: OrchestrationThread = {
    id: threadId,
    projectId: null,
    title: "Synthetic long-running chat",
    modelSelection: { instanceId: ProviderInstanceId.make(provider), model: "synthetic-model" },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    createdAt: time(0),
    updatedAt: allActivities.at(-1)?.createdAt ?? time(0),
    archivedAt: null,
    deletedAt: null,
    messages: [
      ...Array.from({ length: historicalTurnCount }, (_, index) => ({
        id: MessageId.make(`${owner}-historical-message-${index}`),
        role: "user" as const,
        text: `Synthetic prior turn ${index}`,
        turnId: TurnId.make(`${owner}-historical-turn-${index}`),
        streaming: false,
        createdAt: time(index - historicalTurnCount - 1),
        updatedAt: time(index - historicalTurnCount - 1),
      })),
      ...messageTimes.map((sequence, index) => ({
        id: MessageId.make(`${owner}-message-${index}`),
        role: index === 0 ? ("user" as const) : ("assistant" as const),
        text: `Synthetic ${owner} message ${index}`,
        turnId: TURN_ID,
        streaming: false,
        createdAt: time(sequence),
        updatedAt: time(sequence),
      })),
    ],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    latestTurn: {
      turnId: TURN_ID,
      state: "running",
      requestedAt: time(0),
      startedAt: time(0),
      completedAt: null,
      assistantMessageId: null,
    },
    session: {
      threadId,
      status: "running",
      providerName: provider,
      providerInstanceId: ProviderInstanceId.make(provider),
      runtimeMode: DEFAULT_RUNTIME_MODE,
      activeTurnId: TURN_ID,
      lastError: null,
      updatedAt: time(0),
    },
  };
  let state = syncServerThreadDetail(
    { activeEnvironmentId: environmentId, environmentStateById: {} },
    thread,
    environmentId,
    0,
  );
  state = applyOrchestrationEvents(
    state,
    allActivities.map((activity) => eventFor(threadId, activity)),
    environmentId,
  );
  const readThread = () => {
    const selected = selectThreadByRef(state, { environmentId, threadId });
    if (!selected) throw new Error("Synthetic thread fixture unavailable");
    return selected;
  };
  const append = (activity: OrchestrationThreadActivity) => {
    allActivities.push(activity);
    state = applyOrchestrationEvents(state, [eventFor(threadId, activity)], environmentId);
    return activity.id;
  };
  return {
    provider,
    environmentId,
    threadId,
    old,
    allActivities,
    readThread,
    append,
    appendHistoricalCommand: (turnId: TurnId) => {
      const sequence = Math.max(...allActivities.map((activity) => activity.sequence ?? 0)) + 1;
      return append({
        ...toolActivity(provider, sequence, "Late historical command", "late-historical-command"),
        turnId,
      });
    },
    appendContexts: (count: number) => {
      const first = Math.max(...allActivities.map((activity) => activity.sequence ?? 0)) + 1;
      const activities = Array.from({ length: count }, (_, index) =>
        contextActivity(first + index),
      );
      allActivities.push(...activities);
      state = applyOrchestrationEvents(
        state,
        activities.map((activity) => eventFor(threadId, activity)),
        environmentId,
      );
    },
  };
}

type Fixture = ReturnType<typeof fixture>;
function precedes(
  activity: OrchestrationThreadActivity,
  before: OrchestrationThreadActivityCursor | undefined,
) {
  if (!before) return true;
  if (activity.sequence !== undefined && before.sequence !== null)
    return activity.sequence < before.sequence;
  return (
    activity.createdAt < before.createdAt ||
    (activity.createdAt === before.createdAt && activity.id < before.activityId)
  );
}

function installApi(data: Fixture, mode: "legacy" | "ranges" = "legacy") {
  const eligibleActivities = (input: {
    turnId: TurnId;
    workRange?: WorkLogRange | undefined;
    before?: OrchestrationThreadActivityCursor | undefined;
    excludeActivityIds?: ReadonlyArray<EventId> | undefined;
    excludeOperations?: ReadonlyArray<WorkLogOperationIdentity> | undefined;
    excludeTurnStartAck?: boolean | undefined;
  }) =>
    data.allActivities.filter(
      (activity) =>
        activity.turnId === input.turnId &&
        (!input.workRange?.startAt || activity.createdAt >= input.workRange.startAt) &&
        (!input.workRange?.endAt || activity.createdAt < input.workRange.endAt) &&
        (activity.kind.startsWith("tool.") ||
          activity.kind === "provider.turn.configuration" ||
          activity.kind === "task.progress") &&
        !(
          input.excludeTurnStartAck &&
          activity.kind === "task.progress" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          "taskId" in activity.payload &&
          activity.payload?.taskId === `codex-turn-start:${input.turnId}`
        ) &&
        precedes(activity, input.before) &&
        !isExcludedWorkLogOperation(activity, input.excludeOperations) &&
        !input.excludeActivityIds?.includes(activity.id),
    );
  const isFailedActivity = (row: OrchestrationThreadActivity) => {
    const payload =
      row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : null;
    const data =
      payload?.data && typeof payload.data === "object" && !Array.isArray(payload.data)
        ? (payload.data as Record<string, unknown>)
        : null;
    const item =
      data?.item && typeof data.item === "object" && !Array.isArray(data.item)
        ? (data.item as Record<string, unknown>)
        : null;
    const rawOutput =
      data?.rawOutput && typeof data.rawOutput === "object" && !Array.isArray(data.rawOutput)
        ? (data.rawOutput as Record<string, unknown>)
        : null;
    return (
      row.tone === "error" ||
      row.kind === "runtime.error" ||
      payload?.status === "failed" ||
      (payload?.itemType === "command_execution" &&
        (item?.status === "failed" ||
          item?.status === "declined" ||
          (typeof item?.exitCode === "number" && item.exitCode !== 0) ||
          (typeof data?.exitCode === "number" && data.exitCode !== 0) ||
          (typeof rawOutput?.exitCode === "number" && rawOutput.exitCode !== 0) ||
          (typeof rawOutput?.exit_code === "number" &&
            Number.isSafeInteger(rawOutput.exit_code) &&
            rawOutput.exit_code !== 0)))
    );
  };
  // Range fixtures have one receipt per command. Only their public summaries
  // can travel with presence, even when all the older detail is available here.
  const failures = (rows: OrchestrationThreadActivity[]) => rows.filter(isFailedActivity).length;
  const getThreadTurnWorkLogPresence = vi.fn(
    async (
      input: OrchestrationThreadTurnWorkLogPresenceInput,
    ): Promise<OrchestrationThreadTurnWorkLogPresenceResult> => ({
      threadId: data.threadId,
      ...(mode === "ranges" ? { workRangeVersion: 1 as const } : {}),
      ...(mode === "ranges" && input.workRanges
        ? {
            workSummaries: input.workRanges.map((lookup) => {
              const rows = eligibleActivities(lookup);
              return {
                ...lookup,
                totalCount: rows.length,
                failedCount: failures(rows),
                preview: rows.slice(-WORK_LOG_PREVIEW_LIMIT).map((row) => ({
                  id: row.id,
                  createdAt: row.createdAt,
                  kind: row.kind,
                  failed: isFailedActivity(row),
                  label: row.summary,
                })),
              };
            }),
          }
        : {}),
      turnIdsWithWorkLog: input.turnIds.filter(
        (turnId) => eligibleActivities({ ...input, turnId }).length > 0,
      ),
    }),
  );
  const validPage = (input: OrchestrationThreadTurnActivityPageInput) => {
    const eligible = eligibleActivities(input);
    const selected = input.failedOnly ? eligible.filter(isFailedActivity) : eligible;
    // Range offsets skip newest operations but each response remains chronological.
    const end = Math.max(0, selected.length - input.offset);
    return {
      threadId: data.threadId,
      turnId: input.turnId,
      offset: input.offset,
      limit: input.limit,
      totalCount: eligible.length,
      activities: input.workRange
        ? selected.slice(Math.max(0, end - input.limit), end)
        : input.before
          ? eligible.slice(-input.limit)
          : eligible.slice(input.offset, input.offset + input.limit),
      ...(input.workRange ? { workRange: input.workRange, failedCount: failures(eligible) } : {}),
      ...(input.failedOnly !== undefined ? { failedOnly: input.failedOnly } : {}),
      ...(input.before ? { before: input.before } : {}),
      ...(input.excludeActivityIds ? { excludeActivityIds: input.excludeActivityIds } : {}),
      ...(input.excludeOperations ? { excludeOperations: input.excludeOperations } : {}),
      ...(input.excludeTurnStartAck !== undefined
        ? { excludeTurnStartAck: input.excludeTurnStartAck }
        : {}),
    };
  };
  const getThreadTurnActivityPage = vi.fn(async (input: OrchestrationThreadTurnActivityPageInput) =>
    validPage(input),
  );
  __setEnvironmentApiOverrideForTests(data.environmentId, {
    orchestration: { getThreadTurnWorkLogPresence, getThreadTurnActivityPage },
  } as unknown as EnvironmentApi);
  return { getThreadTurnWorkLogPresence, getThreadTurnActivityPage, validPage };
}

function TimelineFixture({
  data,
  thread = data.readThread(),
}: {
  data: Fixture;
  thread?: ReturnType<Fixture["readThread"]>;
}) {
  const summary = deriveHistoricalWorkLogSummaries({
    messages: thread.messages,
    activities: thread.activities,
    latestTurnId: thread.latestTurn?.turnId ?? null,
  });
  const entries = deriveTimelineEntries(
    thread.messages,
    [],
    deriveWorkLogEntries(thread.activities, thread.latestTurn?.turnId ?? undefined),
  );
  const props: ComponentProps<typeof MessagesTimeline> = {
    isWorking: false,
    activeTurnInProgress: false,
    activeTurnId: thread.session?.activeTurnId ?? thread.latestTurn?.turnId ?? null,
    activeTurnStartedAt: null,
    listRef: createRef<LegendListRef | null>(),
    timelineEntries: entries,
    historicalWorkLogSummariesByTurnId: summary,
    completionDividerAfterEntryId: null,
    completionSummary: null,
    revertTurnCountByUserMessageId: new Map(),
    onRevertUserMessage: vi.fn(),
    isRevertingCheckpoint: false,
    onImageExpand: vi.fn(),
    activeThreadEnvironmentId: data.environmentId,
    activeProvider: ProviderDriverKind.make(data.provider),
    markdownCwd: undefined,
    timestampFormat: "24-hour",
    workspaceRoot: undefined,
    activeThreadId: data.threadId,
    stickToEndRevision: 0,
    autoFollowTail: false,
    onIsAtEndChange: vi.fn(),
    onUserScrollIntent: vi.fn(),
  };
  return (
    <div className="bg-background text-foreground" style={{ width: "100%", maxWidth: 700 }}>
      <MessagesTimeline {...props} />
    </div>
  );
}

function commandRows(label: string) {
  // Claude uses an inspectable received command; Codex uses an ordinary row.
  // Restrict to actual rendered command controls/text, not snapshot arrays.
  return [...document.querySelectorAll("button")].filter(
    (element) => element.getAttribute("aria-label") === `Inspect command: ${label}`,
  );
}

const fixtureRetirement = createChatViewFixtureRetirement();
beforeEach(async () => {
  fixtureRetirement.assertIdle();
  await page.viewport(1000, 800);
});
afterEach(async () => {
  // Join the exact scoped journey before API/media resets can expose
  // a replacement target to its still-pending native input or page reply.
  await fixtureRetirement.retire();
  __resetEnvironmentApiOverridesForTests();
  applyInterfaceScalePercent(100);
  document.documentElement.classList.remove("dark");
  await cdp().send("Emulation.setEmulatedMedia", { features: [] });
});

describe("Earlier work in a retained current turn", () => {
  it("keeps Show 85 more and the hidden failure above the reply as new commands arrive below it", async (context) => {
    const owner = createScopedBrowserRender(context);
    fixtureRetirement.admit(owner.cleanup);
    // Exactly fill the live window. Appending one more command below the
    // assistant reply evicts the sole failure from the upper 91 commands.
    const upper = Array.from({ length: 91 }, (_, i) =>
      toolActivity(
        "claudeAgent",
        i + 1,
        `Upper ${i + 1}`,
        `upper-${i + 1}`,
        "tool.completed",
        i === 0,
      ),
    );
    const lower = (n: number) => toolActivity("claudeAgent", 492 + n, `Lower ${n}`, `lower-${n}`);
    const data = seedFixture(
      "claudeAgent",
      "split",
      upper,
      [
        ...upper,
        ...Array.from({ length: 401 }, (_, i) => contextActivity(92 + i)),
        ...Array.from({ length: 8 }, (_, i) => lower(i + 1)),
      ],
      { messageTimes: [0, 92] },
    );
    const api = installApi(data, "ranges");
    const upperRange = { startAt: null, endAt: time(92) };
    const showUpper = page.getByRole("button", { name: "Show 85 more", exact: true });
    const showLower = page.getByRole("button", { name: "Show 3 more", exact: true });
    const screen = await owner.render(<TimelineFixture data={data} />);
    const refresh = () =>
      owner.run(() => screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />));
    await owner.run(() => expect.element(showUpper).toBeVisible());
    await owner.run(() =>
      expect.element(page.getByRole("button", { name: "Show 2 more", exact: true })).toBeVisible(),
    );
    expect(data.readThread().activities).toHaveLength(500);
    expect(data.readThread().activities[0]?.id).toBe(upper[0]!.id);
    data.append(lower(9));
    expect(data.readThread().activities[0]?.id).toBe(upper[1]!.id);
    await refresh();

    const checkCards = () =>
      owner.run(() =>
        vi.waitFor(() => {
          const cards = document.querySelectorAll('[data-work-log="true"]');
          expect(cards).toHaveLength(2);
          const divider = page.getByText("Synthetic split message 1", { exact: true }).element();
          expect(
            cards[0]!.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING,
          ).toBeTruthy();
          expect(
            cards[1]!.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_PRECEDING,
          ).toBeTruthy();
          expect(cards[0]!.contains(showUpper.element())).toBe(true);
          expect(cards[1]!.contains(showLower.element())).toBe(true);
          expect(cards[0]!.textContent?.match(/Upper \d+/g)).toEqual(
            upper.slice(-6).map((row) => row.summary),
          );
          expect(cards[1]!.textContent).toContain("Lower 9");
          expect(cards[0]!.querySelector('[data-work-log-failures="true"]')).toBeVisible();
          expect(cards[1]!.querySelector('[data-work-log-failures="true"]')).toBeNull();
          expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
        }),
      );
    await checkCards();
    expect(
      api.getThreadTurnWorkLogPresence.mock.calls.flatMap(([input]) => input.workRanges ?? []),
    ).toContainEqual({ turnId: TURN_ID, workRange: upperRange });

    // Evict the other 90 commands too. The server preview must now recreate
    // the entire card in its original position without fetching any details.
    data.appendContexts(90);
    expect(data.readThread().activities[0]?.sequence).toBe(92);
    await refresh();
    await checkCards();
    expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
    expect(commandRows("Upper 91")).toHaveLength(0);

    // The first explicit click hydrates only the newest 50 upper commands.
    // A second click prepends the missing prefix, including the evicted failure.
    await owner.run(() => showUpper.click());
    const earlier = page.getByRole("button", { name: /^Load earlier/ });
    await owner.run(() => vi.waitFor(() => expect(commandRows("Upper 42")).toHaveLength(1)));
    await owner.run(() => expect.element(earlier).toBeEnabled());
    await owner.run(() =>
      expect.element(page.getByRole("button", { name: /^Expand all/ })).toBeVisible(),
    );
    expect(commandRows("Upper 41")).toHaveLength(0);
    expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
    await owner.run(() => earlier.click());
    await owner.run(() => vi.waitFor(() => expect(commandRows("Upper 1")).toHaveLength(1)));
    expect(api.getThreadTurnActivityPage.mock.calls.map(([input]) => input)).toEqual(
      [0, 50].map((offset) => ({
        threadId: data.threadId,
        turnId: TURN_ID,
        workRange: upperRange,
        offset,
        limit: 50,
      })),
    );
    expect(
      [...document.querySelectorAll('button[aria-label^="Inspect command: Upper "]')].map(
        (button) => button.getAttribute("aria-label"),
      ),
    ).toEqual(upper.map((row) => `Inspect command: ${row.summary}`));
    await owner.run(() => expect.element(showLower).toBeVisible());
  });

  it("opens an evicted Claude Bash failure directly when clicking 1 failed", async (context) => {
    const owner = createScopedBrowserRender(context);
    fixtureRetirement.admit(owner.cleanup);
    const upper = Array.from({ length: 91 }, (_, i) =>
      toolActivity(
        "claudeAgent",
        i + 1,
        `Upper ${i + 1}`,
        `upper-${i + 1}`,
        "tool.completed",
        i === 0,
      ),
    );
    const data = seedFixture(
      "claudeAgent",
      "claude-failure",
      upper,
      [...upper, ...Array.from({ length: 420 }, (_, i) => contextActivity(92 + i))],
      { messageTimes: [0, 92] },
    );
    const api = installApi(data, "ranges");
    await owner.render(<TimelineFixture data={data} />);
    await owner.run(() =>
      expect.element(page.getByRole("button", { name: "1 failed", exact: true })).toBeVisible(),
    );
    expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();

    const failBtn = page.getByRole("button", { name: "1 failed", exact: true });
    await owner.run(() => failBtn.click());
    const upper1Btn = page.getByRole("button", { name: "Inspect command: Upper 1", exact: true });
    await owner.run(() => expect.element(upper1Btn).toBeVisible());
    await owner.run(() => expect.element(upper1Btn).toHaveAttribute("aria-expanded", "true"));
    await owner.run(() => expect.element(failBtn).toHaveAttribute("aria-pressed", "true"));
    await owner.run(() =>
      expect.element(page.getByText("Synthetic output for Upper 1", { exact: true })).toBeVisible(),
    );
    await owner.run(() =>
      expect.element(page.getByText("echo Upper 1", { exact: true })).toBeVisible(),
    );
    expect(page.getByText(/Upper 91/).elements()).toHaveLength(0);
    expect(api.getThreadTurnActivityPage).toHaveBeenCalledExactlyOnceWith({
      threadId: data.threadId,
      turnId: TURN_ID,
      workRange: { startAt: null, endAt: time(92) },
      offset: 0,
      limit: 50,
      failedOnly: true,
    });

    await owner.run(() => failBtn.click());
    await owner.run(() => expect.element(failBtn).toHaveAttribute("aria-pressed", "false"));
    await owner.run(() => expect.element(page.getByText(/Upper 91/).first()).toBeVisible());
    expect(commandRows("Upper 1")).toHaveLength(0);
  });

  it("shows Codex command failure details with zero RPCs when live and one failedOnly RPC when evicted", async (context) => {
    const owner = createScopedBrowserRender(context);
    fixtureRetirement.admit(owner.cleanup);
    const codexFailedCmd = (
      sequence: number,
      command: string,
      detail: string,
    ): OrchestrationThreadActivity => ({
      id: EventId.make(`codex-fail-${sequence}`),
      turnId: TURN_ID,
      sequence,
      createdAt: time(sequence),
      tone: "tool",
      kind: "tool.completed",
      summary: "Ran command",
      payload: {
        itemId: `codex-fail-op-${sequence}`,
        itemType: "command_execution",
        status: "completed",
        data: {
          item: {
            type: "commandExecution",
            command,
            status: "failed",
            exitCode: 1,
            aggregatedOutput: detail,
          },
        },
      },
    });
    const liveOnly = [
      codexFailedCmd(1, "yarn test", "Assertion failed at line 42"),
      toolActivity("codex", 2, "Pass 1", "pass-1"),
      toolActivity("codex", 3, "Pass 2", "pass-2"),
    ];
    const liveData = seedFixture("codex", "codex-live-fail", liveOnly, liveOnly, {
      messageTimes: [0, 4],
    });
    const liveApi = installApi(liveData, "ranges");
    const screen = await owner.render(<TimelineFixture data={liveData} />);
    const liveFailBtn = page.getByRole("button", { name: "1 failed", exact: true });
    await owner.run(() => expect.element(liveFailBtn).toBeVisible());
    await owner.run(() => liveFailBtn.click());
    await owner.run(() =>
      expect.element(page.getByText("Assertion failed at line 42", { exact: true })).toBeVisible(),
    );
    expect(document.querySelector('[data-work-failure-command="true"]')?.textContent).toBe(
      "yarn test",
    );
    expect(document.querySelector('[data-work-failure-exit-code="true"]')?.textContent).toBe(
      "Exit code 1",
    );
    expect(liveApi.getThreadTurnActivityPage).not.toHaveBeenCalled();

    const evictedRows = [
      codexFailedCmd(1, "yarn verify", "Typecheck failed in app.ts"),
      ...Array.from({ length: 79 }, (_, i) =>
        toolActivity("codex", i + 2, `Codex pass ${i + 2}`, `codex-pass-${i + 2}`),
      ),
    ];
    const evictedData = seedFixture(
      "codex",
      "codex-evicted-fail",
      evictedRows,
      [...evictedRows, ...Array.from({ length: 430 }, (_, i) => contextActivity(81 + i))],
      { messageTimes: [0, 81] },
    );
    const evictedApi = installApi(evictedData, "ranges");
    await owner.run(() => screen.rerender(<TimelineFixture data={evictedData} />));
    const evictedFailBtn = page.getByRole("button", { name: "1 failed", exact: true });
    await owner.run(() => expect.element(evictedFailBtn).toBeVisible());
    await owner.run(() => evictedFailBtn.click());
    await owner.run(() =>
      expect.element(page.getByText("Typecheck failed in app.ts", { exact: true })).toBeVisible(),
    );
    expect(document.querySelector('[data-work-failure-command="true"]')?.textContent).toBe(
      "yarn verify",
    );
    expect(document.querySelector('[data-work-failure-exit-code="true"]')?.textContent).toBe(
      "Exit code 1",
    );
    expect(evictedApi.getThreadTurnActivityPage).toHaveBeenCalledExactlyOnceWith({
      threadId: evictedData.threadId,
      turnId: TURN_ID,
      workRange: { startAt: null, endAt: time(81) },
      offset: 0,
      limit: 50,
      failedOnly: true,
    });
  });

  it("shows Gemini snake_case exit_code command output and bare-string file_change failure details", async (context) => {
    const owner = createScopedBrowserRender(context);
    fixtureRetirement.admit(owner.cleanup);
    const geminiRows: OrchestrationThreadActivity[] = [
      {
        id: EventId.make("gemini-cmd-fail-1"),
        turnId: TURN_ID,
        sequence: 1,
        createdAt: time(1),
        tone: "tool",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemId: "call_gemini_127",
          itemType: "command_execution",
          status: "completed",
          detail: "rg -n foo src",
          data: {
            toolCallId: "call_gemini_127",
            kind: "execute",
            command: "rg -n foo src",
            rawOutput: {
              output:
                "Command exited with code 127.\n\nCommand output:\nzsh:1: command not found: rg",
              outputTruncated: false,
              exit_code: 127,
            },
          },
        },
      },
      {
        id: EventId.make("gemini-edit-fail-2"),
        turnId: TURN_ID,
        sequence: 2,
        createdAt: time(2),
        tone: "tool",
        kind: "tool.completed",
        summary: "Changed files",
        payload: {
          itemId: "call_gemini_edit",
          itemType: "file_change",
          status: "failed",
          detail: "/repo/src/engine.rs",
          data: {
            toolCallId: "call_gemini_edit",
            kind: "edit",
            rawOutput: "target content not found in the file",
          },
        },
      },
      toolActivity("gemini", 3, "Pass 1", "gemini-pass-1"),
    ];
    const data = seedFixture("gemini", "gemini-failures", geminiRows, geminiRows, {
      messageTimes: [0, 4],
    });
    installApi(data, "ranges");
    await owner.render(<TimelineFixture data={data} />);

    const failBtn = page.getByRole("button", { name: "2 failed", exact: true });
    await owner.run(() => expect.element(failBtn).toBeVisible());
    await owner.run(() => failBtn.click());
    await owner.run(() =>
      expect
        .element(
          page.getByText(
            "Command exited with code 127.\n\nCommand output:\nzsh:1: command not found: rg",
            { exact: true },
          ),
        )
        .toBeVisible(),
    );
    await owner.run(() =>
      expect
        .element(page.getByText("target content not found in the file", { exact: true }))
        .toBeVisible(),
    );
    expect(document.querySelector('[data-work-failure-exit-code="true"]')?.textContent).toBe(
      "Exit code 127",
    );
  });

  it("reveals a live hidden failure without RPCs and exits failures view via Show N more or Show all", async (context) => {
    const owner = createScopedBrowserRender(context);
    fixtureRetirement.admit(owner.cleanup);
    const eight = Array.from({ length: 8 }, (_, i) =>
      toolActivity("claudeAgent", i + 1, `Cmd ${i + 1}`, `cmd-${i + 1}`, "tool.completed", i === 0),
    );
    const data = seedFixture("claudeAgent", "live-hidden", eight, eight, { messageTimes: [0, 9] });
    const api = installApi(data, "ranges");
    const screen = await owner.render(<TimelineFixture data={data} />);

    const failBtn = page.getByRole("button", { name: "1 failed", exact: true });
    await owner.run(() => expect.element(failBtn).toBeVisible());
    expect(commandRows("Cmd 1")).toHaveLength(0);

    await owner.run(() => failBtn.click());
    await owner.run(() =>
      expect.element(page.getByText("Synthetic output for Cmd 1", { exact: true })).toBeVisible(),
    );
    expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();

    const showMore = page.getByRole("button", { name: "Show 2 more", exact: true });
    await owner.run(() => showMore.click());
    await owner.run(() =>
      expect.element(page.getByRole("button", { name: "Show less", exact: true })).toBeVisible(),
    );
    expect(commandRows("Cmd 1")).toHaveLength(1);
    expect(commandRows("Cmd 8")).toHaveLength(1);

    const small = eight.slice(0, 3);
    const smallData = seedFixture("claudeAgent", "live-small", small, small, {
      messageTimes: [0, 4],
    });
    installApi(smallData, "ranges");
    await owner.run(() => screen.rerender(<TimelineFixture data={smallData} />));
    const smallFailBtn = page.getByRole("button", { name: "1 failed", exact: true });
    await owner.run(() => smallFailBtn.click());
    await owner.run(() =>
      expect.element(page.getByText("Synthetic output for Cmd 1", { exact: true })).toBeVisible(),
    );
    expect(commandRows("Cmd 3")).toHaveLength(0);
    const showAll = page.getByRole("button", { name: "Show all", exact: true });
    await owner.run(() => showAll.click());
    await owner.run(() => expect.element(smallFailBtn).toHaveAttribute("aria-pressed", "false"));
    expect(commandRows("Cmd 3")).toHaveLength(1);
  });

  it("rejects a legacy server page that omits the failedOnly echo instead of displaying passing rows", async (context) => {
    const owner = createScopedBrowserRender(context);
    fixtureRetirement.admit(owner.cleanup);
    const upper = Array.from({ length: 91 }, (_, i) =>
      toolActivity(
        "claudeAgent",
        i + 1,
        `Legacy ${i + 1}`,
        `legacy-${i + 1}`,
        "tool.completed",
        i === 0,
      ),
    );
    const data = seedFixture(
      "claudeAgent",
      "legacy-failed-echo",
      upper,
      [...upper, ...Array.from({ length: 420 }, (_, i) => contextActivity(92 + i))],
      { messageTimes: [0, 92] },
    );
    const api = installApi(data, "ranges");
    api.getThreadTurnActivityPage.mockImplementationOnce(async (input) => {
      const valid = api.validPage(input);
      const { failedOnly: _omitted, ...legacy } = valid;
      return legacy;
    });
    await owner.render(<TimelineFixture data={data} />);
    await owner.run(() => page.getByRole("button", { name: "1 failed", exact: true }).click());
    await owner.run(() =>
      expect.element(page.getByText("Could not load work history.", { exact: true })).toBeVisible(),
    );
    expect(page.getByText(/Legacy 91/).elements()).toHaveLength(0);
    await owner.run(() => page.getByRole("button", { name: "Retry", exact: true }).click());
    await owner.run(() =>
      expect
        .element(page.getByText("Synthetic output for Legacy 1", { exact: true }))
        .toBeVisible(),
    );
  });

  it("discards a delayed failedOnly response after the owning thread changes", async (context) => {
    const owner = createScopedBrowserRender(context);
    fixtureRetirement.admit(owner.cleanup);
    const prevUpper = Array.from({ length: 91 }, (_, i) =>
      toolActivity(
        "claudeAgent",
        i + 1,
        `PrevFail ${i + 1}`,
        `prev-fail-${i + 1}`,
        "tool.completed",
        i === 0,
      ),
    );
    const previous = seedFixture(
      "claudeAgent",
      "prev-fail-owner",
      prevUpper,
      [...prevUpper, ...Array.from({ length: 420 }, (_, i) => contextActivity(92 + i))],
      { messageTimes: [0, 92] },
    );
    const prevApi = installApi(previous, "ranges");

    const nextUpper = Array.from({ length: 91 }, (_, i) =>
      toolActivity(
        "claudeAgent",
        i + 1,
        `NextFail ${i + 1}`,
        `next-fail-${i + 1}`,
        "tool.completed",
        i === 0,
      ),
    );
    const next = seedFixture(
      "claudeAgent",
      "next-fail-owner",
      nextUpper,
      [...nextUpper, ...Array.from({ length: 420 }, (_, i) => contextActivity(92 + i))],
      { messageTimes: [0, 92] },
    );
    const nextApi = installApi(next, "ranges");

    let release: ((value: ReturnType<typeof prevApi.validPage>) => void) | undefined;
    let heldInput: OrchestrationThreadTurnActivityPageInput | undefined;
    let settledHeld = false;
    const settleHeld = () => {
      if (settledHeld || !release || !heldInput) return;
      settledHeld = true;
      release(prevApi.validPage(heldInput));
    };
    context.onTestFinished(settleHeld);
    prevApi.getThreadTurnActivityPage.mockImplementationOnce(
      (input) =>
        new Promise((resolve) => {
          heldInput = input;
          release = resolve;
        }),
    );

    const screen = await owner.render(<TimelineFixture data={previous} />);
    await owner.run(() =>
      expect.element(page.getByRole("button", { name: "1 failed", exact: true })).toBeVisible(),
    );
    await owner.run(() => page.getByRole("button", { name: "1 failed", exact: true }).click());
    await owner.run(() =>
      vi.waitFor(() => expect(prevApi.getThreadTurnActivityPage).toHaveBeenCalledTimes(1)),
    );
    await owner.run(() => screen.rerender(<TimelineFixture data={next} />));
    settleHeld();
    await owner.run(() =>
      expect
        .element(page.getByText("Synthetic next-fail-owner message 0", { exact: true }))
        .toBeVisible(),
    );
    const nextFailBtn = page.getByRole("button", { name: "1 failed", exact: true });
    await owner.run(() => expect.element(nextFailBtn).toBeVisible());
    expect(page.getByText(/PrevFail/).elements()).toHaveLength(0);
    await owner.run(() => nextFailBtn.click());
    await owner.run(() =>
      expect
        .element(page.getByText("Synthetic output for NextFail 1", { exact: true }))
        .toBeVisible(),
    );
    expect(page.getByText(/PrevFail/).elements()).toHaveLength(0);
    expect(nextApi.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
    expect(nextApi.getThreadTurnActivityPage.mock.calls[0]?.[0].threadId).toBe(next.threadId);
  });

  it.each(["claudeAgent", "codex"] as const)(
    "omits duplicate %s snapshots before expansion and reveals work after the complete operation leaves the window",
    async (provider) => {
      const data = fixture(provider, 0, "operation-boundary");
      const older = toolActivity(provider, 1, "Boundary command", "same-operation", "tool.updated");
      const completed = toolActivity(provider, 2, "Boundary command", "same-operation");
      const contexts = Array.from({ length: 500 }, (_, index) => contextActivity(index + 3));
      data.allActivities.splice(
        0,
        data.allActivities.length,
        older,
        completed,
        ...contexts.slice(0, 499),
      );
      const thread = { ...data.readThread(), activities: [completed, ...contexts.slice(0, 499)] };
      const api = installApi(data);
      const screen = await render(<TimelineFixture data={data} thread={thread} />);
      try {
        await vi.waitFor(() => expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1));
        expect(api.getThreadTurnWorkLogPresence.mock.calls[0]?.[0].excludeOperations).toEqual([
          { kind: "tool", id: "same-operation" },
        ]);
        expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
        expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
        data.allActivities.push(contexts[499]!);
        await screen.rerender(
          <TimelineFixture data={data} thread={{ ...thread, activities: contexts }} />,
        );
        const earlier = page.getByRole("button", { name: /^Earlier work/ });
        await expect.element(earlier).toBeVisible();
        expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(2);
        await earlier.click();
        await vi.waitFor(() =>
          expect(
            document.querySelector('[data-historical-work-log-row="expanded"]')?.textContent,
          ).toContain("Boundary command"),
        );
        expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
      } finally {
        await screen.unmount();
      }
    },
  );

  it("invalidates a positive presence receipt when a later snapshot makes its operation inline", async () => {
    const data = fixture("claudeAgent", 0, "late-operation");
    const older = toolActivity("claudeAgent", 1, "Late command", "same-operation", "tool.updated");
    const contexts = Array.from({ length: 500 }, (_, index) => contextActivity(index + 2));
    data.allActivities.splice(0, data.allActivities.length, older, ...contexts);
    const thread = { ...data.readThread(), activities: contexts };
    const api = installApi(data);
    const screen = await render(<TimelineFixture data={data} thread={thread} />);
    try {
      await expect.element(page.getByRole("button", { name: /^Earlier work/ })).toBeVisible();
      const completed = toolActivity("claudeAgent", 502, "Late command", "same-operation");
      data.allActivities.push(completed);
      await screen.rerender(
        <TimelineFixture
          data={data}
          thread={{ ...thread, activities: [...contexts.slice(1), completed] }}
        />,
      );
      await vi.waitFor(() =>
        expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0),
      );
      expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(2);
      expect(api.getThreadTurnWorkLogPresence.mock.calls[1]?.[0].excludeOperations).toEqual([
        { kind: "tool", id: "same-operation" },
      ]);
      expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it.each(["disconnected", "failed"] as const)(
    "keeps an unverified Earlier work section hidden after a %s availability check",
    async (failure) => {
      const data = fixture("codex");
      data.appendContexts(1);
      const api = installApi(data);
      if (failure === "disconnected") __resetEnvironmentApiOverridesForTests();
      else
        api.getThreadTurnWorkLogPresence.mockRejectedValueOnce(
          new Error("private synthetic presence failure"),
        );
      const screen = await render(<TimelineFixture data={data} />);
      try {
        await expect.element(page.getByText("Synthetic original message 0")).toBeVisible();
        if (failure === "failed")
          await vi.waitFor(() =>
            expect(api.getThreadTurnWorkLogPresence.mock.settledResults[0]?.type).toBe("rejected"),
          );
        for (let index = 0; index < 3; index++) {
          data.appendContexts(1);
          await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
          expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
        }
        expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(
          failure === "failed" ? 1 : 0,
        );
        expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
        expect(document.body.textContent).not.toContain("private synthetic presence failure");
      } finally {
        await screen.unmount();
      }
    },
  );

  it("removes an exhausted empty disclosure without displaying its empty message or rediscovering it on context updates", async () => {
    const data = fixture("codex");
    data.appendContexts(1);
    const api = installApi(data);
    api.getThreadTurnActivityPage.mockImplementationOnce(async (input) => ({
      ...api.validPage(input),
      totalCount: 0,
      activities: [],
    }));
    const screen = await render(<TimelineFixture data={data} />);
    const emptyMessages: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node.textContent?.includes("No earlier commands in this page."))
            emptyMessages.push(node.textContent);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await page.getByRole("button", { name: /^Earlier work/ }).click();
      await vi.waitFor(() =>
        expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0),
      );
      for (let index = 0; index < 3; index++) {
        data.appendContexts(1);
        await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      }
      expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
      expect(emptyMessages).toEqual([]);
      expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1);
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
    } finally {
      observer.disconnect();
      await screen.unmount();
    }
  });

  it("keeps a stale empty page hidden while allowing genuinely newly evicted work to be opened", async () => {
    const data = fixture("codex");
    data.appendContexts(1);
    const api = installApi(data);
    let release!: (page: ReturnType<typeof api.validPage>) => void;
    let captured!: OrchestrationThreadTurnActivityPageInput;
    api.getThreadTurnActivityPage.mockImplementationOnce((input) => {
      captured = input;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await page.getByRole("button", { name: /^Earlier work/ }).click();
      await vi.waitFor(() => expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1));
      data.appendContexts(1);
      await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      release({ ...api.validPage(captured), totalCount: 0, activities: [] });
      await vi.waitFor(() =>
        expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0),
      );
      data.appendContexts(1);
      await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);

      // Context receipts now actually evict the command that was still inline
      // at the captured empty range. That new history must remain accessible.
      data.appendContexts(500);
      await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      const earlier = page.getByRole("button", { name: /^Earlier work/ });
      await expect.element(earlier).toHaveAttribute("aria-expanded", "false");
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
      await earlier.click();
      await expect.element(page.getByText(/original recent command/).first()).toBeVisible();
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(2);
    } finally {
      if (captured) release?.({ ...api.validPage(captured), totalCount: 0, activities: [] });
      await screen.unmount();
    }
  });

  it.each(["codex", "claudeAgent"] as const)(
    "does not rediscover an empty %s log from turn settings retained before the live window",
    async (provider) => {
      const data = fixture(provider, 0, "retained-only", 0, true);
      data.appendContexts(2);
      if (provider === "codex") {
        // This separate persisted receipt has already left the real store
        // window. Excluding the retained settings id alone cannot remove it.
        data.allActivities.unshift({
          ...contextActivity(0),
          id: EventId.make("evicted-turn-start-ack"),
          kind: "task.progress",
          payload: { taskId: `codex-turn-start:${TURN_ID}` },
        });
      }
      const api = installApi(data);
      const screen = await render(<TimelineFixture data={data} />);
      try {
        await vi.waitFor(() => expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1));
        expect(api.getThreadTurnWorkLogPresence.mock.calls[0]?.[0]).toMatchObject({
          before: { sequence: 2 },
          excludeActivityIds: ["retained-only-configuration"],
          ...(provider === "codex" ? { excludeTurnStartAck: true } : {}),
        });
        await expect.element(page.getByText("Synthetic retained-only message 0")).toBeVisible();
        expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
        for (let index = 0; index < 8; index++) {
          data.appendContexts(1);
          await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
        }
        expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
        expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1);
        expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
      } finally {
        await screen.unmount();
      }
    },
  );

  it("still reads evicted commands while excluding already-inline retained settings", async () => {
    const data = fixture("codex", 8, "retained-and-evicted", 0, true);
    data.appendContexts(1);
    const api = installApi(data);
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await page.getByRole("button", { name: /^Earlier work/ }).click();
      await expect
        .element(page.getByText(/retained-and-evicted earlier command 7/).first())
        .toBeVisible();
      expect(api.getThreadTurnActivityPage.mock.calls[0]?.[0].excludeActivityIds).toEqual([
        "retained-and-evicted-configuration",
      ]);
      await page.getByRole("button", { name: "Show older", exact: true }).click();
      await expect
        .element(page.getByText(/retained-and-evicted earlier command 1/).first())
        .toBeVisible();
      expect(
        api.getThreadTurnActivityPage.mock.calls.every(
          ([input]) => input.excludeActivityIds?.[0] === "retained-and-evicted-configuration",
        ),
      ).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("rechecks positive earlier-work presence when received settings replace its only saved receipt", async () => {
    const data = fixture("codex", 0, "late-settings", 0, true);
    data.appendContexts(2);
    data.allActivities.unshift({
      ...contextActivity(0),
      id: EventId.make("late-settings-start-ack"),
      kind: "task.progress",
      payload: { taskId: `codex-turn-start:${TURN_ID}` },
    });
    const thread = data.readThread();
    const withoutSettings = {
      ...thread,
      activities: thread.activities.filter(
        (activity) => activity.kind !== "provider.turn.configuration",
      ),
    };
    const api = installApi(data);
    const screen = await render(<TimelineFixture data={data} thread={withoutSettings} />);
    try {
      await expect.element(page.getByRole("button", { name: /^Earlier work/ })).toBeVisible();
      expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1);

      // The settings arrive after a positive availability result. They now
      // replace the saved ACK, so its old positive cannot keep an empty row
      // visible until the user clicks it.
      await screen.rerender(<TimelineFixture data={data} thread={thread} />);
      await vi.waitFor(() =>
        expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0),
      );
      expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(2);
      expect(api.getThreadTurnWorkLogPresence.mock.calls[1]?.[0]).toMatchObject({
        excludeActivityIds: ["late-settings-configuration"],
        excludeTurnStartAck: true,
      });
      data.appendContexts(1);
      await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      expect(page.getByRole("button", { name: /^Earlier work/ }).elements()).toHaveLength(0);
      expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(2);
      expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it.each(["codex", "claudeAgent"] as const)(
    "recovers evicted %s commands through the real 500-row store window without duplicating recent work",
    async (provider) => {
      const data = fixture(provider);
      const api = installApi(data);
      expect(data.allActivities).toHaveLength(507);
      expect(data.readThread().activities).toHaveLength(500);
      expect(data.readThread().messages).toHaveLength(5);
      expect(data.readThread().activities.some((activity) => activity.id === data.old[6]?.id)).toBe(
        false,
      );
      const screen = await render(<TimelineFixture data={data} />);
      try {
        const earlier = page.getByRole("button", { name: /^Earlier work/ });
        await expect.element(earlier).toHaveAttribute("aria-expanded", "false");
        expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
        await earlier.click();
        await expect.element(earlier).toHaveAttribute("aria-expanded", "true");
        await expect.element(page.getByText(/original earlier command 7/).first()).toBeVisible();
        expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
        expect(api.getThreadTurnActivityPage.mock.calls[0]?.[0]).toMatchObject({
          threadId: data.threadId,
          turnId: TURN_ID,
          offset: 0,
          limit: 6,
          before: { sequence: 8, activityId: data.old[7]!.id },
        });
        expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1);
        expect(
          api.getThreadTurnWorkLogPresence.mock.calls.every(
            ([input]) => input.turnIds.length === 1 && input.before !== undefined,
          ),
        ).toBe(true);
        if (provider === "claudeAgent")
          expect(commandRows("original recent command")).toHaveLength(1);
        else expect(page.getByText(/original recent command/).elements()).toHaveLength(1);
        await page.getByRole("button", { name: "Show older", exact: true }).click();
        await expect.element(page.getByText(/original earlier command 1/).first()).toBeVisible();
        expect(api.getThreadTurnActivityPage.mock.calls[1]?.[0]).toMatchObject({
          offset: 0,
          limit: 24,
          before: { sequence: 2, activityId: data.old[1]!.id },
        });
        await page.getByRole("button", { name: "Recent", exact: true }).click();
        await expect.element(earlier).toHaveAttribute("aria-expanded", "true");
        await expect.element(page.getByText(/original earlier command 7/).first()).toBeVisible();
        expect(page.getByText(/original earlier command 1/).elements()).toHaveLength(0);
        expect(api.getThreadTurnActivityPage.mock.calls[2]?.[0]).toMatchObject({
          offset: 0,
          limit: 6,
          before: { sequence: 8, activityId: data.old[7]!.id },
        });
        const openedDisclosure = earlier.element();
        data.appendContexts(500);
        await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
        await expect.element(earlier).toHaveAttribute("aria-expanded", "true");
        expect(earlier.element()).toBe(openedDisclosure);
        await expect.element(page.getByText(/original earlier command 7/).first()).toBeVisible();
        expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1);
        expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(3);
      } finally {
        await screen.unmount();
      }
    },
  );

  it("loads chronological earlier pages explicitly while retaining the received recent operation once", async () => {
    const data = fixture("claudeAgent", 36);
    const api = installApi(data);
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await page.getByRole("button", { name: /^Earlier work/ }).click();
      await expect
        .element(page.getByRole("button", { name: "Inspect command: original earlier command 35" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Show older", exact: true }).click();
      await expect
        .element(
          page.getByRole("button", {
            name: "Inspect command: original earlier command 6",
            exact: true,
          }),
        )
        .toBeVisible();
      expect(api.getThreadTurnActivityPage.mock.calls.map(([input]) => input.limit)).toEqual([
        6, 24,
      ]);
      const labels = [
        ...document.querySelectorAll(
          "[data-historical-work-log-row] button[aria-label^='Inspect command:']",
        ),
      ].map((element) => element.getAttribute("aria-label"));
      expect(labels).toEqual(
        Array.from(
          { length: 30 },
          (_, index) => `Inspect command: original earlier command ${index + 6}`,
        ),
      );
      expect(commandRows("original recent command")).toHaveLength(1);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps failed paging manual and retries only after explicit user input", async () => {
    const data = fixture("codex");
    const api = installApi(data);
    api.getThreadTurnActivityPage.mockRejectedValueOnce(
      new Error("synthetic private page failure"),
    );
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await page.getByRole("button", { name: /^Earlier work/ }).click();
      await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      expect(document.body.textContent).not.toContain("synthetic private page failure");
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect.element(page.getByText(/original earlier command 7/).first()).toBeVisible();
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(2);
    } finally {
      await screen.unmount();
    }
  });

  it.each([
    "old-server",
    "foreign-thread",
    "foreign-turn",
    "changed-cursor",
    "out-of-bound-row",
    "malformed-row",
  ] as const)(
    "rejects %s page data instead of displaying an unqualified historical result",
    async (failure) => {
      const data = fixture("codex");
      const api = installApi(data);
      api.getThreadTurnActivityPage.mockImplementationOnce(async (input) => {
        const valid = api.validPage(input);
        if (failure === "old-server") {
          const { before: _before, ...legacy } = valid;
          return legacy;
        }
        if (failure === "foreign-thread")
          return { ...valid, threadId: ThreadId.make("foreign-synthetic-thread") };
        if (failure === "foreign-turn")
          return { ...valid, turnId: TurnId.make("foreign-synthetic-turn") };
        if (failure === "changed-cursor")
          return {
            ...valid,
            before: { ...input.before!, sequence: (input.before!.sequence ?? 0) + 1 },
          };
        if (failure === "malformed-row")
          return { ...valid, activities: [{ ...valid.activities[0]!, sequence: Number.NaN }] };
        return { ...valid, activities: [data.allActivities.at(-1)!] };
      });
      const screen = await render(<TimelineFixture data={data} />);
      try {
        await page.getByRole("button", { name: /^Earlier work/ }).click();
        await expect
          .element(page.getByRole("button", { name: "Retry", exact: true }))
          .toBeVisible();
        expect(page.getByText(/original earlier command 7/).elements()).toHaveLength(0);
        expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
      } finally {
        await screen.unmount();
      }
    },
  );

  it("discards a delayed page after the selected environment/thread owner changes", async (context) => {
    const previous = fixture("codex");
    const api = installApi(previous);
    const next = fixture("codex", 8, "next");
    const nextApi = installApi(next);
    let release!: (value: ReturnType<typeof api.validPage>) => void;
    let heldPage: Promise<ReturnType<typeof api.validPage>> | undefined;
    let heldRequest: OrchestrationThreadTurnActivityPageInput | undefined;
    let released = false;
    api.getThreadTurnActivityPage.mockImplementationOnce((input) => {
      heldRequest = input;
      heldPage = new Promise((resolve) => {
        release = resolve;
      });
      // An already-admitted native click can reach this callback after
      // retirement's first release pass. Hand off this exact late response
      // now, before cleanup joins either the click or the held page.
      if (retired) releaseOldPage();
      return heldPage;
    });
    type Phase =
      | "render"
      | "old-open"
      | "old-page-admitted"
      | "switch-owner"
      | "old-page-released"
      | "new-message"
      | "new-collapsed"
      | "new-open"
      | "new-visible"
      | "assertions"
      | "cleanup"
      | "unmount";
    const nativeKinds = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"] as const;
    const nativeCounts = {
      pointerdown: 0,
      mousedown: 0,
      pointerup: 0,
      mouseup: 0,
      click: 0,
      trusted: 0,
    };
    const pending = new Set<Promise<unknown>>();
    const observations: Array<{
      phase: Phase;
      state: "entered" | "settled" | "observed";
      oldCalls: number;
      nextCalls: number;
      pending: number;
      targetConnected: boolean;
      targetExpanded: boolean | null;
      native: typeof nativeCounts;
    }> = [];
    let phase: Phase = "render";
    let failurePhase: Phase | undefined;
    let nativeTarget: HTMLElement | undefined;
    let rendering: ReturnType<typeof render> | undefined;
    let retired = false;
    let completion: Promise<void> | undefined;
    const record = (observedPhase: Phase, state: "entered" | "settled" | "observed") => {
      // Fixed phases, counts and flags only. Native capture is an observation,
      // not click completion, readiness or a historical timeout-cause claim.
      try {
        if (observations.length === 32) observations.shift();
        const expanded = nativeTarget?.getAttribute("aria-expanded");
        observations.push({
          phase: observedPhase,
          state,
          oldCalls: Math.min(1_000, api.getThreadTurnActivityPage.mock.calls.length),
          nextCalls: Math.min(1_000, nextApi.getThreadTurnActivityPage.mock.calls.length),
          pending: Math.min(1_000, pending.size),
          targetConnected: nativeTarget?.isConnected ?? false,
          targetExpanded: expanded === "true" ? true : expanded === "false" ? false : null,
          native: { ...nativeCounts },
        });
      } catch {
        // Passive diagnostics cannot replace an original input/assertion result.
      }
    };
    const captureNative = (event: Event) => {
      if (
        retired ||
        phase !== "new-open" ||
        !nativeTarget ||
        !(event.target instanceof Node) ||
        !nativeTarget.contains(event.target)
      )
        return;
      for (const kind of nativeKinds) {
        if (event.type !== kind) continue;
        nativeCounts[kind] = Math.min(1_000, nativeCounts[kind] + 1);
        if (event.isTrusted) nativeCounts.trusted = Math.min(1_000, nativeCounts.trusted + 1);
        record(phase, "observed");
      }
    };
    const assertActive = () => {
      if (retired || context.signal.aborted) throw new Error("Earlier-work owner fixture retired.");
    };
    const owned = async <T,>(step: Phase, operation: () => PromiseLike<T>): Promise<T> => {
      assertActive();
      phase = step;
      record(step, "entered");
      const original = Promise.resolve(operation());
      pending.add(original);
      try {
        const value = await original;
        assertActive();
        record(step, "settled");
        return value;
      } finally {
        pending.delete(original);
      }
    };
    const releaseOldPage = () => {
      if (released || !heldRequest) return;
      released = true;
      release(api.validPage(heldRequest));
    };
    const cleanup = (): Promise<void> => {
      retired = true;
      context.signal.removeEventListener("abort", onAbort);
      for (const kind of nativeKinds) document.removeEventListener(kind, captureNative, true);
      return (completion ??= Promise.resolve().then(async () => {
        record("cleanup", "entered");
        // Release only this admitted synthetic response, then join original
        // render/actions before removing their targets or resetting APIs.
        releaseOldPage();
        while (pending.size) await Promise.allSettled([...pending]);
        const screen = await rendering?.catch(() => undefined);
        record("unmount", "entered");
        await screen?.unmount();
        await Promise.allSettled([heldPage]);
        record("unmount", "settled");
        record("cleanup", "settled");
      }));
    };
    const onAbort = () => {
      failurePhase ??= phase;
      void cleanup().catch(() => undefined);
    };
    fixtureRetirement.admit(cleanup);
    context.onTestFinished(cleanup);
    context.onTestFailed(() => {
      failurePhase ??= phase;
      try {
        console.error("Synthetic Earlier-work owner phases", {
          failurePhase,
          observations: [...observations],
        });
      } catch {
        // The bounded console channel cannot replace an original failure.
      }
    });
    context.signal.addEventListener("abort", onAbort, { once: true });
    for (const kind of nativeKinds) document.addEventListener(kind, captureNative, true);
    if (context.signal.aborted) onAbort();
    let failed = false;
    try {
      const screen = await owned("render", () => {
        rendering = render(<TimelineFixture data={previous} />);
        return rendering;
      });
      await owned("old-open", () => page.getByRole("button", { name: /^Earlier work/ }).click());
      await owned("old-page-admitted", () =>
        vi.waitFor(() => expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1)),
      );
      const request = api.getThreadTurnActivityPage.mock.calls[0]![0];
      await owned("switch-owner", () => screen.rerender(<TimelineFixture data={next} />));
      phase = "old-page-released";
      record(phase, "entered");
      release(api.validPage(request));
      released = true;
      record(phase, "settled");
      await owned("new-message", () =>
        expect.element(page.getByText("Synthetic next message 0", { exact: true })).toBeVisible(),
      );
      const nextEarlier = page.getByRole("button", { name: /^Earlier work/ });
      await owned("new-collapsed", () =>
        expect.element(nextEarlier).toHaveAttribute("aria-expanded", "false"),
      );
      try {
        const target = nextEarlier.element();
        if (target instanceof HTMLElement) nativeTarget = target;
      } catch {
        // Diagnostics never add readiness or alter the original native click.
      }
      await owned("new-open", () => nextEarlier.click());
      await owned("new-visible", () =>
        expect.element(page.getByText(/next earlier command 7/).first()).toBeVisible(),
      );
      phase = "assertions";
      expect(page.getByText(/original earlier command 7/).elements()).toHaveLength(0);
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
      expect(nextApi.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
      expect(nextApi.getThreadTurnActivityPage.mock.calls[0]?.[0].threadId).toBe(next.threadId);
    } catch (failure) {
      failed = true;
      throw failure;
    } finally {
      try {
        await cleanup();
      } catch (failure) {
        if (!failed) throw failure;
      }
    }
  });

  it("keeps an opened received page stable through hidden live updates without a presence/page RPC storm", async () => {
    const data = fixture("codex");
    // Retire the final old snapshot command before mounting; subsequent hidden
    // updates now leave the first ordinary live operation identity unchanged.
    data.appendContexts(1);
    const api = installApi(data);
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await page.getByRole("button", { name: /^Earlier work/ }).click();
      await expect.element(page.getByText(/original earlier command 7/).first()).toBeVisible();
      const pageCount = api.getThreadTurnActivityPage.mock.calls.length;
      const presenceCount = api.getThreadTurnWorkLogPresence.mock.calls.length;
      for (let index = 0; index < 8; index++) {
        data.appendContexts(1);
        // Browser fixtures use the real React Compiler. Pass immutable reducer
        // snapshots as props rather than asking a memoized component to notice
        // mutation hidden behind an unchanged closure-bearing fixture object.
        await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      }
      await expect.element(page.getByText(/original earlier command 7/).first()).toBeVisible();
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(pageCount);
      expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(presenceCount);
    } finally {
      await screen.unmount();
    }
  });

  it("rechecks a stale negative presence reply after the first inline operation is evicted", async () => {
    const data = fixture("codex");
    const api = installApi(data);
    let release!: (value: Awaited<ReturnType<typeof api.getThreadTurnWorkLogPresence>>) => void;
    api.getThreadTurnWorkLogPresence.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await vi.waitFor(() => expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(1));
      // The candidate is still the exact same current turn, but its first
      // inline operation has left the raw snapshot window. An older negative
      // cannot hide newly missing work indefinitely under that stable turn id.
      const previousThread = data.readThread();
      const previousWitness = deriveHistoricalWorkLogSummaries({
        messages: previousThread.messages,
        activities: previousThread.activities,
        latestTurnId: TURN_ID,
      }).get(TURN_ID)?.presenceRevision;
      data.appendContexts(1);
      const nextThread = data.readThread();
      const nextWitness = deriveHistoricalWorkLogSummaries({
        messages: nextThread.messages,
        activities: nextThread.activities,
        latestTurnId: TURN_ID,
      }).get(TURN_ID)?.presenceRevision;
      expect(nextWitness).not.toBe(previousWitness);
      await screen.rerender(<TimelineFixture data={data} thread={nextThread} />);
      release({ threadId: data.threadId, turnIdsWithWorkLog: [] });
      await vi.waitFor(() => expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(2));
      expect(
        api.getThreadTurnWorkLogPresence.mock.calls.map(([input]) => input.before?.sequence),
      ).toEqual([8, 9]);
      const earlier = page.getByRole("button", { name: /^Earlier work/ });
      await expect.element(earlier).toHaveAttribute("aria-expanded", "false");
      expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
      await earlier.click();
      await expect.element(page.getByText(/original earlier command 7/).first()).toBeVisible();
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(1);
    } finally {
      release?.({ threadId: data.threadId, turnIdsWithWorkLog: [] });
      await screen.unmount();
    }
  });

  it("keeps completed presence batches while a later batch is still pending", async () => {
    const data = fixture("codex", 8, "original", 257);
    const api = installApi(data);
    let release!: (value: Awaited<ReturnType<typeof api.getThreadTurnWorkLogPresence>>) => void;
    let withheldTurnIds: ReadonlyArray<TurnId> = [];
    api.getThreadTurnWorkLogPresence.mockImplementation(async (input) => {
      if (!input.before && input.turnIds.length === 1 && withheldTurnIds.length === 0) {
        withheldTurnIds = input.turnIds;
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return { threadId: data.threadId, turnIdsWithWorkLog: [...input.turnIds] };
    });
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await vi.waitFor(() =>
        expect(api.getThreadTurnWorkLogPresence.mock.calls.length).toBeGreaterThanOrEqual(2),
      );
      // Wait for the first batch to become real timeline rows while the next
      // singleton is held. Publishing that progress must not restart another
      // read for the same pending batch or fetch historical activity payloads.
      await expect.element(page.getByRole("button", { name: /^Work log/ }).first()).toBeVisible();
      release({ threadId: data.threadId, turnIdsWithWorkLog: [...withheldTurnIds] });
      await expect.element(page.getByRole("button", { name: /^Earlier work/ })).toBeVisible();
      expect(
        api.getThreadTurnWorkLogPresence.mock.calls.map(([input]) => input.turnIds.length),
      ).toEqual([256, 1, 1]);
      expect(
        api.getThreadTurnWorkLogPresence.mock.calls.map(([input]) => input.before !== undefined),
      ).toEqual([false, false, true]);
      expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
    } finally {
      release?.({ threadId: data.threadId, turnIdsWithWorkLog: [...withheldTurnIds] });
      await screen.unmount();
    }
  });

  it("keeps late snapshot-proven historical work discoverable after it leaves the raw window", async () => {
    const data = fixture("codex", 8, "original", 1);
    const historicalTurnId = TurnId.make("original-historical-turn-0");
    const api = installApi(data);
    api.getThreadTurnWorkLogPresence.mockImplementation(async (input) => ({
      threadId: data.threadId,
      // The initial negative is accurate before the late exact-turn activity.
      // Keeping it negative proves retained snapshot evidence, not a lucky
      // later RPC response, preserves the collapsed historical entry point.
      turnIdsWithWorkLog: input.before ? [TURN_ID] : [],
    }));
    const screen = await render(<TimelineFixture data={data} />);
    try {
      await vi.waitFor(() => expect(api.getThreadTurnWorkLogPresence).toHaveBeenCalledTimes(2));
      await expect.element(page.getByRole("button", { name: /^Earlier work/ })).toBeVisible();
      expect(page.getByRole("button", { name: /^Work log/ }).elements()).toHaveLength(0);
      const activityId = data.appendHistoricalCommand(historicalTurnId);
      await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      await expect.element(page.getByRole("button", { name: /^Work log/ })).toBeVisible();
      data.appendContexts(500);
      expect(data.readThread().activities).toHaveLength(500);
      expect(data.readThread().activities.some((activity) => activity.id === activityId)).toBe(
        false,
      );
      await screen.rerender(<TimelineFixture data={data} thread={data.readThread()} />);
      const historical = page.getByRole("button", { name: /^Work log/ });
      await expect.element(historical).toHaveAttribute("aria-expanded", "false");
      expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
      await historical.click();
      await expect.element(page.getByText(/Late historical command/).first()).toBeVisible();
      expect(
        api.getThreadTurnWorkLogPresence.mock.calls.filter(([input]) => !input.before),
      ).toHaveLength(1);
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(2);
      expect(
        api.getThreadTurnActivityPage.mock.calls.every(
          ([input]) => input.turnId === historicalTurnId,
        ),
      ).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("does not manufacture terminal outcomes when hydrating a turn with unknown latest metadata", async () => {
    const previousLocale = getUiLocale();
    setUiLocale("en");
    const data = fixture("codex");
    const api = installApi(data);
    const thread = { ...data.readThread(), latestTurn: null, session: null };
    const activities: OrchestrationThreadActivity[] = [
      {
        id: EventId.make("hydrated-compaction-start"),
        turnId: TURN_ID,
        sequence: 1,
        createdAt: time(1),
        tone: "tool",
        kind: "tool.started",
        summary: "Context compaction started",
        payload: {
          itemType: "context_compaction",
          itemId: "hydrated-compaction",
          title: "Context compaction",
        },
      },
      {
        id: EventId.make("hydrated-legacy-child-start"),
        turnId: TURN_ID,
        sequence: 2,
        createdAt: time(2),
        tone: "tool",
        // Native control-plane completion proves the Started command, not the
        // spawned child's completion. Missing latest metadata is no substitute
        // for a real parent or child terminal observation.
        kind: "tool.completed",
        summary: "Subagent task",
        payload: {
          itemType: "collab_agent_tool_call",
          itemId: "hydrated-legacy-child",
          detail: "Started /root/hydrated_legacy_child",
        },
      },
    ];
    api.getThreadTurnActivityPage.mockImplementation(async (input) => ({
      threadId: data.threadId,
      turnId: input.turnId,
      offset: input.offset,
      limit: input.limit,
      totalCount: activities.length,
      activities: activities.slice(input.offset, input.offset + input.limit),
    }));
    const screen = await render(<TimelineFixture data={data} thread={thread} />);
    try {
      const historical = page.getByRole("button", { name: /^Work log/ });
      await expect.element(historical).toHaveAttribute("aria-expanded", "false");
      expect(api.getThreadTurnActivityPage).not.toHaveBeenCalled();
      await historical.click();
      await expect.element(page.getByText("Compacting context", { exact: true })).toBeVisible();
      const child = page.getByRole("button", {
        name: /^Hydrated legacy child, Status unavailable\./,
      });
      await expect.element(child).toBeVisible();
      expect(child.element().querySelector("[data-subagent-status]")?.textContent).toBe(
        "Status unavailable",
      );
      expect(child.element().querySelector("[data-subagent-terminal-elapsed]")).toBeNull();
      expect(page.getByText("Context compacted", { exact: true }).elements()).toHaveLength(0);
      expect(page.getByText("Completed", { exact: true }).elements()).toHaveLength(0);
      expect(page.getByText("Done", { exact: true }).elements()).toHaveLength(0);
      const compactionNode = page.getByText("Compacting context", { exact: true }).element();
      const childNode = child.element();
      // Locale changes are presentation-only: retain the hydrated rows, the
      // unknown child outcome and the exact owner-scoped history reads.
      for (const locale of ["ja", "ko", "en"] as const) {
        setUiLocale(locale);
        await expect
          .element(
            page.getByText(uiText("Compacting context", {}, undefined, locale), { exact: true }),
          )
          .toBeVisible();
        expect(
          page
            .getByText(uiText("Compacting context", {}, undefined, locale), { exact: true })
            .element(),
        ).toBe(compactionNode);
        expect(childNode.isConnected).toBe(true);
        await expect
          .poll(() => childNode.querySelector("[data-subagent-status]")?.textContent)
          .toBe(uiText("Status unavailable", {}, undefined, locale));
        expect(childNode.querySelector("[data-subagent-terminal-elapsed]")).toBeNull();
        for (const outcome of ["Context compacted", "Completed", "Done"] as const) {
          expect(
            page.getByText(uiText(outcome, {}, undefined, locale), { exact: true }).elements(),
          ).toHaveLength(0);
        }
      }
      expect(api.getThreadTurnActivityPage).toHaveBeenCalledTimes(2);
      expect(
        api.getThreadTurnActivityPage.mock.calls.every(
          ([input]) =>
            input.threadId === data.threadId &&
            input.turnId === TURN_ID &&
            input.before === undefined,
        ),
      ).toBe(true);
    } finally {
      await screen.unmount();
      setUiLocale(previousLocale);
    }
  });

  it.each([
    { theme: "light", scale: 80, reducedMotion: false },
    { theme: "dark", scale: 130, reducedMotion: true },
  ] as const)(
    "keeps Earlier work usable in $theme at $scale percent (reduced motion=$reducedMotion)",
    async ({ theme, scale, reducedMotion }) => {
      await page.viewport(480, 760);
      document.documentElement.classList.toggle("dark", theme === "dark");
      applyInterfaceScalePercent(scale);
      await cdp().send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" },
        ],
      });
      const data = fixture("claudeAgent");
      installApi(data);
      const screen = await render(<TimelineFixture data={data} />);
      try {
        const earlier = page.getByRole("button", { name: /^Earlier work/ });
        await expect.element(earlier).toBeVisible();
        await earlier.click();
        await expect
          .element(
            page.getByRole("button", {
              name: "Inspect command: original earlier command 7",
              exact: true,
            }),
          )
          .toBeVisible();
        const controls = [
          earlier.element(),
          page.getByRole("button", { name: "Show older", exact: true }).element(),
          page.getByRole("button", { name: "Recent", exact: true }).element(),
        ];
        for (const control of controls) {
          const bounds = control.getBoundingClientRect();
          expect(bounds.width).toBeGreaterThan(0);
          expect(bounds.left).toBeGreaterThanOrEqual(-1);
          expect(bounds.right).toBeLessThanOrEqual(window.innerWidth + 1);
        }
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
      } finally {
        await screen.unmount();
      }
    },
  );
});
