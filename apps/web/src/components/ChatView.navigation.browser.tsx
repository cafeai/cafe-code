// This file owns only its feature journeys; the shared module owns fixture lifecycle.
import {
  registerChatViewBrowserHooks,
  rpcHarness,
  chatViewFixture,
  THREAD_ID,
  LOCAL_ENVIRONMENT_ID,
  wsRequests,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  COMPACT_FOOTER_VIEWPORT,
  UUID_ROUTE_RE,
  ADD_PROJECT_SUBMENU_PLACEHOLDER,
  createSnapshotForTargetUser,
  threadRefFor,
  composerDraftFor,
  draftIdFromPath,
  draftThreadIdFor,
  serverThreadPath,
  materializePromotedDraftThreadViaDomainEvent,
  startPromotedServerThreadViaDomainEvent,
  promoteDraftThreadViaDomainEvent,
  waitForLayout,
  waitForElement,
  waitForURL,
  waitForComposerEditor,
  waitForComposerMenuItem,
  findComposerProviderModelPicker,
  waitForButtonByText,
  waitForButtonContainingText,
  expectComposerActionsContained,
  waitForSendButton,
  waitForServerConfigToApply,
  triggerChatNewShortcutUntilPath,
  openCommandPaletteFromTrigger,
  waitForNewThreadShortcutLabel,
  revealProjectThreadAction,
  waitForCommandPaletteShortcutLabel,
  waitForCommandPaletteInput,
  getCommandPaletteLegendEntries,
  dispatchInputKey,
  NOW_ISO,
  mountChatView,
  createSnapshotWithActiveSubagent,
  createSnapshotWithSecondaryProject,
  createSnapshotWithPendingUserInput,
} from "./ChatViewBrowser.shared";
import {
  MessageId,
  BehaviorManifest,
  BehaviorPlugin,
  BehaviorCollection,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SourceControlRepositoryError,
  ThreadId,
  WS_METHODS,
} from "@cafecode/contracts";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { failBrowserWsRpc } from "../../test/wsRpcHarness";
import { useComposerDraftStore } from "../composerDraftStore";
import { APP_VERSION } from "../branding";
import * as Schema from "effect/Schema";
import compassManifest from "../../../../docs/examples/compass/manifest.json?raw";
import compassCommands from "../../../../docs/examples/compass/commands.json?raw";
import compassPanels from "../../../../docs/examples/compass/panels.json?raw";
import inboxManifest from "../../../../docs/examples/review-inbox/manifest.json?raw";
import inboxCommands from "../../../../docs/examples/review-inbox/commands.json?raw";
import inboxPanels from "../../../../docs/examples/review-inbox/panels.json?raw";
import inboxCollections from "../../../../docs/examples/review-inbox/collections.json?raw";
import { isMacPlatform } from "../lib/utils";
import { derivePhysicalProjectKeyFromPath } from "../logicalProject";
import { useTaskAtriumStore } from "./atrium/taskAtriumStore";
import { createChatViewCallerOwner } from "./chatViewCallerOwner.test.fixture";
import { toastManager } from "./ui/toast";

// Keep the authoring example usable through the real palette and chat host.
const manifest = Schema.decodeSync(Schema.fromJsonString(BehaviorManifest))(compassManifest);
const reviewInbox = {
  digest: "b".repeat(64),
  activationId: "00000000-1234-4000-8000-000000000001",
  enabled: true,
  plugin: Schema.decodeSync(BehaviorPlugin)({
    ...Schema.decodeSync(Schema.fromJsonString(BehaviorManifest))(inboxManifest),
    commands: Schema.decodeSync(Schema.fromJsonString(BehaviorPlugin.fields.commands))(
      inboxCommands,
    ),
    panels: Schema.decodeSync(Schema.fromJsonString(BehaviorPlugin.fields.panels))(inboxPanels),
    collections: Schema.decodeSync(Schema.fromJsonString(Schema.Array(BehaviorCollection)))(
      inboxCollections,
    ),
    policies: [],
  }),
};
const panelPlugin = {
  digest: "a".repeat(64),
  enabled: true,
  plugin: Schema.decodeSync(BehaviorPlugin)({
    ...manifest,
    commands: Schema.decodeSync(Schema.fromJsonString(BehaviorPlugin.fields.commands))(
      compassCommands,
    ),
    panels: Schema.decodeSync(Schema.fromJsonString(BehaviorPlugin.fields.panels))(compassPanels),
    policies: [],
  }),
};

