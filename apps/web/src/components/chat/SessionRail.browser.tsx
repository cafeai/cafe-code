import "../../index.css";

import {
  EnvironmentId,
  EventId,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type EnvironmentApi,
  type OrchestrationThreadActivity,
} from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { deriveLatestContextWindowSnapshot } from "../../lib/contextWindow";
import type { WorkLogEntry } from "../../session-logic";
import type { ProviderTasksContext } from "./ProviderTasks";
import type { ScheduledFollowupsContext } from "./ScheduledFollowups";
import { CodexRecoveryNotice, SessionRail } from "./SessionRail";
import type { ComposerTaskProgressPlan } from "./taskProgressPresentation";

/** This fixture is received renderer data only. No task capability is minted,
 * so layout churn cannot gain Stop/background authority or contact a provider. */
function makeOrderedRailFixture() {
  const environmentId = EnvironmentId.make("ordered-rail-environment");
  const threadId = ThreadId.make("ordered-rail-chat");
  const providerInstanceId = ProviderInstanceId.make("ordered-rail-provider");
  const turnId = TurnId.make("ordered-rail-turn");
  const runtimeId = SubagentRuntimeId.make("30000000-0000-4000-8000-000000000003");
  const workflow: OrchestrationThreadActivity = {
    id: EventId.make("ordered-rail-workflow"),
    sequence: 1,
    kind: "task.started",
    tone: "info",
    summary: "Workflow started",
    turnId,
    createdAt: "2026-10-12T00:00:00.000Z",
    payload: {
      taskId: "ordered-rail-workflow",
      workflow: { runtimeId, providerInstanceId, name: "Persistent workflow" },
    },
  };
  const providerContext: ProviderTasksContext = {
    environmentId,
    threadId,
    providerInstanceId,
    runtimeSession: { orchestrationStatus: "running", subagentRuntimeId: runtimeId },
    activeTurnId: turnId,
    activeTurnRunning: true,
    activities: [workflow],
  };
  const scheduledContext: ScheduledFollowupsContext = {
    environmentId,
    threadId,
    modelSelection: { instanceId: providerInstanceId, model: "fixture-model" },
    provider: null,
    unavailable: false,
  };
  const api = {
    list: vi.fn(async () => ({ schedules: [], backendOnline: true as const })),
    save: vi.fn(async () => {
      throw new Error("Unexpected synthetic schedule mutation");
    }),
    setStatus: vi.fn(async () => {
      throw new Error("Unexpected synthetic schedule mutation");
    }),
    runNow: vi.fn(async () => {
      throw new Error("Unexpected synthetic schedule mutation");
    }),
    history: vi.fn(async () => ({ runs: [], nextCursor: null })),
    notification: vi.fn(async () => ({ notify: true })),
  };
  __setEnvironmentApiOverrideForTests(environmentId, {
    scheduledFollowups: api,
  } as unknown as EnvironmentApi);
  const tool = (
    sequence: number,
    kind: "tool.started" | "tool.updated" | "tool.completed",
  ): OrchestrationThreadActivity => ({
    id: EventId.make(`ordered-rail-tool-${sequence}`),
    sequence,
    kind,
    tone: "info",
    summary: kind === "tool.updated" ? "Updated command" : "Command run",
    turnId,
    createdAt: "2026-10-12T00:00:01.000Z",
    payload: {
      itemId: "short-lived-command",
      itemType: "command_execution",
      nativeWorkRuntimeId: runtimeId,
      taskOwner:
        kind === "tool.updated" ? { type: "child", id: "ordered-rail-child" } : { type: "root" },
    },
  });
  return { api, providerContext, scheduledContext, tool, workflow };
}

/** Finish only the real finite entrance animation before comparing geometry.
 * Looping status indicators are not disabled or awaited. */
async function settleRailEntrance(rail: HTMLElement) {
  await Promise.all(
    rail
      .getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map((animation) => animation.finished),
  );
}

function makeUsage() {
  return deriveLatestContextWindowSnapshot([
    {
      id: EventId.make("activity-context-window"),
      tone: "info",
      kind: "context-window.updated",
      summary: "Context window updated",
      payload: {
        usedTokens: 213_000,
        maxTokens: 258_000,
        totalProcessedTokens: 6_600_000,
        compactsAutomatically: true,
      },
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-08-25T10:00:00.000Z",
    },
  ]);
}

