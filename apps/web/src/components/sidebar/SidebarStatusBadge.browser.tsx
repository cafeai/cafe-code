import "../../index.css";

import {
  EnvironmentId,
  type DesktopBridge,
  type DesktopSourceUpdateState,
} from "@cafecode/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CSSProperties } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const fixture = vi.hoisted(() => ({
  sourceUpdate: null as DesktopSourceUpdateState | null,
  checkSourceUpdate: vi.fn<() => Promise<DesktopSourceUpdateState>>(),
  retryPrimary: vi.fn(async () => {}),
  retrySaved: vi.fn(async () => {}),
}));
vi.mock("../../lib/desktopSourceUpdateReactQuery", () => ({
  useDesktopSourceUpdateState: () => ({ data: fixture.sourceUpdate }),
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => undefined,
  ensureLocalApi: () => {
    throw new Error("Footer fixtures must not start a real transport.");
  },
}));
vi.mock("../../environments/runtime", async () => ({
  ...(await import("../../environments/runtime/catalog")),
  readEnvironmentConnection: () => null,
  getPrimaryEnvironmentConnection: () => ({ reconnect: fixture.retryPrimary }),
  reconnectSavedEnvironment: fixture.retrySaved,
}));

import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "../../environments/workspace";
import {
  __resetDevicePreferencesForTests,
  updateDevicePreferences,
} from "../../hooks/devicePreferencesState";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import {
  recordWsConnectionClosed,
  recordWsConnectionOpened,
  resetWsConnectionStateForTests,
} from "../../rpc/wsConnectionState";
import { SidebarFooterNavigation } from "../SidebarFooterNavigation";
import { Sidebar, SidebarFooter, SidebarProvider } from "../ui/sidebar";
import { SidebarStatusBadge } from "./SidebarStatusBadge";

const LOCAL = EnvironmentId.make("footer-local");
const REMOTE = EnvironmentId.make("footer-remote");
const NOW = "2026-10-07T12:00:00.000Z";
const behindState: DesktopSourceUpdateState = {
  status: "behind",
  branch: "dev",
  trackedBranch: "dev",
  runtimeHash: "1111111111111111111111111111111111111111",
  localHash: "1111111111111111111111111111111111111111",
  remoteHash: "2222222222222222222222222222222222222222",
  mergeBaseHash: "1111111111111111111111111111111111111111",
  dirty: false,
  checkedAt: NOW,
  message: null,
};
const currentState: DesktopSourceUpdateState = {
  ...behindState,
  status: "current",
  remoteHash: "1111111111111111111111111111111111111111",
};
const rebuildState: DesktopSourceUpdateState = {
  ...behindState,
  status: "current",
  localHash: "2222222222222222222222222222222222222222",
};

beforeEach(async () => {
  await page.viewport(800, 600);
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  resetWsConnectionStateForTests();
  resetWorkspaceEnvironmentForTests();
  __resetDevicePreferencesForTests();
  fixture.sourceUpdate = behindState;
  fixture.checkSourceUpdate = vi.fn(async () => fixture.sourceUpdate ?? behindState);
  window.desktopBridge = {
    checkSourceUpdate: fixture.checkSourceUpdate,
  } as unknown as DesktopBridge;
  fixture.retryPrimary.mockClear();
  fixture.retrySaved.mockClear();
  writePrimaryEnvironmentDescriptor({
    environmentId: LOCAL,
    label: "Local fixture",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true },
  });
  recordWsConnectionOpened({ connectionLabel: "Local fixture" });
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      [REMOTE]: {
        environmentId: REMOTE,
        label: "Remote fixture",
        httpBaseUrl: "https://footer-fixture.invalid",
        wsBaseUrl: "wss://footer-fixture.invalid",
        createdAt: NOW,
        lastConnectedAt: NOW,
      },
    },
  });
  useSavedEnvironmentRuntimeStore.setState({ byId: {} });
  useSavedEnvironmentRuntimeStore.getState().patch(REMOTE, {
    connectionState: "connected",
    connectedAt: NOW,
  });
});

afterEach(() => {
  vi.useRealTimers();
  resetWsConnectionStateForTests();
  resetWorkspaceEnvironmentForTests();
  resetPrimaryEnvironmentDescriptorForTests();
  useSavedEnvironmentRegistryStore.setState({ byId: {} });
  useSavedEnvironmentRuntimeStore.setState({ byId: {} });
});

