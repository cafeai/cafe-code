import "../../index.css";

import { ThreadId, type ProviderThreadGoal } from "@cafecode/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";

import {
  ThreadGoalDialog,
  type ThreadGoalDialogMode,
  type ThreadGoalSetPatch,
} from "./ThreadGoalControl";

function makeGoal(overrides: Partial<ProviderThreadGoal> = {}): ProviderThreadGoal {
  return {
    threadId: ThreadId.make("thread-goal-1"),
    objective: "Initial objective",
    status: "active",
    tokenBudget: 25_000,
    tokensUsed: 1_200,
    timeUsedSeconds: 90,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:01:00.000Z",
    ...overrides,
  };
}

let mounted: Awaited<ReturnType<typeof render>> | undefined;

afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

function renderDialog(props: {
  readonly open?: boolean;
  readonly requestRevision?: number;
  readonly mode?: ThreadGoalDialogMode;
  readonly seedObjective?: string | null;
  readonly confirmReplacement?: boolean;
  readonly goal: ProviderThreadGoal | null;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onSetGoal?: (patch: ThreadGoalSetPatch) => Promise<void>;
  readonly onClearGoal?: () => Promise<void>;
}) {
  return (
    <ThreadGoalDialog
      open={props.open ?? true}
      requestRevision={props.requestRevision ?? 1}
      mode={props.mode ?? "summary"}
      seedObjective={props.seedObjective ?? null}
      confirmReplacement={props.confirmReplacement ?? false}
      goal={props.goal}
      activeTurnStartedAt={null}
      isTurnRunning={false}
      onOpenChange={props.onOpenChange ?? vi.fn()}
      onSetGoal={props.onSetGoal ?? vi.fn(async () => {})}
      onClearGoal={props.onClearGoal ?? vi.fn(async () => {})}
    />
  );
}

it("keeps typed edits and edit mode across token-count updates while still refreshing summary and sending budget", async () => {
  const onSetGoal = vi.fn<(patch: ThreadGoalSetPatch) => Promise<void>>(async () => {});
  const initialGoal = makeGoal();

  mounted = await render(renderDialog({ goal: initialGoal, mode: "summary", onSetGoal }));

  // Read-only summary refreshes when progress updates arrive.
  await expect.element(page.getByText("1,200", { exact: true })).toBeVisible();
  const progressedBeforeEdit = makeGoal({
    tokensUsed: 2_400,
    updatedAt: "2026-12-20T10:02:00.000Z",
  });
  await mounted.rerender(renderDialog({ goal: progressedBeforeEdit, mode: "summary", onSetGoal }));
  await expect.element(page.getByText("2,400", { exact: true })).toBeVisible();

  // Switch to Edit mode and type new objective and token budget.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const objectiveBox = page.getByLabelText("Objective");
  const budgetInput = page.getByLabelText("Token budget");
  await expect.element(objectiveBox).toHaveValue("Initial objective");
  await expect.element(budgetInput).toHaveValue(25_000);

  await userEvent.clear(objectiveBox);
  await userEvent.type(objectiveBox, "Refined user objective");
  await userEvent.clear(budgetInput);
  await userEvent.type(budgetInput, "50000");

  // Token-count progress update arrives while typing: must keep edit mode, text, and budget.
  const progressedWhileTyping = makeGoal({
    tokensUsed: 3_600,
    timeUsedSeconds: 180,
    updatedAt: "2026-12-20T10:03:00.000Z",
  });
  await mounted.rerender(renderDialog({ goal: progressedWhileTyping, mode: "summary", onSetGoal }));

  await expect.element(page.getByRole("heading", { name: "Edit goal", exact: true })).toBeVisible();
  await expect.element(page.getByLabelText("Objective")).toHaveValue("Refined user objective");
  await expect.element(page.getByLabelText("Token budget")).toHaveValue(50_000);

  // Saving sends the edited objective, budget, and the non-conflicting progress updatedAt.
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => onSetGoal.mock.calls.length).toBe(1);
  expect(onSetGoal).toHaveBeenCalledWith({
    objective: "Refined user objective",
    tokenBudget: 50_000,
    expectedUpdatedAt: "2026-12-20T10:03:00.000Z",
  });
});

