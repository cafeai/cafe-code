import "../index.css";

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type OrchestrationShellSnapshot,
} from "@cafecode/contracts";
import { scopeProjectRef } from "@cafecode/client-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import {
  DraftId,
  useComposerDraftStore,
  type ComposerImageAttachment,
} from "../composerDraftStore";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "../environments/workspace";
import { writePrimaryEnvironmentDescriptor } from "../environments/primary";
import { useStore } from "../store";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import { CommandDialog } from "./ui/command";
import { Sidebar as UiSidebar, SidebarProvider } from "./ui/sidebar";

const mocks = vi.hoisted(() => ({
  showMenu: vi.fn(),
  confirm: vi.fn(),
  dispatchCommand: vi.fn(),
  environmentApiAvailable: true,
  navigate: vi.fn(),
  toastAdd: vi.fn(),
  toastClose: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({ children, ...props }: Record<string, unknown>) => (
      <a {...(props as Record<string, never>)}>{children as React.ReactNode}</a>
    ),
    useLocation: (opts?: { select?: (loc: { pathname: string }) => unknown }) =>
      opts?.select ? opts.select({ pathname: "/" }) : { pathname: "/" },
    useNavigate: () => mocks.navigate,
    useParams: (opts?: { select?: (params: Record<string, string>) => unknown }) =>
      opts?.select ? opts.select({}) : {},
    useRouter: () => ({
      navigate: mocks.navigate,
      state: { location: { pathname: "/" } },
    }),
  };
});

vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
    projects: { readFile: vi.fn() },
  }),
  ensureLocalApi: () => ({
    contextMenu: { show: mocks.showMenu },
    dialogs: { confirm: mocks.confirm },
    projects: { readFile: vi.fn() },
  }),
}));

vi.mock("../environmentApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../environmentApi")>()),
  readEnvironmentApi: (environmentId: EnvironmentId) =>
    mocks.environmentApiAvailable && environmentId === ENV_ID
      ? {
          orchestration: {
            dispatchCommand: mocks.dispatchCommand,
          },
          server: {
            getConfig: vi.fn(),
          },
        }
      : undefined,
}));

vi.mock("../hooks/useSettings", async () => {
  const { DEFAULT_UNIFIED_SETTINGS } = await import("@cafecode/contracts/settings");
  const settings = { ...DEFAULT_UNIFIED_SETTINGS, onboardingCompleted: true };
  return {
    getClientSettings: () => settings,
    useClientSettingsHydrated: () => true,
    __resetClientSettingsPersistenceForTests: vi.fn(),
    useSettings: (selector?: (s: typeof settings) => unknown) =>
      selector ? selector(settings) : settings,
    useUpdateSettings: () => ({ updateSettings: vi.fn(), resetSettings: vi.fn() }),
  };
});

vi.mock("../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    archiveThreadWithUndo: vi.fn(),
    moveThreadsToTrash: vi.fn(),
    moveThreadToTrash: vi.fn(),
    duplicateThread: vi.fn(),
    deleteThreadGroup: vi.fn(),
  }),
}));

vi.mock("../hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => ({
    handleNewThread: vi.fn(),
    handleNewStandaloneChat: vi.fn(),
  }),
}));

vi.mock("./chat/scheduledFollowupPresence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat/scheduledFollowupPresence")>()),
  readScheduledFollowUpAtFrom: () => null,
  readScheduledFollowUpAt: () => null,
  useScheduledFollowUpAt: () => null,
  useScheduledFollowupPresenceByEnvironment: () => ({}),
  useScheduledFollowupPresence: () => ({}),
}));

vi.mock("./ui/toast", async (importOriginal) => {
  const original = await importOriginal<typeof import("./ui/toast")>();
  return {
    ...original,
    toastManager: {
      add: mocks.toastAdd,
      close: mocks.toastClose,
    },
  };
});

import Sidebar from "./Sidebar";

const ENV_ID = EnvironmentId.make("sidebar-projects-fixture-env");
const OTHER_ENV_ID = EnvironmentId.make("sidebar-projects-other-env");
const PROJECT_A_ID = ProjectId.make("project-a");
const PROJECT_B_ID = ProjectId.make("project-b");
const NOW_ISO = "2026-10-01T12:00:00.000Z";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAttachment(id: string): ComposerImageAttachment {
  return {
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 128,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["x"], `${id}.png`, { type: "image/png" }),
  };
}

