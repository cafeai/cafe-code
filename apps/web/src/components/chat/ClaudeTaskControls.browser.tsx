import "../../index.css";
import { useState } from "react";
import {
  EnvironmentId,
  EventId,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type ProviderDeliveryPriority,
  type OrchestrationThreadActivity,
  type RuntimeWorkflowPresentation,
} from "@cafecode/contracts";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeDeliveryPriorityPicker } from "./ClaudeDeliveryPriorityPicker";
import { SubagentTaskControls } from "./SubagentTaskControls";
import { ProviderTasks, type ProviderTasksContext } from "./ProviderTasks";
import type { WorkLogEntry } from "../../session-logic";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { SubagentAvatar } from "../subagents/SubagentAvatar";

const { controlTask } = vi.hoisted(() => ({ controlTask: vi.fn() }));
vi.mock("../../environmentApi", () => ({
  readEnvironmentApi: () => ({ orchestration: { controlTask } }),
}));
const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("parent");
const turnId = TurnId.make("turn");
const subagent: NonNullable<WorkLogEntry["subagent"]> = {
  id: "native-task",
  label: "Worker",
  status: "active",
  startedAt: "2026-10-05T00:00:00Z",
  runtimeId: "10000000-0000-4000-8000-000000000001",
  taskControl: {
    providerInstanceId: ProviderInstanceId.make("account-a"),
    taskGeneration: "00000000-0000-4000-8000-000000000001",
    canStop: true,
    canBackground: true,
  },
};
const workflow: RuntimeWorkflowPresentation = {
  runtimeId: SubagentRuntimeId.make(subagent.runtimeId!),
  providerInstanceId: ProviderInstanceId.make("account-a"),
  name: "Review requested implementation",
  phases: [
    { index: 1, title: "Explore implementation", kind: "parallel" },
    { index: 2, title: "Review boundaries" },
  ],
  agents: [
    {
      index: 1,
      phaseIndex: 1,
      label: "Inspect UI",
      model: "claude-opus-4-8",
      fallbackModel: "claude-sonnet-4-8",
      status: "completed",
      totalTokens: 1234,
      durationMs: 2400,
    },
    { index: 2, phaseIndex: 2, label: "Review account binding", status: "running" },
    { index: 3, label: "Unassigned review", status: "pending" },
  ],
};
function workflowActivity(
  sequence: number,
  kind: string,
  payload: Record<string, unknown> = {},
): OrchestrationThreadActivity {
  return {
    id: EventId.make(`workflow-${sequence}`),
    kind,
    sequence,
    tone: "info",
    summary: "Workflow activity",
    turnId,
    createdAt: `2026-10-09T00:00:${String(sequence).padStart(2, "0")}.000Z`,
    payload: { taskId: "workflow-root", workflow, ...payload },
  };
}
const workflowStart = workflowActivity(1, "task.started", {
  taskType: "local_workflow",
  detail: "Review the change and report concrete findings",
  individualTaskControl: {
    runtimeId: workflow.runtimeId,
    taskId: "workflow-root",
    capability: { ...subagent.taskControl!, canBackground: false },
  },
});
function workflowContext(
  activities: readonly OrchestrationThreadActivity[] = [workflowStart],
): ProviderTasksContext {
  return {
    environmentId,
    threadId,
    providerInstanceId: workflow.providerInstanceId,
    runtimeSession: { orchestrationStatus: "running", subagentRuntimeId: workflow.runtimeId },
    activities,
  };
}
/** Synthetic foreground controls share the exact server-minted task identity
 * used by production rows. The display description is deliberately separate:
 * cleaning a label cannot create a capability or change its dispatch target. */
