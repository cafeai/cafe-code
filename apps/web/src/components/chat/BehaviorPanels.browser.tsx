import "../../index.css";
import {
  EnvironmentId,
  ThreadId,
  type BehaviorCatalog,
  type BehaviorEntry,
  type BehaviorLiveView,
} from "@cafecode/contracts";
import { setUiLocale } from "@cafecode/shared/i18n";
import { use, useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, it, vi, type TestContext } from "vitest";
import { page } from "vitest/browser";
import { deferred } from "../../../test/deferred";
import { BehaviorCommands, useBehaviorCommandItems } from "../../behaviorPlugins/commands";
import { panelPlugin } from "../../behaviorPlugins/commands.test.fixture";
import { useBehaviorView } from "../../behaviorPlugins/catalog";
import { BehaviorWorkspaceArea } from "../../behaviorPlugins/BehaviorWorkspaceArea";
import type { WsRpcClient } from "../../rpc/wsRpcClient";
import { selectEnvironmentState, useStore } from "../../store";
import type { SidebarThreadSummary } from "../../types";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import { selectWorkspaceEnvironment, useWorkspaceSelection } from "../../environments/workspace";
import { createChatViewFixtureRetirement } from "../chatViewFixtureRetirement.test.fixture";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import { ChatFileArea } from "./ChatFileArea";
import { ChatFileContext } from "./ChatFileLink";

vi.mock("../../behaviorPlugins/catalog", () => ({ useBehaviorView: vi.fn() }));
const request = vi.hoisted(() => vi.fn());
const live = vi.hoisted(() => ({
  navigate: vi.fn<() => Promise<void>>(),
  stop: vi.fn(),
  server: {
    subscribeBehaviorView: vi.fn<WsRpcClient["server"]["subscribeBehaviorView"]>(),
    readBehaviorView: vi.fn<WsRpcClient["server"]["readBehaviorView"]>(),
    invokeBehavior: vi.fn<WsRpcClient["server"]["invokeBehavior"]>(),
  },
}));
vi.mock("../../environments/runtime", () => {
  const client = { server: live.server };
  return {
    resolveEnvironmentHttpUrl: () => null,
    readEnvironmentConnection: (id: string) => (id === "server-a" ? { client } : null),
  };
});
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => live.navigate,
}));
vi.mock("../../attachments/fileAttachments", async (original) => ({
  ...(await original<typeof import("../../attachments/fileAttachments")>()),
  fileRequest: request,
}));

const environmentId = EnvironmentId.make("server-a");
const originalEnvironment = useWorkspaceSelection.getState().environmentId;
const originalState = useStore.getState().environmentStateById;
const root = document.documentElement;
const size = root.style.fontSize;
const dark = root.classList.contains("dark");
const owner = createChatViewFixtureRetirement();
const sidebar = vi.fn();
const session = Symbol();
const catalog: BehaviorCatalog = {
  generation: 3,
  entries: [
    panelPlugin,
    {
      ...panelPlugin,
      activationId: "36065e30-40ed-490c-b503-7a5f4e783865",
      digest: "b".repeat(64),
      plugin: { ...panelPlugin.plugin, id: "other" },
    },
  ],
};
const focusComposer = () => document.querySelector<HTMLInputElement>("[data-editor]")?.focus();
const noop = () => undefined;

function publish(next: BehaviorCatalog, connection = session, canManage = false) {
  const current = vi.fn(() => true);
  vi.mocked(useBehaviorView).mockReturnValue({
    session: connection,
    panels: next,
    live: { canManage, catalog: next, runtime: 1 },
    current,
  });
  return current;
}

