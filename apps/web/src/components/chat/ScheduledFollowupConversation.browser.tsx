import "../../index.css";

import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledFollowupId,
  ThreadId,
  type EnvironmentApi,
  type ScheduledFollowupListResult,
  type ScheduledFollowupRecord,
  type ServerProvider,
} from "@cafecode/contracts";
import { page, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { ScheduledFollowupConversation } from "./ScheduledFollowupConversation";
import { ScheduledFollowupNotices } from "./ScheduledFollowupNotices";
import { ScheduledFollowups, type ScheduledFollowupsContext } from "./ScheduledFollowups";
import { useScheduledFollowups } from "./useScheduledFollowups";

const environmentId = EnvironmentId.make("inline-schedule-environment");
const threadId = ThreadId.make("inline-schedule-chat");
const instanceId = ProviderInstanceId.make("inline-schedule-account");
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
  models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: null }],
};
const context: ScheduledFollowupsContext = {
  environmentId,
  threadId,
  provider,
  modelSelection: { instanceId, model: "gpt-6-astra" },
  unavailable: false,
};

function proposal(overrides: Partial<ScheduledFollowupRecord> = {}): ScheduledFollowupRecord {
  return {
    id: ScheduledFollowupId.make("11111111-1111-4111-8111-111111111111"),
    threadId,
    revision: 7,
    state: "pending_confirmation",
    name: "Watch the synthetic build",
    prompt: "Check only the synthetic build and report meaningful changes.",
    recurrence: { kind: "interval", anchorAt: now, everyMinutes: 17, timeZone: "Asia/Tokyo" },
    modelSelection: null,
    notificationPolicy: "changes-and-errors",
    endAt: null,
    maxRuns: 5,
    allowAutoFinish: false,
    authorizedInstanceId: instanceId,
    permissionCeiling: "approval-required",
    createdAt: now,
    updatedAt: now,
    nextRunAt: null,
    runCount: 0,
    lastRun: null,
    ...overrides,
  };
}

function makeNoticeSchedule(
  index = 1,
  overrides: Partial<ScheduledFollowupRecord> = {},
): ScheduledFollowupRecord {
  return proposal({
    id: ScheduledFollowupId.make(`33333333-3333-4333-8333-${String(index).padStart(12, "0")}`),
    revision: 2,
    state: "active",
    name: `Build follow-up ${index}`,
    nextRunAt: "2099-10-04T09:05:00.000Z",
    ...overrides,
  });
}

function visibleScheduleNames() {
  return Array.from(document.querySelectorAll("article h4"), (heading) => heading.textContent);
}

/** All data and mutations stay inside this fixture. Reading or opening an
 * owner review must never escape through a provider or mutate saved state. */
function installApi(initial: readonly ScheduledFollowupRecord[], owner = environmentId) {
  let records = [...initial];
  const api = {
    list: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["list"]>(async (input) => ({
      schedules: records.filter(
        (record) => record.threadId === input.threadId && record.state !== "deleted",
      ),
      backendOnline: true,
    })),
    save: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["save"]>(async (input) => {
      const prior = records.find((record) => record.id === input.id);
      if (!prior || prior.revision !== input.expectedRevision || !input.expectedInstanceId)
        throw new Error("Stale fixture revision");
      const saved: ScheduledFollowupRecord = {
        ...prior,
        ...input,
        authorizedInstanceId: input.expectedInstanceId,
        revision: prior.revision + 1,
        state: "active",
        nextRunAt: "2099-10-04T09:17:00.000Z",
      };
      records = records.map((record) => (record.id === saved.id ? saved : record));
      return saved;
    }),
    setStatus: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["setStatus"]>(),
    runNow: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["runNow"]>(),
    history: vi.fn<NonNullable<EnvironmentApi["scheduledFollowups"]>["history"]>(async () => ({
      runs: [],
      nextCursor: null,
    })),
    notification: vi.fn(async () => ({ notify: true })),
  };
  __setEnvironmentApiOverrideForTests(owner, {
    scheduledFollowups: api,
  } as unknown as EnvironmentApi);
  return { api };
}

function expectNoMutation(api: ReturnType<typeof installApi>["api"]) {
  expect(api.save).not.toHaveBeenCalled();
  expect(api.setStatus).not.toHaveBeenCalled();
  expect(api.runNow).not.toHaveBeenCalled();
}

