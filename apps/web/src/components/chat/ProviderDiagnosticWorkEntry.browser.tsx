import "../../index.css";
import {
  EnvironmentId,
  EventId,
  ThreadId,
  TurnId,
  type EnvironmentApi,
  type ProviderDiagnosticSnapshot,
} from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import { formatDiagnosticTimestamp } from "../../timestampFormat";
import {
  recordWsConnectionClosed,
  recordWsConnectionOpened,
  resetWsConnectionStateForTests,
} from "../../rpc/wsConnectionState";
import { ProviderDiagnosticWorkEntry } from "./ProviderDiagnosticWorkEntry";

vi.mock("../../lib/copyToClipboard", () => ({
  copyTextToClipboard: vi.fn(() => Promise.resolve()),
}));
const connectionFixture = vi.hoisted(() => ({
  current: null as object | null,
  listeners: new Set<() => void>(),
  runtime: null as { connectionState: string; authState: string; role: string | null } | null,
  statusListeners: new Set<() => void>(),
}));
vi.mock("../../environments/runtime", () => ({
  readEnvironmentConnection: () => connectionFixture.current,
  subscribeEnvironmentConnections: (listener: () => void) => {
    connectionFixture.listeners.add(listener);
    return () => connectionFixture.listeners.delete(listener);
  },
  useSavedEnvironmentRuntimeStore: {
    getState: () => ({
      byId: { "provider-diagnostic-fixture-environment": connectionFixture.runtime },
    }),
    subscribe: (listener: () => void) => {
      connectionFixture.statusListeners.add(listener);
      return () => connectionFixture.statusListeners.delete(listener);
    },
  },
}));

const environmentId = EnvironmentId.make("provider-diagnostic-fixture-environment");
const threadId = ThreadId.make("provider-diagnostic-fixture-chat");
const turnId = TurnId.make("provider-diagnostic-fixture-turn");
const activityId = EventId.make("provider-diagnostic-fixture-event");
const createdAt = "2026-10-12T05:32:08.000Z";
const snapshot: ProviderDiagnosticSnapshot = {
  version: 1,
  observedAt: createdAt,
  source: "codex.error",
  method: "error",
  native: {
    eventId: "private-native-event",
    threadId: "private-native-thread",
    turnId: "private-native-turn",
    subagentRuntimeId: "private-native-generation",
    requestId: "native-request-correlation",
  },
  message: "Stream disconnected before completion: private provider diagnostic",
  json: JSON.stringify(
    {
      willRetry: true,
      error: {
        message: '<img src=x onerror="alert(1)"> [link](javascript:alert(1))',
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
        authorization: "[Redacted: credential material]",
      },
    },
    null,
    2,
  ),
  redacted: true,
  truncated: true,
  omittedFields: true,
};
const baseProps = {
  diagnostic: {
    recorded: true,
    summary: {
      version: 1 as const,
      status: "retry" as const,
      subject: {
        kind: "subagent" as const,
        id: "exact-child-avatar-seed",
        label: "Layout reviewer",
      },
      observedRetryCount: 12,
    },
  },
  environmentId,
  threadId,
  turnId,
  activityId,
  createdAt,
  timestampFormat: "24-hour" as const,
};
const triggerName = "Inspect provider diagnostic: Layout reviewer";

function installReader(
  read: Mock<(input: unknown) => Promise<unknown>> = vi.fn(async (input: unknown) => ({
    ...(input as object),
    diagnostic: snapshot,
  })),
) {
  __setEnvironmentApiOverrideForTests(environmentId, {
    orchestration: { getThreadActivityDiagnostic: read },
  } as unknown as EnvironmentApi);
  return read;
}