beforeEach(() => {
  owner.assertIdle();
  selectWorkspaceEnvironment(environmentId);
  setUiLocale("en");
  sidebar.mockReset();
  live.navigate.mockReset().mockResolvedValue(undefined);
  live.stop.mockReset();
  live.server.invokeBehavior.mockReset().mockResolvedValue("ok");
  live.server.readBehaviorView.mockReset().mockResolvedValue(frame);
  live.server.subscribeBehaviorView.mockReset().mockImplementation((_, receive) => {
    receive(frame);
    return live.stop;
  });
  request.mockReset().mockImplementation(async () =>
    Response.json({
      name: "notes.zip",
      path: "/workspace/notes.zip",
      revision: "f".repeat(64),
      sizeBytes: 100,
      line: null,
      column: null,
    }),
  );
  publish(catalog);
});
afterEach(async () => {
  await owner.retire();
  root.style.fontSize = size;
  root.classList.toggle("dark", dark);
  useStore.setState({ environmentStateById: originalState });
  selectWorkspaceEnvironment(originalEnvironment);
  vi.restoreAllMocks();
});

function SavedFile({ threadId }: { threadId: string }) {
  const open = use(ChatFileContext);
  return (
    <button
      type="button"
      onClick={(event) =>
        open?.(
          {
            environmentId,
            request: { threadId, messageId: "message", source: "notes.zip" },
          },
          event.currentTarget,
          "preview",
        )
      }
    >
      Saved file
    </button>
  );
}

function fixture(context: TestContext) {
  const scoped = createScopedBrowserRender(context);
  owner.admit(scoped.cleanup);
  let actions: ReturnType<typeof useBehaviorCommandItems> = [];
  function Commands() {
    const items = useBehaviorCommandItems(noop);
    useLayoutEffect(() => {
      actions = items;
    }, [items]);
    return items.map((item) => (
      <button
        key={item.value}
        type="button"
        disabled={item.disabled}
        onClick={() => void item.run()}
      >
        {item.value}
      </button>
    ));
  }
  return {
    ...scoped,
    workspace(width = 1000, thread = "Empty Desk") {
      return (
        <BehaviorCommands>
          <Commands />
          <div style={{ display: "flex", width, height: 480 }}>
            <BehaviorWorkspaceArea>
              <p>{thread}</p>
            </BehaviorWorkspaceArea>
          </div>
        </BehaviorCommands>
      );
    },
    view({
      width = 990,
      threadId = "thread-a",
      server = environmentId,
      active = true,
      visible = true,
      model = "example",
    } = {}) {
      return (
        <BehaviorCommands>
          <Commands />
          <div style={{ display: "flex", width, height: 480 }}>
            <ChatFileArea
              fullAccess
              environmentId={server}
              threadId={threadId}
              preview
              visible={visible}
              pane={{
                active,
                focusComposer,
                toggleSidebar: sidebar,
                facts: { provider: "Provider A", model, status: "Working" },
              }}
            >
              <div data-chat-column="" className="min-w-0 flex-1">
                <input data-editor="" aria-label="Draft" />
                <SavedFile threadId={threadId} />
              </div>
              <div data-chat-right-column="true">Ordinary rail</div>
            </ChatFileArea>
          </div>
        </BehaviorCommands>
      );
    },
    click: (name: string) => scoped.run(() => button(name).click()),
    command: (name: string) => {
      const action = actions.find((item) => item.value === name);
      if (!action) throw new Error("Expected a registered command.");
      return action;
    },
  };
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
const open = "plugin:test-panel:show";
const dismiss = "plugin:test-panel:dismiss";
const toggle = "plugin:test-panel:sidebar";
const panel = () => page.getByRole("complementary", { name: "Session overview" });

for (const [theme, scale] of [
  ["light", 80],
  ["dark", 130],
] as const) {
  it(`preserves the chat, file integration and focus at ${scale}% in ${theme} mode`, async (context) => {
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
    root.classList.toggle("dark", theme === "dark");
    applyInterfaceScalePercent(scale);
    const f = fixture(context);
    const screen = await f.render(f.view());
    const editor = page.getByRole("textbox", { name: "Draft" }).element();
    await expect.element(button(dismiss)).toBeDisabled();
    await f.click(open);
    await expect.element(panel()).toBeVisible();
    expect(panel().element().querySelector("b")).toBeNull();
    expect(panel().element().textContent).toContain("<b>This is literal text</b>");
    await expect.element(button("plugin:other:dismiss")).toBeDisabled();
    await expect.element(button(dismiss)).toBeEnabled();
    await expect.element(page.getByText("Ordinary rail")).not.toBeVisible();
    await f.click("Change sidebar");
    expect(sidebar).toHaveBeenCalledOnce();
    await f.click("Expand panel");
    await expect.element(button("Restore panel")).toBeVisible();
    expect(editor.isConnected).toBe(true);
    await f.click("Restore panel");
    const resize = page.getByRole("separator", { name: "Resize plugin panel" });
    await expect.element(resize).toBeVisible();
    const grip = resize.element();
    const originalWidth = grip.getAttribute("aria-valuenow");
    grip.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    await vi.waitFor(() => expect(grip.getAttribute("aria-valuenow")).not.toBe(originalWidth));
    await f.click("Saved file");
    await expect.element(page.getByRole("heading", { name: "notes.zip" })).toBeVisible();
    await expect.element(button(dismiss)).toBeDisabled();
    expect(panel().query()).toBeNull();
    await f.click(open);
    await expect.element(panel()).toBeVisible();
    expect(document.querySelector("[data-chat-file-panel]")).toBeNull();
    expect(request).toHaveBeenCalledOnce();
    const longModel = "model".repeat(100);
    await f.run(() => screen.rerender(f.view({ width: 345, model: longModel })));
    await expect.element(page.getByText(longModel)).toBeVisible();
    // Model changes commit synchronously, the pane's ResizeObserver runs
    // later. Require its full-width layout before checking the scroll owner.
    await vi.waitFor(() => {
      expect(button("Expand panel").query()).toBeNull();
      expect(editor.isConnected).toBe(true);
      expect(editor.getClientRects()).toHaveLength(0);
      const body = panel().element().querySelector("[data-panel-id]")!;
      expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
    });
    panel()
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(editor));
    await expect.element(page.getByText("Ordinary rail")).toBeVisible();
    await f.click(open);
    await f.click("Dismiss session");
    await vi.waitFor(() => expect(panel().query()).toBeNull());
  });
}

