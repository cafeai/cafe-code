import "../index.css";
import "../renderPlugins/renderPlugins.css";
import { createScopedBrowserRender } from "./scopedRender.browser.fixture";

import type { CSSProperties } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";

const actions = vi.hoisted(() => ({ unread: false, newChat: vi.fn(async () => {}) }));

vi.mock("../env", () => ({ isElectron: true }));
vi.mock("../environments/workspaceData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../environments/workspaceData")>()),
  useWorkspaceSidebarThreads: () =>
    actions.unread
      ? [
          {
            environmentId: "mac-titlebar-fixture",
            id: "completed-chat",
            latestTurn: { completedAt: "2026-10-09T00:00:00.000Z" },
          },
        ]
      : [],
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (
    select: (state: { threadLastVisitedAtById: Record<string, string> }) => unknown,
  ) => select({ threadLastVisitedAtById: {} }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => ({ handleNewStandaloneChat: actions.newChat }),
}));
vi.mock("./sidebar/ContentSidebarNewChatButton", async () => {
  const { SidebarNewChatButton } = await import("./sidebar/SidebarNewChatButton");
  return {
    // Keep native button and sidebar behavior without borrowing router,
    // bootstrap or draft ownership for this isolated chrome fixture.
    ContentSidebarNewChatButton: () => <SidebarNewChatButton onClick={actions.newChat} />,
  };
});

import { useMacDesktopTitlebar } from "../hooks/useMacDesktopTitlebar";
import { NoActiveThreadState } from "./NoActiveThreadState";
import { SidebarChromeHeader } from "./Sidebar";
import { ContentSidebarTriggerWithUnreadDot } from "./sidebar/unseenCompletions";
import { Sidebar, SidebarProvider } from "./ui/sidebar";