async function mountFooter() {
  const host = document.createElement("div");
  host.style.width = "320px";
  host.style.height = "600px";
  document.body.append(host);
  const screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider
        className="h-full min-h-0"
        style={{ "--sidebar-width": "320px" } as CSSProperties}
      >
        <Sidebar collapsible="none">
          <SidebarFooter className="mt-auto p-2">
            <SidebarFooterNavigation
              atriumEnabled={false}
              atriumOpen={false}
              settingsActive={false}
              onOpenAtrium={vi.fn()}
              onOpenSettings={vi.fn()}
              settingsTrailing={<SidebarStatusBadge />}
            />
          </SidebarFooter>
        </Sidebar>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { container: host },
  );
  return {
    host,
    screen,
    async cleanup() {
      await screen.unmount();
      host.remove();
    },
  };
}

function connectionChip(host: HTMLElement) {
  return host.querySelector<HTMLButtonElement>("[data-cafe-connection-status]");
}

async function flushEffects() {
  // React 19 commits passive effects on a macrotask (MessageChannel); wait a
  // native animation frame so effect-owned fake timers are registered first.
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function advanceFakeTime(ms: number) {
  await flushEffects();
  await vi.advanceTimersByTimeAsync(ms);
  await flushEffects();
}

async function advancePastReconnectDelay(host: HTMLElement) {
  await advanceFakeTime(1_000);
  expect(connectionChip(host)?.textContent).toBe("Reconnecting…");
  expect(host.querySelector("[data-cafe-source-update-badge]")).toBeNull();
}

describe("SidebarStatusBadge", () => {
  it("debounces brief disconnects, replaces the build badge beside Settings during reconnect, retries primary, and restores it", async () => {
    const mounted = await mountFooter();
    try {
      expect(mounted.host.textContent).toContain("Newer dev");
      // Brief reconnects that finish before the display delay keep the lower-priority badge.
      recordWsConnectionClosed();
      await advanceFakeTime(900);
      expect(connectionChip(mounted.host)).toBeNull();
      recordWsConnectionOpened();
      await advanceFakeTime(1_100);
      expect(connectionChip(mounted.host)).toBeNull();
      expect(mounted.host.textContent).toContain("Newer dev");

      recordWsConnectionClosed();
      expect(connectionChip(mounted.host)).toBeNull();
      await advancePastReconnectDelay(mounted.host);
      expect(
        connectionChip(mounted.host)?.closest('[data-sidebar="menu-item"]')?.textContent,
      ).toContain("Settings");

      await mounted.screen.getByRole("button", { name: "Connection Reconnecting…" }).click();
      await expect.element(page.getByText("Disconnected from Local fixture")).toBeVisible();
      await page.getByRole("button", { name: "Retry now", exact: true }).click();
      expect(fixture.retryPrimary).toHaveBeenCalledOnce();
      expect(fixture.retrySaved).not.toHaveBeenCalled();

      recordWsConnectionOpened();
      // Step past minVisibleMs (600ms) first, then the exit fade (150ms) scheduled after it.
      await advanceFakeTime(600);
      await advanceFakeTime(150);
      expect(connectionChip(mounted.host)).toBeNull();
      expect(mounted.host.textContent).toContain("Newer dev");
      await expect
        .element(page.getByText("Disconnected from Local fixture"))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses the selected remote server and discards its warning when switching servers", async () => {
    selectWorkspaceEnvironment(REMOTE);
    recordWsConnectionClosed();
    const mounted = await mountFooter();
    try {
      // Losing the primary transport does not mislabel a healthy selected remote.
      expect(mounted.host.textContent).toContain("Newer dev");
      useSavedEnvironmentRuntimeStore.getState().patch(REMOTE, {
        connectionState: "disconnected",
        disconnectedAt: NOW,
        reconnectPhase: "waiting",
        reconnectAttemptCount: 1,
      });
      await advancePastReconnectDelay(mounted.host);
      await mounted.screen.getByRole("button", { name: "Connection Reconnecting…" }).click();
      await expect.element(page.getByText("Disconnected from Remote fixture")).toBeVisible();
      await page.getByRole("button", { name: "Retry now", exact: true }).click();
      expect(fixture.retrySaved).toHaveBeenCalledExactlyOnceWith(REMOTE);
      expect(fixture.retryPrimary).not.toHaveBeenCalled();

      recordWsConnectionOpened();
      selectWorkspaceEnvironment(LOCAL);
      await advanceFakeTime(600);
      await advanceFakeTime(150);
      expect(connectionChip(mounted.host)).toBeNull();
      expect(mounted.host.textContent).toContain("Newer dev");
    } finally {
      await mounted.cleanup();
    }
  });
});