it("rejects stale commands across chat, scope and revision changes", async (context) => {
  const f = fixture(context);
  const screen = await f.render(f.view());
  const previousToggle = f.command(toggle);
  await f.click(open);
  await expect.element(panel()).toBeVisible();
  const previousOpen = f.command(open);
  await f.run(() => screen.rerender(f.view({ threadId: "thread-b" })));
  await f.run(previousOpen.run);
  await f.run(previousToggle.run);
  expect(panel().query()).toBeNull();
  expect(sidebar).not.toHaveBeenCalled();
  await f.click(open);
  await expect.element(panel()).toBeVisible();
  await f.run(() => screen.rerender(f.view({ server: EnvironmentId.make("other-server") })));
  expect(panel().query()).toBeNull();
  await expect.element(button(open)).toBeDisabled();
  await f.run(() => screen.rerender(f.view({ active: false })));
  await expect.element(button(toggle)).toBeDisabled();
  await f.run(() => screen.rerender(f.view()));
  await f.click(open);
  const beforeEdit = f.command(toggle);
  publish({ generation: 4, entries: [panelPlugin] });
  await f.run(() => screen.rerender(f.view()));
  await f.run(beforeEdit.run);
  expect(sidebar).not.toHaveBeenCalled();
  await expect.element(panel()).toBeVisible();
  await f.click("Change sidebar");
  expect(sidebar).toHaveBeenCalledOnce();
  publish({ generation: 5, entries: [{ ...panelPlugin, digest: "d".repeat(64) }] });
  await f.run(() => screen.rerender(f.view()));
  expect(panel().query()).toBeNull();
  await f.click(open);
  await expect.element(panel()).toBeVisible();
  await f.run(() => screen.rerender(f.view({ visible: false })));
  expect(panel().query()).toBeNull();
  await expect.element(button(open)).toBeDisabled();
});

