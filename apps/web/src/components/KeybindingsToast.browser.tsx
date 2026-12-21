import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
} from "@cafecode/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const mocks = vi.hoisted(() => ({
  toastAdd: vi.fn(),
  workspaceEnvironmentId: "environment-local" as EnvironmentId,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createRootRouteWithContext: () => (options: Record<string, unknown>) => ({
    options,
    useRouteContext: () => ({ authGateState: { status: "authenticated" } }),
  }),
  Outlet: () => null,
  useLocation: () => "/environment-local/thread-1",
  useNavigate: () => vi.fn(async () => undefined),
  useParams: () => ({}),
}));

vi.mock("../ambiance/AmbianceLayer", () => ({ AmbianceLayer: () => null }));
vi.mock("./ConfirmDialogHost", () => ({ ConfirmDialogHost: () => null }));
vi.mock("./atrium/TaskAtriumOverlay", () => ({ TaskAtriumOverlay: () => null }));
vi.mock("./ThreadSecretsDialog", () => ({ ThreadSecretsDialogHost: () => null }));
vi.mock("../composerOutbox", () => ({
  ComposerOutboxProvider: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("./AppSidebarLayout", () => ({
  AppSidebarLayout: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("./CommandPalette", () => ({
  CommandPalette: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("./InitialBackendBootstrapSurface", () => ({
  InitialBackendBootstrapSurface: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("./OnboardingSurface", () => ({
  OnboardingSurface: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("./SplashScreen", () => ({ SplashScreen: () => null }));
vi.mock("./ClientPresenceReporter", () => ({ ClientPresenceReporter: () => null }));
vi.mock("./DesktopNotificationWatcher", () => ({ DesktopNotificationWatcher: () => null }));
vi.mock("./ProviderUpdateLaunchNotification", () => ({
  ProviderUpdateLaunchNotification: () => null,
}));
vi.mock("./WebSocketConnectionSurface", () => ({
  WebSocketConnectionCoordinator: () => null,
  WebSocketConnectionSurface: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("../renderPlugins/RenderPlugins", () => ({
  RenderPlugins: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("../environments/runtime/service", () => ({
  addSavedEnvironment: vi.fn(),
  disconnectSavedEnvironment: vi.fn(),
  ensureEnvironmentConnectionBootstrapped: vi.fn(async () => undefined),
  getPrimaryEnvironmentConnection: () => ({
    client: {
      server: {
        getConfig: async () => baseConfig,
        subscribeConfig: () => () => undefined,
        subscribeLifecycle: () => () => undefined,
      },
    },
  }),
  readEnvironmentConnection: () => undefined,
  reconnectSavedEnvironment: vi.fn(),
  removeSavedEnvironment: vi.fn(),
  requireEnvironmentConnection: vi.fn(),
  resetEnvironmentServiceForTests: vi.fn(async () => undefined),
  startEnvironmentConnectionService: () => () => undefined,
  subscribeEnvironmentConnections: () => () => undefined,
  updateSavedEnvironment: vi.fn(),
}));
vi.mock("../observability/clientTracing", () => ({
  configureClientTracing: vi.fn(async () => undefined),
}));
vi.mock("./ui/toast", () => ({
  ToastProvider: ({ children }: { children?: ReactNode }) => children ?? null,
  AnchoredToastProvider: ({ children }: { children?: ReactNode }) => children ?? null,
  stackedThreadToast: (value: unknown) => value,
  toastManager: { add: mocks.toastAdd },
}));

import { resetPrimaryEnvironmentDescriptorForTests } from "../environments/primary";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "../environments/workspace";
import { Route } from "../routes/__root";
import {
  applyServerConfigEvent,
  resetServerStateForTests,
  setServerConfigSnapshot,
} from "../rpc/serverState";

const baseConfig: ServerConfig = {
  environment: {
    environmentId: mocks.workspaceEnvironmentId,
    label: "Local environment",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-session-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/repo/project",
  keybindingsConfigPath: "/repo/project/.t3code-keybindings.json",
  systemPromptPath: "/repo/project/.t3code-system-prompt.md",
  keybindings: [],
  issues: [],
  providers: [
    {
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      enabled: true,
      installed: true,
      version: "0.116.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-03-04T12:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/repo/project/.t3/logs",
    localTracingEnabled: true,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  clientSettings: { ...DEFAULT_CLIENT_SETTINGS, onboardingCompleted: true },
};

const RootComponent = Route.options.component!;
let mounted: Awaited<ReturnType<typeof render>> | undefined;

async function mountRoot() {
  const queryClient = new QueryClient();
  mounted = await render(
    <AppAtomRegistryProvider>
      <QueryClientProvider client={queryClient}>
        <RootComponent />
      </QueryClientProvider>
    </AppAtomRegistryProvider>,
  );
  return mounted;
}

function pushKeybindingsUpdated(issues: ServerConfig["issues"]) {
  applyServerConfigEvent({
    version: 1,
    type: "keybindingsUpdated",
    payload: { keybindings: baseConfig.keybindings, issues },
  });
}

describe("Keybindings update toast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-04T12:00:00.000Z"));
    mocks.toastAdd.mockReset();
    resetPrimaryEnvironmentDescriptorForTests();
    resetWorkspaceEnvironmentForTests();
    selectWorkspaceEnvironment(mocks.workspaceEnvironmentId);
    resetServerStateForTests();
    setServerConfigSnapshot(baseConfig);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await mounted?.unmount();
    mounted = undefined;
    resetServerStateForTests();
    resetWorkspaceEnvironmentForTests();
    resetPrimaryEnvironmentDescriptorForTests();
  });

  it("coalesces rapid consecutive keybinding update toasts within 2 seconds", async () => {
    await mountRoot();

    pushKeybindingsUpdated([]);
    expect(mocks.toastAdd).toHaveBeenCalledTimes(1);
    expect(mocks.toastAdd).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "success", title: "Keybindings updated" }),
    );

    vi.advanceTimersByTime(1_000);
    pushKeybindingsUpdated([]);
    expect(mocks.toastAdd).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    pushKeybindingsUpdated([]);
    expect(mocks.toastAdd).toHaveBeenCalledTimes(2);
  });

  it("shows a warning toast when keybinding config has issues", async () => {
    await mountRoot();

    pushKeybindingsUpdated([
      { kind: "keybindings.malformed-config", message: "Expected JSON array" },
    ]);

    expect(mocks.toastAdd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "warning",
        title: "Invalid keybindings configuration",
        description: "Expected JSON array",
      }),
    );
  });

  it("does not show a toast from the replayed cached value on subscribe", async () => {
    const first = await mountRoot();
    pushKeybindingsUpdated([]);
    expect(mocks.toastAdd).toHaveBeenCalledTimes(1);
    mocks.toastAdd.mockClear();

    await first.unmount();
    mounted = undefined;

    await mountRoot();
    expect(mocks.toastAdd).not.toHaveBeenCalled();
  });
});