function seedShellSnapshot(extraThreads: OrchestrationShellSnapshot["threads"] = []): void {
  const snapshot: OrchestrationShellSnapshot = {
    snapshotSequence: 1,
    projects: [
      {
        id: PROJECT_A_ID,
        title: "Alpha Project",
        workspaceRoot: "/tmp/alpha",
        repositoryIdentity: null,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
        },
        scripts: [],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
      {
        id: PROJECT_B_ID,
        title: "Beta Project",
        workspaceRoot: "/tmp/beta",
        repositoryIdentity: null,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
        },
        scripts: [],
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ],
    threads: extraThreads,
    updatedAt: NOW_ISO,
  };
  useStore.getState().syncServerShellSnapshot(snapshot, ENV_ID);
}

let activeCleanup: (() => Promise<void>) | null = null;

function createSidebarFixture(context: TestContext) {
  let retired = false;
  let rendering:
    | Promise<{
        screen: Awaited<ReturnType<typeof render>>;
        host: HTMLDivElement;
        queryClient: QueryClient;
      }>
    | undefined;
  let completion: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();

  const cleanup = () => {
    retired = true;
    return (completion ??= Promise.resolve().then(async () => {
      await Promise.allSettled(pending);
      const mounted = await rendering?.catch(() => null);
      await mounted?.screen.unmount();
      mounted?.queryClient.clear();
      mounted?.host.remove();
      context.signal.removeEventListener("abort", retire);
    }));
  };
  const retire = () => {
    void cleanup();
  };
  context.signal.addEventListener("abort", retire, { once: true });
  context.onTestFinished(cleanup);
  activeCleanup = cleanup;
  if (context.signal.aborted) retire();

  return {
    async mount() {
      if (retired) throw new Error("Sidebar fixture retired");
      const host = document.createElement("div");
      document.body.append(host);
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      rendering = render(
        <QueryClientProvider client={queryClient}>
          <CommandDialog open={false}>
            <SidebarProvider defaultOpen>
              <UiSidebar collapsible="none">
                <Sidebar />
              </UiSidebar>
            </SidebarProvider>
          </CommandDialog>
        </QueryClientProvider>,
        { container: host },
      ).then((screen) => ({ screen, host, queryClient }));
      const mounted = await rendering;
      if (retired) {
        await cleanup();
        throw new Error("Sidebar fixture retired");
      }
      return mounted;
    },
    async input<T>(operation: () => Promise<T>): Promise<T> {
      if (retired) throw new Error("Sidebar fixture retired");
      const promise = operation();
      pending.add(promise);
      try {
        return await promise;
      } finally {
        pending.delete(promise);
      }
    },
  };
}