it("holds the same panel inert through reconnect and retires a coalesced reactivation", async (context) => {
  const current = publish(catalog);
  const f = fixture(context);
  const screen = await f.render(f.view());
  await f.click(open);
  await expect.element(panel()).toBeVisible();
  const previousPanel = panel().element();
  const previousToggle = f.command(toggle);
  current.mockReturnValue(false);
  await f.run(previousToggle.run);
  expect(sidebar).not.toHaveBeenCalled();
  vi.mocked(useBehaviorView).mockReturnValue({
    session,
    panels: catalog,
    live: null,
    current: () => false,
  });
  await f.run(() => screen.rerender(f.view()));
  expect(button(open).query()).toBeNull();
  expect(panel().element()).toBe(previousPanel);
  await expect.element(button("Change sidebar")).toBeDisabled();
  await expect.element(button("Dismiss session")).toBeDisabled();
  await expect.element(button("Close panel")).toBeEnabled();
  publish(catalog);
  await f.run(() => screen.rerender(f.view()));
  await f.run(previousToggle.run);
  expect(sidebar).not.toHaveBeenCalled();
  expect(panel().element()).toBe(previousPanel);
  await f.click("Change sidebar");
  expect(sidebar).toHaveBeenCalledOnce();
  const previousOpen = f.command(open);
  publish({
    generation: 5,
    entries: [{ ...panelPlugin, activationId: "b17e53f9-312f-4390-9026-cf553bace0c1" }],
  });
  await f.run(() => screen.rerender(f.view()));
  expect(panel().query()).toBeNull();
  await f.run(previousOpen.run);
  expect(panel().query()).toBeNull();
  await f.click(open);
  await expect.element(panel()).toBeVisible();
});

it("retires a departed client and keeps conservative generation checks for legacy servers", async (context) => {
  const f = fixture(context);
  const screen = await f.render(f.view());
  await f.click(open);
  await expect.element(panel()).toBeVisible();
  const replacement = Symbol();
  publish(catalog, replacement);
  await f.run(() => screen.rerender(f.view()));
  expect(panel().query()).toBeNull();
  const { activationId: _activationId, ...legacy } = panelPlugin;
  publish({ generation: 3, entries: [legacy] }, replacement);
  await f.run(() => screen.rerender(f.view()));
  await f.click(open);
  await expect.element(panel()).toBeVisible();
  publish({ generation: 4, entries: [legacy] }, replacement);
  await f.run(() => screen.rerender(f.view()));
  expect(panel().query()).toBeNull();
});

const target = {
  id: "inbox",
  digest: "d".repeat(64),
  activationId: "0a9db831-6161-46a4-bf3f-4808f441f532",
};
const workspacePlugin: BehaviorEntry = {
  digest: target.digest,
  activationId: target.activationId,
  enabled: true,
  plugin: {
    ...panelPlugin.plugin,
    id: target.id,
    name: "Team tools",
    capabilities: ["commands.register", "panels.open", "turns.observe", "program.run"],
    collections: [
      {
        api: 1,
        id: "recent",
        limit: 16,
        dismiss: "hide",
        on: { completed: "upsert", interrupted: "drop", error: "upsert" },
      },
    ],
    program: { api: 1, file: "program.wasm", stateVersion: 1, events: ["turn.settled"] },
    commands: [
      { id: "show", title: "Open reviews", action: { kind: "openPanel", panelId: "reviews" } },
      { id: "total", title: "Open totals", action: { kind: "openPanel", panelId: "total" } },
      { id: "reset", title: "Reset total", action: { kind: "invoke" } },
      { id: "close", title: "Hide reviews", action: { kind: "closePanel" } },
    ],
    panels: [
      {
        id: "reviews",
        title: "Reviews",
        scope: "workspace",
        blocks: [{ type: "collection", collectionId: "recent" }],
      },
      {
        id: "total",
        title: "Totals",
        scope: "workspace",
        blocks: [{ type: "program" }, { type: "command", commandId: "reset" }],
      },
    ],
  },
};
const workspaceCatalog = { generation: 6, entries: [workspacePlugin] };
const chat = ThreadId.make("common");
const archived = ThreadId.make("archived");
const frame: BehaviorLiveView = {
  ...target,
  version: 18,
  gaps: 2,
  halted: false,
  blocks: [
    { type: "heading", text: "Settled" },
    { type: "text", text: "<b>Eight</b>" },
  ],
  collections: [
    {
      id: "recent",
      evictions: 3,
      rows: [
        { threadId: chat, sequence: 9, outcome: "completed" },
        { threadId: archived, sequence: 7, outcome: "error" },
        { threadId: ThreadId.make("unknown"), sequence: 6, outcome: "error" },
      ],
    },
  ],
};
const showWorkspace = "plugin:inbox:show";
const totals = "plugin:inbox:total";
const resetTotal = "plugin:inbox:reset";

