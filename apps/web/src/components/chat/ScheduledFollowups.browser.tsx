import "../../index.css";

import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledFollowupId,
  ScheduledFollowupRunId,
  ThreadId,
  type EnvironmentApi,
  type ScheduledFollowupRecord,
  type ScheduledFollowupRun,
  type ServerProvider,
} from "@cafecode/contracts";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { ScheduledFollowups, type ScheduledFollowupsContext } from "./ScheduledFollowups";

const environmentId = EnvironmentId.make("schedule-browser-environment");
const threadId = ThreadId.make("schedule-browser-chat");
const instanceId = ProviderInstanceId.make("codex-private-fixture");
const now = "2026-10-04T09:00:00.000Z";
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Personal Codex",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: now,
  slashCommands: [],
  skills: [],
  models: [
    { slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: null },
    {
      slug: "gpt-6.1-sol",
      name: "GPT-6.1 Sol",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            type: "select",
            label: "Reasoning effort",
            options: [
              { id: "medium", label: "Medium" },
              { id: "ultra", label: "Ultra" },
            ],
          },
          { id: "fastMode", type: "boolean", label: "Fast mode" },
        ],
      },
    },
  ],
};
const context: ScheduledFollowupsContext = {
  environmentId,
  threadId,
  provider,
  modelSelection: {
    instanceId,
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "ultra" }],
  },
  unavailable: false,
};

function makeSchedule(
  index = 1,
  overrides: Partial<ScheduledFollowupRecord> = {},
): ScheduledFollowupRecord {
  return {
    id: ScheduledFollowupId.make(`11111111-1111-4111-8111-${String(index).padStart(12, "0")}`),
    threadId,
    revision: 3,
    state: "active",
    name: `Build check ${index}`,
    prompt: "Check the synthetic build. Report changes only.",
    recurrence: { kind: "interval", anchorAt: now, everyMinutes: 5, timeZone: "Asia/Tokyo" },
    modelSelection: null,
    notificationPolicy: "changes-and-errors",
    endAt: null,
    maxRuns: null,
    allowAutoFinish: false,
    authorizedInstanceId: instanceId,
    permissionCeiling: "approval-required",
    createdAt: now,
    updatedAt: now,
    nextRunAt: "2099-10-04T09:05:00.000Z",
    runCount: 0,
    lastRun: null,
    ...overrides,
  };
}

function makeRun(index = 1, overrides: Partial<ScheduledFollowupRun> = {}): ScheduledFollowupRun {
  return {
    id: ScheduledFollowupRunId.make(`22222222-2222-4222-8222-${String(index).padStart(12, "0")}`),
    scheduleId: makeSchedule().id,
    revision: 3,
    dueAt: now,
    state: "completed",
    commandId: CommandId.make(`scheduled-command-${index}`),
    messageId: MessageId.make(`scheduled-message-${index}`),
    intentSequence: 1,
    turnId: null,
    modelSelection: null,
    createdAt: now,
    startedAt: now,
    completedAt: now,
    result: "no-change",
    summary: `Run ${index} summary`,
    errorCode: null,
    ...overrides,
  };
}

function installApi(initial: readonly ScheduledFollowupRecord[] = []) {
  let records = [...initial];
  const api = {
    list: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["list"]>(async () => ({
      schedules: records.filter((record) => record.state !== "deleted"),
      backendOnline: true as const,
    })),
    save: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["save"]>(async (input) => {
      const prior = records.find((entry) => entry.id === input.id);
      const saved = {
        ...makeSchedule(50),
        ...prior,
        ...input,
        revision: (prior?.revision ?? 0) + 1,
        state: "active" as const,
      };
      records = [...records.filter((entry) => entry.id !== saved.id), saved];
      return saved;
    }),
    setStatus: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["setStatus"]>(
      async (input) => {
        const prior = records.find((entry) => entry.id === input.id)!;
        const saved = { ...prior, state: input.state, revision: prior.revision + 1 };
        records = records.map((entry) => (entry.id === input.id ? saved : entry));
        return saved;
      },
    ),
    runNow: vi.fn(async () => makeRun(1, { state: "waiting", completedAt: null })),
    history: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["history"]>(async () => ({
      runs: [],
      nextCursor: null,
    })),
    notification: vi.fn(async () => ({ notify: true })),
  };
  __setEnvironmentApiOverrideForTests(environmentId, {
    scheduledFollowups: api,
  } as unknown as EnvironmentApi);
  return api;
}

