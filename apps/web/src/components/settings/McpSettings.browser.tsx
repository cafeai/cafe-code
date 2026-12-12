vi.mock("~/environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => (harness.remote ? "test-remote" : "test-local"),
  useIsSavedRemoteEnvironment: () => harness.remote,
}));
vi.mock("~/environments/workspaceApi", () => ({ patchWorkspaceServerConfig: vi.fn() }));
vi.mock("../../attachments/fileAttachments", () => ({
  fileRequest: vi.fn(
    async () =>
      new Response(
        Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=",
          ),
          (c) => c.charCodeAt(0),
        ),
        { headers: { "content-type": "image/png" } },
      ),
  ),
  readBounded: async (response: Response) => new Uint8Array(await response.arrayBuffer()),
}));
vi.mock("~/store", () => ({
  useStore: (selector: (value: unknown) => unknown) => selector({ environmentStateById: {} }),
}));
import "../../index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownNotificationFixture } from "../notificationFixture.test.fixture";
import {
  DEFAULT_SERVER_SETTINGS,
  type CafeMcpStatus,
  type DesktopBridge,
  type ServerSettings,
} from "@cafecode/contracts";
import { AgentAccessSettingsSection } from "./McpSettings";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";

const harness = vi.hoisted(() => ({
  getStatus: vi.fn(),
  openExternal: vi.fn(),
  updateSettings: vi.fn(),
  applySettings: vi.fn(),
  settings: null as ServerSettings | null,
  backendUrl: "http://127.0.0.1:3774/",
  remote: false,
}));
vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ shell: { openExternal: harness.openExternal } }),
}));

vi.mock("~/environments/primary", () => ({
  usePrimaryEnvironmentId: () => "test-local",
  readPrimaryEnvironmentDescriptor: () => ({ environmentId: "test-local" }),
}));
vi.mock("~/environments/runtime", () => ({
  getEnvironmentHttpBaseUrl: () => harness.backendUrl,
  requireEnvironmentConnection: () => ({
    client: {
      server: {
        getMcpStatus: harness.getStatus,
        updateSettings: harness.updateSettings,
      },
    },
  }),
}));
vi.mock("~/rpc/serverState", async () => {
  const { DEFAULT_SERVER_SETTINGS } = await import("@cafecode/contracts");
  return {
    useServerSettings: () => harness.settings ?? DEFAULT_SERVER_SETTINGS,
    applySettingsUpdated: harness.applySettings,
  };
});

const status: CafeMcpStatus = { enabled: true, canManage: true };
let fixture: ReturnType<typeof ownNotificationFixture>;
let mounted: Awaited<ReturnType<typeof mount>> | undefined;
const originalBridge = window.desktopBridge;
const originalLocale = getUiLocale();
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return fixture.mount(
    <QueryClientProvider client={client}>
      <AgentAccessSettingsSection />
    </QueryClientProvider>,
  );
}