function seed(environmentId: EnvironmentId, label: string) {
  const summary: SidebarThreadSummary = {
    id: chat,
    environmentId,
    title: label,
    archivedAt: null,
    projectId: null,
    createdAt: "2026-01-02T00:00:00Z",
    interactionMode: "default",
    latestTurn: null,
    session: null,
    branch: null,
    worktreePath: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  };
  return {
    ...selectEnvironmentState(useStore.getState(), null),
    threadIds: [chat, archived],
    sidebarThreadSummaryById: {
      [chat]: summary,
      [archived]: {
        ...summary,
        id: archived,
        title: "Archived chat",
        archivedAt: "2026-01-03T00:00:00Z",
      },
    },
  };
}
function summaries(title: string) {
  const other = EnvironmentId.make("server-b");
  useStore.setState({
    environmentStateById: {
      [environmentId]: seed(environmentId, title),
      [other]: seed(other, "Other server"),
    },
  });
}

for (const [theme, scale] of [
  ["light", 80],
  ["dark", 130],
] as const) {
  it(`keeps one shared workspace list across chat navigation in ${theme} at ${scale}%`, async (context) => {
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
    root.classList.toggle("dark", theme === "dark");
    applyInterfaceScalePercent(scale);
    publish(workspaceCatalog);
    summaries("Review this");
    const f = fixture(context);
    const screen = await f.render(f.workspace());
    expect(live.server.subscribeBehaviorView).not.toHaveBeenCalled();
    await f.click(showWorkspace);
    const drawer = page.getByRole("complementary", { name: "Reviews" });
    // The shell can take focus before the subscription's first frame commits.
    // Assert visibility with the selected chat present, then check the entire
    // list and its exclusions against that frame.
    await expect.element(drawer.filter({ hasText: "Review this" })).toBeVisible();
    const node = drawer.element();
    expect(document.activeElement).toBe(node);
    expect(node.querySelectorAll("li")).toHaveLength(1);
    expect(node.textContent).toContain("Gaps in updates (2)");
    expect(node.textContent).toContain("list limit (3)");
    expect(node.textContent).not.toContain("Other server");
    expect(node.textContent).not.toContain("Archived chat");
    // The default desktop button height can shrink the clamped title to
    // zero while the accessibility tree still reports the full name.
    const visibleTitle = (title: string) => {
      const text = drawer.getByText(title, { exact: true }).element();
      const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight);
      expect(text.getBoundingClientRect().height).toBeGreaterThanOrEqual(lineHeight - 1);
      const button = text.closest("button")!;
      expect(button.scrollHeight).toBeLessThanOrEqual(button.clientHeight + 1);
    };
    visibleTitle("Review this");
    expect(live.server.subscribeBehaviorView.mock.calls[0]?.[0]).toEqual(target);
    await f.run(() => drawer.getByRole("button", { name: /^Review this/ }).click());
    expect(live.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: chat },
    });
    publish({ ...workspaceCatalog, generation: 7, entries: [{ ...workspacePlugin }, panelPlugin] });
    await f.run(() => screen.rerender(f.workspace(1000, "Editor")));
    await expect.element(page.getByText("Editor")).toBeVisible();
    expect(drawer.element()).toBe(node);
    expect(live.server.subscribeBehaviorView).toHaveBeenCalledOnce();
    await f.click("Dismiss Review this");
    expect(live.server.invokeBehavior).toHaveBeenCalledWith({
      ...target,
      kind: "dismiss",
      collectionId: "recent",
      threadId: chat,
      rowSequence: 9,
    });
    expect(live.server.readBehaviorView).not.toHaveBeenCalled();
    const long = "renamed".repeat(65);
    summaries(long);
    await f.run(() => screen.rerender(f.workspace(345, "Editor")));
    await expect.element(button("Dismiss " + long)).toBeVisible();
    await vi.waitFor(() => {
      expect(button("Expand panel").query()).toBeNull();
      const body = node.querySelector("[data-panel-id]")!;
      expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
      visibleTitle(long);
    });
    node.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    await vi.waitFor(() => {
      expect(drawer.query()).toBeNull();
      expect(live.stop).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(button(showWorkspace).element());
    });
  });
}

