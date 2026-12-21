import "../../index.css";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  type AdvertisedEndpoint,
  type AuthAccessStreamEvent,
  type DesktopBridge,
} from "@cafecode/contracts";
import { getUiLocale, setUiLocale, uiText, type UiLocale } from "@cafecode/shared/i18n";
import { useUiStateStore } from "../../uiStateStore";
import { ConnectionsSettings } from "./ConnectionsSettings";

const harness = vi.hoisted(() => ({
  passwordStatus: vi.fn(async () => ({ configured: false })),
  setPassword: vi.fn(async () => ({ configured: true })),
  clearPassword: vi.fn(async () => ({ configured: false })),
  createPairing: vi.fn(),
  revokeOtherClients: vi.fn(),
  revokeClient: vi.fn(),
  revokePairing: vi.fn(),
  subscribeAccess: vi.fn((listener: (event: AuthAccessStreamEvent) => void) => {
    listener({
      version: 1,
      revision: 1,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [] },
    });
    return () => {};
  }),
}));

// Only synthetic auth/desktop interfaces are admitted. This fixture never
// talks to a Cafe server, writes credentials, or reads an ambient provider.
vi.mock("~/environments/workspace", () => ({ useWorkspaceEnvironmentId: () => "feedback-local" }));
vi.mock("~/environments/primary", () => ({
  readPrimaryEnvironmentDescriptor: () => ({ environmentId: "feedback-local" }),
  isLoopbackHostname: (hostname: string) => hostname === "localhost" || hostname === "127.0.0.1",
  // Remote access reads the primary session role; these fixtures are the owner.
  getPrimarySessionRole: () => "owner",
  subscribePrimarySessionRole: () => () => undefined,
}));
vi.mock("~/environments/workspaceAuth", () => ({
  createWorkspaceAuthApi: () => ({
    fetchServerAdminPasswordStatus: harness.passwordStatus,
    setServerAdminPassword: harness.setPassword,
    clearServerAdminPassword: harness.clearPassword,
    createServerPairingCredential: harness.createPairing,
    revokeOtherServerClientSessions: harness.revokeOtherClients,
    revokeServerClientSession: harness.revokeClient,
    revokeServerPairingLink: harness.revokePairing,
  }),
}));
vi.mock("~/environments/runtime", () => {
  const connection = { client: { server: { subscribeAuthAccess: harness.subscribeAccess } } };
  return {
    getEnvironmentHttpBaseUrl: () => "http://127.0.0.1:3773/",
    getPrimaryEnvironmentConnection: () => connection,
    readEnvironmentConnection: () => connection,
  };
});
vi.mock("~/rpc/serverState", () => ({ useServerConfig: () => null }));
vi.mock("./SavedEnvironmentsSettings", () => ({ SavedEnvironmentsSettings: () => null }));
// Keep this password/endpoint fixture inside its synthetic auth boundary.
vi.mock("./RelayConnectionsSettings", () => ({ RelayConnectionsSettings: () => null }));
vi.mock("./TwoFactorManagementRow", () => ({ TwoFactorManagementRow: () => null }));
vi.mock("./HttpsCertificateNamesRow", () => ({ HttpsCertificateNamesRow: () => null }));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (value: unknown) => value,
}));

const originalLocale = getUiLocale();
const originalBridge = window.desktopBridge;
let mounted: Awaited<ReturnType<typeof render>> | undefined;
beforeEach(() => {
  setUiLocale("en");
  vi.clearAllMocks();
  harness.passwordStatus.mockResolvedValue({ configured: false });
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  if (originalBridge) window.desktopBridge = originalBridge;
  else Reflect.deleteProperty(window, "desktopBridge");
  setUiLocale(originalLocale);
});

function connectionBridge() {
  const getExposure = vi.fn(async () => ({
    mode: "local-only",
    httpsEnabled: false,
    endpointUrl: "http://127.0.0.1:3773/",
    advertisedHost: "127.0.0.1",
  }));
  const getEndpoints = vi.fn(async (): Promise<readonly AdvertisedEndpoint[]> => []);
  window.desktopBridge = {
    getServerExposureState: getExposure,
    getAdvertisedEndpoints: getEndpoints,
  } as unknown as DesktopBridge;
  return { getExposure, getEndpoints };
}

const endpointHttpUrls = ["http://127.0.0.1:3773/", "http://192.0.2.10:3773/"] as const;
function endpointSnapshot(locale: UiLocale): readonly AdvertisedEndpoint[] {
  return endpointHttpUrls.map((url, index): AdvertisedEndpoint => ({
    id: `${index === 0 ? "desktop-loopback" : "desktop-lan"}:${url}`,
    label:
      index === 0
        ? uiText("This machine", undefined, undefined, locale)
        : uiText("Local network", undefined, undefined, locale),
    provider: { id: "desktop-core", label: "Cafe desktop", kind: "core", isAddon: false },
    httpBaseUrl: url,
    wsBaseUrl: url.replace(/^http:/u, "ws:"),
    reachability: index === 0 ? "loopback" : "lan",
    source: "desktop-core",
    status: "available",
    isDefault: index === 1,
  }));
}