/** Editor dropdowns are Select primitives: open by their field label, pick by name. */
async function chooseOption(label: string, option: string) {
  await page.getByLabelText(label, { exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function chooseTimeZone(zone: string) {
  const localZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  await chooseOption("Timezone", zone === localZone ? `${zone} (computer local time)` : zone);
}

function scheduleButton(name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function fillRequired() {
  await page.getByLabelText("Name", { exact: true }).fill("Watch the build");
  await page
    .getByLabelText("Instructions", { exact: true })
    .fill("Check the build every five minutes; stop when it passes.");
}

/** Resolve expectations directly from the browser's clock zone. Importing the
 * production formatter here could allow a wrong selected-zone display policy
 * to satisfy both sides of the assertion. */
function computerLocalTime(instant: string): string {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
  }).format(new Date(instant));
}

describe("scheduled follow-ups Tasks UI", () => {
  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("keeps a waiting occurrence distinct from a failed provider run", async () => {
    const run = makeRun(1, {
      state: "waiting",
      intentSequence: null,
      startedAt: null,
      completedAt: null,
      result: null,
      summary: null,
    });
    const saved = makeSchedule(1, { lastRun: run });
    const api = installApi([saved]);
    api.history.mockResolvedValue({ runs: [run], nextCursor: null });
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      const card = page.getByRole("article", { name: `Scheduled follow-up: ${saved.name}` });
      await expect.element(card.getByText("Waiting for this chat", { exact: true })).toBeVisible();
      await expect
        .element(card.getByRole("button", { name: "Run now", exact: true }))
        .toBeDisabled();
      await card.getByRole("button", { name: "Run history", exact: true }).click();
      const history = page.getByLabelText(`Run history for ${saved.name}`);
      await expect
        .element(history.getByText("Waiting for this chat", { exact: true }))
        .toBeVisible();
      expect(card.element().textContent).not.toContain("Failed");
      expect(card.element().textContent).not.toContain("unavailable");
      expect(api.runNow).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("requires review before running a schedule after the chat account changes", async () => {
    const api = installApi([
      makeSchedule(1, { authorizedInstanceId: ProviderInstanceId.make("previous-account") }),
    ]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await expect
        .element(page.getByText("Account changed; review before enabling", { exact: false }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Run now", exact: true }))
        .toBeDisabled();
      await expect.element(page.getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
      expect(api.runNow).not.toHaveBeenCalled();
      expect(api.setStatus).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps existing follow-ups manageable on Muse without offering scheduled delivery", async () => {
    const saved = makeSchedule();
    const api = installApi([saved]);
    api.history.mockResolvedValue({ runs: [makeRun()], nextCursor: null });
    const screen = await render(<ScheduledFollowups context={context} />);
    const museId = ProviderInstanceId.make("muse_studio");
    const muse: ScheduledFollowupsContext = {
      ...context,
      modelSelection: { instanceId: museId, model: "muse-ember-1.1" },
      provider: {
        ...provider,
        driver: ProviderDriverKind.make("muse"),
        instanceId: museId,
        displayName: "Studio",
        models: [],
      },
    };
    try {
      await scheduleButton("Edit").click();
      const name = page.getByLabelText("Name", { exact: true });
      await name.fill("Retained edit");
      await screen.rerender(<ScheduledFollowups context={muse} />);
      await expect.element(scheduleButton("Save changes")).toBeDisabled();
      await expect.element(page.getByText(/This account will execute/)).not.toBeInTheDocument();
      await screen.rerender(<ScheduledFollowups context={context} />);
      await expect.element(name).toHaveValue("Retained edit");
      await expect.element(scheduleButton("Save changes")).toBeEnabled();
      await scheduleButton("Cancel").click();
      await screen.rerender(<ScheduledFollowups context={muse} />);
      await expect.element(scheduleButton("New follow-up")).not.toBeInTheDocument();
      await expect.element(scheduleButton("Run now")).toBeDisabled();
      await scheduleButton("Run history").click();
      await expect.element(page.getByText("Run 1 summary", { exact: true })).toBeVisible();
      await scheduleButton("Pause").click();
      await expect.element(page.getByText("Paused", { exact: true })).toBeVisible();
      await expect.element(scheduleButton("Resume")).not.toBeInTheDocument();
      await scheduleButton("Delete").click();
      await scheduleButton("Delete schedule").click();
      await expect.element(page.getByRole("article")).not.toBeInTheDocument();
      expect(api.setStatus.mock.calls.map(([request]) => request.state)).toEqual([
        "paused",
        "deleted",
      ]);
      expect(api.save).not.toHaveBeenCalled();
      expect(api.runNow).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("opens review for a paused schedule under the current account instead of resuming its old account", async () => {
    const previousAccount = ProviderInstanceId.make("previous-schedule-account");
    const record = makeSchedule(1, {
      state: "paused",
      authorizedInstanceId: previousAccount,
      modelSelection: { instanceId: previousAccount, model: "gpt-6.1-sol" },
    });
    const api = installApi([record]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await expect
        .element(page.getByText("Account changed; review before enabling", { exact: false }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Resume", exact: true }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect
        .element(page.getByRole("form", { name: "Scheduled follow-up editor" }))
        .toBeVisible();
      expect(api.save).not.toHaveBeenCalled();
      expect(api.setStatus).not.toHaveBeenCalled();
      expect(api.runNow).not.toHaveBeenCalled();
      await page.getByText("Model and run settings", { exact: true }).click();
      await expect
        .element(
          page.getByText(
            "Account: Personal Codex. This account will execute and pay for these follow-ups.",
            { exact: true },
          ),
        )
        .toBeVisible();
      expect(
        page.getByRole("form", { name: "Scheduled follow-up editor" }).element().textContent,
      ).not.toContain(previousAccount);
      await page.getByRole("button", { name: "Save changes", exact: true }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        id: record.id,
        expectedRevision: record.revision,
        expectedInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6.1-sol" },
      });
      expect(api.setStatus).not.toHaveBeenCalled();
      expect(api.runNow).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("creates a reviewed recurrence with same-account model options, notification policy, and run limits", async () => {
    const api = installApi();
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "New follow-up" }).click();
      await fillRequired();
      await chooseOption("Repeat", "Weekdays");
      await expect.element(page.getByRole("radio", { name: /Wait for idle/ })).toBeChecked();
      await page.getByRole("radio", { name: /Steer active turn/ }).click();
      await expect.element(page.getByText("Send one steer to this turn")).toBeVisible();
      await chooseOption("If due while", "Awaiting input");
      await expect.element(page.getByText("Wait for your response")).toBeVisible();
      await page.getByLabelText("Time in selected timezone").fill("10:30");
      await chooseTimeZone("Asia/Tokyo");
      await expect.element(page.getByLabelText("Upcoming runs")).toBeVisible();
      await page.getByText("Model and run settings", { exact: true }).click();
      await chooseOption("Model settings", "Choose settings for follow-ups");
      await chooseOption("Model", "GPT-6.1 Sol");
      await chooseOption("Reasoning effort", "Medium");
      await page.getByLabelText("Fast mode", { exact: true }).click();
      await chooseOption("Notifications", "Errors only");
      await page.getByLabelText("Maximum runs", { exact: true }).fill("10");
      await page
        .getByLabelText(
          "Allow the agent to finish this schedule when the instructions are satisfied.",
        )
        .click();
      await page.getByRole("button", { name: "Create follow-up" }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        expectedInstanceId: instanceId,
        name: "Watch the build",
        deliveryMode: "steer-if-active",
        recurrence: {
          kind: "calendar",
          timeZone: "Asia/Tokyo",
          hour: 10,
          minute: 30,
          weekdays: [1, 2, 3, 4, 5],
        },
        modelSelection: {
          instanceId,
          model: "gpt-6.1-sol",
          options: [
            { id: "reasoningEffort", value: "medium" },
            { id: "fastMode", value: true },
          ],
        },
        notificationPolicy: "errors-only",
        maxRuns: 10,
        allowAutoFinish: true,
      });
      expect(api.save.mock.calls[0]?.[0]).not.toHaveProperty("id");
      await expect.element(page.getByRole("heading", { name: "Watch the build" })).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("edits custom calendar constraints and preserves the reviewed revision", async () => {
    const record = makeSchedule();
    const api = installApi([record]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await chooseOption("Repeat", "Custom calendar");
      await page.getByLabelText("Weekdays (0–6)").fill("1,3");
      await page.getByLabelText("Days of month (1–31)").fill("1,15");
      await page.getByLabelText("Months (1–12)").fill("1,6,12");
      await page.getByRole("button", { name: "Save changes" }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save.mock.calls[0]?.[0]).toMatchObject({
        id: record.id,
        expectedRevision: 3,
        recurrence: { kind: "calendar", weekdays: [1, 3], monthDays: [1, 15], months: [1, 6, 12] },
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps an invalid saved timezone non-actionable without a permissive fallback", async () => {
    const api = installApi([
      makeSchedule(1, {
        recurrence: {
          kind: "once",
          at: "2099-10-04T09:30:00.000Z",
          timeZone: "invalid-zone",
        },
      }),
    ]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
      await expect
        .element(
          page
            .getByLabelText("Upcoming runs")
            .getByText(
              "Check the time, timezone, and recurrence fields. Intervals must be at least 5 minutes.",
              { exact: true },
            ),
        )
        .toBeVisible();
      await page.getByLabelText("Name", { exact: true }).fill("Still invalid saved timezone");
      await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
      expect(api.save).not.toHaveBeenCalled();
      expect(api.setStatus).not.toHaveBeenCalled();
      expect(api.runNow).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it.each(["clear", "replace"] as const)(
    "requires explicit review before the owner can %s a saved end date outside the native input range",
    async (resolution) => {
      const originalEndAt = "9999-12-31T23:30:00.000Z";
      const saved = makeSchedule(1, {
        recurrence: { kind: "once", at: "2099-10-04T00:30:00.000Z", timeZone: "Asia/Tokyo" },
        endAt: originalEndAt,
      });
      const api = installApi([saved]);
      const screen = await render(<ScheduledFollowups context={context} />);
      try {
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        await page
          .getByLabelText("Instructions", { exact: true })
          .fill("Only edit the instructions.");
        await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
        await expect
          .element(
            page
              .getByLabelText("Upcoming runs")
              .getByText(
                "Review the saved end date in Model and run settings: enter a new date or explicitly clear it.",
                { exact: true },
              ),
          )
          .toBeVisible();

        // The native control cannot express Tokyo's year 10000. Neither its
        // blank value nor a direct form submission authorizes removing the
        // saved execution limit, even after another draft field was edited.
        const form = page.getByRole("form", { name: "Scheduled follow-up editor" }).element();
        (form as HTMLFormElement).requestSubmit();
        await expect.element(page.getByRole("alert")).toBeVisible();
        expect(api.save).not.toHaveBeenCalled();
        expect(api.setStatus).not.toHaveBeenCalled();
        expect(api.runNow).not.toHaveBeenCalled();

        await page.getByText("Model and run settings", { exact: true }).click();
        await expect.element(page.getByLabelText("End at", { exact: true })).toHaveValue("");
        await expect
          .element(
            page.getByText(
              `The saved end limit cannot be shown in its scheduling timezone. Saved limit: ${computerLocalTime(originalEndAt)}`,
              { exact: true },
            ),
          )
          .toBeVisible();
        const clear = page.getByRole("button", { name: "Clear saved end date", exact: true });
        await expect.element(clear).toBeVisible();
        if (resolution === "clear") {
          await clear.click();
        } else {
          await page.getByLabelText("End at", { exact: true }).fill("2099-10-04T10:30");
        }
        await expect.element(page.getByRole("button", { name: "Save changes" })).toBeEnabled();
        await expect.element(clear).not.toBeInTheDocument();
        await page.getByRole("button", { name: "Save changes" }).click();
        await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
        expect(api.save.mock.calls[0]?.[0]).toMatchObject({
          id: saved.id,
          expectedRevision: saved.revision,
          recurrence: saved.recurrence,
          endAt: resolution === "clear" ? null : "2099-10-04T01:30:00.000Z",
        });
        expect(api.setStatus).not.toHaveBeenCalled();
        expect(api.runNow).not.toHaveBeenCalled();
      } finally {
        await screen.unmount();
      }
    },
  );

  it("preserves precise saved America/New_York one-shot and end instants when editing only instructions", async () => {
    // Both saved instants are in the second 01:xx hour of New York's
    // November fold. Re-parsing the minute text would select the earlier
    // occurrence and lose both the reviewed instant and its precision.
    const timeZone = "America/New_York";
    const at = "2099-11-01T06:30:27.123Z";
    const endAt = "2099-11-01T06:45:57.456Z";
    const api = installApi([
      makeSchedule(1, { recurrence: { kind: "once", at, timeZone }, endAt }),
    ]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect
        .element(page.getByLabelText("Run at", { exact: true }))
        .toHaveValue("2099-11-01T01:30");
      await page.getByText("Model and run settings", { exact: true }).click();
      await expect
        .element(page.getByLabelText("End at", { exact: true }))
        .toHaveValue("2099-11-01T01:45");
      await page
        .getByLabelText("Instructions", { exact: true })
        .fill("Only update the instructions.");
      await page.getByRole("button", { name: "Save changes" }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save.mock.calls[0]?.[0]).toMatchObject({ recurrence: { at }, endAt });
    } finally {
      await screen.unmount();
    }
  });

  it("requires explicit proposal review before enabling an agent-created schedule", async () => {
    const api = installApi([
      makeSchedule(1, { state: "pending_confirmation", deliveryMode: "steer-if-active" }),
    ]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await expect.element(page.getByText("Needs your approval", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("Proposed by an agent — review before enabling.", { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByText("Account: Personal Codex", { exact: true }))
        .toBeVisible();
      expect(api.save).not.toHaveBeenCalled();
      expect(api.setStatus).not.toHaveBeenCalled();
      await expect
        .element(page.getByRole("button", { name: "Run now", exact: true }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Review & enable" }).click();
      await expect.element(page.getByRole("radio", { name: /Steer active turn/ })).toBeChecked();
      await page.getByRole("radio", { name: /Wait for idle/ }).click();
      await expect
        .element(page.getByLabelText("Instructions", { exact: true }))
        .toHaveValue("Check the synthetic build. Report changes only.");
      await page.getByText("Model and run settings", { exact: true }).click();
      await expect
        .element(
          page.getByText(
            "Account: Personal Codex. This account will execute and pay for these follow-ups.",
            { exact: false },
          ),
        )
        .toBeVisible();
      expect(api.save).not.toHaveBeenCalled();
      expect(api.setStatus).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Approve & enable" }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save.mock.calls[0]?.[0].expectedRevision).toBe(3);
      expect(api.save.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        expectedInstanceId: instanceId,
        modelSelection: null,
        deliveryMode: "idle-only",
      });
      expect(api.setStatus).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("runs and pauses using the exact saved revision without interrupting a provider", async () => {
    const record = makeSchedule();
    const api = installApi([record]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "Run now", exact: true }).click();
      await vi.waitFor(() =>
        expect(api.runNow).toHaveBeenCalledExactlyOnceWith({
          threadId,
          id: record.id,
          expectedRevision: 3,
        }),
      );
      await expect
        .element(
          page.getByText("Run requested. It will wait if this chat is busy.", { exact: true }),
        )
        .toBeVisible();
      await page.getByRole("button", { name: "Pause", exact: true }).click();
      await vi.waitFor(() =>
        expect(api.setStatus).toHaveBeenCalledExactlyOnceWith({
          threadId,
          expectedInstanceId: instanceId,
          id: record.id,
          expectedRevision: 3,
          state: "paused",
        }),
      );
      await expect
        .element(
          page.getByText("Schedule paused. An already running turn is not interrupted.", {
            exact: true,
          }),
        )
        .toBeVisible();
      await page.getByRole("button", { name: "Resume", exact: true }).click();
      expect(api.setStatus.mock.calls[1]?.[0]).toMatchObject({
        expectedInstanceId: instanceId,
        expectedRevision: 4,
        state: "active",
      });
      await screen.rerender(<ScheduledFollowups context={{ ...context, unavailable: true }} />);
      await expect.element(page.getByRole("button", { name: "New follow-up" })).toBeDisabled();
      await expect
        .element(page.getByRole("button", { name: "Run now", exact: true }))
        .toBeDisabled();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps a secret value out of the save request and explains the alternatives", async () => {
    const api = installApi([makeSchedule()]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const instructions = page.getByLabelText("Instructions", { exact: true });
      await instructions.fill("Deploy with [sec:synthetic-value].");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect.element(page.getByRole("alert")).toBeVisible();
      expect(page.getByRole("alert").element().textContent).toContain("\\[sec:VALUE]");
      expect(api.save).not.toHaveBeenCalled();
      await instructions.fill("Explain \\[sec:VALUE].");
      await page.getByRole("button", { name: "Save changes" }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save.mock.calls[0]?.[0]).toMatchObject({ prompt: "Explain \\[sec:VALUE]." });
    } finally {
      await screen.unmount();
    }
  });

  it("does not retry ambiguous writes and retains the editable draft", async () => {
    const api = installApi([makeSchedule()]);
    api.save.mockRejectedValue(new Error("transport lost"));
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByLabelText("Name", { exact: true }).fill("Changed draft");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect.element(page.getByRole("alert")).toBeVisible();
      expect(page.getByRole("alert").element().textContent).toContain(
        "no automatic retry was sent",
      );
      expect(api.save).toHaveBeenCalledTimes(1);
      await expect
        .element(page.getByLabelText("Name", { exact: true }))
        .toHaveValue("Changed draft");
    } finally {
      await screen.unmount();
    }
  });

  it("confirms deletion, supports cancellation, and refreshes the saved list without interrupting a run", async () => {
    const record = makeSchedule(1, {
      lastRun: makeRun(1, { state: "running", completedAt: null }),
    });
    const api = installApi([record]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await expect.element(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await expect
        .element(
          page.getByText(
            "Delete this schedule? Future runs will stop. An already running turn is not interrupted.",
            { exact: true },
          ),
        )
        .toBeVisible();
      expect(api.setStatus).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Keep schedule", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "Delete schedule", exact: true }))
        .not.toBeInTheDocument();
      expect(api.setStatus).not.toHaveBeenCalled();

      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("button", { name: "Delete schedule", exact: true }).click();
      await vi.waitFor(() =>
        expect(api.setStatus).toHaveBeenCalledExactlyOnceWith({
          threadId,
          expectedInstanceId: instanceId,
          id: record.id,
          expectedRevision: record.revision,
          state: "deleted",
        }),
      );
      await expect
        .element(page.getByRole("article", { name: "Scheduled follow-up: Build check 1" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "New follow-up", exact: true }))
        .toHaveAttribute("title", "Schedule a check-in or a repeating task for this chat.");
      await expect
        .element(page.getByRole("button", { name: "Finished schedules (1)", exact: true }))
        .not.toBeInTheDocument();
      expect(api.list.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(api.runNow).not.toHaveBeenCalled();
      expect(api.save).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("hides ended schedules by default and paginates both schedules and run history", async () => {
    const records = Array.from({ length: 7 }, (_, index) => makeSchedule(index + 1));
    const api = installApi([
      ...records,
      makeSchedule(8, { state: "completed", name: "Old finished check" }),
    ]);
    api.history.mockImplementation(async (input) =>
      input.before
        ? { runs: [makeRun(20)], nextCursor: null }
        : {
            runs: Array.from({ length: 10 }, (_, index) => makeRun(index + 1)),
            nextCursor: "opaque-older-page",
          },
    );
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await expect.element(page.getByRole("heading", { name: "Build check 1" })).toBeVisible();
      expect(document.querySelectorAll("article")).toHaveLength(5);
      expect(document.body.textContent).not.toContain("Old finished check");
      expect(document.body.textContent).not.toContain("Build check 6");
      expect(api.history).not.toHaveBeenCalled();
      await page
        .getByRole("article", { name: "Scheduled follow-up: Build check 1" })
        .getByRole("button", { name: "Run history" })
        .click();
      await expect.element(page.getByText("Run 1 summary", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Older runs" }).click();
      await expect.element(page.getByText("Run 20 summary", { exact: true })).toBeVisible();
      expect(document.body.textContent).not.toContain("Run 1 summary");
      expect(api.history.mock.calls[1]?.[0]).toMatchObject({
        before: "opaque-older-page",
        limit: 10,
      });
      await page.getByRole("button", { name: "Next schedules" }).click();
      expect(document.querySelectorAll("article")).toHaveLength(2);
      await page.getByRole("button", { name: "Finished schedules (1)" }).click();
      await expect.element(page.getByRole("heading", { name: "Old finished check" })).toBeVisible();
      expect(document.querySelectorAll("article")).toHaveLength(1);
    } finally {
      await screen.unmount();
    }
  });

  it("treats an explicit timezone change as new intent while retaining the entered wall times", async () => {
    const api = installApi([
      makeSchedule(1, {
        recurrence: { kind: "once", at: "2099-10-04T09:30:00.000Z", timeZone: "UTC" },
        endAt: "2099-10-04T10:30:00.000Z",
      }),
    ]);
    const screen = await render(<ScheduledFollowups context={context} />);
    try {
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await chooseTimeZone("Asia/Tokyo");
      await expect
        .element(page.getByLabelText("Run at", { exact: true }))
        .toHaveValue("2099-10-04T09:30");
      await page.getByText("Model and run settings", { exact: true }).click();
      await expect
        .element(page.getByLabelText("End at", { exact: true }))
        .toHaveValue("2099-10-04T10:30");
      await page.getByRole("button", { name: "Save changes" }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save.mock.calls[0]?.[0]).toMatchObject({
        recurrence: { kind: "once", at: "2099-10-04T00:30:00.000Z", timeZone: "Asia/Tokyo" },
        endAt: "2099-10-04T01:30:00.000Z",
      });
    } finally {
      await screen.unmount();
    }
  });
});