describe("MCP settings", () => {
  beforeEach((context) => {
    fixture = ownNotificationFixture(context);
    setUiLocale("en");
    vi.clearAllMocks();
    harness.settings = DEFAULT_SERVER_SETTINGS;
    harness.backendUrl = "http://127.0.0.1:3774/";
    harness.remote = false;
    harness.getStatus.mockResolvedValue(status);
    harness.updateSettings.mockImplementation(async (patch) => {
      harness.settings = { ...harness.settings!, ...patch };
      return harness.settings;
    });
    window.desktopBridge = {
      getLocalEnvironmentBootstrap: () => ({
        label: "Local",
        wsBaseUrl: "ws://127.0.0.1:3774/",
        httpBaseUrl: "http://127.0.0.1:3774/",
      }),
    } as DesktopBridge;
  });
  afterEach(async () => {
    await fixture.cleanup();
    mounted = undefined;
    if (originalBridge) window.desktopBridge = originalBridge;
    else delete window.desktopBridge;
    setUiLocale(originalLocale);
  });

  it("retranslates retained access failure without repeating the security toggle", async () => {
    harness.updateSettings.mockRejectedValueOnce(new Error("private fixture details"));
    mounted = await mount();
    const toggle = page.getByRole("switch", { name: "Let agents manage Cafe" });
    await expect.element(toggle).toBeEnabled();
    await fixture.run(() => toggle.click());
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not change Cafe management access. Refresh and try again.");
    setUiLocale("ko");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Cafe 관리 접근 권한을 변경하지 못했습니다. 새로고침한 뒤 다시 시도하세요.",
      );
    expect(harness.updateSettings).toHaveBeenCalledTimes(1);
    expect(harness.applySettings).not.toHaveBeenCalled();
    expect(harness.getStatus).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("private fixture details");
  });
  it.each([false, true])(
    "automatically connects tools without installer controls (remote=%s)",
    async (remote) => {
      harness.remote = remote;
      delete window.desktopBridge;
      mounted = await mount();
      await expect
        .element(page.getByRole("switch", { name: "Let agents manage Cafe" }))
        .toBeEnabled();
      await expect
        .element(page.getByRole("button", { name: /Install|Remove|Reinstall/ }))
        .not.toBeInTheDocument();
      await fixture.run(() =>
        page.getByRole("button", { name: "About letting agents manage Cafe" }).hover(),
      );
      await expect
        .element(page.getByText(/Chat scheduling stays available separately/))
        .toBeVisible();
      // The launch details live in the same tooltip, not on the page.
      await expect
        .element(page.getByText(/Cafe connects them automatically when it starts Codex/))
        .toBeVisible();
      expect(harness.updateSettings).not.toHaveBeenCalled();
    },
  );
  it("disables unauthorized or unavailable management controls and sanitizes failures", async () => {
    harness.getStatus.mockResolvedValue({ ...status, canManage: false });
    mounted = await mount();
    await expect
      .element(page.getByRole("switch", { name: "Let agents manage Cafe" }))
      .toBeDisabled();
    await mounted.unmount();
    harness.getStatus.mockRejectedValue(new Error("private-management-diagnostic"));
    mounted = await mount();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not load agent access status. Refresh to try again.");
    await expect
      .element(page.getByRole("switch", { name: "Let agents manage Cafe" }))
      .toBeDisabled();
    expect(document.body.textContent).not.toContain("private-management-diagnostic");
    expect(harness.updateSettings).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "persists owner management access in its selected environment (remote=%s)",
    async (remote) => {
      harness.remote = remote;
      mounted = await mount();
      await expect
        .element(page.getByRole("switch", { name: "Let agents manage Cafe" }))
        .toBeEnabled();
      await fixture.run(() => page.getByRole("switch", { name: "Let agents manage Cafe" }).click());
      await vi.waitFor(() =>
        expect(harness.updateSettings).toHaveBeenCalledWith({ mcpEnabled: false }),
      );
      if (!remote) expect(harness.applySettings).toHaveBeenCalled();
      else expect(harness.applySettings).not.toHaveBeenCalled();
    },
  );
  it("rechecks setup and saves only the owner’s Codex Computer Use choice", async () => {
    harness.getStatus
      .mockImplementation(async () => ({
        ...status,
        computerUse: {
          enabled: harness.settings?.codexComputerUseEnabled,
          installation: "installed",
        },
      }))
      .mockResolvedValueOnce({
        ...status,
        computerUse: { enabled: false, installation: "missing-helper" },
      });
    mounted = await mount();
    const toggle = page.getByRole("switch", { name: "Computer Use with Codex" });
    await expect.element(toggle).toBeDisabled();
    await expect.element(page.getByText(/install Any App/)).toBeVisible();
    await fixture.run(() => page.getByRole("button", { name: "Setup guide" }).click());
    expect(harness.openExternal).toHaveBeenCalledWith(
      "https://learn.chatgpt.com/docs/computer-use",
    );
    await fixture.run(() => page.getByRole("button", { name: "Check again" }).click());
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByText(/without another prompt/)).toBeVisible();
    expect(harness.updateSettings).not.toHaveBeenCalled();
    await fixture.run(() => toggle.click());
    await expect.element(toggle).toBeChecked();
    expect(harness.updateSettings).toHaveBeenCalledExactlyOnceWith({
      codexComputerUseEnabled: true,
    });
    await expect
      .element(page.getByRole("switch", { name: "Let agents manage Cafe" }))
      .toBeChecked();
  });
  it("can turn off a saved preference when the app is gone and reports a failed write", async () => {
    harness.getStatus.mockResolvedValue({
      ...status,
      computerUse: { enabled: true, installation: "missing-app" },
    });
    harness.updateSettings.mockRejectedValueOnce(new Error("private details"));
    mounted = await mount();
    const toggle = page.getByRole("switch", { name: "Computer Use with Codex" });
    await expect.element(toggle).toBeChecked();
    await fixture.run(() => page.getByRole("button", { name: "Download ChatGPT" }).click());
    expect(harness.openExternal).toHaveBeenCalledWith("https://chatgpt.com/download/");
    await fixture.run(() => toggle.click());
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not change Computer Use. Refresh and try again.");
    await expect.element(toggle).toBeChecked();
    expect(harness.updateSettings).toHaveBeenCalledExactlyOnceWith({
      codexComputerUseEnabled: false,
    });
    expect(document.body.textContent).not.toContain("private details");
  });
});