it("keeps expectedUpdatedAt pinned to the baseline when the objective changes elsewhere while typing", async () => {
  const onSetGoal = vi.fn<(patch: ThreadGoalSetPatch) => Promise<void>>(async () => {});
  const initialGoal = makeGoal({
    objective: "Baseline objective",
    updatedAt: "2026-12-20T10:01:00.000Z",
  });

  mounted = await render(renderDialog({ goal: initialGoal, mode: "edit", onSetGoal }));

  const objectiveBox = page.getByLabelText("Objective");
  await userEvent.clear(objectiveBox);
  await userEvent.type(objectiveBox, "Local draft");

  // Another client changes the objective, followed by another token tick.
  await mounted.rerender(
    renderDialog({
      goal: makeGoal({
        objective: "Changed elsewhere",
        updatedAt: "2026-12-20T10:04:00.000Z",
      }),
      mode: "edit",
      onSetGoal,
    }),
  );
  await mounted.rerender(
    renderDialog({
      goal: makeGoal({
        objective: "Changed elsewhere",
        tokensUsed: 4_000,
        updatedAt: "2026-12-20T10:05:00.000Z",
      }),
      mode: "edit",
      onSetGoal,
    }),
  );

  // Draft stays intact, and saving still sends the original baseline updatedAt so the server rejects a silent overwrite.
  await expect.element(page.getByLabelText("Objective")).toHaveValue("Local draft");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => onSetGoal.mock.calls.length).toBe(1);
  expect(onSetGoal).toHaveBeenCalledWith({
    objective: "Local draft",
    tokenBudget: 25_000,
    expectedUpdatedAt: "2026-12-20T10:01:00.000Z",
  });
});

it("keeps the save button blocked when a goal update arrives while saving", async () => {
  let resolveSave: (() => void) | undefined;
  const onSetGoal = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveSave = resolve;
      }),
  );
  const onOpenChange = vi.fn();
  const initialGoal = makeGoal();

  mounted = await render(
    renderDialog({ goal: initialGoal, mode: "edit", onSetGoal, onOpenChange }),
  );

  const saveButton = page.getByRole("button", { name: "Save", exact: true });
  await saveButton.click();

  const savingButton = page.getByRole("button", { name: "Saving", exact: true });
  await expect.element(savingButton).toBeDisabled();

  // Goal update arrives mid-save: pending must remain true and the button must stay disabled.
  await mounted.rerender(
    renderDialog({
      goal: makeGoal({ tokensUsed: 5_000, updatedAt: "2026-12-20T10:06:00.000Z" }),
      mode: "edit",
      onSetGoal,
      onOpenChange,
    }),
  );

  await expect.element(page.getByRole("button", { name: "Saving", exact: true })).toBeDisabled();
  expect(onSetGoal).toHaveBeenCalledTimes(1);

  resolveSave?.();
  await expect.poll(() => onOpenChange.mock.calls.length).toBe(1);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("hides the Token budget field when replacing a goal, keeps it when creating, and resets on a new request revision", async () => {
  const onSetGoal = vi.fn<(patch: ThreadGoalSetPatch) => Promise<void>>(async () => {});
  const existingGoal = makeGoal();

  // Replace mode: no Token budget field, and Save sends replaceExisting without tokenBudget.
  mounted = await render(
    renderDialog({
      goal: existingGoal,
      mode: "replace",
      seedObjective: "Replacement goal",
      requestRevision: 1,
      onSetGoal,
    }),
  );

  await expect
    .element(page.getByRole("heading", { name: "Replace goal", exact: true }))
    .toBeVisible();
  await expect.element(page.getByLabelText("Objective")).toHaveValue("Replacement goal");
  expect(document.querySelector('input[type="number"]')).toBeNull();

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => onSetGoal.mock.calls.length).toBe(1);
  expect(onSetGoal).toHaveBeenCalledWith({
    objective: "Replacement goal",
    replaceExisting: true,
    expectedUpdatedAt: existingGoal.updatedAt,
  });

  // A new request revision opens the dialog in edit mode with the budget field present.
  await mounted.rerender(
    renderDialog({
      goal: existingGoal,
      mode: "edit",
      seedObjective: null,
      requestRevision: 2,
      onSetGoal,
    }),
  );
  await expect.element(page.getByRole("heading", { name: "Edit goal", exact: true })).toBeVisible();
  await expect.element(page.getByLabelText("Token budget")).toBeVisible();

  // Create mode (goal === null) also shows the Token budget field.
  await mounted.rerender(
    renderDialog({
      goal: null,
      mode: "edit",
      seedObjective: null,
      requestRevision: 3,
      onSetGoal,
    }),
  );
  await expect
    .element(page.getByRole("heading", { name: "Create goal", exact: true }))
    .toBeVisible();
  await expect.element(page.getByLabelText("Token budget")).toBeVisible();
});