beforeEach(async () => {
  await page.viewport(1280, 900);
  mocks.showMenu.mockReset();
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.dispatchCommand.mockReset().mockResolvedValue({ sequence: 2 });
  mocks.environmentApiAvailable = true;
  mocks.navigate.mockReset();
  mocks.toastAdd.mockReset().mockReturnValue("toast-1");
  mocks.toastClose.mockReset();

  resetWorkspaceEnvironmentForTests();
  writePrimaryEnvironmentDescriptor({
    environmentId: ENV_ID,
    label: "Local",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true },
  });
  selectWorkspaceEnvironment(ENV_ID);
  useStore.setState({ environmentStateById: {} });
  useThreadSelectionStore.getState().clearSelection();
  useUiStateStore.setState({
    projectExpandedById: {},
    standaloneChatsExpanded: true,
    projectsSectionExpanded: true,
    expandedThreadGroupKeys: [],
    threadLastVisitedAtById: {},
  });
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

afterEach(async () => {
  await activeCleanup?.();
  activeCleanup = null;
  useThreadSelectionStore.getState().clearSelection();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useStore.setState({ environmentStateById: {} });
  resetWorkspaceEnvironmentForTests();
});

async function triggerRemoveAlphaProject(
  fixture: ReturnType<typeof createSidebarFixture>,
  screen: Awaited<ReturnType<typeof render>>,
): Promise<void> {
  mocks.showMenu.mockImplementationOnce(
    async (items: ReadonlyArray<{ readonly id: string; readonly label: string }>) => {
      const deleteItem = items.find((item) => item.label === "Remove project");
      if (!deleteItem) throw new Error("Remove project menu item not found");
      return deleteItem.id;
    },
  );
  const projectButton = screen.getByRole("button", { name: "Alpha Project", exact: true });
  await fixture.input(() => projectButton.click({ button: "right" }));
}

describe("Sidebar removeProject draft preservation (U086-02)", () => {
  it("preserves project draft, attachments, and model selection when environment API is unavailable", async (context) => {
    const fixture = createSidebarFixture(context);
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const draftId = DraftId.make("draft-alpha-offline");
    const attachment = makeAttachment("att-offline");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    };
    const draftStore = useComposerDraftStore.getState();
    draftStore.setProjectDraftThreadId(projectARef, draftId);
    draftStore.setPrompt(draftId, "Unsent prompt while offline");
    draftStore.addImages(draftId, [attachment]);
    draftStore.setModelSelection(draftId, modelSelection);

    mocks.environmentApiAvailable = false;
    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);

    await fixture.input(() =>
      expect.poll(() => mocks.toastAdd.mock.calls.length).toBeGreaterThanOrEqual(1),
    );
    expect(mocks.dispatchCommand).not.toHaveBeenCalled();

    const after = useComposerDraftStore.getState();
    expect(after.getDraftThreadByProjectRef(projectARef)?.draftId).toBe(draftId);
    expect(after.draftsByThreadKey[draftId]?.prompt).toBe("Unsent prompt while offline");
    expect(after.draftsByThreadKey[draftId]?.images).toHaveLength(1);
    expect(after.draftsByThreadKey[draftId]?.activeProvider).toBe(modelSelection.instanceId);
    expect(
      after.draftsByThreadKey[draftId]?.modelSelectionByProvider[modelSelection.instanceId],
    ).toMatchObject(modelSelection);
  });

  it("preserves project draft and attachments while project.delete is pending and after rejection", async (context) => {
    const fixture = createSidebarFixture(context);
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const draftId = DraftId.make("draft-alpha-rejected");
    const attachment = makeAttachment("att-rejected");
    const draftStore = useComposerDraftStore.getState();
    draftStore.setProjectDraftThreadId(projectARef, draftId);
    draftStore.setPrompt(draftId, "Important unsent prompt");
    draftStore.addImages(draftId, [attachment]);

    const deleteDeferred = createDeferred<{ sequence: number }>();
    mocks.dispatchCommand.mockImplementationOnce(() => deleteDeferred.promise);

    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);

    await fixture.input(() => expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(1));

    // Still intact while project.delete is awaiting server response.
    const during = useComposerDraftStore.getState();
    expect(during.getDraftThreadByProjectRef(projectARef)?.draftId).toBe(draftId);
    expect(during.draftsByThreadKey[draftId]?.prompt).toBe("Important unsent prompt");
    expect(during.draftsByThreadKey[draftId]?.images).toHaveLength(1);

    // Reject with requires-force invariant error.
    deleteDeferred.reject(
      new Error(
        `Orchestration command invariant failed (project.delete): Project '${PROJECT_A_ID}' is not empty and cannot be deleted without force=true.`,
      ),
    );

    await fixture.input(() =>
      expect.poll(() => mocks.toastAdd.mock.calls.length).toBeGreaterThanOrEqual(1),
    );

    const after = useComposerDraftStore.getState();
    expect(after.getDraftThreadByProjectRef(projectARef)?.draftId).toBe(draftId);
    expect(after.draftsByThreadKey[draftId]?.prompt).toBe("Important unsent prompt");
    expect(after.draftsByThreadKey[draftId]?.images).toHaveLength(1);
  });

  it("preserves a draft retargeted to another project while project.delete is in flight", async (context) => {
    const fixture = createSidebarFixture(context);
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const projectBRef = scopeProjectRef(ENV_ID, PROJECT_B_ID);
    const draftId = DraftId.make("draft-moved-mid-delete");
    const attachment = makeAttachment("att-moved");
    const draftStore = useComposerDraftStore.getState();
    draftStore.setProjectDraftThreadId(projectARef, draftId);
    draftStore.setPrompt(draftId, "Moved to Beta before delete settled");
    draftStore.addImages(draftId, [attachment]);

    const deleteDeferred = createDeferred<{ sequence: number }>();
    mocks.dispatchCommand.mockImplementationOnce(() => deleteDeferred.promise);

    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);
    await fixture.input(() => expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(1));

    // Retarget the original draft to Beta while Alpha's delete is still in flight.
    useComposerDraftStore.getState().setDraftThreadContext(draftId, { projectRef: projectBRef });

    const clearProjectDraftSpy = vi.spyOn(
      useComposerDraftStore.getState(),
      "clearProjectDraftThreadId",
    );
    try {
      deleteDeferred.resolve({ sequence: 2 });

      await fixture.input(() =>
        expect.poll(() => clearProjectDraftSpy.mock.calls.length).toBeGreaterThanOrEqual(1),
      );
    } finally {
      clearProjectDraftSpy.mockRestore();
    }

    const after = useComposerDraftStore.getState();
    expect(after.getDraftThreadByProjectRef(projectBRef)?.draftId).toBe(draftId);
    expect(after.draftsByThreadKey[draftId]?.prompt).toBe("Moved to Beta before delete settled");
    expect(after.draftsByThreadKey[draftId]?.images).toHaveLength(1);
  });

  it("clears the deleted project's draft and attachments only after project.delete succeeds while keeping other projects' drafts", async (context) => {
    const fixture = createSidebarFixture(context);
    const projectARef = scopeProjectRef(ENV_ID, PROJECT_A_ID);
    const projectBRef = scopeProjectRef(ENV_ID, PROJECT_B_ID);
    const otherEnvProjectARef = scopeProjectRef(OTHER_ENV_ID, PROJECT_A_ID);
    const draftA = DraftId.make("draft-alpha-delete-ok");
    const draftB = DraftId.make("draft-beta-keep");
    const draftOtherEnv = DraftId.make("draft-other-env-keep");
    const draftStore = useComposerDraftStore.getState();

    draftStore.setProjectDraftThreadId(projectARef, draftA);
    draftStore.setPrompt(draftA, "Alpha draft to clear");
    draftStore.addImages(draftA, [makeAttachment("att-alpha")]);

    draftStore.setProjectDraftThreadId(projectBRef, draftB);
    draftStore.setPrompt(draftB, "Beta draft must remain");

    draftStore.setProjectDraftThreadId(otherEnvProjectARef, draftOtherEnv);
    draftStore.setPrompt(draftOtherEnv, "Other env draft must remain");

    const deleteDeferred = createDeferred<{ sequence: number }>();
    mocks.dispatchCommand.mockImplementationOnce(() => deleteDeferred.promise);

    seedShellSnapshot();
    const { screen } = await fixture.mount();

    await triggerRemoveAlphaProject(fixture, screen);
    await fixture.input(() => expect.poll(() => mocks.dispatchCommand.mock.calls.length).toBe(1));

    // Before server ACK, Alpha's draft is still preserved.
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectARef)?.draftId).toBe(
      draftA,
    );

    deleteDeferred.resolve({ sequence: 2 });

    await fixture.input(() =>
      expect
        .poll(() => useComposerDraftStore.getState().getDraftThreadByProjectRef(projectARef))
        .toBeNull(),
    );

    const after = useComposerDraftStore.getState();
    expect(after.draftsByThreadKey[draftA]).toBeUndefined();
    expect(after.getDraftThreadByProjectRef(projectBRef)?.draftId).toBe(draftB);
    expect(after.draftsByThreadKey[draftB]?.prompt).toBe("Beta draft must remain");
    expect(after.getDraftThreadByProjectRef(otherEnvProjectARef)?.draftId).toBe(draftOtherEnv);
    expect(after.draftsByThreadKey[draftOtherEnv]?.prompt).toBe("Other env draft must remain");
  });
});