beforeEach(async () => {
  actions.unread = false;
  actions.newChat.mockClear();
  await page.viewport(1100, 800);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function TransitionContentHeader() {
  return (
    <header
      className="drag-region flex h-[52px] items-center border-b border-border px-5"
      data-mac-titlebar={useMacDesktopTitlebar()}
      data-testid="transition-content-header"
    >
      <ContentSidebarTriggerWithUnreadDot />
    </header>
  );
}

describe("desktop sidebar header", () => {
  it("keeps physical Mac window clearance on the left with right-side plugin navigation", async (context) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const fixture = createScopedBrowserRender(context);
    const { container } = await fixture.render(
      <SidebarProvider defaultOpen>
        <Sidebar side="right" collapsible="offcanvas">
          <SidebarChromeHeader isElectron />
        </Sidebar>
        <main className="min-w-0 flex-1">
          <TransitionContentHeader />
        </main>
      </SidebarProvider>,
    );
    const content = container.querySelector<HTMLElement>(
      '[data-testid="transition-content-header"]',
    )!;
    const header = container.querySelector<HTMLElement>('[data-slot="sidebar-header"]')!;
    expect(getComputedStyle(content).paddingLeft).toBe("90px");
    expect(getComputedStyle(header).paddingLeft).toBe("16px");
    expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1);
    expect(content.getBoundingClientRect().right).toBeCloseTo(
      // Measure the outer edge, including the one-pixel sidebar divider.
      container.querySelector('[data-slot="sidebar-container"]')!.getBoundingClientRect().left,
      0,
    );
  });

  it("retains mounted chrome and the accessible hide/reopen escape hatch", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <SidebarProvider defaultOpen style={{ "--sidebar-width": "320px" } as CSSProperties}>
        <Sidebar collapsible="offcanvas">
          <SidebarChromeHeader isElectron />
        </Sidebar>
        <main className="min-w-0 flex-1">
          <TransitionContentHeader />
          <button type="button">After content controls</button>
        </main>
      </SidebarProvider>,
      { container: host },
    );
    try {
      const sidebar = host.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
      const container = host.querySelector<HTMLElement>('[data-slot="sidebar-container"]')!;
      const wordmark = container.querySelector('[aria-label="Cafe Code"]')!;
      const contentHeader = host.querySelector<HTMLElement>(
        '[data-testid="transition-content-header"]',
      )!;
      const controls = contentHeader.querySelector<HTMLElement>(
        '[data-sidebar="content-controls"]',
      )!;
      expect(controls.hidden).toBe(true);
      expect(controls.inert).toBe(true);
      expect(controls.getAttribute("aria-hidden")).toBe("true");

      await screen.getByRole("button", { name: "Toggle Sidebar", exact: true }).click();
      await vi.waitFor(() => {
        expect(sidebar.dataset.state).toBe("collapsed");
        expect(controls.hidden).toBe(false);
        expect(controls.inert).toBe(false);
      });
      // Navigation chrome survives closing, while its content counterpart
      // becomes an immediately usable native control group.
      expect(container.isConnected).toBe(true);
      expect(container.querySelector('[aria-label="Cafe Code"]')).toBe(wordmark);
      const reopen = contentHeader.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]')!;
      const newChat = screen
        .getByTestId("transition-content-header")
        .getByRole("button", { name: "New chat", exact: true });
      await expect.element(newChat).toBeVisible();
      expect(getComputedStyle(reopen).getPropertyValue("-webkit-app-region")).toBe("no-drag");
      expect(getComputedStyle(newChat.element()).getPropertyValue("-webkit-app-region")).toBe(
        "no-drag",
      );
      await newChat.click();
      expect(actions.newChat).toHaveBeenCalledOnce();
      // Shift-Tab from the following native sentinel reaches the final
      // content action without assigning focus or replaying input.
      await screen.getByRole("button", { name: "After content controls", exact: true }).click();
      await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
      await expect.element(newChat).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      expect(actions.newChat).toHaveBeenCalledTimes(2);
      await screen
        .getByTestId("transition-content-header")
        .getByRole("button", { name: "Toggle Sidebar", exact: true })
        .click();
      await vi.waitFor(() => {
        expect(sidebar.dataset.state).toBe("expanded");
        expect(controls.hidden).toBe(true);
        expect(controls.inert).toBe(true);
        expect(controls.getAttribute("aria-hidden")).toBe("true");
      });
      await screen.getByRole("button", { name: "After content controls", exact: true }).click();
      await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(container.querySelector('[data-sidebar="trigger"]'));
        expect(controls.contains(document.activeElement)).toBe(false);
      });
      expect(actions.newChat).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[aria-label="Cafe Code"]')).toBe(wordmark);
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("clears Mac traffic lights in the empty state and hides content controls when reopened", async () => {
    actions.unread = true;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(
      <SidebarProvider defaultOpen={false}>
        <div className="relative w-full bg-background text-foreground">
          <NoActiveThreadState />
        </div>
      </SidebarProvider>,
      { container: host },
    );
    try {
      await vi.waitFor(() => {
        const header = host.querySelector<HTMLElement>("header")!;
        const toggle = header.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]')!;
        const headerBounds = header.getBoundingClientRect();
        const toggleBounds = toggle.getBoundingClientRect();
        expect(header.dataset.macTitlebar).toBe("true");
        expect(
          toggleBounds.left >= headerBounds.left + 70 || toggleBounds.top >= headerBounds.top + 32,
        ).toBe(true);
        // Three pixels also leave room for the keyboard focus ring and its offset.
        expect(toggleBounds.top).toBeGreaterThan(headerBounds.top + 3);
        expect(toggleBounds.bottom).toBeLessThan(headerBounds.bottom - 3);
        expect(getComputedStyle(toggle).getPropertyValue("-webkit-app-region")).toBe("no-drag");
        const newChat = header.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!;
        expect(getComputedStyle(newChat).getPropertyValue("-webkit-app-region")).toBe("no-drag");
        const dot = header.querySelector<HTMLElement>('[data-testid="unseen-completions-dot"]')!;
        const dotBounds = dot.getBoundingClientRect();
        expect(dot.getAttribute("aria-hidden")).toBe("true");
        expect(dotBounds.left).toBeGreaterThanOrEqual(toggleBounds.left);
        expect(dotBounds.right).toBeLessThanOrEqual(toggleBounds.right);
      });
      await screen.getByRole("button", { name: "Toggle Sidebar", exact: true }).click();
      const controls = host.querySelector<HTMLElement>('[data-sidebar="content-controls"]')!;
      expect(controls.hidden).toBe(true);
      expect(controls.inert).toBe(true);
      expect(controls.getAttribute("aria-hidden")).toBe("true");
      expect(host.querySelector('[data-testid="unseen-completions-dot"]')).toBeNull();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });
});
