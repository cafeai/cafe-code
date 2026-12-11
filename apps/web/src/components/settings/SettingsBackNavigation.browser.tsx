import "../../index.css";

import { EnvironmentId, ProviderInstanceId } from "@cafecode/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Link,
  Outlet,
  RouterProvider,
  createBrowserHistory,
  createHashHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useLocation,
  useNavigate,
  type RouterHistory,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { writePrimaryEnvironmentDescriptor } from "../../environments/primary";
import { useSavedEnvironmentRegistryStore } from "../../environments/runtime/catalog";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
  useWorkspaceEnvironmentId,
  WorkspaceEnvironmentProvider,
} from "../../environments/workspace";
import {
  installSettingsReturnTracker,
  useSettingsBackNavigation,
} from "../../hooks/useSettingsBackNavigation";
import { SidebarProvider } from "../ui/sidebar";
import { TooltipProvider } from "../ui/tooltip";
import { ArchivedThreadsPanel, RecentlyDeletedThreadsPanel } from "./ChatHistorySettings";
import { SettingsSidebarNav } from "./SettingsSidebarNav";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const codexAccount = ProviderInstanceId.make("codex");

function RootShell() {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WorkspaceEnvironmentProvider>
          <SidebarProvider defaultOpen>
            <Outlet />
          </SidebarProvider>
        </WorkspaceEnvironmentProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function DeskPage() {
  const navigate = useNavigate();
  const environmentId = useWorkspaceEnvironmentId();
  return (
    <main>
      <output data-testid="workspace">{environmentId}</output>
      <output data-testid="route-view">desk</output>
      <button
        type="button"
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: local, threadId: "thread-1" },
          })
        }
      >
        Open chat
      </button>
      <button type="button" onClick={() => void navigate({ to: "/settings/general" })}>
        Open settings
      </button>
    </main>
  );
}

function SettingsShell() {
  const location = useLocation();
  const environmentId = useWorkspaceEnvironmentId();
  const navigateBackWithinApp = useSettingsBackNavigation();
  const [sidebarMounted, setSidebarMounted] = useState(true);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        navigateBackWithinApp();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigateBackWithinApp]);

  return (
    <div style={{ display: "flex", width: "100vw", height: "100vh" }}>
      <aside style={{ width: 256, display: "flex", flexDirection: "column" }}>
        <button type="button" onClick={() => setSidebarMounted((value) => !value)}>
          Toggle sidebar
        </button>
        {sidebarMounted ? <SettingsSidebarNav pathname={location.pathname} /> : null}
      </aside>
      <main style={{ flex: 1 }}>
        <output data-testid="workspace">{environmentId}</output>
        <output data-testid="route-view">{`settings:${location.pathname}:${location.searchStr}`}</output>
        <Outlet />
      </main>
    </div>
  );
}

function GeneralPage() {
  return <Link to="/settings/diagnostics">Open diagnostics</Link>;
}

function DiagnosticsPage() {
  return <div>Diagnostics</div>;
}

function buildSettingsBackTestRouter(
  history: RouterHistory,
  options?: { readonly persistToSessionStorage?: boolean },
) {
  installSettingsReturnTracker(history, options);

  const rootRoute = createRootRoute({
    component: RootShell,
  });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: DeskPage,
  });

  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: function ChatPage() {
      const { environmentId, threadId } = threadRoute.useParams();
      const navigate = useNavigate();
      return (
        <main>
          <output data-testid="route-view">{`chat:${environmentId}:${threadId}`}</output>
          <button type="button" onClick={() => void navigate({ to: "/settings/general" })}>
            Open settings
          </button>
        </main>
      );
    },
  });

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: SettingsShell,
  });

  const generalRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/general",
    component: GeneralPage,
  });

  const diagnosticsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/diagnostics",
    component: DiagnosticsPage,
  });

  const providersRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/providers",
    validateSearch: (search: Record<string, unknown>): { account?: ProviderInstanceId } =>
      typeof search.account === "string"
        ? { account: ProviderInstanceId.make(search.account) }
        : {},
    component: function ProvidersPage() {
      const { account } = providersRoute.useSearch();
      const navigate = providersRoute.useNavigate();
      return (
        <div>
          <output data-testid="provider-account">{account ?? "list"}</output>
          <button
            type="button"
            onClick={() => void navigate({ search: { account: codexAccount } })}
          >
            Open Codex account
          </button>
          <button type="button" onClick={() => void navigate({ search: {} })}>
            Back to accounts
          </button>
        </div>
      );
    },
  });

  const archivedRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/archived",
    component: ArchivedThreadsPanel,
  });

  const deletedRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/recently-deleted",
    component: RecentlyDeletedThreadsPanel,
  });

  const routeTree = rootRoute.addChildren([
    indexRoute,
    threadRoute,
    settingsRoute.addChildren([
      generalRoute,
      diagnosticsRoute,
      providersRoute,
      archivedRoute,
      deletedRoute,
    ]),
  ]);

  return createRouter({ routeTree, history });
}

let activeCleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
  if (activeCleanup) {
    throw new Error("Previous settings back navigation fixture is still retiring.");
  }
  resetWorkspaceEnvironmentForTests();
  writePrimaryEnvironmentDescriptor({ environmentId: local } as never);
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      [remote]: {
        environmentId: remote,
        label: "PC",
        httpBaseUrl: "https://pc",
        wsBaseUrl: "wss://pc",
        createdAt: "fixture",
        lastConnectedAt: null,
      },
    },
  });
  selectWorkspaceEnvironment(local);
});

afterEach(async () => {
  await activeCleanup?.();
  useSavedEnvironmentRegistryStore.setState({ byId: {} });
});

async function mountRouterFixture(
  history: RouterHistory,
  options?: { readonly persistToSessionStorage?: boolean },
) {
  const initialHref = window.location.href;
  const router = buildSettingsBackTestRouter(history, options);
  const host = document.createElement("div");
  document.body.append(host);
  const screen = await render(<RouterProvider router={router} />, { container: host });

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      await screen.unmount();
    } finally {
      history.destroy();
      window.history.replaceState(null, "", initialHref);
      host.remove();
      if (activeCleanup === cleanup) {
        activeCleanup = undefined;
      }
    }
  };
  activeCleanup = cleanup;
  return { screen, router, cleanup };
}