function deferredList() {
  let resolve!: (result: ScheduledFollowupListResult) => void;
  const promise = new Promise<ScheduledFollowupListResult>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

interface HookRenderSnapshot {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly schedules: readonly ScheduledFollowupRecord[];
  readonly loading: boolean;
}

function HookProbe(props: {
  environmentId?: EnvironmentId;
  threadId?: ThreadId;
  enabled?: boolean;
  onRender?: (snapshot: HookRenderSnapshot) => void;
}) {
  const scopeEnvironment = props.environmentId ?? environmentId;
  const scopeThread = props.threadId ?? threadId;
  const result = useScheduledFollowups(scopeEnvironment, scopeThread, props.enabled);
  props.onRender?.({ environmentId: scopeEnvironment, threadId: scopeThread, ...result });
  return (
    <section aria-label="Timeline">
      <p data-testid="Timeline">
        {result.loading ? "Loading" : (result.error ?? "Ready")}
        {result.schedules.map((schedule) => ` | ${schedule.name}`).join("")}
      </p>
      <button type="button" onClick={result.refresh}>
        Refresh Timeline
      </button>
    </section>
  );
}

describe("inline scheduled follow-up owner review", () => {
  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("loads proposals while Tasks is closed and enables only the exact saved definition after explicit approval", async () => {
    const saved = proposal();
    const { api } = installApi([saved]);
    const screen = await render(<ScheduledFollowupConversation context={context} />);
    try {
      await expect
        .element(page.getByRole("article", { name: `Scheduled follow-up notice: ${saved.name}` }))
        .toBeVisible();
      await expect
        .element(page.getByText("Won’t run until you approve.", { exact: true }))
        .toBeVisible();
      expect(document.querySelector("[data-scheduled-followups]")).toBeNull();
      expect(api.list).toHaveBeenCalledWith({ threadId });
      expectNoMutation(api);

      await page
        .getByRole("button", { name: `Review schedule: ${saved.name}`, exact: true })
        .click();
      await expect
        .element(page.getByRole("dialog", { name: "Review scheduled follow-up", exact: true }))
        .toBeVisible();
      await expect.element(page.getByLabelText("Name", { exact: true })).toHaveValue(saved.name);
      await expect
        .element(page.getByLabelText("Instructions", { exact: true }))
        .toHaveValue(saved.prompt);
      await expect.element(page.getByLabelText("Every (minutes)", { exact: true })).toHaveValue(17);
      // The full selected label identifies the computer-local option. Derive
      // this independently from native Intl so a Tokyo-hosted browser retains
      // the same exact-label assertion as a UTC-hosted CI browser.
      const selectedZone = saved.recurrence.timeZone;
      const localZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
      const zoneLabel =
        selectedZone === localZone ? `${selectedZone} (computer local time)` : selectedZone;
      await expect
        .element(page.getByLabelText("Timezone", { exact: true }))
        .toHaveTextContent(zoneLabel);
      expectNoMutation(api);

      await page.getByRole("button", { name: "Approve & enable", exact: true }).click();
      await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
      expect(api.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: saved.id,
          threadId,
          expectedInstanceId: instanceId,
          expectedRevision: saved.revision,
          name: saved.name,
          prompt: saved.prompt,
          recurrence: saved.recurrence,
          modelSelection: null,
          maxRuns: 5,
          notificationPolicy: saved.notificationPolicy,
        }),
      );
      expect(api.setStatus).not.toHaveBeenCalled();
      expect(api.runNow).not.toHaveBeenCalled();
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await expect
        .element(
          page
            .getByRole("article", { name: `Scheduled follow-up notice: ${saved.name}` })
            .getByText("Scheduled", { exact: true }),
        )
        .toBeVisible();
      await expect
        .element(page.getByText("Won’t run until you approve.", { exact: true }))
        .not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it.each(["account", "chat", "environment"] as const)(
    "discards the open review and unsaved values when the %s changes",
    async (change) => {
      const saved = proposal();
      const { api } = installApi([saved]);
      const nextInstanceId = ProviderInstanceId.make("different-paying-account");
      const nextContext: ScheduledFollowupsContext =
        change === "account"
          ? {
              ...context,
              provider: { ...provider, instanceId: nextInstanceId, displayName: "Work Codex" },
              modelSelection: { ...context.modelSelection, instanceId: nextInstanceId },
            }
          : change === "chat"
            ? { ...context, threadId: ThreadId.make("different-chat") }
            : {
                ...context,
                environmentId: EnvironmentId.make("different-environment"),
              };
      const other = change === "environment" ? installApi([], nextContext.environmentId) : null;
      const screen = await render(<ScheduledFollowupConversation context={context} />);
      try {
        await page
          .getByRole("button", { name: `Review schedule: ${saved.name}`, exact: true })
          .click();
        await page
          .getByLabelText("Instructions", { exact: true })
          .fill("Unsaved instructions from the previous owner");
        await screen.rerender(<ScheduledFollowupConversation context={nextContext} />);
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
        await expect
          .element(page.getByRole("form", { name: "Scheduled follow-up editor" }))
          .not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain(
          "Unsaved instructions from the previous owner",
        );
        expectNoMutation(api);
        if (other) expectNoMutation(other.api);

        if (change === "account") {
          await expect
            .element(page.getByText("Account changed; review before enabling", { exact: false }))
            .toBeVisible();
          await page
            .getByRole("button", { name: `Review schedule: ${saved.name}`, exact: true })
            .click();
          await expect
            .element(page.getByLabelText("Instructions", { exact: true }))
            .toHaveValue(saved.prompt);
          await page.getByRole("button", { name: "Approve & enable", exact: true }).click();
          await vi.waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
          expect(api.save.mock.calls[0]?.[0].expectedInstanceId).toBe(nextInstanceId);
        } else {
          await expect
            .element(
              page.getByRole("article", { name: `Scheduled follow-up notice: ${saved.name}` }),
            )
            .not.toBeInTheDocument();
        }
      } finally {
        await screen.unmount();
      }
    },
  );

  it("does not offer an editor when the review target is deleted in the authoritative list", async () => {
    const saved = proposal();
    const { api } = installApi([saved]);
    const refreshed = deferredList();
    const screen = await render(<ScheduledFollowupConversation context={context} />);
    try {
      await expect
        .element(page.getByRole("article", { name: `Scheduled follow-up notice: ${saved.name}` }))
        .toBeVisible();
      api.list.mockImplementationOnce(() => refreshed.promise);
      await page
        .getByRole("button", { name: `Review schedule: ${saved.name}`, exact: true })
        .click();
      await expect
        .element(page.getByRole("dialog").getByText("Loading schedules…", { exact: true }))
        .toBeVisible();
      await expect
        .element(
          page.getByRole("dialog").getByRole("button", { name: "New follow-up", exact: true }),
        )
        .toBeDisabled();
      await expect
        .element(page.getByRole("form", { name: "Scheduled follow-up editor" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Approve & enable", exact: true }))
        .not.toBeInTheDocument();
      expectNoMutation(api);
      refreshed.resolve({
        schedules: [{ ...saved, state: "deleted" }],
        backendOnline: true,
      });
      await expect
        .element(
          page.getByText("This schedule is no longer available. No changes were made.", {
            exact: true,
          }),
        )
        .toBeVisible();
      await expect
        .element(page.getByRole("form", { name: "Scheduled follow-up editor" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Approve & enable", exact: true }))
        .not.toBeInTheDocument();
      expectNoMutation(api);
    } finally {
      refreshed.resolve({ schedules: [], backendOnline: true });
      await screen.unmount();
    }
  });

  it("keeps a failed review refresh non-actionable until the owner retries successfully", async () => {
    const saved = proposal();
    const { api } = installApi([saved]);
    const screen = await render(<ScheduledFollowupConversation context={context} />);
    try {
      await expect
        .element(page.getByRole("article", { name: `Scheduled follow-up notice: ${saved.name}` }))
        .toBeVisible();
      api.list.mockRejectedValueOnce(new Error("Private backend failure details"));
      await page
        .getByRole("button", { name: `Review schedule: ${saved.name}`, exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: "Review scheduled follow-up", exact: true });
      await expect
        .element(
          dialog.getByText("Schedules could not be refreshed. Reconnect or try again.", {
            exact: false,
          }),
        )
        .toBeVisible();
      await expect
        .element(page.getByRole("form", { name: "Scheduled follow-up editor" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Approve & enable", exact: true }))
        .not.toBeInTheDocument();
      // A cached Tasks card remains useful context, but it cannot provide a
      // second route around the failed fresh read that admitted this dialog.
      await expect
        .element(dialog.getByRole("button", { name: "Review & enable", exact: true }))
        .toBeDisabled();
      expect(document.body.textContent).not.toContain("Private backend failure details");
      expectNoMutation(api);
      await dialog.getByRole("button", { name: "Refresh schedules", exact: true }).click();
      await expect
        .element(page.getByLabelText("Instructions", { exact: true }))
        .toHaveValue(saved.prompt);
      expectNoMutation(api);
    } finally {
      await screen.unmount();
    }
  });

  it("shares the authoritative refresh when an approval is saved through the separate Tasks surface", async () => {
    const saved = proposal();
    const { api } = installApi([saved]);
    const screen = await render(
      <>
        <ScheduledFollowupConversation context={context} />
        <ScheduledFollowups context={context} />
      </>,
    );
    try {
      await expect
        .element(page.getByRole("article", { name: `Scheduled follow-up notice: ${saved.name}` }))
        .toBeVisible();
      await expect
        .element(
          page.getByRole("article", { name: `Scheduled follow-up: ${saved.name}`, exact: true }),
        )
        .toBeVisible();
      expect(api.list).toHaveBeenCalledTimes(1);
      await page.getByRole("button", { name: "Review & enable", exact: true }).click();
      expectNoMutation(api);
      await page.getByRole("button", { name: "Approve & enable", exact: true }).click();
      await expect
        .element(
          page
            .getByRole("article", { name: `Scheduled follow-up notice: ${saved.name}` })
            .getByText("Scheduled", { exact: true }),
        )
        .toBeVisible();
      await expect
        .element(page.getByText("Won’t run until you approve.", { exact: true }))
        .not.toBeInTheDocument();
      expect(api.save).toHaveBeenCalledTimes(1);
      expect(api.setStatus).not.toHaveBeenCalled();
      expect(api.runNow).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("prioritizes approvals, orders recent records, and makes every schedule reachable within three cards", async () => {
    const schedules = [
      ...Array.from({ length: 6 }, (_, index) =>
        makeNoticeSchedule(index + 1, {
          updatedAt: `2026-10-04T09:0${index}:00.000Z`,
        }),
      ),
      makeNoticeSchedule(7, {
        state: "pending_confirmation",
        updatedAt: "2026-10-01T09:00:00.000Z",
      }),
    ];
    const screen = await render(
      <ScheduledFollowupNotices context={context} schedules={schedules} onReview={vi.fn()} />,
    );
    try {
      expect(visibleScheduleNames()).toEqual([
        "Build follow-up 7",
        "Build follow-up 6",
        "Build follow-up 5",
      ]);
      await page.getByRole("button", { name: "More follow-ups" }).click();
      expect(visibleScheduleNames()).toEqual([
        "Build follow-up 4",
        "Build follow-up 3",
        "Build follow-up 2",
      ]);
      await page.getByRole("button", { name: "More follow-ups" }).click();
      expect(visibleScheduleNames()).toEqual(["Build follow-up 1"]);
      await expect.element(page.getByRole("button", { name: "More follow-ups" })).toBeDisabled();
      await page.getByRole("button", { name: "1 awaiting approval" }).click();
      expect(visibleScheduleNames()).toEqual([
        "Build follow-up 7",
        "Build follow-up 6",
        "Build follow-up 5",
      ]);
      await expect
        .element(page.getByRole("button", { name: "Previous", exact: true }))
        .toBeDisabled();
      // A replaced scope must never retain a previous chat's page index or rows.
      await page.getByRole("button", { name: "More follow-ups" }).click();
      const nextThread = ThreadId.make("inline-schedule-next-chat");
      await screen.rerender(
        <ScheduledFollowupNotices
          context={{ ...context, threadId: nextThread }}
          schedules={[
            ...schedules,
            makeNoticeSchedule(8, { threadId: nextThread, name: "Next chat follow-up" }),
          ]}
          onReview={vi.fn()}
        />,
      );
      expect(visibleScheduleNames()).toEqual(["Next chat follow-up"]);
    } finally {
      await screen.unmount();
    }
  });

  it("escapes notice titles and keeps failed or disconnected notices non-reviewable without leaking raw errors", async () => {
    const title = '<img src="x" onerror="alert(1)"> [Approve](javascript:alert(1))';
    const record = makeNoticeSchedule(1, { name: title });
    const onReview = vi.fn();
    const screen = await render(
      <ScheduledFollowupNotices
        context={context}
        schedules={[record]}
        error="sensitive transport fixture detail"
        onReview={onReview}
      />,
    );
    try {
      await expect.element(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
      expect(screen.container.querySelectorAll("img, script, a")).toHaveLength(0);
      await expect.element(page.getByText("Last known: Scheduled", { exact: true })).toBeVisible();
      expect(document.body.textContent).not.toContain("Couldn’t refresh.");
      expect(document.body.textContent).toContain("Last reported next run:");
      expect(document.body.textContent).not.toContain("sensitive transport fixture detail");
      await expect
        .element(page.getByRole("button", { name: `Review schedule: ${record.name}` }))
        .toBeDisabled();
      await expect
        .element(page.getByRole("button", { name: "Refresh schedules" }))
        .not.toBeInTheDocument();
      await screen.rerender(
        <ScheduledFollowupNotices
          context={{ ...context, unavailable: true }}
          schedules={[record]}
          onReview={onReview}
        />,
      );
      expect(document.body.textContent).not.toContain("Disconnected.");
      await expect
        .element(page.getByRole("button", { name: "Refresh schedules" }))
        .not.toBeInTheDocument();
      await expect.element(page.getByText("Last known: Scheduled", { exact: true })).toBeVisible();
      expect(onReview).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("changes chats synchronously without rendering old rows even when the component keeps its key", async () => {
    const { api } = installApi([proposal({ name: "Synthetic pending proposal" })]);
    const otherThread = ThreadId.make("shared-schedule-second-chat");
    const rendered: HookRenderSnapshot[] = [];
    const onRender = (snapshot: HookRenderSnapshot) => rendered.push(snapshot);
    const screen = await render(<HookProbe onRender={onRender} />);
    try {
      await expect
        .element(page.getByTestId("Timeline"))
        .toHaveTextContent("Ready | Synthetic pending proposal");
      const oldRead = deferredList();
      const newRead = deferredList();
      api.list.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
      await page.getByRole("button", { name: "Refresh Timeline", exact: true }).click();
      await screen.rerender(<HookProbe threadId={otherThread} onRender={onRender} />);
      await expect.element(page.getByTestId("Timeline")).toHaveTextContent("Loading");
      expect(
        rendered
          .filter((snapshot) => snapshot.threadId === otherThread)
          .every((snapshot) =>
            snapshot.schedules.every((schedule) => schedule.threadId === otherThread),
          ),
      ).toBe(true);
      newRead.resolve({
        schedules: [proposal({ threadId: otherThread, name: "Second chat proposal" })],
        backendOnline: true,
      });
      await expect
        .element(page.getByTestId("Timeline"))
        .toHaveTextContent("Ready | Second chat proposal");
      oldRead.resolve({
        schedules: [proposal({ name: "Retired chat late response" })],
        backendOnline: true,
      });
      await Promise.resolve();
      expect(
        rendered
          .filter((snapshot) => snapshot.threadId === otherThread)
          .every((snapshot) =>
            snapshot.schedules.every((schedule) => schedule.threadId === otherThread),
          ),
      ).toBe(true);
      expect(document.body.textContent).not.toContain("Retired chat late response");
    } finally {
      await screen.unmount();
    }
  });

  it("does not subscribe or retain rows when disabled and starts fresh when enabled again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { api } = installApi([proposal({ name: "Synthetic pending proposal" })]);
    const screen = await render(<HookProbe enabled={false} />);
    try {
      await expect.element(page.getByTestId("Timeline")).toHaveTextContent("Ready");
      await page.getByRole("button", { name: "Refresh Timeline", exact: true }).click();
      expect(api.list).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await screen.rerender(<HookProbe />);
      await expect
        .element(page.getByTestId("Timeline"))
        .toHaveTextContent("Ready | Synthetic pending proposal");
      expect(api.list).toHaveBeenCalledTimes(1);
      await screen.rerender(<HookProbe enabled={false} />);
      await expect.element(page.getByTestId("Timeline")).toHaveTextContent("Ready");
      expect(vi.getTimerCount()).toBe(0);
      const newRead = deferredList();
      api.list.mockReturnValueOnce(newRead.promise);
      await screen.rerender(<HookProbe />);
      await expect.element(page.getByTestId("Timeline")).toHaveTextContent("Loading");
      newRead.resolve({
        schedules: [proposal({ name: "Freshly enabled read" })],
        backendOnline: true,
      });
      await expect
        .element(page.getByTestId("Timeline"))
        .toHaveTextContent("Ready | Freshly enabled read");
      expect(api.list).toHaveBeenCalledTimes(2);
    } finally {
      await screen.unmount();
    }
  });
});