async function waitForExpandedGeometry() {
  await vi.waitFor(() => {
    const row = document.querySelector<HTMLElement>("[data-provider-diagnostic]")!;
    const panel = row.querySelector<HTMLElement>('[data-slot="collapsible-panel"]')!;
    const body = row.querySelector<HTMLElement>("[data-provider-diagnostic-details]")!;
    expect(panel.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(panel.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(
      body.getBoundingClientRect().bottom - 1,
    );
  });
}

describe("expandable private provider diagnostic work entries", () => {
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = undefined;
    __resetEnvironmentApiOverridesForTests();
    vi.mocked(copyTextToClipboard).mockClear();
    connectionFixture.current = null;
    connectionFixture.runtime = null;
    expect(connectionFixture.listeners.size).toBe(0);
    expect(connectionFixture.statusListeners.size).toBe(0);
    resetWsConnectionStateForTests();
  });

  it("reads only after explicit keyboard expansion and keeps inert details shrink-safe at 430px", async () => {
    const width = 430;
    const read = installReader();
    mounted = await render(
      <div style={{ width, maxWidth: "100%" }}>
        <ProviderDiagnosticWorkEntry {...baseProps} />
      </div>,
    );
    const trigger = page.getByRole("button", { name: triggerName, exact: true });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger.element().textContent).toContain("Provider diagnostic");
    expect(trigger.element().textContent).not.toContain("Reconnecting");
    expect(read).not.toHaveBeenCalled();
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.textContent).not.toContain(snapshot.message);
    expect(document.body.innerHTML).not.toContain("private-native");
    expect(document.body.innerHTML).not.toContain("httpStatusCode");
    expect(trigger.element().getAttribute("aria-label")).not.toContain("private");
    expect(document.querySelector("[data-provider-diagnostic-time]")).toBeNull();
    trigger.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Reconnecting · 12", { exact: true })).toBeVisible();
    expect(document.querySelector("[data-provider-diagnostic-time]")?.textContent).toBe(
      formatDiagnosticTimestamp(createdAt, "24-hour"),
    );
    await expect.element(page.getByText(snapshot.message!, { exact: true })).toBeVisible();
    expect(read).toHaveBeenCalledExactlyOnceWith({ threadId, turnId, activityId });
    // Retry rows lead with fixed Cafe guidance; IDs/JSON stay behind an
    // explicit "Technical details" toggle and are not mounted until then.
    await expect
      .element(
        page.getByText(
          "The provider lost its connection and is reconnecting. This usually recovers without any action.",
          { exact: true },
        ),
      )
      .toBeVisible();
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("private-native");
    const technical = page.getByRole("button", { name: "Technical details", exact: true });
    await expect.element(technical).toHaveAttribute("aria-expanded", "false");
    await technical.click();
    await expect.element(technical).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector("[data-provider-diagnostic-json]")?.textContent).toBe(
      snapshot.json,
    );
    await expect.element(page.getByText("Native request ID", { exact: true })).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Diagnostic copy with secrets removed before storage; secret values redacted; some fields omitted; truncated to the size limit. Not the complete provider payload.",
          { exact: true },
        ),
      )
      .toBeVisible();
    const row = document.querySelector<HTMLElement>("[data-provider-diagnostic]")!;
    await waitForExpandedGeometry();
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    expect(row.querySelector("a, img, script")).toBeNull();
    await page.getByRole("button", { name: "Copy JSON", exact: true }).click();
    expect(copyTextToClipboard).toHaveBeenCalledWith(snapshot.json);
    await page.getByRole("button", { name: "Copy details", exact: true }).click();
    expect(vi.mocked(copyTextToClipboard).mock.calls.at(-1)?.[0]).toContain(
      "private-native-generation",
    );
    await mounted.rerender(
      <div style={{ width, maxWidth: "100%" }}>
        <ProviderDiagnosticWorkEntry {...baseProps} timestampFormat="12-hour" />
      </div>,
    );
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    expect(read).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-provider-diagnostic-time]")?.textContent).toBe(
      formatDiagnosticTimestamp(createdAt, "12-hour"),
    );
    trigger.element().focus();
    await userEvent.keyboard(" ");
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("private-native");
    expect(document.body.textContent).not.toContain(snapshot.message);
  });

  it("ignores a late response after changing exact chat, turn, event or environment ownership", async () => {
    let resolve!: (value: unknown) => void;
    const read = installReader(
      vi.fn(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      ),
    );
    mounted = await render(<ProviderDiagnosticWorkEntry {...baseProps} />);
    await page.getByRole("button", { name: triggerName, exact: true }).click();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const otherProps = {
      ...baseProps,
      environmentId: EnvironmentId.make("different-environment"),
      threadId: ThreadId.make("different-chat"),
      turnId: TurnId.make("different-turn"),
      activityId: EventId.make("different-event"),
    };
    await mounted.rerender(<ProviderDiagnosticWorkEntry {...otherProps} />);
    await expect
      .element(page.getByRole("button", { name: triggerName, exact: true }))
      .toHaveAttribute("aria-expanded", "false");
    resolve({ threadId, turnId, activityId, diagnostic: snapshot });
    await vi.waitFor(() =>
      expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull(),
    );
    expect(document.body.innerHTML).not.toContain("private-native");
    expect(document.body.textContent).not.toContain(snapshot.message);
    expect(read).toHaveBeenCalledOnce();
  });

  it("rejects foreign echoed identities and retries only the selected read explicitly", async () => {
    const read = installReader(
      vi.fn(async (input: unknown) => ({
        ...(input as object),
        activityId: "foreign-event",
        diagnostic: snapshot,
      })),
    );
    mounted = await render(<ProviderDiagnosticWorkEntry {...baseProps} />);
    await page.getByRole("button", { name: triggerName, exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Retry details", exact: true }))
      .toBeVisible();
    expect(document.body.innerHTML).not.toContain("private-native");
    read.mockImplementation(async (input: unknown) => ({
      ...(input as object),
      activityId,
      diagnostic: snapshot,
    }));
    await page.getByRole("button", { name: "Retry details", exact: true }).click();
    await expect.element(page.getByText(snapshot.message!, { exact: true })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("revokes retained private details when the exact owning connection is replaced without refetching", async () => {
    connectionFixture.current = { generation: "first-synthetic-owner" };
    const read = installReader();
    mounted = await render(<ProviderDiagnosticWorkEntry {...baseProps} />);
    await page.getByRole("button", { name: triggerName, exact: true }).click();
    await expect.element(page.getByText(snapshot.message!, { exact: true })).toBeVisible();
    expect(connectionFixture.listeners.size).toBe(1);
    connectionFixture.current = { generation: "replacement-synthetic-owner" };
    for (const listener of connectionFixture.listeners) listener();
    const retry = page.getByRole("button", { name: "Retry details", exact: true });
    // A visible button inside the disclosure can still be clipped by its
    // overflow boundary. Require the browser to hit this exact control before
    // the single native press. Never replay a private read to recover a miss.
    await expect
      .poll(() => {
        const button = retry.element();
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return button.contains(hit) ? button : null;
      })
      .toBeVisible();
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("private-native");
    expect(document.body.textContent).not.toContain(snapshot.message);
    expect(read).toHaveBeenCalledOnce();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    await retry.click();
    await expect.element(page.getByText(snapshot.message!, { exact: true })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
    expect(connectionFixture.listeners.size).toBe(1);
  });

  it("rejects an in-flight private response after the exact owning connection disconnects", async () => {
    connectionFixture.current = { generation: "synthetic-disconnecting-owner" };
    let resolve!: (value: unknown) => void;
    const read = installReader(
      vi.fn(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      ),
    );
    mounted = await render(<ProviderDiagnosticWorkEntry {...baseProps} />);
    await page.getByRole("button", { name: triggerName, exact: true }).click();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    connectionFixture.current = null;
    for (const listener of connectionFixture.listeners) listener();
    resolve({ threadId, turnId, activityId, diagnostic: snapshot });
    await expect
      .element(page.getByRole("button", { name: "Retry details", exact: true }))
      .toBeVisible();
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("private-native");
    expect(document.body.textContent).not.toContain(snapshot.message);
    expect(read).toHaveBeenCalledOnce();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
  });

  it("revokes a same-object saved transport loss, ignores its late response and does not reread on reconnect", async () => {
    const connection = { kind: "saved", generation: "same-synthetic-connection" };
    connectionFixture.current = connection;
    connectionFixture.runtime = {
      connectionState: "connected",
      authState: "authenticated",
      role: "owner",
    };
    let resolve!: (value: unknown) => void;
    const read = installReader(
      vi.fn(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      ),
    );
    mounted = await render(<ProviderDiagnosticWorkEntry {...baseProps} />);
    await page.getByRole("button", { name: triggerName, exact: true }).click();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    connectionFixture.runtime = { ...connectionFixture.runtime, connectionState: "disconnected" };
    for (const listener of connectionFixture.statusListeners) listener();
    await expect
      .element(page.getByRole("button", { name: "Retry details", exact: true }))
      .toBeVisible();
    resolve({ threadId, turnId, activityId, diagnostic: snapshot });
    connectionFixture.runtime = { ...connectionFixture.runtime, connectionState: "connected" };
    for (const listener of connectionFixture.statusListeners) listener();
    expect(connectionFixture.current).toBe(connection);
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("private-native");
    expect(read).toHaveBeenCalledOnce();
    read.mockImplementation(async (input: unknown) => ({
      ...(input as object),
      diagnostic: snapshot,
    }));
    await page.getByRole("button", { name: "Retry details", exact: true }).click();
    await expect.element(page.getByText(snapshot.message!, { exact: true })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
    connectionFixture.runtime = { ...connectionFixture.runtime, role: "client" };
    for (const listener of connectionFixture.statusListeners) listener();
    await expect
      .element(page.getByRole("button", { name: "Retry details", exact: true }))
      .toBeVisible();
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.textContent).not.toContain(snapshot.message);
    await page.getByRole("button", { name: "Retry details", exact: true }).click();
    expect(read).toHaveBeenCalledTimes(2);
    expect(copyTextToClipboard).not.toHaveBeenCalled();
  });

  it("revokes same-object primary disconnects and keeps private rereads explicit after reopening", async () => {
    const connection = { kind: "primary", generation: "same-primary-connection" };
    connectionFixture.current = connection;
    recordWsConnectionOpened();
    const read = installReader();
    mounted = await render(<ProviderDiagnosticWorkEntry {...baseProps} />);
    await page.getByRole("button", { name: triggerName, exact: true }).click();
    await expect.element(page.getByText(snapshot.message!, { exact: true })).toBeVisible();
    recordWsConnectionClosed({ code: 1006 });
    await expect
      .element(page.getByRole("button", { name: "Retry details", exact: true }))
      .toBeVisible();
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("private-native");
    recordWsConnectionOpened();
    expect(connectionFixture.current).toBe(connection);
    expect(read).toHaveBeenCalledOnce();
    await page.getByRole("button", { name: "Retry details", exact: true }).click();
    await expect.element(page.getByText(snapshot.message!, { exact: true })).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps an authenticated reader refusal content-free and never copies unavailable diagnostics", async () => {
    const read = installReader(
      vi.fn(() => Promise.reject(new Error("private credential-shaped server error"))),
    );
    mounted = await render(
      <ProviderDiagnosticWorkEntry
        {...baseProps}
        diagnostic={{
          recorded: true,
          summary: { version: 1, status: "error", subject: { kind: "root" } },
        }}
      />,
    );
    await page
      .getByRole("button", {
        name: "Inspect provider diagnostic: Root",
        exact: true,
      })
      .click();
    await expect
      .element(page.getByRole("button", { name: "Retry details", exact: true }))
      .toBeVisible();
    expect(document.body.textContent).not.toContain("private credential");
    expect(document.querySelector("[data-provider-diagnostic-json]")).toBeNull();
    expect(copyTextToClipboard).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
  });
});
