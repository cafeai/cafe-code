import "../../index.css";
import {
  EnvironmentId,
  EventId,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
  type RuntimeWorkflowPresentation,
} from "@cafecode/contracts";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentTaskControls } from "./SubagentTaskControls";
import { ProviderTasks, type ProviderTasksContext } from "./ProviderTasks";
import type { WorkLogEntry } from "../../session-logic";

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
        detail:
          index === 1
            ? '<img src=x onerror=alert("inert")> Owner fixture 1'
            : `Owner fixture ${index}`,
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
    const display = (received: readonly OrchestrationThreadActivity[]) => (
      <ProviderTasks context={ordinaryTaskContext(received)} />
    );
    const view = await render(display(activities));
    try {
      const rows = document.querySelectorAll<HTMLElement>("[data-provider-task-row]");
      expect(rows).toHaveLength(4);
      for (const [index, row] of rows.entries()) {
        const slot = row.querySelector<HTMLElement>("[data-provider-task-owner-slot]")!;
        expect(slot).not.toBeNull();
        expect(row.querySelector("img, a, script")).toBeNull();
        expect(row.outerHTML).not.toContain(child);
        expect(row.outerHTML).not.toContain("foreign-private-child");
        if (index !== 2) expect(slot.childElementCount).toBe(0);
        else {
          const icon = slot.querySelector<SVGElement>("svg[data-cafe-subagent-avatar]")!;
          expect(icon).not.toBeNull();
          expect(icon.getAttribute("aria-hidden")).toBe("true");
          expect(icon.getAttribute("focusable")).toBe("false");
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
          display([activities[0]!, activities[1]!, activities[2]!, update, activities[3]!]),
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
          expect(slot.querySelector("svg[data-cafe-subagent-avatar]")).not.toBeNull();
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
    expect(document.querySelectorAll("[data-workflow-agent-row]")).toHaveLength(3);
    expect(
      document.querySelectorAll("[data-workflow-agent-row] button, [data-workflow-agent-row] a"),
    ).toHaveLength(0);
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