function deferredEndpoints() {
  let resolve!: (value: readonly AdvertisedEndpoint[]) => void;
  const promise = new Promise<readonly AdvertisedEndpoint[]>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function endpointLocaleBridge() {
  const reads = connectionBridge();
  reads.getExposure.mockResolvedValue({
    mode: "network-accessible",
    httpsEnabled: false,
    endpointUrl: endpointHttpUrls[1],
    advertisedHost: "192.0.2.10",
  });
  reads.getEndpoints.mockResolvedValue(endpointSnapshot("en"));
  const listeners = new Set<(locale: UiLocale) => void>();
  const unsubscribe = vi.fn();
  const onUiLocaleChanged = vi.fn((listener: (locale: UiLocale) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  });
  const setExposure = vi.fn();
  const setHttps = vi.fn();
  window.desktopBridge = {
    ...window.desktopBridge!,
    onUiLocaleChanged,
    setServerExposureMode: setExposure,
    setServerHttpsEnabled: setHttps,
  } as unknown as DesktopBridge;
  return {
    ...reads,
    onUiLocaleChanged,
    unsubscribe,
    setExposure,
    setHttps,
    emitMainLocale: (locale: UiLocale) => {
      for (const listener of listeners) listener(locale);
    },
  };
}

function endpointLabel(name: string) {
  return page.getByRole("listitem").getByText(name, { exact: true });
}

function expectOnlyMetadataReads(bridge: ReturnType<typeof endpointLocaleBridge>, count: number) {
  expect(bridge.getEndpoints).toHaveBeenCalledTimes(count);
  expect(bridge.getExposure).toHaveBeenCalledTimes(1);
  expect(harness.passwordStatus).toHaveBeenCalledTimes(1);
  expect(harness.subscribeAccess).toHaveBeenCalledTimes(1);
  for (const action of [
    bridge.setExposure,
    bridge.setHttps,
    harness.setPassword,
    harness.clearPassword,
    harness.createPairing,
    harness.revokeOtherClients,
    harness.revokeClient,
    harness.revokePairing,
  ])
    expect(action).not.toHaveBeenCalled();
}

it("refreshes native endpoint labels only after admitted main language events without replaying auth", async () => {
  const previousPreference = useUiStateStore.getState().defaultAdvertisedEndpointKey;
  useUiStateStore.setState({ defaultAdvertisedEndpointKey: "desktop-core:lan:http" });
  const bridge = endpointLocaleBridge();
  mounted = await render(<ConnectionsSettings />);
  try {
    await expect.element(endpointLabel("This machine")).toBeVisible();
    await expect.element(endpointLabel("Local network")).toBeVisible();
    const originalRows = ["This machine", "Local network"].map((name) =>
      endpointLabel(name).element().closest("li"),
    );
    expectOnlyMetadataReads(bridge, 1);
    expect(bridge.onUiLocaleChanged).toHaveBeenCalledTimes(1);
    for (const [locale, count] of [
      ["ja", 2],
      ["ko", 3],
    ] as const) {
      // An optimistic renderer repaint alone must not race the main-owned
      // metadata language. Only the synthetic admitted main event rereads it.
      setUiLocale(locale);
      await expect
        .element(
          page.getByRole("heading", {
            name: uiText("This computer", undefined, undefined, locale),
            exact: true,
          }),
        )
        .toBeVisible();
      expectOnlyMetadataReads(bridge, count - 1);
      bridge.getEndpoints.mockResolvedValue(endpointSnapshot(locale));
      bridge.emitMainLocale(locale);
      for (const [index, source] of ["This machine", "Local network"].entries()) {
        const label = endpointLabel(uiText(source, undefined, undefined, locale));
        await expect.element(label).toBeVisible();
        // Stable canonical endpoint IDs keep the same row nodes and URLs;
        // translated labels cannot become selection or reconciliation keys.
        const row = label.element().closest("li");
        expect(row).toBe(originalRows[index]);
        expect(row?.querySelector('[data-slot="endpoint-url"]')?.textContent).toBe(
          endpointHttpUrls[index],
        );
      }
      expect(originalRows[1]?.textContent).toContain(
        uiText("Default", undefined, undefined, locale),
      );
      expect(useUiStateStore.getState().defaultAdvertisedEndpointKey).toBe("desktop-core:lan:http");
      expectOnlyMetadataReads(bridge, count);
    }
    expect(bridge.unsubscribe).not.toHaveBeenCalled();
  } finally {
    await mounted.unmount();
    mounted = undefined;
    useUiStateStore.setState({ defaultAdvertisedEndpointKey: previousPreference });
  }
  expect(bridge.unsubscribe).toHaveBeenCalledTimes(1);
  bridge.emitMainLocale("en");
  expectOnlyMetadataReads(bridge, 3);
});

it("rejects late endpoint-language responses and releases the main-event subscription on unmount", async () => {
  const bridge = endpointLocaleBridge();
  mounted = await render(<ConnectionsSettings />);
  await expect.element(endpointLabel("Local network")).toBeVisible();
  const lateJapanese = deferredEndpoints();
  bridge.getEndpoints.mockReturnValueOnce(lateJapanese.promise);
  setUiLocale("ja");
  bridge.emitMainLocale("ja");
  bridge.getEndpoints.mockResolvedValue(endpointSnapshot("ko"));
  setUiLocale("ko");
  bridge.emitMainLocale("ko");
  await expect.element(endpointLabel("로컬 네트워크")).toBeVisible();
  lateJapanese.resolve(endpointSnapshot("ja"));
  await lateJapanese.promise;
  await mounted.rerender(<ConnectionsSettings />);
  await expect.element(endpointLabel("로컬 네트워크")).toBeVisible();
  await expect.element(endpointLabel("ローカルネットワーク")).not.toBeInTheDocument();
  expectOnlyMetadataReads(bridge, 3);
  const lateUnmount = deferredEndpoints();
  bridge.getEndpoints.mockReturnValueOnce(lateUnmount.promise);
  bridge.emitMainLocale("en");
  expectOnlyMetadataReads(bridge, 4);
  await mounted.unmount();
  mounted = undefined;
  expect(bridge.unsubscribe).toHaveBeenCalledTimes(1);
  lateUnmount.resolve(endpointSnapshot("en"));
  await lateUnmount.promise;
  bridge.emitMainLocale("ja");
  expectOnlyMetadataReads(bridge, 4);
});