describe("Settings Back to chats navigation", () => {
  it("exits straight to the originating chat from 2+ pages deep in real browser history", async () => {
    const initialHref = window.location.href;
    window.history.replaceState(null, "", `/${local}/thread-1`);
    const history = createBrowserHistory();
    const { screen, cleanup } = await mountRouterFixture(history);
    try {
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent(`chat:${local}:thread-1`);

      await screen.getByRole("button", { name: "Open settings" }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent("settings:/settings/general:");

      // Push Diagnostics (2 pages deep), switch to Agents (replace), then push Account detail (3 pages deep)
      // and push Back to accounts (4 pages deep).
      await screen.getByRole("link", { name: "Open diagnostics" }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent("settings:/settings/diagnostics:");

      await screen.getByRole("button", { name: "Agents" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("list");

      await screen.getByRole("button", { name: "Open Codex account" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("codex");

      await screen.getByRole("button", { name: "Back to accounts" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("list");

      // One click on "Back to chats" must skip every nested settings entry.
      await screen.getByRole("button", { name: "Back to chats" }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent(`chat:${local}:thread-1`);
    } finally {
      await cleanup();
      window.history.replaceState(null, "", initialHref);
    }
  });

  it("exits straight to the originating chat from 2 pages deep in hash history (Electron shell)", async () => {
    const initialHref = window.location.href;
    window.history.replaceState(null, "", `${window.location.pathname}#/${local}/thread-1`);
    const history = createHashHistory();
    const { screen, cleanup } = await mountRouterFixture(history);
    try {
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent(`chat:${local}:thread-1`);

      await screen.getByRole("button", { name: "Open settings" }).click();
      await screen.getByRole("button", { name: "Agents" }).click();
      await screen.getByRole("button", { name: "Open Codex account" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("codex");

      await screen.getByRole("button", { name: "Back to chats" }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent(`chat:${local}:thread-1`);
    } finally {
      await cleanup();
      window.history.replaceState(null, "", initialHref);
    }
  });

  it("exits straight to the originating chat when pressing Escape 2 pages deep", async () => {
    const history = createMemoryHistory({ initialEntries: [`/${local}/thread-1`] });
    const { screen, cleanup } = await mountRouterFixture(history);
    try {
      await screen.getByRole("button", { name: "Open settings" }).click();
      await screen.getByRole("button", { name: "Agents" }).click();
      await screen.getByRole("button", { name: "Open Codex account" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("codex");

      await userEvent.keyboard("{Escape}");
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent(`chat:${local}:thread-1`);
    } finally {
      await cleanup();
    }
  });

  it("preserves return target and server-switch guard across sidebar unmount/remount 2 pages deep", async () => {
    const history = createMemoryHistory({ initialEntries: [`/${local}/thread-1`] });
    const { screen, cleanup } = await mountRouterFixture(history);
    try {
      await screen.getByRole("button", { name: "Open settings" }).click();
      await screen.getByRole("button", { name: "Agents" }).click();
      await screen.getByRole("button", { name: "Open Codex account" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("codex");

      // Switch servers, unmount and remount SettingsSidebarNav (like closing/reopening mobile drawer).
      selectWorkspaceEnvironment(remote);
      await expect.element(screen.getByTestId("workspace")).toHaveTextContent(remote);
      await screen.getByRole("button", { name: "Toggle sidebar" }).click();
      await screen.getByRole("button", { name: "Toggle sidebar" }).click();

      // Even after remounting the sidebar, Back to chats must respect the server switch and go to "/".
      await screen.getByRole("button", { name: "Back to chats" }).click();
      await expect.element(screen.getByTestId("route-view")).toHaveTextContent("desk");
      await expect.element(screen.getByTestId("workspace")).toHaveTextContent(remote);
    } finally {
      await cleanup();
    }
  });

  it("returns straight to the originating chat after sidebar unmount/remount without server switch", async () => {
    const history = createMemoryHistory({ initialEntries: [`/${local}/thread-1`] });
    const { screen, cleanup } = await mountRouterFixture(history);
    try {
      await screen.getByRole("button", { name: "Open settings" }).click();
      await screen.getByRole("button", { name: "Agents" }).click();
      await screen.getByRole("button", { name: "Open Codex account" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("codex");

      await screen.getByRole("button", { name: "Toggle sidebar" }).click();
      await screen.getByRole("button", { name: "Toggle sidebar" }).click();

      await screen.getByRole("button", { name: "Back to chats" }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent(`chat:${local}:thread-1`);
    } finally {
      await cleanup();
    }
  });

  it("returns to Desk instead of an earlier settings page when Settings opened directly at index 0", async () => {
    const history = createMemoryHistory({ initialEntries: ["/settings/providers"] });
    const { screen, cleanup } = await mountRouterFixture(history);
    try {
      await screen.getByRole("button", { name: "Open Codex account" }).click();
      await expect.element(screen.getByTestId("provider-account")).toHaveTextContent("codex");

      await screen.getByRole("button", { name: "Back to chats" }).click();
      await expect.element(screen.getByTestId("route-view")).toHaveTextContent("desk");
    } finally {
      await cleanup();
    }
  });

  it("keeps single-step return after switching real Chat history Archive/Trash tabs without growing history depth", async () => {
    const history = createMemoryHistory({ initialEntries: [`/${local}/thread-1`] });
    const { screen, cleanup } = await mountRouterFixture(history);
    try {
      await screen.getByRole("button", { name: "Open settings" }).click();
      await screen.getByRole("button", { name: "Chat history" }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent("settings:/settings/archived:");

      await screen.getByRole("link", { name: "Trash", exact: true }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent("settings:/settings/recently-deleted:");

      await screen.getByRole("link", { name: "Archive", exact: true }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent("settings:/settings/archived:");

      await vi.waitFor(() => {
        expect(history.length).toBe(2);
      });

      await screen.getByRole("button", { name: "Back to chats" }).click();
      await expect
        .element(screen.getByTestId("route-view"))
        .toHaveTextContent(`chat:${local}:thread-1`);
    } finally {
      await cleanup();
    }
  });
});