it("invokes without a mounted chat, rechecks a delayed read and binds program buttons to their displayed version", async (context) => {
  const current = publish(workspaceCatalog);
  const f = fixture(context);
  const screen = await f.render(f.workspace());
  await f.run(f.command(resetTotal).run);
  expect(live.server.readBehaviorView).toHaveBeenCalledWith(target);
  expect(live.server.invokeBehavior).toHaveBeenCalledWith({
    ...target,
    kind: "invoke",
    commandId: "reset",
    version: 18,
  });
  expect(live.server.subscribeBehaviorView).not.toHaveBeenCalled();
  const read = deferred<BehaviorLiveView>();
  live.server.readBehaviorView.mockReturnValueOnce(read.promise);
  const waiting = f.run(f.command(resetTotal).run);
  current.mockReturnValue(false);
  read.resolve(frame);
  await waiting;
  expect(live.server.invokeBehavior).toHaveBeenCalledOnce();
  publish(workspaceCatalog);
  await f.run(() => screen.rerender(f.workspace()));
  await f.click(totals);
  await expect.element(page.getByText("<b>Eight</b>")).toBeVisible();
  const drawer = page.getByRole("complementary", { name: "Totals" });
  expect(drawer.element().querySelector("b")).toBeNull();
  const receive = live.server.subscribeBehaviorView.mock.calls[0]![1];
  receive({ ...frame, version: 19, blocks: [{ type: "text", text: "Nine" }] });
  receive(frame);
  receive({ ...frame, version: 20, digest: "e".repeat(64) });
  await expect.element(page.getByText("Nine")).toBeVisible();
  await f.click("Reset total");
  expect(live.server.invokeBehavior).toHaveBeenLastCalledWith({
    ...target,
    kind: "invoke",
    commandId: "reset",
    version: 19,
  });
  expect(live.server.readBehaviorView).toHaveBeenCalledTimes(2);
  receive({ ...frame, version: 20, halted: true });
  await expect.element(button("Reset total")).toBeDisabled();
  expect(button("Retry").query()).toBeNull();
  publish(workspaceCatalog, session, true);
  await f.run(() => screen.rerender(f.workspace()));
  await f.click("Retry");
  expect(live.server.invokeBehavior).toHaveBeenLastCalledWith({
    ...target,
    kind: "retry",
    version: 20,
  });
  expect(live.server.subscribeBehaviorView).toHaveBeenCalledOnce();
  vi.mocked(useBehaviorView).mockReturnValue({
    session,
    panels: workspaceCatalog,
    live: null,
    current: () => false,
  });
  await f.run(() => screen.rerender(f.workspace()));
  await expect.element(page.getByText("Reconnecting…")).toBeVisible();
  expect(live.stop).toHaveBeenCalledOnce();
  receive({ ...frame, version: 30 });
  await expect.element(button("Reset total")).toBeDisabled();
  publish(workspaceCatalog);
  await f.run(() => screen.rerender(f.workspace()));
  await expect.element(button("Reset total")).toBeEnabled();
  expect(live.server.subscribeBehaviorView).toHaveBeenCalledTimes(2);
  publish({
    generation: 8,
    entries: [{ ...workspacePlugin, activationId: "e026d7b3-4714-46e5-8c54-f4b3635add01" }],
  });
  await f.run(() => screen.rerender(f.workspace()));
  expect(drawer.query()).toBeNull();
  expect(live.stop).toHaveBeenCalledTimes(2);
});
