import "../../index.css";

import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
} from "@cafecode/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { deskStorageKey, useDeskStore } from "../../deskStore";
import { writePrimaryEnvironmentDescriptor } from "../../environments/primary";
import { useSavedEnvironmentRegistryStore } from "../../environments/runtime/catalog";
import {
  resetWorkspaceEnvironmentForTests,
  WorkspaceEnvironmentProvider,
} from "../../environments/workspace";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { selectEnvironmentState, useStore } from "../../store";
import type { ThreadShell } from "../../types";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import { SidebarProvider } from "../ui/sidebar";
import { WorkspaceEnvironmentSelector } from "../WorkspaceEnvironmentSelector";
import DeskWorkspace from "./DeskWorkspace";

// Exercise the real picker, router and Desk without mounting a provider or transcript.
vi.mock("../ChatView", () => ({
  default: ({ environmentId, threadId }: ScopedThreadRef) => (
    <div>
      {environmentId}/{threadId}
    </div>
  ),
}));
vi.mock("../NoActiveThreadState", () => ({ NoActiveThreadState: () => <div>No chat</div> }));
vi.mock("../../hooks/useThreadActions", () => ({ useThreadActions: () => ({}) }));
vi.mock("./useDeskOpenActions", () => ({ useDeskOpenActions: () => () => null }));

const local = EnvironmentId.make("switch-local");
const remote = EnvironmentId.make("switch-remote");

function catalog(environmentId: EnvironmentId, ids: string[]) {
  const threads = ids.map((id): ThreadShell => ({
    environmentId,
    id: ThreadId.make(id),
    title: id,
    projectId: null,
    codexThreadId: null,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fixture" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-12-01T00:00:00Z",
    archivedAt: null,
    error: null,
    branch: null,
    worktreePath: null,
  }));
  return {
    ...selectEnvironmentState(useStore.getState(), null),
    bootstrapComplete: true,
    threadIds: threads.map((thread) => thread.id),
    threadShellById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
  };
}

function Shell() {
  return (
    <AppAtomRegistryProvider>
      <WorkspaceEnvironmentProvider>
        <SidebarProvider>
          <WorkspaceEnvironmentSelector />
          <DeskWorkspace />
        </SidebarProvider>
      </WorkspaceEnvironmentProvider>
    </AppAtomRegistryProvider>
  );
}

let fixture: ReturnType<typeof createScopedBrowserRender>;

beforeEach((context) => {
  fixture = createScopedBrowserRender(context);
  writePrimaryEnvironmentDescriptor({
    environmentId: local,
    label: "Local fixture",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "fixture",
    capabilities: { repositoryIdentity: true, standaloneChats: true },
  });
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      [remote]: {
        environmentId: remote,
        label: "Remote fixture",
        httpBaseUrl: "https://fixture.invalid",
        wsBaseUrl: "wss://fixture.invalid",
        createdAt: "2026-12-01T00:00:00Z",
        lastConnectedAt: null,
      },
    },
  });
  useStore.setState({
    environmentStateById: {
      [local]: catalog(local, ["one", "two"]),
      [remote]: catalog(remote, ["one", "three"]),
    },
  });
});

afterEach(async () => {
  await fixture.cleanup();
  useDeskStore.getState().bindEnvironment(null);
  useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
  useStore.setState({ environmentStateById: {} });
  useSavedEnvironmentRegistryStore.setState({ byId: {} });
  writePrimaryEnvironmentDescriptor(null);
  resetWorkspaceEnvironmentForTests();
  for (const id of [local, remote]) localStorage.removeItem(deskStorageKey(id));
});

async function openDesk() {
  const root = createRootRoute({ component: Shell });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [`/${local}/two`] }),
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
      createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      createRoute({ getParentRoute: () => root, path: "/draft/$draftId" }),
    ]),
  });
  const screen = await fixture.render(<RouterProvider router={router} />);
  const expectChat = async (environmentId: EnvironmentId, id: string) => {
    const path = `${environmentId}/${id}`;
    await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
    await expect.poll(() => router.state.location.pathname).toBe(`/${path}`);
  };
  await expectChat(local, "two");
  const switchServer = (name: "Next server" | "Previous server") =>
    fixture.run(() => screen.getByRole("button", { name }).click());
  return { screen, router, expectChat, switchServer };
}

it("returns to the selected chat with the server arrows and picker, and honors a new deep link", async () => {
  const { screen, router, expectChat, switchServer } = await openDesk();
  await switchServer("Next server");
  await expect.element(screen.getByText("No chat")).toBeVisible();
  await fixture.run(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: remote, threadId: "three" },
    }),
  );
  await expectChat(remote, "three");
  await switchServer("Previous server");
  await expectChat(local, "two");
  await fixture.run(() => screen.getByRole("combobox", { name: "Workspace server" }).click());
  await fixture.run(() => page.getByRole("option", { name: /Remote fixture/ }).click());
  await expectChat(remote, "three");
  await fixture.run(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: local, threadId: "one" },
    }),
  );
  await expectChat(local, "one");
});

it("returns to the chat that was in Focus with Focus turned off", async () => {
  const { screen, expectChat, switchServer } = await openDesk();
  const { dispatch, focusThread } = useDeskStore.getState();
  const first = { environmentId: local, threadId: ThreadId.make("one") };
  const second = { environmentId: local, threadId: ThreadId.make("two") };
  dispatch({ type: "sidebarMode", mode: "desk" });
  dispatch({ type: "open", target: { kind: "server", threadRef: second } });
  dispatch({ type: "open", target: { kind: "server", threadRef: first }, activate: false });
  focusThread(first);
  await expectChat(local, "one");
  await switchServer("Next server");
  await expect.element(screen.getByText("No chat")).toBeVisible();
  await switchServer("Previous server");
  await expectChat(local, "one");
  expect(useDeskStore.getState().focusedThread).toBeNull();
});

it("drops a removed chat on return and restores the other server's unsent editor", async () => {
  const { screen, router, switchServer } = await openDesk();
  await switchServer("Next server");
  await expect.element(screen.getByText("No chat")).toBeVisible();
  const draftId = DraftId.make("switch-draft");
  useComposerDraftStore
    .getState()
    .createStandaloneDraftSession(draftId, remote, ThreadId.make("unsent"));
  await fixture.run(() => router.navigate({ to: "/draft/$draftId", params: { draftId } }));
  const editor = screen.getByText(`${remote}/unsent`, { exact: true });
  await expect.element(editor).toBeVisible();
  useStore.setState((state) => ({
    environmentStateById: { ...state.environmentStateById, [local]: catalog(local, ["one"]) },
  }));

  await switchServer("Previous server");
  await expect.element(screen.getByText("No chat")).toBeVisible();
  await expect.poll(() => router.state.location.pathname).toBe("/");
  expect(useDeskStore.getState().desk.targets).toEqual({});
  await switchServer("Next server");
  await expect.element(editor).toBeVisible();
  await expect.poll(() => router.state.location.pathname).toBe(`/draft/${draftId}`);
  expect(useDeskStore.getState().desk.targets).toEqual({});
});