describe("ChatView full app (navigation)", () => {
  registerChatViewBrowserHooks();

  it("opens the example review inbox and keeps one workspace subscription across chat navigation", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "navigation-plugin-panel",
    });
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("inbox"),
      targetText: "Which changes are ready for review?",
      history: "essential",
    });
    const thread = snapshot.threads[0]!;
    const [question, answer] = thread.messages;
    const fixes = ThreadId.make("review-fixes");
    const retry = ThreadId.make("review-retry");
    await owner.run(async () => {
      const mounted = await owner.mount({
        viewport: { ...WIDE_FOOTER_VIEWPORT, width: 1320, height: 760 },
        snapshot: {
          ...snapshot,
          projects: [{ ...snapshot.projects[0]!, title: "Atlas" }],
          threads: [
            {
              ...thread,
              title: "Review the release",
              messages: [
                question!,
                {
                  ...answer!,
                  text: "The **keyboard shortcuts** and **release notes** are ready for review. The Linux build failed during packaging. Open its chat to inspect the error.",
                },
              ],
            },
            {
              ...thread,
              id: fixes,
              title: "Update keyboard shortcuts",
              messages: [],
              session: null,
            },
            { ...thread, id: retry, title: "Package the Linux build", messages: [], session: null },
          ],
        },
        configureFixture: (fixture) => {
          fixture.serverConfig = {
            ...fixture.serverConfig,
            behaviorPlugins: 1,
            behaviorRuntime: 1,
            environment: { ...fixture.serverConfig.environment, serverVersion: APP_VERSION },
          };
        },
      });
      const catalog = WS_METHODS.serverSubscribeBehaviorPlugins;
      const stream = WS_METHODS.serverSubscribeBehaviorView;
      await owner.own("editor", waitForComposerEditor);
      await owner.own("config", () =>
        vi.waitFor(() => expect(rpcHarness.activeStreamRequests(catalog)).toHaveLength(1)),
      );
      rpcHarness.emitStreamValue(catalog, {
        runtime: 1,
        canManage: true,
        catalog: { generation: 1, entries: [reviewInbox] },
      });
      await owner.own("controls", openCommandPaletteFromTrigger);
      const palette = page.getByTestId("command-palette");
      await owner.own("input", () => palette.getByRole("combobox").fill(">open review inbox"));
      await owner.own("first-row", () =>
        palette.getByText("Open review inbox", { exact: true }).click(),
      );
      const drawer = page.getByRole("complementary", { name: "Review inbox" });
      await owner.own("preview", () => expect.element(drawer).toBeVisible());
      await owner.own("request", () =>
        vi.waitFor(() => expect(rpcHarness.activeStreamRequests(stream)).toHaveLength(1)),
      );
      const subscription = rpcHarness.activeStreamRequests(stream)[0]!;
      rpcHarness.emitStreamValue(stream, {
        id: reviewInbox.plugin.id,
        digest: reviewInbox.digest,
        activationId: reviewInbox.activationId,
        version: 4,
        gaps: 0,
        halted: false,
        blocks: [],
        collections: [
          {
            id: "results",
            evictions: 0,
            rows: [
              { threadId: fixes, sequence: 3, outcome: "completed" },
              { threadId: retry, sequence: 2, outcome: "error" },
              { threadId: thread.id, sequence: 1, outcome: "completed" },
            ],
          },
        ],
      });
      const row = drawer.getByRole("button", { name: /^Package the Linux build/ });
      await owner.own("value", () => expect.element(row).toBeVisible());
      await owner.own("value", () =>
        expect.element(drawer.getByText("Package the Linux build", { exact: true })).toBeVisible(),
      );
      const screenshotDirectory = import.meta.env.VITE_PLUGIN_SCREENSHOT_DIR;
      if (screenshotDirectory) {
        await owner.own("layout", waitForLayout);
        await owner.own("preview", () =>
          page.screenshot({ path: screenshotDirectory + "/review-inbox.png" }),
        );
      }
      await owner.own("route", () => row.click());
      await owner.own("route", () =>
        waitForURL(
          mounted.router,
          (path) => path === serverThreadPath(retry),
          "The selected inbox result should open in this environment.",
        ),
      );
      await owner.own("value", () => expect.element(drawer).toBeVisible());
      expect(rpcHarness.activeStreamRequests(stream)[0]).toBe(subscription);
      rpcHarness.emitStreamValue(catalog, {
        runtime: 1,
        canManage: true,
        catalog: { generation: 2, entries: [] },
      });
      await owner.own("closed", () =>
        vi.waitFor(() => {
          expect(drawer.query()).toBeNull();
          expect(rpcHarness.activeStreamRequests(stream)).toHaveLength(0);
        }),
      );
    });
  });

  it("routes streamed plugin commands to the active chat and retires an open panel on disable", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "navigation-plugin-panel",
    });
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("plugin-palette"),
      targetText: "Where can I check which model a chat is using?",
      history: "essential",
    });
    const thread = snapshot.threads[0]!;
    const [question, answer] = thread.messages;
    await owner.run(async () => {
      await owner.mount({
        viewport: { ...WIDE_FOOTER_VIEWPORT, width: 1320, height: 760 },
        snapshot: {
          ...snapshot,
          threads: [
            {
              ...thread,
              title: "Inspecting a chat",
              messages: [
                question!,
                {
                  ...answer!,
                  text: "Open the command palette and run **Inspect this chat**. Compass shows the provider, model and activity in a panel beside the conversation.",
                },
              ],
            },
          ],
        },
        configureFixture: (fixture) => {
          fixture.serverConfig = {
            ...fixture.serverConfig,
            behaviorPlugins: 1,
            environment: { ...fixture.serverConfig.environment, serverVersion: APP_VERSION },
          };
        },
      });
      const method = WS_METHODS.serverSubscribeBehaviorPlugins;
      const editor = await owner.own("editor", waitForComposerEditor);
      await owner.own("config", () =>
        vi.waitFor(() => expect(rpcHarness.activeStreamRequests(method)).toHaveLength(1)),
      );
      rpcHarness.emitStreamValue(method, {
        canManage: false,
        catalog: { generation: 1, entries: [panelPlugin] },
      });
      await owner.own("controls", openCommandPaletteFromTrigger);
      const palette = page.getByTestId("command-palette");
      await owner.own("input", () => palette.getByRole("combobox").fill(">inspect this chat"));
      await owner.own("first-row", () =>
        palette.getByText("Inspect this chat", { exact: true }).click(),
      );
      const drawer = page.getByRole("complementary", { name: "Chat inspector" });
      await owner.own("preview", () => expect.element(drawer).toBeVisible());
      await owner.own("value", () =>
        vi.waitFor(() => {
          expect(document.activeElement).toBe(drawer.element());
          expect(drawer.element().textContent).toContain("Current chat");
          expect(drawer.element().textContent).toContain("codex");
          expect(drawer.element().textContent).toContain("Idle");
        }),
      );
      const screenshotDirectory = import.meta.env.VITE_PLUGIN_SCREENSHOT_DIR;
      if (screenshotDirectory) {
        await owner.own("preview", () =>
          page.screenshot({ path: screenshotDirectory + "/compass.png" }),
        );
      }
      rpcHarness.emitStreamValue(method, {
        canManage: false,
        catalog: { generation: 2, entries: [{ ...panelPlugin, enabled: false }] },
      });
      await owner.own("closed", () =>
        vi.waitFor(() => {
          expect(drawer.query()).toBeNull();
          expect(document.activeElement).toBe(editor);
        }),
      );
      await owner.own("reopen", openCommandPaletteFromTrigger);
      expect(palette.getByText("Inspect this chat", { exact: true }).query()).toBeNull();
      expect(rpcHarness.activeStreamRequests(method)).toHaveLength(1);
    });
  });

  it("replaces an open subagent detail with Atrium and does not restore it on close", async (context) => {
    // Register this exact caller before mounting. A failed assertion or outer
    // cancellation must join its native actions before shared fixture reset;
    // closing the global store from an abandoned finally can affect a later case.
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "navigation-atrium",
      afterUnmount: () => useTaskAtriumStore.getState().setOpen(false),
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithActiveSubagent(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              ambianceAtriumEnabled: true,
            },
          };
        },
      });
      await owner.own("controls", () =>
        page.getByRole("button", { name: /^1 active subagent\. Show task list$/i }).click(),
      );
      const subagentRow = page
        .getByRole("region", { name: "Active subagents" })
        .getByRole("button", {
          name: /Browser lifecycle audit, Working\. Verify Atrium navigation\. Open details/i,
        });
      await owner.own("first-row", () => expect.element(subagentRow).toBeInTheDocument());
      await owner.own("request", () => subagentRow.click());
      await owner.own("value", () =>
        vi.waitFor(() => {
          owner.assertActive();
          expect(document.querySelector('[data-subagent-detail-view="true"]')).not.toBeNull();
        }),
      );

      owner.assertActive();
      owner.mark("overlay");
      useTaskAtriumStore.getState().setOpen(true);
      const openedAtrium = await owner.own("overlay", () =>
        vi.waitFor(() => {
          owner.assertActive();
          const overlay = document.querySelector('[data-cafe-task-atrium-overlay="true"]');
          expect(overlay).not.toBeNull();
          expect(overlay).toHaveAttribute("data-open");
          expect(document.querySelector('[data-subagent-detail-view="true"]')).toBeNull();
          return overlay;
        }),
      );

      owner.assertActive();
      owner.mark("close");
      useTaskAtriumStore.getState().setOpen(false);
      await owner.own("closed", () =>
        vi.waitFor(() => {
          owner.assertActive();
          expect(useTaskAtriumStore.getState().open).toBe(false);
          const overlay = document.querySelector('[data-cafe-task-atrium-overlay="true"]');
          // This journey owns clearing the selected detail across controlled
          // close. Base UI may retain this exact closed popup during its exit;
          // TaskAtrium's native Escape/pointer cases separately own actual
          // portal retirement, so this is not a second animation-time gate.
          if (overlay !== null) {
            expect(overlay).toBe(openedAtrium);
            expect(overlay).toHaveAttribute("data-closed");
          }
          expect(document.querySelector('[data-subagent-detail-view="true"]')).toBeNull();
        }),
      );
    });
  });

  it("nests the active hidden project in the bottom dropdown with manual sorting", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "navigation-hidden-projects",
    });
    await owner.run(async () => {
      const snapshot = createSnapshotWithSecondaryProject();
      const extraHiddenProject = {
        ...snapshot.projects[0]!,
        id: ProjectId.make("hidden-tools"),
        title: "Hidden tools",
        workspaceRoot: "/repo/hidden-tools",
      };
      const mounted = await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: { ...snapshot, projects: [...snapshot.projects, extraHiddenProject] },
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              sidebarProjectSortOrder: "manual",
              hiddenSidebarProjectKeys: [
                derivePhysicalProjectKeyFromPath(
                  LOCAL_ENVIRONMENT_ID,
                  snapshot.projects[0]!.workspaceRoot,
                ),
                derivePhysicalProjectKeyFromPath(
                  LOCAL_ENVIRONMENT_ID,
                  extraHiddenProject.workspaceRoot,
                ),
              ],
            },
          };
        },
      });
      const toggle = page.getByTestId("sidebar-hidden-projects-toggle");
      const hiddenList = page.getByTestId("sidebar-hidden-projects-list");
      const activeRow = page.getByTestId(`thread-row-${THREAD_ID}`);
      const visibleRow = page.getByTestId("thread-row-thread-secondary-project");
      const expectNestedProjects = async () => {
        await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
        await expect.element(hiddenList.getByTestId(`thread-row-${THREAD_ID}`)).toBeVisible();
        await expect.element(hiddenList.getByText("Hidden tools", { exact: true })).toBeVisible();
        owner.assertActive();
        expect(toggle.element().getAttribute("aria-controls")).toBe(hiddenList.element().id);
        expect(toggle.element().closest("li")?.contains(hiddenList.element())).toBe(true);
        expect(
          visibleRow.element().compareDocumentPosition(toggle.element()) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(document.querySelectorAll(`[data-testid="thread-row-${THREAD_ID}"]`)).toHaveLength(
          1,
        );
      };

      await owner.own("first-row", expectNestedProjects);
      await owner.own("controls", () => toggle.click());
      await owner.own("value", async () => {
        await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
        await expect.element(hiddenList).not.toBeInTheDocument();
        await expect.element(activeRow).not.toBeInTheDocument();
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID));
      });

      // Ordinary navigation outside Hidden preserves the explicit collapse.
      await owner.own("route", () => visibleRow.click());
      await owner.own("route", () =>
        waitForURL(
          mounted.router,
          (path) => path === serverThreadPath(ThreadId.make("thread-secondary-project")),
          "The visible project's chat should open before returning to Hidden.",
        ),
      );
      await owner.own("value", () =>
        expect.element(toggle).toHaveAttribute("aria-expanded", "false"),
      );
      // Opening a hidden chat through another navigation surface reopens it.
      await owner.own("route", () =>
        mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: THREAD_ID },
        }),
      );
      await owner.own("reopen", expectNestedProjects);
    });
  });

  it("archives immediately despite the legacy confirmation preference and offers Undo", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "navigation-archive-undo",
    });
    await owner.run(async () => {
      let sequence = 1;
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-archive-undo-test" as MessageId,
          targetText: "archive target",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            clientSettings: {
              ...nextFixture.serverConfig.clientSettings,
              confirmThreadArchive: true,
            },
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: ++sequence }
            : undefined,
      });

      await owner.own("request", async () => {
        await page.getByTestId(`thread-row-${THREAD_ID}`).hover();
        await page.getByTestId(`thread-archive-${THREAD_ID}`).click();
      });
      await owner.own("controls", () =>
        page.getByRole("button", { name: "Undo", exact: true }).click(),
      );
      await owner.own("receipt", () =>
        vi.waitFor(() => {
          const commands = wsRequests.filter(
            (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
          );
          expect(commands).toEqual([
            expect.objectContaining({ type: "thread.archive", threadId: THREAD_ID }),
            expect.objectContaining({ type: "thread.unarchive", threadId: THREAD_ID }),
          ]);
        }),
      );
    });
  });

  it("canonicalizes promoted draft threads to the server thread route", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-thread-test" as MessageId,
        targetText: "new thread selection test",
      }),
    });

    try {
      // Wait for the sidebar to render with the project.
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await revealProjectThreadAction();
      await newThreadButton.click();

      // The route should change to a new draft thread ID.
      const newThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID.",
      );
      const newDraftId = draftIdFromPath(newThreadPath);
      const newThreadId = draftThreadIdFor(newDraftId);

      // The composer editor should be present for the new draft thread.
      await waitForComposerEditor();

      // `thread.created` should only mark the draft as promoting; it should
      // not navigate away until the server thread has actual runtime state.
      await materializePromotedDraftThreadViaDomainEvent(newThreadId);
      expect(mounted.router.state.location.pathname).toBe(newThreadPath);
      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();

      // Once the server thread starts, the route should canonicalize.
      await startPromotedServerThreadViaDomainEvent(newThreadId);
      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().draftThreadsByThreadKey[newDraftId]).toBe(
            undefined,
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      // The route should switch to the canonical server thread path.
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(newThreadId),
        "Promoted drafts should canonicalize to the server thread route.",
      );

      // The composer should remain usable after canonicalization, regardless of
      // whether the promoted thread is still visibly empty or has already
      // entered the running state.
      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("canonicalizes stale promoted draft routes to the server thread route", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-draft-hydration-race-test" as MessageId,
        targetText: "draft hydration race test",
      }),
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await revealProjectThreadAction();
      await newThreadButton.click();

      const newThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID.",
      );
      const newDraftId = draftIdFromPath(newThreadPath);
      const newThreadId = draftThreadIdFor(newDraftId);

      await promoteDraftThreadViaDomainEvent(newThreadId);

      await mounted.router.navigate({
        to: "/draft/$draftId",
        params: { draftId: newDraftId },
      });

      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(newThreadId),
        "Stale promoted draft routes should canonicalize to the server thread path.",
      );

      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("creates a new draft instead of reusing a promoting draft thread", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-promoting-draft-new-thread-test" as MessageId,
        targetText: "promoting draft new thread test",
      }),
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await revealProjectThreadAction();
      await newThreadButton.click();

      const firstDraftPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should change to the first draft thread.",
      );
      const firstDraftId = draftIdFromPath(firstDraftPath);
      const firstThreadId = draftThreadIdFor(firstDraftId);

      await materializePromotedDraftThreadViaDomainEvent(firstThreadId);
      expect(mounted.router.state.location.pathname).toBe(firstDraftPath);

      await revealProjectThreadAction();
      await newThreadButton.click();

      const secondDraftPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path) && path !== firstDraftPath,
        "Route should change to a second draft thread instead of reusing the promoting draft.",
      );
      expect(draftIdFromPath(secondDraftPath)).not.toBe(firstDraftId);
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses Full access for existing and new Gemini chats", async (context) => {
    const geminiInstanceId = ProviderInstanceId.make("gemini");
    const geminiDriver = ProviderDriverKind.make("gemini");
    const geminiModel = createModelSelection(geminiInstanceId, "gemini-4-neon", [
      { id: "reasoningEffort", value: "high" },
    ]);
    useComposerDraftStore.setState({
      stickyModelSelectionByProvider: {
        [geminiInstanceId]: geminiModel,
      },
      stickyActiveProvider: geminiInstanceId,
    });

    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "navigation-gemini-bypass-default",
    });
    await owner.run(async () => {
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-gemini-bypass-default" as MessageId,
        targetText: "legacy gemini thread target",
        history: "essential",
        runtimeMode: "full-access",
      });
      const legacySnapshot = {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread, index) =>
          index === 0
            ? {
                ...thread,
                modelSelection: geminiModel,
                runtimeMode: "full-access" as const,
                interactionMode: "default" as const,
                session: thread.session
                  ? {
                      ...thread.session,
                      provider: geminiDriver,
                      providerInstanceId: geminiInstanceId,
                    }
                  : null,
              }
            : thread,
        ),
      };
      const mounted = await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: legacySnapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              ...nextFixture.serverConfig.providers,
              {
                driver: geminiDriver,
                instanceId: geminiInstanceId,
                displayName: "Gemini (Antigravity CLI)",
                enabled: true,
                installed: true,
                version: "1.5.13",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "gemini-4-neon",
                    name: "Gemini 4 Neon",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          };
        },
      });

      await owner.own("config", () => waitForServerConfigToApply());
      await owner.own("prompt", () =>
        page.getByTestId("composer-editor").fill("Continue this chat"),
      );
      const send = await owner.own("send-target", () => waitForSendButton());
      owner.assertActive();
      send.click();
      await owner.own("receipt", () =>
        vi.waitFor(() => {
          expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            interactionMode: "default",
            modelSelection: { instanceId: geminiInstanceId, model: geminiModel.model },
          });
        }),
      );

      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();
      await revealProjectThreadAction();
      await owner.own("route", () => newThreadButton.click());

      const newThreadPath = await owner.own("route", () =>
        waitForURL(
          mounted.router,
          (path) => UUID_ROUTE_RE.test(path),
          "Route should have changed to a new sticky Gemini draft thread UUID.",
        ),
      );
      const newDraftId = draftIdFromPath(newThreadPath);
      expect(useComposerDraftStore.getState().getDraftSession(newDraftId)).toMatchObject({
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      expect(composerDraftFor(newDraftId)).toMatchObject({
        activeProvider: geminiInstanceId,
      });
    });
  });

  it("creates a new thread from the global chat.new shortcut", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-chat-shortcut-test" as MessageId,
        targetText: "chat shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "chat.new",
              shortcut: {
                key: "o",
                metaKey: false,
                ctrlKey: false,
                shiftKey: true,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "modelPickerOpen" },
              },
            },
            {
              command: "thread.jump.1",
              shortcut: {
                key: "1",
                metaKey: true,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
            },
            {
              command: "modelPicker.jump.1",
              shortcut: {
                key: "1",
                metaKey: true,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
              whenAst: { type: "identifier", name: "modelPickerOpen" },
            },
          ],
        };
      },
    });

    try {
      await waitForNewThreadShortcutLabel();
      await waitForServerConfigToApply();
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      await waitForLayout();
      await triggerChatNewShortcutUntilPath(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID from the shortcut.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders the configurable shortcut and runs a command from the sidebar trigger", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-shortcut-test" as MessageId,
        targetText: "command palette shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "modelPickerOpen" },
              },
            },
          ],
        };
      },
    });

    try {
      await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
      const palette = page.getByTestId("command-palette");
      await openCommandPaletteFromTrigger();

      await expect.element(palette).toBeInTheDocument();
      await expect
        .element(palette.getByText("New chat in Project", { exact: true }))
        .toBeInTheDocument();
      await palette.getByText("New chat in Project", { exact: true }).click();

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID from the command palette.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("adds a project from browse mode with Enter when no directory is highlighted", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-add-project-enter" as MessageId,
        targetText: "command palette add project enter",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "modelPickerOpen" },
              },
            },
          ],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Development/") {
            return {
              parentPath: "~/Development/",
              entries: [
                { name: "alpha", fullPath: "~/Development/alpha" },
                { name: "beta", fullPath: "~/Development/beta" },
              ],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
      const palette = page.getByTestId("command-palette");
      await openCommandPaletteFromTrigger();

      await expect.element(palette).toBeInTheDocument();
      await palette.getByText("Add project", { exact: true }).click();
      await palette.getByText("Local folder", { exact: true }).click();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/");
      await expect.element(palette.getByText("alpha", { exact: true })).toBeInTheDocument();

      await expect
        .element(palette.getByRole("button", { name: "Add (Enter)" }))
        .toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "~/Development",
            title: "Development",
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread after adding a project with Enter.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    {
      label: "a repository name over HTTPS",
      repositoryInput: "t3-oss/t3-env",
      remoteUrl: "https://github.com/t3-oss/t3-env",
      fails: false,
    },
    {
      label: "an SSH failure with a visible explanation",
      repositoryInput: "git@github.com:t3-oss/t3-env.git",
      remoteUrl: "git@github.com:t3-oss/t3-env.git",
      fails: true,
    },
  ])(
    "clones $label through the add project flow",
    async ({ repositoryInput, remoteUrl, fails }) => {
      const failureDetail =
        "SSH host key verification failed. Use an HTTPS clone URL, or verify the server's SSH host key in your terminal before retrying.";
      const addToastSpy = vi.spyOn(toastManager, "add");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-command-palette-add-project-remote" as MessageId,
          targetText: "command palette add project remote",
        }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.filesystemBrowse) {
            if (body.partialPath === "~/Development/") {
              return {
                parentPath: "~/Development",
                entries: [],
              };
            }

            return {
              parentPath: "~/",
              entries: [{ name: "Development", fullPath: "~/Development" }],
            };
          }

          if (body._tag === WS_METHODS.sourceControlLookupRepository) {
            return {
              provider: "github",
              nameWithOwner: "t3-oss/t3-env",
              url: "https://github.com/t3-oss/t3-env",
              sshUrl: "git@github.com:t3-oss/t3-env.git",
            };
          }

          if (body._tag === WS_METHODS.sourceControlCloneRepository) {
            if (fails) {
              return failBrowserWsRpc(
                new SourceControlRepositoryError({
                  provider: "github",
                  operation: "cloneRepository",
                  detail: failureDetail,
                }),
              );
            }
            return {
              cwd: body.destinationPath,
              remoteUrl: body.remoteUrl,
              repository: null,
            };
          }

          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
            };
          }

          return undefined;
        },
      });

      try {
        await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
        const palette = page.getByTestId("command-palette");
        await openCommandPaletteFromTrigger();

        await expect.element(palette).toBeInTheDocument();
        await palette.getByText("Add project", { exact: true }).click();
        await palette.getByText("GitHub repository", { exact: true }).click();

        const placeholder = "Enter GitHub repository (owner/repo)";
        const repositoryInputElement = await waitForCommandPaletteInput(placeholder);
        await page.getByPlaceholder(placeholder).fill(repositoryInput);
        await dispatchInputKey(repositoryInputElement, { key: "Enter" });

        await vi.waitFor(
          () => {
            const clonePathInput = document.querySelector<HTMLInputElement>(
              'input[placeholder="Enter path (e.g. ~/projects/my-app)"]',
            );
            expect(clonePathInput?.value).toBe("~/t3-env");
            expect(document.body.textContent).toContain("Repository");
            expect(document.body.textContent).toContain("t3-oss/t3-env");
            expect(document.body.textContent).toContain("Select parent folder");
            expect(document.body.textContent).toContain("Clone");
          },
          { timeout: 8_000, interval: 16 },
        );

        await page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)").fill("~/Development/");
        const clonePathInput = await waitForCommandPaletteInput(
          "Enter path (e.g. ~/projects/my-app)",
        );
        await dispatchInputKey(clonePathInput, { key: "Enter" });

        await vi.waitFor(
          () => {
            const cloneRequest = wsRequests.find(
              (request) => request._tag === WS_METHODS.sourceControlCloneRepository,
            ) as { destinationPath?: string; remoteUrl?: string; provider?: string } | undefined;
            expect(cloneRequest).toMatchObject({
              remoteUrl,
              destinationPath: "~/Development/t3-env",
            });
            expect(cloneRequest?.provider).toBe("github");
            expect(
              wsRequests.filter(
                (request) => request._tag === WS_METHODS.sourceControlCloneRepository,
              ),
            ).toHaveLength(1);
          },
          { timeout: 8_000, interval: 16 },
        );
        if (fails) {
          await vi.waitFor(
            () => {
              expect(addToastSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                  title: "Clone failed",
                  description: failureDetail,
                }),
              );
              expect(document.body.textContent).toContain(failureDetail);
              expect(document.body.textContent).not.toContain(
                "Source control repository operation cloneRepository failed",
              );
            },
            { timeout: 8_000, interval: 16 },
          );
          await expect.element(palette).toBeInTheDocument();
        }
      } finally {
        addToastSpy.mockRestore();
        await mounted.cleanup();
      }
    },
  );

  it("shows create-folder affordances for missing project paths", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-create-missing-project" as MessageId,
        targetText: "command palette create missing project",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Desktop/") {
            return {
              parentPath: "~/Desktop/",
              entries: [{ name: "existing", fullPath: "~/Desktop/existing" }],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Desktop", fullPath: "~/Desktop" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      const palette = page.getByTestId("command-palette");
      await page.getByTestId("sidebar-add-project-trigger").click();

      await expect.element(palette).toBeInTheDocument();
      await palette.getByText("Local folder", { exact: true }).click();
      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Desktop/fresh-project");

      await expect
        .element(palette.getByRole("button", { name: "Create & Add (Enter)" }))
        .toBeInTheDocument();
      await expect.element(palette.getByText("Will create this folder")).not.toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
                createWorkspaceRootIfMissing?: boolean;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "~/Desktop/fresh-project",
            title: "fresh-project",
            createWorkspaceRootIfMissing: true,
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("adds a project from browse mode with Mod+Enter when a directory is highlighted", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-add-project-mod-enter" as MessageId,
        targetText: "command palette add project mod enter",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "modelPickerOpen" },
              },
            },
          ],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Development/") {
            return {
              parentPath: "~/Development/",
              entries: [
                { name: "alpha", fullPath: "~/Development/alpha" },
                { name: "beta", fullPath: "~/Development/beta" },
              ],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await waitForCommandPaletteShortcutLabel();
      const palette = page.getByTestId("command-palette");
      await openCommandPaletteFromTrigger();

      await expect.element(palette).toBeInTheDocument();
      await palette.getByText("Add project", { exact: true }).click();
      await palette.getByText("Local folder", { exact: true }).click();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/");
      await expect.element(palette.getByText("alpha", { exact: true })).toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "ArrowDown" });

      const addButtonLabel = isMacPlatform(navigator.platform)
        ? "Add (\u2318 Enter)"
        : "Add (Ctrl Enter)";
      await vi.waitFor(
        () => {
          const legendEntries = getCommandPaletteLegendEntries();
          expect(legendEntries).toContain("Enter Select");
        },
        { timeout: 8_000, interval: 16 },
      );
      await expect
        .element(palette.getByRole("button", { name: addButtonLabel }))
        .toBeInTheDocument();

      await dispatchInputKey(browseInput, {
        key: "Enter",
        metaKey: isMacPlatform(navigator.platform),
        ctrlKey: !isMacPlatform(navigator.platform),
      });

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "~/Development",
            title: "Development",
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread after adding a project with Mod+Enter.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("searches projects by path and opens the latest thread for that project", async (context) => {
    // Register before mounting; the shared afterEach joins this exact caller
    // before resetting DOM/RPC state, including an unfinished native action.
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "navigation-project-search",
    });
    await owner.run(async () => {
      const mounted = await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithSecondaryProject(),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            keybindings: [
              {
                command: "commandPalette.toggle",
                shortcut: {
                  key: "k",
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
                whenAst: {
                  type: "not",
                  node: { type: "identifier", name: "modelPickerOpen" },
                },
              },
            ],
          };
        },
      });

      await owner.own("config", () => waitForServerConfigToApply());
      await owner.own("controls", () => waitForCommandPaletteShortcutLabel());
      const palette = page.getByTestId("command-palette");
      // Preserve the helper's exact visibility/click/open sequence while
      // fencing each new native step after the previous await.
      const trigger = page.getByTestId("command-palette-trigger");
      await owner.own("controls", () => expect.element(trigger).toBeInTheDocument());
      await owner.own("input", () => trigger.click());
      await owner.own("rail", () =>
        waitForElement(
          () => document.querySelector('[data-testid="command-palette"]'),
          "Command palette should have opened from the sidebar trigger.",
        ),
      );

      await owner.own("rail", () => expect.element(palette).toBeInTheDocument());
      await owner.own("input", () =>
        page.getByPlaceholder("Search commands, projects and chats…").fill("clients/docs"),
      );
      await owner.own("first-row", () =>
        expect.element(palette.getByText("Docs Portal", { exact: true })).toBeInTheDocument(),
      );
      await owner.own("value", () =>
        expect
          .element(palette.getByText("/repo/clients/docs-portal", { exact: true }))
          .toBeInTheDocument(),
      );
      await owner.own("input", () => palette.getByText("Docs Portal", { exact: true }).click());

      const nextPath = await owner.own("route", () =>
        waitForURL(
          mounted.router,
          (path) => path === serverThreadPath("thread-secondary-project" as ThreadId),
          "Route should have changed to the latest thread for the selected project.",
        ),
      );
      owner.assertActive();
      expect(nextPath).toBe(serverThreadPath("thread-secondary-project" as ThreadId));
      expect(
        useComposerDraftStore
          .getState()
          .getDraftThread(threadRefFor("thread-secondary-project" as ThreadId)),
      ).toBeNull();
    });
  });

  it("creates a fresh draft after the previous draft thread is promoted", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-promoted-draft-shortcut-test" as MessageId,
        targetText: "promoted draft shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "chat.new",
              shortcut: {
                key: "o",
                metaKey: false,
                ctrlKey: false,
                shiftKey: true,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "modelPickerOpen" },
              },
            },
          ],
        };
      },
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();
      await waitForServerConfigToApply();
      await revealProjectThreadAction();
      await newThreadButton.click();

      const promotedThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a promoted draft thread UUID.",
      );
      const promotedDraftId = draftIdFromPath(promotedThreadPath);
      const promotedThreadId = draftThreadIdFor(promotedDraftId);

      await promoteDraftThreadViaDomainEvent(promotedThreadId);
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(promotedThreadId),
        "Promoted drafts should canonicalize to the server thread route before a fresh draft is created.",
      );
      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().getDraftThread(promotedDraftId)).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      await waitForLayout();

      const freshThreadPath = await triggerChatNewShortcutUntilPath(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path) && path !== promotedThreadPath,
        "Shortcut should create a fresh draft instead of reusing the promoted thread.",
      );
      expect(freshThreadPath).not.toBe(promotedThreadPath);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps pending-question footer actions inside the composer after a real resize", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithPendingUserInput(),
    });

    try {
      const firstOption = await waitForButtonContainingText("Tight");
      firstOption.click();

      await waitForButtonByText("Previous");
      await waitForButtonByText("Submit answers");

      await mounted.setContainerSize(COMPACT_FOOTER_VIEWPORT);
      await expectComposerActionsContained();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the slash-command menu visible above the composer", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-menu-target" as MessageId,
        targetText: "command menu thread",
      }),
    });

    try {
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("/");

      const menuItem = await waitForComposerMenuItem("slash:model");
      const composerForm = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-composer-form="true"]'),
        "Unable to find composer form.",
      );

      await vi.waitFor(
        () => {
          const menuRect = menuItem.getBoundingClientRect();
          const composerRect = composerForm.getBoundingClientRect();
          const hitTarget = document.elementFromPoint(
            menuRect.left + menuRect.width / 2,
            menuRect.top + menuRect.height / 2,
          );

          expect(menuRect.width).toBeGreaterThan(0);
          expect(menuRect.height).toBeGreaterThan(0);
          expect(menuRect.bottom).toBeLessThanOrEqual(composerRect.bottom);
          expect(hitTarget instanceof Element && menuItem.contains(hitTarget)).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the model picker when selecting /model", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-model-command-target" as MessageId,
        targetText: "model command thread",
      }),
    });

    try {
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("/mod");

      const menuItem = await waitForComposerMenuItem("slash:model");
      await menuItem.click();

      await vi.waitFor(() => {
        expect(document.querySelector(".model-picker-list")).not.toBeNull();
        expect(findComposerProviderModelPicker()?.textContent).not.toContain("/model");
      });

      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      });

      await vi.waitFor(() => {
        const searchInput = document.querySelector<HTMLInputElement>(
          'input[placeholder="Search models..."]',
        );
        expect(searchInput).not.toBeNull();
        expect(document.activeElement).toBe(searchInput);
      });
    } finally {
      await mounted.cleanup();
    }
  });
});