describe("SessionRail", () => {
  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    document.documentElement.classList.remove("dark");
    document.documentElement.style.removeProperty("font-size");
    document.body.innerHTML = "";
  });

  it("keeps every retained section stationary above transient provider tasks at 130%", async () => {
    const previousViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(430, 932);
    document.documentElement.style.fontSize = "130%";
    const { api, providerContext, scheduledContext, tool, workflow } = makeOrderedRailFixture();
    const onOpenSubagentDetail = vi.fn();
    const onStopRecovery = vi.fn();
    const onShowInComposer = vi.fn();
    const subagents: WorkLogEntry[] = [
      {
        id: "ordered-rail-child",
        label: "Persistent worker",
        tone: "thinking",
        createdAt: "2026-10-12T00:00:00.000Z",
        subagent: {
          id: "ordered-rail-child",
          label: "Persistent worker",
          status: "active",
          startedAt: "2026-10-12T00:00:00.000Z",
          updatedAt: "2026-10-12T00:00:00.000Z",
        },
      },
    ];
    const plan: ComposerTaskProgressPlan = {
      steps: [{ step: "Persistent checklist step", status: "inProgress" }],
    };
    const renderRail = (activities: readonly OrchestrationThreadActivity[]) => (
      <div style={{ display: "flex", width: 280, height: 820 }}>
        <SessionRail
          plan={plan}
          subagents={subagents}
          usage={null}
          providerTasks={{ ...providerContext, activities }}
          scheduledFollowups={scheduledContext}
          codexRecovery={{ activeAgentCount: 1, stage: "uncertain", retryAtMs: null }}
          onStopCodexRecovery={onStopRecovery}
          onOpenSubagentDetail={onOpenSubagentDetail}
          onShowInComposer={onShowInComposer}
        />
      </div>
    );
    const screen = await render(renderRail([workflow]));
    try {
      await expect
        .element(page.getByRole("button", { name: "New follow-up", exact: true }))
        .toBeEnabled();
      const rail = document.querySelector<HTMLElement>("[data-session-rail]")!;
      await settleRailEntrance(rail);
      const content = rail.querySelector<HTMLElement>("[data-session-rail-tasks]")!;
      const retained = [
        rail.querySelector<HTMLElement>("[data-codex-recovery-notice]")!,
        page.getByRole("region", { name: "Workflows", exact: true }).element(),
        rail.querySelector<HTMLElement>("[data-composer-subagent-list]")!,
        rail.querySelector<HTMLElement>("[data-composer-task-progress-list]")!,
        rail.querySelector<HTMLElement>("[data-scheduled-followups]")!,
      ];
      const newFollowup = page
        .getByRole("button", { name: "New follow-up", exact: true })
        .element();
      newFollowup.focus();
      const readCount = api.list.mock.calls.length;
      const received = [
        tool(2, "tool.started"),
        tool(3, "tool.updated"),
        tool(4, "tool.completed"),
      ];
      let taskRow: HTMLElement | null = null;
      for (let index = 0; index < received.length; index += 1) {
        await screen.rerender(renderRail([workflow, ...received.slice(0, index + 1)]));
        for (const [, node] of retained.entries()) {
          expect(node.isConnected).toBe(true);
        }
        expect(document.activeElement).toBe(newFollowup);
        if (index < 2) {
          const ordinary = page
            .getByRole("region", { name: "Active provider tasks", exact: true })
            .element();
          expect(content.contains(ordinary)).toBe(true);
          expect(ordinary.querySelectorAll("[data-provider-task-row]")).toHaveLength(1);
          const currentRow = ordinary.querySelector<HTMLElement>("[data-provider-task-row]")!;
          if (index === 0) taskRow = currentRow;
          else expect(currentRow).toBe(taskRow);
          expect(currentRow.querySelector("[data-provider-task-title]")?.textContent).toBe(
            index === 0 ? "Command run" : "Updated command",
          );
          const ownerSlot = currentRow.querySelector<HTMLElement>(
            "[data-provider-task-owner-slot]",
          )!;
          expect(ownerSlot).not.toBeNull();
          if (index === 0) expect(ownerSlot.childElementCount).toBe(0);
          else {
            expect(
              ownerSlot.querySelector<SVGElement>("[data-cafe-subagent-avatar]"),
            ).not.toBeNull();
            expect(currentRow.outerHTML).not.toContain("ordered-rail-child");
          }
        } else {
          expect(content.querySelector('[aria-label="Active provider tasks"]')).toBeNull();
        }
      }
      // A schedule editor is local state. Short-lived native rows must not
      // remount it, erase the draft, steal focus or dispatch a schedule action.
      await page.getByRole("button", { name: "New follow-up", exact: true }).click();
      const name = page.getByLabelText("Name", { exact: true });
      await name.fill("Keep my local draft");
      const nameNode = name.element();
      nameNode.focus();
      for (const activities of [[workflow, received[0]!], [workflow]] as const) {
        await screen.rerender(renderRail(activities));
        expect(page.getByLabelText("Name", { exact: true }).element()).toBe(nameNode);
        await expect.element(name).toHaveValue("Keep my local draft");
        expect(document.activeElement).toBe(nameNode);
      }
      expect(api.list).toHaveBeenCalledTimes(readCount);
      for (const action of [
        api.save,
        api.setStatus,
        api.runNow,
        api.history,
        api.notification,
        onOpenSubagentDetail,
        onStopRecovery,
        onShowInComposer,
      ])
        expect(action).not.toHaveBeenCalled();
      expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
      expect(rail.querySelector("[data-session-rail-usage]")).not.toBeNull();
      await expect
        .element(page.getByRole("button", { name: "Stop task", exact: true }))
        .not.toBeInTheDocument();
    } finally {
      await screen.unmount();
      await page.viewport(previousViewport.width, previousViewport.height);
    }
  });

  it("shows compact truthful recovery with independent Stop in dark", async () => {
    document.documentElement.classList.toggle("dark", true);
    const previousViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(414, 700);
    const onStop = vi.fn();
    const view = await render(
      <div style={{ width: 260 }}>
        <CodexRecoveryNotice
          presentation={{
            activeAgentCount: 2,
            stage: "backoff",
            retryAtMs: Date.now() + 60_000,
            continuationOrdinal: 37,
            continuationOrdinalLowerBound: true,
          }}
          onStop={onStop}
        />
      </div>,
    );
    try {
      const notice = document.querySelector<HTMLElement>('[data-codex-recovery-notice="true"]')!;
      await expect.element(page.getByRole("status")).toMatchTextContent("Reconnecting");
      await expect.element(page.getByRole("status")).toMatchTextContent(/Retry #37\+ in \d+s/u);
      await expect.element(page.getByRole("status")).toMatchTextContent("2 agents active");
      const stop = page.getByRole("button", {
        name: "Stop recovery and running agents",
        exact: true,
      });
      await expect.element(stop).toBeEnabled();
      const buttonBounds = stop.element().getBoundingClientRect();
      const noticeBounds = notice.getBoundingClientRect();
      expect(buttonBounds.right).toBeLessThanOrEqual(noticeBounds.right);
      await stop.click();
      expect(onStop).toHaveBeenCalledOnce();
      await view.rerender(
        <div style={{ width: 260 }}>
          <CodexRecoveryNotice
            presentation={{
              activeAgentCount: 2,
              stage: "backoff",
              retryAtMs: Date.now() - 1,
              continuationOrdinal: 38,
            }}
            onStop={onStop}
            disabled
          />
        </div>,
      );
      await expect.element(page.getByRole("status")).toMatchTextContent("Reconnecting");
      await expect.element(page.getByRole("status")).toMatchTextContent("Retry #38");
      expect(document.body.textContent).not.toContain("in 0s");
      await expect.element(stop).toBeDisabled();
      expect(document.body.textContent).not.toContain("Running root");
      await view.rerender(
        <div style={{ width: 260 }}>
          <CodexRecoveryNotice
            presentation={{ activeAgentCount: 0, stage: "uncertain", retryAtMs: null }}
            onStop={onStop}
          />
        </div>,
      );
      await expect.element(page.getByRole("status")).toMatchTextContent("Needs reconciliation");
      await expect.element(stop).toBeEnabled();
      expect(document.body.textContent).not.toContain("Retry in");
      await view.rerender(
        <div style={{ width: 260 }}>
          <CodexRecoveryNotice
            presentation={{ activeAgentCount: 2, stage: null, retryAtMs: null }}
            onStop={onStop}
          />
        </div>,
      );
      await expect
        .element(page.getByRole("status"))
        .toHaveTextContent("Agents running · 2 agents active");
      await expect.element(stop).toBeEnabled();
      expect(document.body.textContent).not.toContain("Reconnecting");
      expect(document.body.textContent).not.toContain("Retry in");
    } finally {
      await view.unmount();
      await page.viewport(previousViewport.width, previousViewport.height);
    }
  });

  it("counts only current workers and clears terminal rows without deleting historical input", async () => {
    const history: WorkLogEntry[] = (
      ["active", "waiting", "completed", "failed", "stopped", "unknown"] as const
    ).map((status) => ({
      id: `rail-${status}`,
      label: `Rail worker ${status}`,
      tone: "thinking",
      createdAt: "2020-01-01T00:00:00.000Z",
      subagent: {
        id: `rail-${status}`,
        label: `Rail worker ${status}`,
        status,
        startedAt: "2020-01-01T00:00:00.000Z",
        updatedAt: "2020-01-01T00:00:00.000Z",
      },
    }));
    const onShowInComposer = vi.fn();
    const screen = await render(
      <SessionRail
        plan={null}
        subagents={history}
        usage={null}
        onShowInComposer={onShowInComposer}
      />,
    );
    try {
      await expect.element(page.getByText("2 active", { exact: true })).toBeVisible();
      expect(document.querySelectorAll('[data-composer-subagent-list="true"] button')).toHaveLength(
        2,
      );
      for (const status of ["completed", "failed", "stopped", "unknown"])
        expect(document.body.textContent).not.toContain(`Rail worker ${status}`);
      await screen.rerender(
        <SessionRail
          plan={null}
          subagents={history.map((entry) =>
            entry.subagent
              ? { ...entry, subagent: { ...entry.subagent, status: "completed" as const } }
              : entry,
          )}
          usage={null}
          onShowInComposer={onShowInComposer}
        />,
      );
      await expect.element(page.getByText("No tasks yet.", { exact: true })).toBeVisible();
      expect(document.querySelector('[data-composer-subagent-list="true"]')).toBeNull();
      expect(history.map((entry) => entry.subagent?.status)).toEqual([
        "active",
        "waiting",
        "completed",
        "failed",
        "stopped",
        "unknown",
      ]);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps many quota buckets scrollable inside a short rail with reset availability below them", async () => {
    const previousViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1100, 800);
    const host = document.createElement("div");
    host.style.cssText =
      "display:flex; flex-direction:column; width:280px; height:280px; overflow:hidden";
    document.body.append(host);
    const screen = await render(
      <SessionRail
        plan={{ steps: [{ step: "Still visible task", status: "inProgress" }] }}
        usage={makeUsage()}
        rateLimits={{
          checkedAt: "2026-09-29T00:00:00.000Z",
          rateLimits: {},
          rateLimitsByLimitId: Object.fromEntries(
            Array.from({ length: 8 }, (_, index) => [
              `quota-${index}`,
              {
                limitName: `Quota ${index}`,
                primary: { usedPercent: index, windowDurationMins: 300, resetsAt: 1_788_278_880 },
                credits: { hasCredits: true, unlimited: false, balance: "25" },
              },
            ]),
          ),
          rateLimitResetCredits: { availableCount: 2 },
        }}
        onShowInComposer={vi.fn()}
      />,
      { container: host },
    );
    try {
      const rail = host.querySelector<HTMLElement>("[data-session-rail]")!;
      const usage = host.querySelector<HTMLElement>("[data-session-rail-usage]")!;
      const quotaScroll = host.querySelector<HTMLElement>("[data-account-quota-scroll]")!;
      const count = page.getByText("Resets: 2", { exact: true }).element();
      expect(usage.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        rail.getBoundingClientRect().bottom + 1,
      );
      expect(count.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        rail.getBoundingClientRect().bottom,
      );
      expect(quotaScroll.clientHeight).toBeGreaterThan(0);
      expect(quotaScroll.scrollHeight).toBeGreaterThan(quotaScroll.clientHeight);
      expect(quotaScroll.contains(count)).toBe(false);
      const countTop = count.getBoundingClientRect().top;
      quotaScroll.scrollTop = quotaScroll.scrollHeight;
      expect(count.getBoundingClientRect().top).toBe(countTop);
      expect(host.querySelectorAll("[data-account-quota-bucket]")).toHaveLength(8);
      expect(getComputedStyle(quotaScroll).overflowY).toBe("auto");
      expect(host.scrollHeight).toBeLessThanOrEqual(host.clientHeight + 1);
    } finally {
      await screen.unmount();
      host.remove();
      await page.viewport(previousViewport.width, previousViewport.height);
    }
  });
});