function ordinaryTaskActivity({
  index,
  toolName,
  detail,
  canStop = false,
}: {
  index: number;
  toolName: "Agent" | "Bash";
  detail: string;
  canStop?: boolean;
}): OrchestrationThreadActivity {
  return {
    id: EventId.make(`ordinary-task-${index}`),
    kind: "tool.started",
    sequence: index + 1,
    tone: "info",
    summary: `${toolName}: {}`,
    turnId,
    createdAt: "2026-10-11T00:00:00.000Z",
    payload: {
      itemId: `foreground-item-${index}`,
      itemType: toolName === "Bash" ? "command_execution" : "collab_agent_tool_call",
      data: { toolName, input: {} },
      detail,
      individualTaskControl: {
        runtimeId: SubagentRuntimeId.make(subagent.runtimeId!),
        taskId: `server-task-${index}`,
        capability: { ...subagent.taskControl!, canStop },
      },
    },
  };
}
function ordinaryTaskContext(
  activities: readonly OrchestrationThreadActivity[],
): ProviderTasksContext {
  return {
    environmentId,
    threadId,
    providerInstanceId: subagent.taskControl!.providerInstanceId,
    runtimeSession: {
      orchestrationStatus: "running",
      subagentRuntimeId: subagent.runtimeId,
    },
    activities,
  };
}
function PriorityHarness() {
  const [priority, setPriority] = useState<ProviderDeliveryPriority | undefined>();
  return (
    <Menu>
      <MenuTrigger>More composer controls</MenuTrigger>
      <MenuPopup>
        <ClaudeDeliveryPriorityPicker value={priority} onChange={setPriority} disabled={false} />
      </MenuPopup>
    </Menu>
  );
}
afterEach(() => vi.clearAllMocks());
describe("Claude priority and exact task controls", () => {
  it("renders only current child-owner artwork while root and unknown task slots stay blank", async () => {
    const child = "private-provider-owner-alpha";
    const ownedActivity = (
      index: number,
      taskOwner: unknown,
      nativeWorkRuntimeId: unknown = subagent.runtimeId,
    ) => {
      const ordinary = ordinaryTaskActivity({
        index,
        toolName: index === 0 ? "Agent" : "Bash",
        detail: `Owner fixture ${index}`,
      });
      return {
        ...ordinary,
        payload: {
          ...(ordinary.payload as Record<string, unknown>),
          taskOwner,
          nativeWorkRuntimeId,
        },
      };
    };
    const activities = [
      ownedActivity(0, { type: "root" }),
      ownedActivity(1, undefined),
      ownedActivity(2, { type: "child", id: child }),
      ownedActivity(3, { type: "child", id: "foreign-private-child" }, "other-runtime"),
    ];
    const display = (received: readonly OrchestrationThreadActivity[], referenceSeed = child) => (
      <>
        <SubagentAvatar seed={referenceSeed} data-owner-reference="true" />
        <ProviderTasks context={ordinaryTaskContext(received)} />
      </>
    );
    const view = await render(display(activities));
    try {
      const rows = document.querySelectorAll<HTMLElement>("[data-provider-task-row]");
      expect(rows).toHaveLength(4);
      for (const [index, row] of rows.entries()) {
        const slot = row.querySelector<HTMLElement>("[data-provider-task-owner-slot]")!;
        expect(slot).not.toBeNull();
        expect(slot.getBoundingClientRect().width).toBeGreaterThan(0);
        expect(row.querySelector("img, a, script")).toBeNull();
        expect(row.outerHTML).not.toContain(child);
        expect(row.outerHTML).not.toContain("foreign-private-child");
        if (index !== 2) expect(slot.childElementCount).toBe(0);
        else {
          const icon = slot.querySelector<SVGElement>("[data-cafe-subagent-avatar]")!;
          const referenceIcon = document.querySelector<SVGElement>("[data-owner-reference]")!;
          expect(icon.innerHTML).toBe(referenceIcon.innerHTML);
          expect(icon.dataset.palette).toBe(referenceIcon.dataset.palette);
          expect(icon.dataset.petalShape).toBe(referenceIcon.dataset.petalShape);
          expect(icon.getAttribute("aria-hidden")).toBe("true");
          expect(icon.getAttribute("focusable")).toBe("false");
          expect(icon.getBoundingClientRect().width).toBe(slot.getBoundingClientRect().width);
        }
      }
      const taskRow = rows[2]!;
      for (const owner of [
        { type: "child", id: "private-provider-owner-beta" },
        { type: "root" },
        undefined,
      ]) {
        const update = {
          ...ownedActivity(2, owner),
          id: EventId.make(`owner-update-${owner?.type ?? "omitted"}`),
          sequence: 20,
          kind: "tool.updated",
        };
        await view.rerender(
          display(
            [activities[0]!, activities[1]!, activities[2]!, update, activities[3]!],
            owner?.type === "child" ? owner.id : child,
          ),
        );
        const current = [
          ...document.querySelectorAll<HTMLElement>("[data-provider-task-row]"),
        ].find(
          (row) =>
            row.querySelector("[data-provider-task-title]")?.textContent === "Owner fixture 2",
        )!;
        expect(current).toBe(taskRow);
        const slot = current.querySelector<HTMLElement>("[data-provider-task-owner-slot]")!;
        if (owner?.type === "child") {
          expect(slot.querySelector("svg")!.innerHTML).toBe(
            document.querySelector("[data-owner-reference]")!.innerHTML,
          );
          expect(current.outerHTML).not.toContain(owner.id);
        } else expect(slot.childElementCount).toBe(0);
      }
      expect(controlTask).not.toHaveBeenCalled();
      // Avatar metadata never changes the admitted ordinary dispatch target.
      controlTask.mockResolvedValue({ status: "accepted" });
      await page
        .elementLocator(taskRow)
        .getByRole("button", { name: "Run in background", exact: true })
        .click();
      expect(controlTask).toHaveBeenCalledOnce();
      expect(controlTask.mock.calls[0]?.[0]).toMatchObject({
        taskId: "server-task-2",
        runtimeId: subagent.runtimeId,
        action: "background",
      });
      await view.rerender(
        <ProviderTasks
          context={{
            ...ordinaryTaskContext(activities),
            runtimeSession: {
              orchestrationStatus: "running",
              subagentRuntimeId: "replacement-runtime",
            },
          }}
        />,
      );
      expect(document.querySelector("[data-provider-task-row]")).toBeNull();
      expect(document.querySelector("[data-cafe-subagent-avatar]")).toBeNull();
      expect(controlTask).toHaveBeenCalledOnce();
      await view.rerender(display([]));
      expect(document.querySelector("[data-provider-task-row]")).toBeNull();
    } finally {
      await view.unmount();
    }
  });
  it("uses human task labels instead of empty tool-input previews and preserves real descriptions", async () => {
    await render(
      <ProviderTasks
        context={ordinaryTaskContext([
          ordinaryTaskActivity({ index: 0, toolName: "Agent", detail: "Agent: {}" }),
          ordinaryTaskActivity({ index: 1, toolName: "Bash", detail: "Bash: {}" }),
          ordinaryTaskActivity({
            index: 2,
            toolName: "Agent",
            detail: "Review the renderer ownership checks",
          }),
          ordinaryTaskActivity({
            index: 3,
            toolName: "Bash",
            detail: "Inspect the focused browser test results",
          }),
        ])}
      />,
    );
    await expect.element(page.getByText("Agent task", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Shell command", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Review the renderer ownership checks", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Inspect the focused browser test results", { exact: true }))
      .toBeVisible();
    const titles = [...document.querySelectorAll("[data-provider-task-title]")].map(
      (element) => element.textContent,
    );
    expect(titles).toEqual([
      "Agent task",
      "Shell command",
      "Review the renderer ownership checks",
      "Inspect the focused browser test results",
    ]);
    expect(titles.join(" ")).not.toContain("{}");
    expect(document.querySelectorAll("[data-provider-task-row]")).toHaveLength(4);
  });

  it("keeps compact controls exact-owned and once-only after an uncertain background receipt", async () => {
    controlTask.mockResolvedValue({ status: "unknown" });
    const activity = ordinaryTaskActivity({ index: 0, toolName: "Bash", detail: "Bash: {}" });
    const context = ordinaryTaskContext([activity]);
    const view = await render(<ProviderTasks context={context} />);
    const background = page.getByRole("button", { name: "Run in background", exact: true });
    background.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent(
        "Delivery is uncertain. Waiting for a provider update; this action will not be repeated automatically.",
      );
    expect(controlTask).toHaveBeenCalledExactlyOnceWith({
      threadId,
      turnId,
      providerInstanceId: "account-a",
      runtimeId: subagent.runtimeId,
      taskId: "server-task-0",
      taskGeneration: subagent.taskControl!.taskGeneration,
      action: "background",
    });
    await expect.element(background).toBeDisabled();
    // The same incarnation keeps its consumed action across label/projection
    // refreshes. A prettier caption must not silently renew mutation authority.
    await view.rerender(
      <ProviderTasks
        context={{
          ...context,
          activities: [
            {
              ...activity,
              payload: {
                ...(activity.payload as Record<string, unknown>),
                detail: "Waiting for the command result",
              },
            },
          ],
        }}
      />,
    );
    await expect.element(background).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(controlTask).toHaveBeenCalledTimes(1);
    await view.rerender(
      <ProviderTasks
        context={{ ...context, providerInstanceId: ProviderInstanceId.make("other-account") }}
      />,
    );
    await expect
      .element(page.getByRole("button", { name: "Run in background", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Stop task", exact: true }))
      .not.toBeInTheDocument();
    expect(controlTask).toHaveBeenCalledTimes(1);
  });

  for (const [width, dark, scale] of [
    [430, true, "130%"],
    [430, false, "80%"],
    [960, false, "130%"],
    [960, true, "80%"],
  ] as const) {
    it(`keeps ordinary task rows compact and inert at ${width}px, ${scale} and ${dark ? "dark" : "light"}`, async () => {
      const originalViewport = { width: window.innerWidth, height: window.innerHeight };
      const previousFontSize = document.documentElement.style.fontSize;
      const wasDark = document.documentElement.classList.contains("dark");
      document.documentElement.classList.toggle("dark", dark);
      document.documentElement.style.fontSize = scale;
      await page.viewport(width + 24, 900);
      const context = ordinaryTaskContext([
        ordinaryTaskActivity({ index: 0, toolName: "Agent", detail: "Agent: {}", canStop: true }),
        ordinaryTaskActivity({ index: 1, toolName: "Bash", detail: "Bash: {}" }),
        ordinaryTaskActivity({
          index: 2,
          toolName: "Bash",
          detail: "<img src=x onerror=alert('inert')> ".repeat(12),
          canStop: true,
        }),
      ]);
      const view = await render(
        <div style={{ width, maxWidth: "100%" }}>
          <ProviderTasks context={context} />
        </div>,
      );
      try {
        await expect.element(page.getByText("Agent task", { exact: true })).toBeVisible();
        await expect.element(page.getByText("Shell command", { exact: true })).toBeVisible();
        const rows = document.querySelectorAll<HTMLElement>("[data-provider-task-row]");
        expect(rows).toHaveLength(3);
        for (const row of rows) {
          expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
          expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth + 1);
          expect(row.querySelector("img, script, a")).toBeNull();
          const title = row.querySelector<HTMLElement>("[data-provider-task-title]")!;
          const action = row.querySelector<HTMLButtonElement>("button")!;
          expect(title).not.toBeNull();
          expect(action).not.toBeNull();
          // Both title and control remain within the one flat row. Wide cards
          // align them horizontally; narrow ones may wrap without a nested
          // bordered footer or any sideways scrolling.
          expect(action.getBoundingClientRect().right).toBeLessThanOrEqual(
            row.getBoundingClientRect().right + 1,
          );
          if (width === 960) {
            const titleBounds = title.getBoundingClientRect();
            const actionBounds = action.getBoundingClientRect();
            expect(actionBounds.top).toBeLessThan(titleBounds.bottom);
            expect(actionBounds.bottom).toBeGreaterThan(titleBounds.top);
          }
          // This branch runs with a real browser media preference in the
          // opt-in reduced-motion qualification, not a matchMedia override.
          if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            expect(getComputedStyle(row).animationName).toBe("none");
            expect(getComputedStyle(title).animationName).toBe("none");
          }
        }
        const background = page.getByRole("button", { name: "Run in background", exact: true });
        await expect.element(background.first()).toBeVisible();
        const stop = page.getByRole("button", { name: "Stop task", exact: true });
        await expect.element(stop.first()).toBeVisible();
        const tip = page.getByRole("button", { name: "About stopping a task", exact: true });
        tip.first().element().focus();
        await userEvent.keyboard("{Enter}");
        await expect.element(tip.first()).toHaveAttribute("aria-describedby");
        await expect
          .element(page.getByText("Stops only this task. Stop chat remains a separate control."))
          .toBeVisible();
        await userEvent.keyboard("{Escape}");
        const screenshotDirectory = import.meta.env.VITE_CLAUDE_TASK_SCREENSHOT_DIR;
        if (typeof screenshotDirectory === "string" && screenshotDirectory.length > 0) {
          // After qualifying hostile text as inert, capture representative
          // bounded task descriptions for design review rather than publishing
          // the deliberately adversarial fixture as ordinary product copy.
          await view.rerender(
            <div style={{ width, maxWidth: "100%" }}>
              <ProviderTasks
                context={ordinaryTaskContext([
                  ordinaryTaskActivity({
                    index: 0,
                    toolName: "Agent",
                    detail: "Agent: {}",
                    canStop: true,
                  }),
                  ordinaryTaskActivity({ index: 1, toolName: "Bash", detail: "Bash: {}" }),
                  ordinaryTaskActivity({
                    index: 2,
                    toolName: "Agent",
                    detail: "Review renderer ownership checks",
                    canStop: true,
                  }),
                ])}
              />
            </div>,
          );
          await expect
            .element(page.getByText("Review renderer ownership checks", { exact: true }))
            .toBeVisible();
          await page.screenshot({
            path: `${screenshotDirectory}/provider-task-${dark ? "dark" : "light"}-${width}-${scale.replace("%", "")}.png`,
            fullPage: true,
          });
        }
      } finally {
        await view.unmount();
        document.documentElement.classList.toggle("dark", wasDark);
        document.documentElement.style.fontSize = previousFontSize;
        await page.viewport(originalViewport.width, originalViewport.height);
      }
    });
  }

  it("renders received workflow phases and inert agents while controlling only the exact root", async () => {
    controlTask.mockResolvedValue({ status: "accepted" });
    const view = await render(<ProviderTasks context={workflowContext()} />);
    await expect
      .element(page.getByRole("region", { name: "Workflows", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("region", { name: "Active provider tasks" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("article", { name: "Workflow: Review requested implementation" }))
      .toBeVisible();
    await expect
      .element(page.getByText("Review the change and report concrete findings", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("2 phases · 3 agents", { exact: true })).toBeVisible();
    await expect.element(page.getByText("1/1 reported agents done", { exact: true })).toBeVisible();
    await expect.element(page.getByText("0/1 reported agents done", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("region", { name: "Phase 1: Explore implementation" }))
      .toBeVisible();
    await expect
      .element(page.getByText("claude-opus-4-8 · Fallback: claude-sonnet-4-8", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText(`${new Intl.NumberFormat().format(1234)} tokens`, { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("2s", { exact: true })).toBeVisible();
    expect(document.querySelectorAll("[data-workflow-agent-row]")).toHaveLength(3);
    expect(
      document.querySelectorAll("[data-workflow-agent-row] button, [data-workflow-agent-row] a"),
    ).toHaveLength(0);
    expect(document.querySelectorAll("[data-workflow-agent-model]")[1]?.textContent).toBe(
      "Model unavailable",
    );
    expect(document.querySelectorAll("[data-workflow-agent-usage]")[1]?.textContent).toBe(
      "Tokens unavailableDuration unavailable",
    );
    const telemetry = page.getByRole("button", { name: "About workflow telemetry" });
    telemetry.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(telemetry).toHaveAttribute("aria-describedby");
    await expect
      .element(page.getByText(/Model, tokens, duration and status are reported by Claude\./))
      .toBeVisible();
    expect(
      document.getElementById(telemetry.element().getAttribute("aria-describedby")!)?.textContent,
    ).toContain("token counts are not billing totals");
    await userEvent.keyboard("{Escape}");
    await page.getByRole("button", { name: "Stop task", exact: true }).click();
    expect(controlTask).toHaveBeenCalledExactlyOnceWith({
      threadId,
      turnId,
      providerInstanceId: "account-a",
      runtimeId: workflow.runtimeId,
      taskId: "workflow-root",
      taskGeneration: subagent.taskControl!.taskGeneration,
      action: "stop",
    });
    const done = workflowActivity(2, "task.completed", {
      status: "completed",
      workflow: { runtimeId: workflow.runtimeId, providerInstanceId: workflow.providerInstanceId },
      usage: { total_tokens: 1500, duration_ms: 5000 },
    });
    await view.rerender(<ProviderTasks context={workflowContext([workflowStart, done])} />);
    await expect
      .element(page.getByRole("button", { name: "Stop task", exact: true }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("5s", { exact: true })).toBeVisible();
    // Root completion is not evidence that every snapshot agent completed.
    expect(document.querySelectorAll("[data-workflow-agent-status]")[1]?.textContent).toBe(
      "Status unavailable",
    );
    expect(document.querySelectorAll("[data-workflow-agent-status]")[0]?.textContent).toBe("Done");
    // A completed root cannot turn an unreported/running child's phase into
    // complete; counts describe only the explicitly received child statuses.
    await expect.element(page.getByText("0/1 reported agents done", { exact: true })).toBeVisible();
    const delayed = workflowActivity(3, "task.progress", {
      usage: { total_tokens: 9999, duration_ms: 9999 },
    });
    await view.rerender(
      <ProviderTasks context={workflowContext([workflowStart, done, delayed])} />,
    );
    await expect.element(page.getByText("5s", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText(`${new Intl.NumberFormat().format(9999)} tokens`, { exact: true }))
      .not.toBeInTheDocument();
  });

  it("updates one received snapshot and preserves unavailable detail instead of inferring phases", async () => {
    const noSnapshot = {
      ...workflowStart,
      payload: {
        ...(workflowStart.payload as Record<string, unknown>),
        workflow: {
          runtimeId: workflow.runtimeId,
          providerInstanceId: workflow.providerInstanceId,
          name: workflow.name,
        },
        individualTaskControl: undefined,
      },
    };
    const view = await render(<ProviderTasks context={workflowContext([noSnapshot])} />);
    await expect
      .element(page.getByText("Phase details unavailable.", { exact: true }))
      .toBeVisible();
    const supplied = workflowActivity(2, "task.progress", {
      detail: "Exploring",
      usage: { total_tokens: 100, duration_ms: 2000 },
    });
    await view.rerender(<ProviderTasks context={workflowContext([noSnapshot, supplied])} />);
    expect(document.querySelectorAll("[data-workflow-task-card]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-workflow-agent-row]")).toHaveLength(3);
    const omitted = workflowActivity(3, "task.progress", {
      workflow: { runtimeId: workflow.runtimeId, providerInstanceId: workflow.providerInstanceId },
    });
    await view.rerender(
      <ProviderTasks context={workflowContext([noSnapshot, supplied, omitted])} />,
    );
    expect(document.querySelectorAll("[data-workflow-agent-row]")).toHaveLength(3);
    const replacement = workflowActivity(4, "task.progress", {
      workflow: {
        ...workflow,
        phases: [{ index: 2, title: "Final review" }],
        agents: [{ index: 2, phaseIndex: 2, label: "Review complete", status: "completed" }],
      },
    });
    await view.rerender(
      <ProviderTasks context={workflowContext([noSnapshot, supplied, omitted, replacement])} />,
    );
    expect(document.querySelectorAll("[data-workflow-agent-row]")).toHaveLength(1);
    await expect.element(page.getByText("1 phase · 1 agent", { exact: true })).toBeVisible();
    const mixed = workflowActivity(5, "task.progress", {
      workflow: {
        ...workflow,
        phases: [{ index: 2, title: "Final review" }],
        agents: [
          { index: 2, phaseIndex: 2, status: "completed" },
          { index: 4, phaseIndex: 2, status: "failed" },
          { index: 5, phaseIndex: 2 },
        ],
      },
    });
    await view.rerender(
      <ProviderTasks context={workflowContext([noSnapshot, supplied, replacement, mixed])} />,
    );
    await expect.element(page.getByText("1/3 reported agents done", { exact: true })).toBeVisible();
    const emptied = workflowActivity(6, "task.progress", {
      workflow: { ...workflow, phases: [], agents: [], truncated: true },
    });
    await view.rerender(
      <ProviderTasks context={workflowContext([noSnapshot, supplied, emptied])} />,
    );
    await expect
      .element(page.getByText("No phase activity reported.", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Some workflow details were omitted.", { exact: true }))
      .toBeVisible();
    await view.rerender(
      <ProviderTasks
        context={{
          ...workflowContext([workflowStart]),
          providerInstanceId: ProviderInstanceId.make("other-account"),
        }}
      />,
    );
    await expect
      .element(page.getByRole("region", { name: "Workflows", exact: true }))
      .not.toBeInTheDocument();
  });

  it("pages workflow roots without rendering snapshot children as additional tasks", async () => {
    const activities = Array.from({ length: 7 }, (_, index) =>
      workflowActivity(index + 1, "task.started", {
        taskId: `workflow-root-${index}`,
        workflow: { ...workflow, name: `Workflow review ${index}` },
      }),
    );
    const view = await render(<ProviderTasks context={workflowContext(activities)} />);
    expect(document.querySelectorAll("[data-workflow-task-card]")).toHaveLength(5);
    expect(document.querySelectorAll("[data-workflow-agent-row]")).toHaveLength(15);
    await expect
      .element(page.getByRole("button", { name: "Previous workflow page" }))
      .toBeDisabled();
    await expect
      .element(page.getByText("Workflow review 0", { exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Next workflow page" }).click();
    expect(document.querySelectorAll("[data-workflow-task-card]")).toHaveLength(2);
    await expect.element(page.getByText("Workflow review 0", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Next workflow page" })).toBeDisabled();
    await view.rerender(<ProviderTasks context={workflowContext([activities[0]!])} />);
    await expect.element(page.getByText("Workflow review 0", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("navigation", { name: "Workflow pages" }))
      .not.toBeInTheDocument();
  });

  for (const [width, dark, scale] of [
    [430, true, "130%"],
    [960, false, "80%"],
  ] as const) {
    it(`contains long inert workflow copy at ${width}px and ${scale}`, async () => {
      const originalViewport = { width: window.innerWidth, height: window.innerHeight };
      const previousFontSize = document.documentElement.style.fontSize;
      const wasDark = document.documentElement.classList.contains("dark");
      document.documentElement.classList.toggle("dark", dark);
      document.documentElement.style.fontSize = scale;
      await page.viewport(width + 24, 900);
      const longWorkflow = workflowActivity(1, "task.started", {
        detail: "<img src=x onerror=alert('inert')> ".repeat(7),
        workflow: {
          ...workflow,
          name: "LongWorkflowTitle".repeat(12),
          phases: [{ index: 1, title: "LongPhaseTitle".repeat(12) }],
          agents: [
            {
              index: 1,
              phaseIndex: 1,
              label: "LongAgentLabel".repeat(12),
              model: "LongModelIdentifier".repeat(5),
              status: "running",
            },
          ],
        },
      });
      const view = await render(
        <div style={{ width, maxWidth: "100%" }}>
          <ProviderTasks context={workflowContext([longWorkflow])} />
        </div>,
      );
      try {
        const card = document.querySelector<HTMLElement>("[data-workflow-task-card]")!;
        expect(card).not.toBeNull();
        expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
        expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth + 1);
        expect(card.querySelector("img, script, a")).toBeNull();
        // The private opt-in media-preference run qualifies native reduced
        // motion without mocking matchMedia or installing a different runner.
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
          expect(getComputedStyle(card).animationName).toBe("none");
          for (const row of card.querySelectorAll<HTMLElement>("[data-workflow-agent-row]")) {
            expect(getComputedStyle(row).animationName).toBe("none");
          }
        }
        const tip = page.getByRole("button", { name: "About workflow telemetry" });
        tip.element().focus();
        await userEvent.keyboard("{Enter}");
        await expect.element(tip).toHaveAttribute("aria-describedby");
        await expect
          .element(page.getByText(/Model, tokens, duration and status are reported by Claude\./))
          .toBeVisible();
        expect(
          document.getElementById(tip.element().getAttribute("aria-describedby")!)?.textContent,
        ).toContain("not a running clock");
        await userEvent.keyboard("{Escape}");
        const screenshotDirectory = import.meta.env.VITE_CLAUDE_WORKFLOW_SCREENSHOT_DIR;
        if (typeof screenshotDirectory === "string" && screenshotDirectory.length > 0) {
          // Opt-in visual evidence uses this synthetic browser harness only.
          // It never loads a user profile or sends an inference request.
          await view.rerender(
            <div style={{ width, maxWidth: "100%" }}>
              <ProviderTasks context={workflowContext()} />
            </div>,
          );
          await expect
            .element(page.getByText("1/1 reported agents done", { exact: true }))
            .toBeVisible();
          await page.screenshot({
            path: `${screenshotDirectory}/workflow-${dark ? "dark" : "light"}-${width}-${scale.replace("%", "")}.png`,
            fullPage: true,
          });
        }
      } finally {
        await view.unmount();
        document.documentElement.classList.toggle("dark", wasDark);
        document.documentElement.style.fontSize = previousFontSize;
        await page.viewport(originalViewport.width, originalViewport.height);
      }
    });
  }

  it("renders read-only Gemini workflow cards without Claude placeholder fields and shows Antigravity telemetry copy", async () => {
    const geminiWorkflow = {
      runtimeId: workflow.runtimeId,
      providerInstanceId: ProviderInstanceId.make("gemini"),
      source: "gemini-workflow-record" as const,
      name: "Audit sections",
      phases: [{ index: 1, title: "Discovery" }],
      agents: [
        {
          index: 1,
          phaseIndex: 1,
          label: "auditor-with-model",
          model: "self",
          status: "running" as const,
        },
        {
          index: 2,
          phaseIndex: 1,
          label: "auditor-no-model",
          status: "completed" as const,
        },
      ],
    };
    const geminiStart: OrchestrationThreadActivity = {
      id: EventId.make("gemini-wf-browser-1"),
      kind: "task.started",
      sequence: 1,
      tone: "info",
      summary: "Workflow task started",
      turnId,
      createdAt: "2026-10-09T00:00:01.000Z",
      payload: {
        taskId: "call_gemini_wf",
        taskType: "workflow",
        detail: "Audit sections",
        workflow: geminiWorkflow,
      },
    };
    const view = await render(
      <ProviderTasks
        context={{
          environmentId,
          threadId,
          providerInstanceId: geminiWorkflow.providerInstanceId,
          runtimeSession: {
            orchestrationStatus: "running",
            subagentRuntimeId: geminiWorkflow.runtimeId,
          },
          activities: [geminiStart],
        }}
      />,
    );
    await expect
      .element(page.getByRole("article", { name: "Workflow: Audit sections" }))
      .toBeVisible();
    // Title and identical description must not duplicate.
    await expect.element(page.getByText("Audit sections", { exact: true })).toHaveLength(1);
    await expect.element(page.getByText("self", { exact: true })).toBeVisible();
    expect(document.querySelectorAll("[data-workflow-agent-model]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-workflow-agent-usage]")).toHaveLength(0);
    await expect.element(page.getByText("Model unavailable")).not.toBeInTheDocument();
    await expect.element(page.getByText("Tokens unavailable")).not.toBeInTheDocument();
    await expect.element(page.getByText("Duration unavailable")).not.toBeInTheDocument();

    const tip = page.getByRole("button", { name: "About workflow telemetry" });
    tip.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(
        page.getByText(
          "Phases, agents, and status are observed from the local Antigravity workflow record.",
          { exact: true },
        ),
      )
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await view.unmount();
  });

  it("renders bounded non-agent native task controls with accessible pagination and authoritative removal", async () => {
    const context: ProviderTasksContext = {
      environmentId,
      threadId,
      providerInstanceId: ProviderInstanceId.make("account-a"),
      runtimeSession: { orchestrationStatus: "running", subagentRuntimeId: subagent.runtimeId },
      activities: Array.from({ length: 7 }, (_, index) => ({
        id: EventId.make(`native-${index}`),
        kind: "task.started",
        tone: "info",
        summary: `Shell task ${index}`,
        createdAt: "2026-10-05T00:00:00Z",
        turnId,
        payload: {
          taskId: `native-${index}`,
          individualTaskControl: {
            taskId: `native-${index}`,
            runtimeId: SubagentRuntimeId.make(subagent.runtimeId!),
            capability: { ...subagent.taskControl!, canBackground: false },
          },
        },
      })),
    };
    controlTask.mockResolvedValue({ status: "accepted" });
    const view = await render(<ProviderTasks context={context} />);
    await expect.element(page.getByRole("region", { name: "Active provider tasks" })).toBeVisible();
    await expect.element(page.getByText("Shell task 5", { exact: true })).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect.element(page.getByText("Shell task 5", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Run in background" }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Stop task", exact: true }).first().click();
    expect(controlTask.mock.calls[0]?.[0]).toMatchObject({ taskId: "native-5", action: "stop" });
    await view.rerender(<ProviderTasks context={{ ...context, activities: [] }} />);
    await expect
      .element(page.getByRole("button", { name: "Stop task", exact: true }))
      .not.toBeInTheDocument();
  });
  it("offers accessible explicit priority choices and explains Later is not a schedule", async () => {
    await render(<PriorityHarness />);
    await expect
      .element(page.getByText("Message delivery", { exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "More composer controls" }).click();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Automatic", exact: true }))
      .toHaveAttribute("aria-checked", "true");
    const now = page.getByRole("menuitemradio", { name: "Now", exact: true });
    await now.hover();
    await expect
      .element(page.getByRole("tooltip"))
      .toHaveTextContent("Join the active turn; supported work may move to the background.");
    await now.click();
    await expect.element(now).toHaveAttribute("aria-checked", "true");
    const later = page.getByRole("menuitemradio", { name: "Later", exact: true });
    await later.hover();
    await expect
      .element(page.getByRole("tooltip"))
      .toHaveTextContent("Let Claude defer this behind more urgent messages—not a scheduled time.");
    await later.click();
    await expect.element(later).toHaveAttribute("aria-checked", "true");
  });
  it("binds stop to the displayed account/runtime/task incarnation and waits for native completion", async () => {
    controlTask.mockResolvedValue({ status: "accepted" });
    const view = await render(
      <SubagentTaskControls {...{ environmentId, threadId, turnId, subagent }} />,
    );
    await page.getByRole("button", { name: "Stop task", exact: true }).click();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Stop requested. Waiting for the provider’s status update.");
    expect(controlTask).toHaveBeenCalledExactlyOnceWith({
      threadId,
      turnId,
      providerInstanceId: "account-a",
      runtimeId: subagent.runtimeId,
      taskId: "native-task",
      taskGeneration: subagent.taskControl!.taskGeneration,
      action: "stop",
    });
    await expect
      .element(page.getByRole("button", { name: "Stop task", exact: true }))
      .toBeDisabled();
    await view.rerender(
      <SubagentTaskControls
        {...{ environmentId, threadId, turnId }}
        subagent={{ ...subagent, status: "stopped" }}
      />,
    );
    await expect
      .element(page.getByRole("button", { name: "Stop task", exact: true }))
      .not.toBeInTheDocument();
  });
  it("keeps uncertain background outcomes distinct and never sends an implicit background-all request", async () => {
    controlTask.mockResolvedValue({ status: "unknown" });
    await render(<SubagentTaskControls {...{ environmentId, threadId, turnId, subagent }} />);
    await page.getByRole("button", { name: "Run in background" }).click();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent(
        "Delivery is uncertain. Waiting for a provider update; this action will not be repeated automatically.",
      );
    expect(controlTask.mock.calls[0]?.[0]).toMatchObject({
      action: "background",
      taskId: "native-task",
    });
    await expect.element(page.getByRole("button", { name: "Run in background" })).toBeDisabled();
  });
  it("does not expose controls for missing capability or unverified liveness", async () => {
    await render(
      <SubagentTaskControls
        {...{ environmentId, threadId, turnId }}
        subagent={{ ...subagent, status: "unknown" }}
      />,
    );
    await expect
      .element(page.getByRole("button", { name: "Stop task", exact: true }))
      .not.toBeInTheDocument();
    expect(controlTask).not.toHaveBeenCalled();
  });
});
