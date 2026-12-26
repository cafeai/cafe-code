import { EnvironmentId, makeCafeThreadId } from "@cafecode/contracts";
import "../index.css";

import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";

import { applyInterfaceScalePercent } from "../interfaceScale";
import { observeNativeInput } from "./nativeInput.browser.fixture";
import { createScopedBrowserRender } from "./scopedRender.browser.fixture";

const {
  confirmMock,
  openInPreferredEditorMock,
  readLocalApiMock,
  revealPathMock,
  showContextMenuMock,
} = vi.hoisted(() => ({
  confirmMock: vi.fn(async () => true),
  openInPreferredEditorMock: vi.fn(async () => "vscode"),
  revealPathMock: vi.fn(async () => undefined),
  showContextMenuMock: vi.fn(async () => null as string | null),
  readLocalApiMock: vi.fn(() => ({
    dialogs: { confirm: confirmMock },
    server: { getConfig: vi.fn(async () => ({ availableEditors: ["vscode"] })) },
    shell: {
      openInEditor: vi.fn(async () => undefined),
      revealPath: revealPathMock,
    },
    contextMenu: { show: showContextMenuMock },
  })),
}));

const workspaceFixture = vi.hoisted(() => ({ environmentId: null as EnvironmentId | null }));
vi.mock("../environments/workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../environments/workspace")>()),
  useWorkspaceEnvironmentId: () => workspaceFixture.environmentId,
}));

function installDesktopCapabilityStub() {
  window.desktopBridge = {
    setTheme: vi.fn(async () => undefined),
  } as unknown as NonNullable<typeof window.desktopBridge>;
}

vi.mock("../editorPreferences", () => ({
  openInPreferredEditor: openInPreferredEditorMock,
}));

vi.mock("../localApi", () => ({
  ensureLocalApi: vi.fn(() => {
    throw new Error("ensureLocalApi not implemented in browser test");
  }),
  readLocalApi: readLocalApiMock,
}));

// Renderer/UI behavior has dedicated MermaidBlock browser coverage. Keep these
// integration fixtures focused on the Markdown boundary: exact source and a
// parser-proven per-fence completion flag must reach that component unchanged.
vi.mock("./MermaidBlock", () => ({
  MermaidBlock({
    code,
    complete,
    theme,
  }: {
    code: string;
    complete: boolean;
    theme: "dark" | "light";
  }) {
    const [expanded, setExpanded] = useState(false);
    return (
      <div
        data-testid="mermaid-block"
        data-complete={String(complete)}
        data-theme={theme}
        data-expanded={String(expanded)}
      >
        <button
          type="button"
          aria-label="Expand diagram fixture"
          aria-expanded={expanded}
          style={{ width: 24, height: 24 }}
          onClick={() => setExpanded((previous) => !previous)}
        />
        <pre>{code}</pre>
      </div>
    );
  },
}));

import ChatMarkdown, { sanitizeHighlightedCodeHtml } from "./ChatMarkdown";

// Long cell content wraps at the per-cell cap, so overflow comes from the
// column count: five 6rem column floors exceed the fixture's 320px chat width.
const TABLE_VIEWER_MARKDOWN = [
  "| App | Why consider it | Main tradeoff | Platforms | Pricing |",
  "| --- | --- | --- | --- | --- |",
  `| Jamie | \`${"long-unbroken-table-value-".repeat(18)}\` | Deletes audio after transcription | macOS, Windows | Subscription |`,
  "| Hedy | Local transcription and speaker labels | Needs the right speech engine | macOS | One-time purchase |",
].join("\n");

/** Every rendered fragment of inline code stays within its own table cell. */
function expectCodeInsideCells(root: ParentNode) {
  for (const code of root.querySelectorAll("td code")) {
    const cell = code.closest("td")!.getBoundingClientRect();
    for (const fragment of code.getClientRects()) {
      expect(fragment.left).toBeGreaterThanOrEqual(cell.left - 1);
      expect(fragment.right).toBeLessThanOrEqual(cell.right + 1);
    }
  }
}

function renderTableViewerFixture(text = TABLE_VIEWER_MARKDOWN) {
  return (
    <div style={{ width: 320 }}>
      <ChatMarkdown
        text={text}
        cwd="/repo/project"
        additionalWorkspaceRoots={["/repo/related-project"]}
        skills={[{ name: "research", displayName: "Research" }]}
      />
    </div>
  );
}

// A timed-out browser case must retire and join its own render and font load
// before the shared cleanup below removes DOM or restores global fixtures.
let codeBlockFixtureCleanup: (() => Promise<void>) | undefined;
let streamFixtureCleanup: (() => Promise<void>) | undefined;
let tableWrapFixtureCleanup: (() => Promise<void>) | undefined;

describe("ChatMarkdown", () => {
  afterEach(async () => {
    if (codeBlockFixtureCleanup) await codeBlockFixtureCleanup();
    codeBlockFixtureCleanup = undefined;
    if (tableWrapFixtureCleanup) await tableWrapFixtureCleanup();
    tableWrapFixtureCleanup = undefined;
    workspaceFixture.environmentId = null;
    confirmMock.mockClear();
    openInPreferredEditorMock.mockClear();
    readLocalApiMock.mockClear();
    revealPathMock.mockClear();
    showContextMenuMock.mockClear();
    localStorage.clear();
    Reflect.deleteProperty(window, "desktopBridge");
    document.body.innerHTML = "";
  });

  it("renders complete streamed chat references while preserving links and literal code", async () => {
    const id = makeCafeThreadId("b5c0a510-da1c-40eb-b079-a814b605a782");
    const copyText = vi.fn(async () => undefined);
    installDesktopCapabilityStub();
    window.desktopBridge!.copyText = copyText;
    const view = await render(<ChatMarkdown text={id.slice(0, -1)} cwd={undefined} isStreaming />);
    try {
      const chips = () => view.container.querySelectorAll<HTMLElement>("[data-chat-reference]");
      expect(chips()).toHaveLength(0);
      await view.rerender(<ChatMarkdown text={id} cwd={undefined} isStreaming />);
      expect(chips()).toHaveLength(1);
      const chip = chips()[0]!;
      expect(chip.textContent).toBe("b5c0a510");
      expect(chip.closest("button,a")).toBeNull();
      showContextMenuMock.mockResolvedValueOnce("copy-thread-id");
      await page.elementLocator(chip).click({ button: "right" });
      await vi.waitFor(() => expect(copyText).toHaveBeenCalledWith(id));

      const markdown = [
        `## ${id}`,
        "",
        `- **${id}** and \`${id}\``,
        "",
        "| Chat |",
        "| --- |",
        `| ${id} |`,
        "",
        `[${id}](https://example.test/${id})`,
        "",
        `\`inspect ${id}\``,
        "",
        "```text",
        id,
        "```",
      ].join("\n");
      await view.rerender(<ChatMarkdown text={markdown} cwd={undefined} />);
      expect(chips()).toHaveLength(4);
      expect(view.container.querySelector("a")?.textContent).toBe(id);
      expect(view.container.querySelector("p code")?.textContent).toBe(`inspect ${id}`);
      expect(view.container.querySelector("pre code")?.textContent?.trim()).toBe(id);
    } finally {
      await view.unmount();
    }
  });

  it("opens and reveals markdown file links in the local editor and file manager", async () => {
    showContextMenuMock.mockResolvedValueOnce("reveal");
    const filePath =
      "/Users/yashsingh/p/sco/claude-code-extract/src/utils/permissions/PermissionRule.ts";
    installDesktopCapabilityStub();
    const screen = await render(
      <ChatMarkdown
        text={`[PermissionRule.ts](file://${filePath}#L1C7)`}
        cwd="/Users/yashsingh/p/sco/claude-code-extract"
      />,
    );

    try {
      const link = page.getByRole("link", { name: "PermissionRule.ts · L1:C7" });
      await expect.element(link).toBeInTheDocument();
      await expect.element(link).toHaveAttribute("href", `${filePath}:1:7`);

      await link.click();
      await vi.waitFor(() => {
        expect(openInPreferredEditorMock).toHaveBeenCalledWith(
          expect.anything(),
          `${filePath}:1:7`,
        );
      });

      const linkElement = document.querySelector<HTMLAnchorElement>(".chat-markdown-file-link");
      expect(linkElement).not.toBeNull();
      linkElement!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 12,
          clientY: 34,
        }),
      );

      await vi.waitFor(() => {
        expect(showContextMenuMock).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({
              id: "reveal",
              label: expect.stringMatching(/^Open in (Finder|Explorer|Files)$/),
            }),
          ]),
          { x: 12, y: 34 },
        );
      });
      await vi.waitFor(() => {
        expect(revealPathMock).toHaveBeenCalledWith(filePath);
      });
    } finally {
      await screen.unmount();
    }
  });

  it.each([
    "[Unsafe](javascript:alert(1))",
    String.raw`[Unsafe](java\script:alert(1))`,
    String.raw`[Unsafe](javascript:alert(1) "fake ](C:\repo\safe.md)")`,
    String.raw`[Unsafe](jav&#x61;script:alert(1) "fake ](C:\repo\safe.md)")`,
    "[Unsafe](data:text/html,alert(1))",
    "[Unsafe][notes]\n\n[notes]: javascript:alert(1)",
  ])("renders sanitized unsafe link destinations as inert text: %s", async (text) => {
    const screen = await render(<ChatMarkdown text={text} cwd="/repo/project" />);

    try {
      await expect.element(page.getByText("Unsafe", { exact: true })).toBeInTheDocument();
      expect(document.querySelector('a[href*="javascript"]')).toBeNull();
      expect(document.querySelector('a[href=""]')).toBeNull();
      expect(document.querySelector(".chat-markdown-file-link")).toBeNull();
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
      expect(revealPathMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps display-tag HTML extensions untrusted and malformed math contained", async () => {
    const untrusted = String.raw`x=1 \tag{\htmlClass{math-tag-injected}{label}}`;
    const malformed = String.raw`\frac{1}{`;
    const source = [
      "$$",
      untrusted,
      "$$",
      "",
      "$$",
      malformed,
      "$$",
      "",
      "Following prose remains readable.",
      "",
      "```text",
      untrusted,
      malformed,
      "```",
    ].join("\n");
    const screen = await render(<ChatMarkdown text={source} cwd="/repo/project" />);
    try {
      await expect.element(page.getByText("Following prose remains readable.")).toBeInTheDocument();
      const markdown = document.querySelector<HTMLElement>(".chat-markdown")!;
      expect(markdown.querySelector(".math-tag-injected")).toBeNull();
      expect(markdown.querySelector("script, iframe, a")).toBeNull();
      expect(markdown.querySelector(".katex-error")?.textContent).toBe(malformed);
      expect(markdown.querySelector(".katex-mathml annotation")?.textContent).toBe(untrusted);
      expect(markdown.querySelector("pre code")?.textContent).toBe(`${untrusted}\n${malformed}\n`);
    } finally {
      await screen.unmount();
    }
  });

  it("renders Sha in table math without leaking definitions or rewriting literal TeX", async (context) => {
    const fixture = createScopedBrowserRender(context);
    tableWrapFixtureCleanup = fixture.cleanup;
    const source = [
      "| Order | Group |",
      "| ---: | --- |",
      "| $\\#\\Sha$ | $\\Sha(E)$ |",
      "| $\\gdef\\Sha{X}\\Sha$ | $\\Sha$ |",
      "",
      "Literal `\\Sha`",
    ].join("\n");
    await fixture.render(<ChatMarkdown text={source} cwd="/repo/project" />);
    try {
      const table = document.querySelector(".chat-markdown table")!;
      expect([...table.querySelectorAll(".katex-html")].map((node) => node.textContent)).toEqual([
        "#Ш",
        "Ш(E)",
        "X",
        "Ш",
      ]);
      // Copyable source and code samples must retain the original spelling.
      expect(table.querySelector(".katex-mathml annotation")?.textContent).toBe("\\#\\Sha");
      expect(document.querySelector(".chat-markdown code")?.textContent).toBe("\\Sha");
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps wide Markdown tables scrollable across chat rerenders", async () => {
    const tableText = [
      "| Case | Expression | Notes |",
      "| --- | --- | --- |",
      "| Long inline math | $f(x)=\\sum_{i=1}^{999999999999999999999999999999999999999999999999} \\frac{x_i}{1+x_i}$ | Should not widen the message column |",
      "| Long code token | `const_veryVeryVeryVeryVeryVeryVeryLongIdentifierNameWithoutBreaksOrSpacesEqualsAnotherVeryVeryVeryVeryLongIdentifierName` | Scroll instead of crushing columns |",
      "| Display math | $$\\prod_{j=1}^{123456789012345678901234567890}\\left(\\frac{a_j+b_j+c_j+d_j+e_j+f_j+g_j+h_j+i_j}{\\omega_j^{98765432109876543210}+\\theta_j^{12345678901234567890}}\\right)$$ | Stays in the table after reload |",
    ].join("\n");
    // Chat renders can supply fresh arrays containing the same workspace and
    // skill values. The table needs a stable DOM node across that render so a
    // horizontal trackpad position does not snap back to the first column.
    const renderWideTable = (text = tableText) => (
      <ChatMarkdown
        text={text}
        cwd="/repo/project"
        additionalWorkspaceRoots={["/repo/related-project"]}
        skills={[{ name: "research", displayName: "Research" }]}
      />
    );
    const screen = await render(renderWideTable());

    try {
      const tableScroll = document.querySelector<HTMLElement>(".chat-markdown-table-scroll");
      const table = tableScroll?.querySelector("table");

      expect(tableScroll).not.toBeNull();
      expect(table).not.toBeNull();
      expect(window.getComputedStyle(tableScroll!).overflowX).toBe("auto");
      expect(tableScroll!.scrollWidth).toBeGreaterThan(tableScroll!.clientWidth);
      expect(table!.getBoundingClientRect().width).toBeGreaterThan(
        tableScroll!.getBoundingClientRect().width,
      );

      const longCode = Array.from(tableScroll!.querySelectorAll("code")).find((node) =>
        node.textContent?.includes("const_veryVeryVeryVeryVeryVeryVeryLongIdentifierName"),
      );
      const longCodeCell = longCode?.closest("td");
      expect(longCode).toBeDefined();
      expect(longCodeCell).not.toBeNull();
      expect(longCode!.getBoundingClientRect().right).toBeLessThanOrEqual(
        longCodeCell!.getBoundingClientRect().right + 1,
      );

      await expect.element(page.getByText("Display math")).toBeInTheDocument();
      await expect.element(page.getByText("Stays in the table after reload")).toBeInTheDocument();
      expect(document.querySelector(".katex")).not.toBeNull();

      tableScroll!.scrollLeft = Math.min(120, tableScroll!.scrollWidth - tableScroll!.clientWidth);
      const positionBeforeRerender = tableScroll!.scrollLeft;
      expect(positionBeforeRerender).toBeGreaterThan(0);

      await screen.rerender(renderWideTable());
      const tableScrollAfterRerender = document.querySelector<HTMLElement>(
        ".chat-markdown-table-scroll",
      );
      expect(tableScrollAfterRerender).toBe(tableScroll);
      expect(tableScrollAfterRerender?.scrollLeft).toBe(positionBeforeRerender);

      await screen.rerender(renderWideTable(`${tableText}\n\nMore chat text arrived.`));
      expect(document.querySelector(".chat-markdown-table-scroll")).toBe(tableScroll);
      expect(tableScroll!.scrollLeft).toBe(positionBeforeRerender);
      await expect.element(page.getByText("More chat text arrived.")).toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("wraps code-heavy table cells to the chat width and a readable expanded width", async (context) => {
    const fixture = createScopedBrowserRender(context);
    tableWrapFixtureCleanup = fixture.cleanup;
    // Every cell contains inline code, which previously lifted the cell cap and
    // kept each code span on one line, so a long sentence became one huge row.
    const sentence = Array.from(
      { length: 12 },
      (_, index) => `reaches \`relay_${index}.ts\` through \`createServer({ port: ${index} })\``,
    ).join(" and ");
    const oversizedToken = "unbroken-token-".repeat(12);
    const text = [
      "| Package | Advisory | Reachability |",
      "| --- | --- | --- |",
      `| \`ws\` \`8.21.1\` | Fixed in \`>=8.23.0\` | ${sentence} |`,
      `| \`hono\` | \`${oversizedToken}\` | Transitive only |`,
    ].join("\n");
    const columnWidth = 600;
    await fixture.render(
      <div style={{ width: columnWidth }}>
        <ChatMarkdown text={text} cwd="/repo/project" />
      </div>,
    );

    const tableScroll = document.querySelector<HTMLElement>(".chat-markdown-table-scroll")!;
    const inlineTable = tableScroll.querySelector("table")!;
    expect(inlineTable.getBoundingClientRect().width).toBeLessThanOrEqual(columnWidth + 1);
    expect(tableScroll.scrollWidth).toBeLessThanOrEqual(tableScroll.clientWidth + 1);
    const inlineSentenceCell = Array.from(inlineTable.querySelectorAll("td")).find((cell) =>
      cell.textContent?.includes("relay_11.ts"),
    )!;
    const cellStyle = getComputedStyle(inlineSentenceCell);
    const lineHeight =
      Number.parseFloat(cellStyle.lineHeight) || Number.parseFloat(cellStyle.fontSize) * 1.2;
    expect(lineHeight).toBeGreaterThan(0);
    expect(inlineSentenceCell.getBoundingClientRect().height).toBeGreaterThan(lineHeight * 4);
    expectCodeInsideCells(inlineTable);

    await fixture.run(() => page.getByRole("button", { name: "Expand table" }).click());
    const dialog = page.getByRole("dialog", { name: "Expanded table" });
    await fixture.run(() => expect.element(dialog).toBeVisible());
    const expandedTable = dialog.element().querySelector<HTMLTableElement>("table")!;
    // Unscaled layout widths: zoom is a transform and does not change them.
    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    for (const cell of expandedTable.querySelectorAll<HTMLElement>("td, th")) {
      expect(cell.offsetWidth).toBeLessThanOrEqual(32 * rootFontSize + 1);
    }
    const expandedSentenceCell = Array.from(expandedTable.querySelectorAll("td")).find((cell) =>
      cell.textContent?.includes("relay_11.ts"),
    )!;
    expect(expandedSentenceCell.offsetHeight).toBeGreaterThan(lineHeight * 2);
    expectCodeInsideCells(expandedTable);
  });

  it("opens a wide table fitted to the screen and supports zoom and native horizontal scrolling", async ({
    onTestFinished,
  }) => {
    let nativeInputOwner: HTMLElement | null = null;
    let viewportArrow: KeyboardEvent | undefined;
    const readViewportArrow = (): KeyboardEvent | undefined => viewportArrow;
    const observeArrow = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight" && event.target === nativeInputOwner) viewportArrow = event;
    };
    const nativeInput = observeNativeInput("markdown-table", () => nativeInputOwner);
    const retire = () => {
      nativeInput.retire();
      viewportArrow = undefined;
      window.removeEventListener("keydown", observeArrow, true);
    };
    onTestFinished(retire);
    const screen = await render(renderTableViewerFixture());
    try {
      nativeInput.assertActive();
      const expand = page.getByRole("button", { name: "Expand table" });
      await expect.element(expand).toBeVisible();
      nativeInput.assertActive();
      await expand.click();
      nativeInput.assertActive();

      const dialog = page.getByRole("dialog", { name: "Expanded table" });
      await expect.element(dialog).toBeVisible();
      nativeInput.assertActive();
      const dialogElement = dialog.element();
      // Visibility precedes the shared dialog's 98% -> 100% entrance scale.
      // Pixel comparisons must observe the finished presentation so that
      // popup animation cannot be mistaken for a table zoom change.
      await vi.waitFor(() =>
        expect(Number.parseFloat(getComputedStyle(dialogElement).scale)).toBe(1),
      );
      nativeInput.assertActive();
      const table = dialogElement.querySelector<HTMLTableElement>("table");
      expect(table).not.toBeNull();
      expect(table!.querySelectorAll("tr")).toHaveLength(3);
      expect(table!.textContent).toContain("Main tradeoff");
      expect(table!.textContent).toContain("Deletes audio after transcription");
      expect(table!.textContent).toContain("Needs the right speech engine");

      const viewport = page
        .getByRole("region", { name: "Expanded table; scroll to inspect" })
        .element() as HTMLElement;
      nativeInputOwner = viewport;
      // Fit is the opening state. Give ResizeObserver its normal frame to
      // measure the dialog before asserting the full table fits the viewport.
      await vi.waitFor(() => {
        expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 2);
        expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight + 2);
      });
      nativeInput.assertActive();
      const fitWidth = table!.getBoundingClientRect().width;

      await page.getByRole("button", { name: "Reset", exact: true }).click();
      nativeInput.assertActive();
      const resetWidth = table!.getBoundingClientRect().width;
      expect(resetWidth).toBeGreaterThan(fitWidth + 1);
      expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);

      await page.getByRole("button", { name: "Zoom in", exact: true }).click();
      nativeInput.assertActive();
      expect(table!.getBoundingClientRect().width).toBeGreaterThan(resetWidth);
      expect(page.getByRole("status", { name: "Zoom level" }).element().textContent).toBe("125%");
      await page.getByRole("button", { name: "Zoom out", exact: true }).click();
      nativeInput.assertActive();
      expect(page.getByRole("status", { name: "Zoom level" }).element().textContent).toBe("100%");
      expect(table!.getBoundingClientRect().width).toBeCloseTo(resetWidth, 0);
      expect(
        Math.abs(table!.getBoundingClientRect().width - table!.offsetWidth),
      ).toBeLessThanOrEqual(1);

      // Observe the existing activation separately from the original key. A
      // captured key's microtask does not by itself prove that later handlers
      // left its native default action intact.
      nativeInput.mark("before-activation");
      viewport.focus();
      nativeInput.mark("after-activation");
      nativeInput.mark("ready");
      nativeInput.mark("before-input");
      nativeInput.assertActive();
      window.addEventListener("keydown", observeArrow, true);
      await userEvent.keyboard("{ArrowRight}");
      nativeInput.assertActive();
      nativeInput.mark("after-input");
      const receivedArrow = readViewportArrow();
      expect(receivedArrow?.isTrusted).toBe(true);
      expect(receivedArrow?.target).toBe(viewport);
      expect(receivedArrow?.defaultPrevented).toBe(true);
      window.removeEventListener("keydown", observeArrow, true);
      viewportArrow = undefined;
      await vi.waitFor(() => expect(viewport.scrollLeft).toBeGreaterThan(0));
      nativeInput.assertActive();
      await page.getByRole("button", { name: "Fit", exact: true }).click();
      nativeInput.assertActive();
      await vi.waitFor(() =>
        expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 2),
      );
      nativeInput.assertActive();
      expect(viewport.scrollLeft).toBe(0);

      await userEvent.keyboard("{Escape}");
      nativeInput.assertActive();
      await expect.element(dialog).not.toBeInTheDocument();
      nativeInput.assertActive();
      await expect.element(expand).toHaveFocus();
      nativeInput.assertActive();
      nativeInput.complete();
    } catch (error) {
      nativeInput.fail();
      throw error;
    } finally {
      retire();
      await screen.unmount();
    }
  });

  it("leaves selected table text and focused cell links to native arrow handling", async ({
    onTestFinished,
    signal,
  }) => {
    // Twelve 6rem column floors keep the unscaled table wider than the 1100px
    // window while the row stays one line, so double-clicking the cell centre
    // lands on its text.
    const extraColumns = Array.from({ length: 10 }, (_, index) => `\`value-${index + 1}\``);
    const text = [
      `| Text | Action | ${extraColumns.map((_, index) => `Detail ${index + 1}`).join(" | ")} |`,
      `| --- | --- | ${extraColumns.map(() => "---").join(" | ")} |`,
      `| Selectable | [Help](https://example.com/) | ${extraColumns.join(" | ")} |`,
    ].join("\n");
    let retired = false;
    let view: Awaited<ReturnType<typeof render>> | undefined;
    let pendingRender: ReturnType<typeof render> | undefined;
    let arrow: KeyboardEvent | undefined;
    const readArrow = (): KeyboardEvent | undefined => arrow;
    let cleanupPromise: Promise<void> | undefined;
    const pending = new Set<Promise<unknown>>();
    const requireActive = () => {
      if (retired) throw new Error("Table keyboard ownership fixture retired");
    };
    const own = <T,>(operation: () => Promise<T>): Promise<T> => {
      requireActive();
      const result = operation();
      pending.add(result);
      // Observe both outcomes without changing the original action's error.
      void result.then(
        () => pending.delete(result),
        () => pending.delete(result),
      );
      return result;
    };
    const observeArrow = (event: KeyboardEvent) => {
      if (!retired && event.key === "ArrowRight") arrow = event;
    };
    const retire = () => {
      retired = true;
      arrow = undefined;
      window.removeEventListener("keydown", observeArrow, true);
    };
    const cleanup = () => {
      if (cleanupPromise) return cleanupPromise;
      retire();
      cleanupPromise = (async () => {
        try {
          // Drain admitted native actions while their exact controls still exist.
          // No late continuation may start another action after retirement.
          await Promise.allSettled([...pending]);
          const mounted = view ?? (await pendingRender);
          await mounted?.unmount();
        } finally {
          signal?.removeEventListener("abort", retire);
        }
      })();
      return cleanupPromise;
    };
    onTestFinished(cleanup);
    signal?.addEventListener("abort", retire, { once: true });
    if (signal?.aborted) retire();
    try {
      await own(() => page.viewport(1100, 800));
      requireActive();
      pendingRender = own(() => render(renderTableViewerFixture(text)));
      view = await pendingRender;
      requireActive();
      await own(() => page.getByRole("button", { name: "Expand table" }).click());
      requireActive();
      const dialog = page.getByRole("dialog", { name: "Expanded table" });
      await own(() => expect.element(dialog).toBeVisible());
      requireActive();
      await own(() => page.getByRole("button", { name: "Reset", exact: true }).click());
      requireActive();
      const viewport = page
        .getByRole("region", { name: "Expanded table; scroll to inspect" })
        .element();
      expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
      viewport.focus();
      await own(() => dialog.getByRole("cell", { name: "Selectable", exact: true }).dblClick());
      requireActive();
      await own(() =>
        vi.waitFor(() => {
          expect(document.activeElement).toBe(viewport);
          expect(document.getSelection()?.isCollapsed).toBe(false);
          expect(document.getSelection()?.toString()).toBe("Selectable");
        }),
      );
      requireActive();
      window.addEventListener("keydown", observeArrow, true);
      await own(() => userEvent.keyboard("{ArrowRight}"));
      requireActive();
      const selectionArrow = readArrow();
      expect(selectionArrow?.isTrusted).toBe(true);
      expect(selectionArrow?.target).toBe(viewport);
      expect(selectionArrow?.defaultPrevented).toBe(false);
      expect(dialog.element().querySelector("td")?.textContent).toBe("Selectable");
      arrow = undefined;

      // Native Tab, not a forced focus, transfers keyboard ownership into the
      // real sanitized table link. The viewport must not consume its arrow.
      await own(() => userEvent.keyboard("{Tab}"));
      requireActive();
      const link = dialog.getByRole("link", { name: "Help", exact: true });
      await own(() => expect.element(link).toHaveFocus());
      requireActive();
      await own(() => userEvent.keyboard("{ArrowRight}"));
      requireActive();
      const linkArrow = readArrow();
      expect(linkArrow?.isTrusted).toBe(true);
      expect(linkArrow?.target).toBe(link.element());
      expect(linkArrow?.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(link.element());
      expect(link.element().getAttribute("href")).toBe("https://example.com/");
      await own(() => userEvent.keyboard("{Escape}"));
      requireActive();
      await own(() => expect.element(dialog).not.toBeInTheDocument());
      requireActive();
    } finally {
      await cleanup();
    }
  });

  it("fits every row of a tall table and refits when the window changes size", async () => {
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    const text = [
      "| Item | Detail |",
      "| --- | --- |",
      ...Array.from({ length: 60 }, (_, index) => `| Item ${index + 1} | Detail ${index + 1} |`),
    ].join("\n");
    await page.viewport(900, 700);
    const screen = await render(renderTableViewerFixture(text));
    try {
      await page.getByRole("button", { name: "Expand table" }).click();
      const dialog = page.getByRole("dialog", { name: "Expanded table" });
      await expect.element(dialog).toBeVisible();
      const table = dialog.element().querySelector<HTMLTableElement>("table")!;
      expect(table.querySelectorAll("tbody tr")).toHaveLength(60);
      expect(table.textContent).toContain("Detail 60");
      const viewport = page
        .getByRole("region", { name: "Expanded table; scroll to inspect" })
        .element() as HTMLElement;
      await vi.waitFor(() => {
        expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 2);
        expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight + 2);
        expect(table.getBoundingClientRect().height).toBeLessThanOrEqual(viewport.clientHeight);
      });

      await page.getByRole("button", { name: "Reset", exact: true }).click();
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
      viewport.focus();
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));

      await page.getByRole("button", { name: "Fit", exact: true }).click();
      await vi.waitFor(() => expect(viewport.scrollTop).toBe(0));
      const initialFittedHeight = table.getBoundingClientRect().height;
      await page.viewport(650, 430);
      await vi.waitFor(() => {
        expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight + 2);
        expect(table.getBoundingClientRect().height).toBeLessThan(initialFittedHeight);
        expect(table.getBoundingClientRect().height).toBeLessThanOrEqual(viewport.clientHeight);
      });
    } finally {
      await screen.unmount();
      await page.viewport(originalViewport.width, originalViewport.height);
    }
  });

  it("keeps inline and expanded table scroll positions across chat rerenders", async () => {
    const screen = await render(renderTableViewerFixture());
    try {
      const inlineScroller = document.querySelector<HTMLElement>(".chat-markdown-table-scroll");
      expect(inlineScroller).not.toBeNull();
      expect(inlineScroller!.scrollWidth).toBeGreaterThan(inlineScroller!.clientWidth);
      inlineScroller!.scrollLeft = Math.min(
        80,
        inlineScroller!.scrollWidth - inlineScroller!.clientWidth,
      );
      const inlinePosition = inlineScroller!.scrollLeft;
      expect(inlinePosition).toBeGreaterThan(0);

      const expand = page.getByRole("button", { name: "Expand table" });
      await expand.click();
      const dialog = page.getByRole("dialog", { name: "Expanded table" });
      await expect.element(dialog).toBeVisible();
      const viewport = page
        .getByRole("region", { name: "Expanded table; scroll to inspect" })
        .element() as HTMLElement;
      await page.getByRole("button", { name: "Reset", exact: true }).click();
      viewport.scrollLeft = Math.min(100, viewport.scrollWidth - viewport.clientWidth);
      const expandedPosition = viewport.scrollLeft;
      expect(expandedPosition).toBeGreaterThan(0);

      // Recreate workspace/skill arrays and change prose after the table, as
      // a streaming chat update does. Neither scroll region may be remounted.
      await screen.rerender(
        renderTableViewerFixture(`${TABLE_VIEWER_MARKDOWN}\n\nMore chat text arrived.`),
      );
      await expect.element(dialog).toBeVisible();
      expect(document.querySelector(".chat-markdown-table-scroll")).toBe(inlineScroller);
      expect(inlineScroller!.scrollLeft).toBe(inlinePosition);
      const expandedViewportAfterRerender = page
        .getByRole("region", { name: "Expanded table; scroll to inspect" })
        .element() as HTMLElement;
      expect(expandedViewportAfterRerender).toBe(viewport);
      expect(expandedViewportAfterRerender.scrollLeft).toBe(expandedPosition);
      await expect.element(page.getByText("More chat text arrived.")).toBeInTheDocument();

      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(expand).toHaveFocus();
      expect(document.querySelector(".chat-markdown-table-scroll")).toBe(inlineScroller);
      expect(inlineScroller!.scrollLeft).toBe(inlinePosition);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps expanded Markdown file links behind the same workspace consent", async () => {
    installDesktopCapabilityStub();
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const path = "/private/etc/hosts";
    const text = [
      "| File | Why inspect it |",
      "| --- | --- |",
      `| [hosts](file://${path}) | Outside this workspace |`,
    ].join("\n");
    const screen = await render(<ChatMarkdown text={text} cwd="/repo/project" />);
    try {
      await page.getByRole("button", { name: "Expand table" }).click();
      const dialog = page.getByRole("dialog", { name: "Expanded table" });
      await expect.element(dialog).toBeVisible();
      const expandedLink = dialog
        .element()
        .querySelector<HTMLAnchorElement>("a.chat-markdown-file-link");
      expect(expandedLink).not.toBeNull();
      expect(expandedLink!.getAttribute("href")).toBe(path);
      expect(expandedLink!.getAttribute("data-open-policy")).toBe("confirm");

      expandedLink!.click();
      await vi.waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
      expect(confirmMock).toHaveBeenCalledWith(expect.stringContaining(path));
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();

      expandedLink!.click();
      await vi.waitFor(() => {
        expect(confirmMock).toHaveBeenCalledTimes(2);
        expect(openInPreferredEditorMock).toHaveBeenCalledWith(expect.anything(), path);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the expanded table inside a narrow viewport with safe insets", async () => {
    const theme = "dark";
    const scale = 130;
    const root = document.documentElement;
    const originalFontSize = root.style.fontSize;
    const originalDark = root.classList.contains("dark");
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    const safeInsets = [
      ["--markdown-table-safe-top", "48px"],
      ["--markdown-table-safe-right", "26px"],
      ["--markdown-table-safe-bottom", "32px"],
      ["--markdown-table-safe-left", "18px"],
    ] as const;
    const originalInsets = safeInsets.map(([property]) => root.style.getPropertyValue(property));
    for (const [property, value] of safeInsets) root.style.setProperty(property, value);
    root.classList.toggle("dark", theme === "dark");
    applyInterfaceScalePercent(scale);
    await page.viewport(390, 700);
    const screen = await render(renderTableViewerFixture());
    try {
      await page.getByRole("button", { name: "Expand table" }).click();
      const dialog = page.getByRole("dialog", { name: "Expanded table" });
      await expect.element(dialog).toBeVisible();
      const popup = dialog.element();
      const close = popup.querySelector<HTMLElement>('[aria-label="Close"]');
      expect(close).not.toBeNull();
      const viewport = page
        .getByRole("region", { name: "Expanded table; scroll to inspect" })
        .element() as HTMLElement;
      await vi.waitFor(() => {
        const bounds = popup.getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(18);
        expect(bounds.top).toBeGreaterThanOrEqual(48);
        expect(bounds.right).toBeLessThanOrEqual(window.innerWidth - 26 + 1);
        expect(bounds.bottom).toBeLessThanOrEqual(window.innerHeight - 32 + 1);
        expect(close!.getBoundingClientRect().top).toBeGreaterThanOrEqual(48);
        expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 2);
      });
      expect(document.body.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
    } finally {
      await screen.unmount();
      root.style.fontSize = originalFontSize;
      root.classList.toggle("dark", originalDark);
      safeInsets.forEach(([property], index) => {
        const original = originalInsets[index];
        if (original) root.style.setProperty(property, original);
        else root.style.removeProperty(property);
      });
      await page.viewport(originalViewport.width, originalViewport.height);
    }
  });

  it("asks before opening markdown file links outside the workspace", async () => {
    confirmMock.mockResolvedValueOnce(false);
    installDesktopCapabilityStub();
    const screen = await render(
      <ChatMarkdown text="[hosts](file:///private/etc/hosts)" cwd="/Users/yashsingh/p/t3code" />,
    );

    try {
      const link = page.getByRole("link", { name: "hosts" });
      await expect.element(link).toBeInTheDocument();
      await expect.element(link).toHaveAttribute("data-open-policy", "confirm");

      await link.click();

      await vi.waitFor(() => {
        expect(confirmMock).toHaveBeenCalledWith(expect.stringContaining("/private/etc/hosts"));
      });
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it.each([
    ["/Users/example/repo", "/Users/example/repo/../outside.md", null],
    ["C:/repo/project", "C:/repo/project/../outside.md", "C:/repo/outside.md"],
  ] as const)(
    "requires consent before opening or revealing traversal outside %s",
    async (cwd, filePath, normalizedTarget) => {
      installDesktopCapabilityStub();
      confirmMock.mockResolvedValueOnce(false);
      showContextMenuMock.mockResolvedValueOnce("reveal");
      const screen = await render(<ChatMarkdown text={`[Outside](${filePath})`} cwd={cwd} />);
      try {
        const link = page.getByRole("link", { name: "outside.md" });
        await expect.element(link).toHaveAttribute("data-open-policy", "confirm");
        const anchor = document.querySelector<HTMLAnchorElement>(".chat-markdown-file-link");
        expect(anchor).not.toBeNull();
        const actionPath = anchor!.getAttribute("href")!;
        // Native Windows browser handling can canonicalize drive URL dot
        // segments before delivering the link destination. Accept only that
        // exact alternate spelling of this outside fixture; POSIX retains its
        // source spelling because collapsing segments can change symlink
        // traversal. Consent and both actions must agree on the rendered target.
        const allowedTargets = normalizedTarget ? [filePath, normalizedTarget] : [filePath];
        expect(allowedTargets).toContain(actionPath);
        await link.click();
        await vi.waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
        expect(confirmMock).toHaveBeenLastCalledWith(expect.stringContaining(actionPath));
        expect(openInPreferredEditorMock).not.toHaveBeenCalled();

        confirmMock.mockResolvedValueOnce(false);
        anchor!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(2));
        expect(confirmMock).toHaveBeenLastCalledWith(expect.stringContaining(actionPath));
        expect(revealPathMock).not.toHaveBeenCalled();

        await link.click();
        await vi.waitFor(() =>
          expect(openInPreferredEditorMock).toHaveBeenCalledWith(expect.anything(), actionPath),
        );
        expect(openInPreferredEditorMock).toHaveBeenCalledTimes(1);
        expect(confirmMock).toHaveBeenCalledTimes(3);
        expect(confirmMock).toHaveBeenLastCalledWith(expect.stringContaining(actionPath));
        showContextMenuMock.mockResolvedValueOnce("reveal");
        anchor!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(revealPathMock).toHaveBeenCalledWith(actionPath));
        expect(revealPathMock).toHaveBeenCalledTimes(1);
        expect(confirmMock).toHaveBeenCalledTimes(4);
        expect(confirmMock).toHaveBeenLastCalledWith(expect.stringContaining(actionPath));
      } finally {
        await screen.unmount();
      }
    },
  );

  it("copies markdown file paths instead of opening editors in pure browser sessions", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const filePath = "/Users/yashsingh/p/t3code/apps/web/src/components/ChatMarkdown.tsx";
    const screen = await render(
      <ChatMarkdown
        text={`[ChatMarkdown.tsx](file://${filePath})`}
        cwd="/Users/yashsingh/p/t3code"
      />,
    );

    try {
      const link = page.getByRole("link", { name: "ChatMarkdown.tsx" });
      await link.click();

      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(filePath);
      });
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("copies remote file paths even when a local desktop editor is available", async () => {
    workspaceFixture.environmentId = EnvironmentId.make("remote-pc");
    const copyText = vi.fn(async () => undefined);
    installDesktopCapabilityStub();
    window.desktopBridge!.copyText = copyText;
    const filePath = "/remote/repo/src/file.ts";
    const screen = await render(
      <ChatMarkdown text={`[file.ts](${filePath})`} cwd="/remote/repo" />,
    );
    try {
      await page.getByRole("link", { name: "file.ts", exact: true }).click();
      await vi.waitFor(() => expect(copyText).toHaveBeenCalledWith(filePath));
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
      expect(revealPathMock).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("sanitizes hostile highlighted code markup before HTML insertion", () => {
    const sanitized = sanitizeHighlightedCodeHtml(`
      <pre class="shiki" onclick="alert(1)" data-extra="drop">
        <code>
          <span class="line">
            <span style="color:#fff;background-image:url(javascript:alert(1))" onmouseover="alert(1)">
              safe text
            </span>
            <script>alert(1)</script>
            <svg onload="alert(1)"><a href="javascript:alert(1)">bad</a></svg>
            <span class="safe-token" style="color:#00c8d7">token</span>
          </span>
        </code>
      </pre>
    `);

    const container = document.createElement("div");
    container.innerHTML = sanitized;

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("[onclick],[onmouseover],[onload]")).toBeNull();
    expect(container.querySelector("[data-extra]")).toBeNull();
    expect(container.innerHTML).not.toContain("javascript:");
    expect(container.textContent).toContain("safe text");
    expect(container.textContent).toContain("token");
  });

  it("renders the exact source of a streaming code block after a different block was highlighted", async (context) => {
    const fixture = createScopedBrowserRender(context);
    codeBlockFixtureCleanup = fixture.cleanup;
    // These equal-length blocks collided under the former FNV-1a cache key.
    const first = 'const code = "00f14jp";';
    const second = 'const code = "0jbv1ik";';
    const fence = (code: string) => `\`\`\`js\n${code}\n\`\`\``;
    const screen = await fixture.render(<ChatMarkdown text={fence(first)} cwd={undefined} />);
    await fixture.run(() =>
      vi.waitFor(() => {
        expect(screen.container.querySelector(".chat-markdown-shiki code")?.textContent).toContain(
          first,
        );
      }),
    );

    await fixture.run(() =>
      screen.rerender(<ChatMarkdown text={fence(second)} cwd={undefined} isStreaming />),
    );
    expect(screen.container.querySelector("pre code")?.textContent?.trimEnd()).toBe(second);
  });

  it("renders a closed Mermaid fence while the remainder of the message is streaming", async () => {
    const diagram = "```mermaid\ngraph TD\n  A --> B\n```";
    const screen = await render(
      <ChatMarkdown text={`${diagram}\n\nStill writing`} cwd="/repo/project" isStreaming />,
    );

    try {
      const block = page.getByTestId("mermaid-block");
      await expect.element(block).toHaveAttribute("data-complete", "true");
      expect(block.element().textContent).toBe("graph TD\n  A --> B");
      expect(document.querySelector(".chat-markdown-shiki")).toBeNull();

      await screen.rerender(
        <ChatMarkdown
          text={`${diagram}\n\nStill writing more prose\n\n~~~mermaid\nsequenceDiagram`}
          cwd="/repo/project"
          isStreaming
        />,
      );
      const blocks = document.querySelectorAll('[data-testid="mermaid-block"]');
      expect(Array.from(blocks, (node) => node.getAttribute("data-complete"))).toEqual([
        "true",
        "false",
      ]);
      expect(blocks[0]?.textContent).toBe("graph TD\n  A --> B");
    } finally {
      await screen.unmount();
    }
  });

  it("settles unsupported code-language fallback across repeated streamed prose updates", async () => {
    const diagram = '```cafe-unknown-fixture-language\nconst literal = "<tag>";\n```';
    const consoleError = vi.spyOn(console, "error");
    const screen = await render(<ChatMarkdown text={diagram} cwd="/repo/project" isStreaming />);

    try {
      await vi.waitFor(() => {
        expect(document.querySelector(".chat-markdown-shiki code")?.textContent).toContain(
          'const literal = "<tag>";',
        );
      });
      for (let update = 0; update < 3; update += 1) {
        await screen.rerender(
          <ChatMarkdown
            text={`${diagram}\n\nAdditional streamed prose ${update}.`}
            cwd="/repo/project"
            isStreaming
          />,
        );
        expect(document.querySelector(".chat-markdown-shiki code")?.textContent).toContain(
          'const literal = "<tag>";',
        );
      }
      expect(
        consoleError.mock.calls.some((args) =>
          args.some((value) => typeof value === "string" && value.includes("uncached promise")),
        ),
      ).toBe(false);
    } finally {
      await screen.unmount();
      consoleError.mockRestore();
    }
  });

  it("keeps an incomplete Mermaid fence as source even when a truncated message is terminal", async () => {
    const text = "````mermaid\ngraph TD\n  A --> B\n```";
    const screen = await render(
      <ChatMarkdown text={text} cwd="/repo/project" isStreaming={false} />,
    );

    try {
      const block = page.getByTestId("mermaid-block");
      await expect.element(block).toHaveAttribute("data-complete", "false");
      expect(block.element().textContent).toBe("graph TD\n  A --> B\n```");

      await screen.rerender(<ChatMarkdown text={`${text}\``} cwd="/repo/project" isStreaming />);
      await expect.element(block).toHaveAttribute("data-complete", "true");
      expect(block.element().textContent).toBe("graph TD\n  A --> B");
    } finally {
      await screen.unmount();
    }
  });

  it.each([
    ["top-level", "```mermaid\ngraph TD\n  A --> B\n```"],
    ["nested", "> 1. ```mermaid\n>    graph TD\n>      A --> B\n>    ```"],
  ])("retains a %s diagram's view state when later prose streams", async (_location, diagram) => {
    const screen = await render(
      <ChatMarkdown
        text={`${diagram}\n\nSee [first](src/example.ts).`}
        cwd="/repo/project"
        isStreaming
      />,
    );

    try {
      const block = page.getByTestId("mermaid-block");
      const initialElement = block.element();
      await page.getByRole("button", { name: "Expand diagram fixture" }).click();
      await expect.element(block).toHaveAttribute("data-expanded", "true");

      // This also changes file-link basename disambiguation, the text-derived
      // map that previously recreated the complete renderer component map.
      const completedText = `${diagram}\n\nSee [first](src/example.ts). More prose and [second](tests/example.ts).`;
      await screen.rerender(<ChatMarkdown text={completedText} cwd="/repo/project" isStreaming />);
      expect(block.element()).toBe(initialElement);
      await expect.element(block).toHaveAttribute("data-expanded", "true");
      await expect.element(block).toHaveAttribute("data-complete", "true");

      await screen.rerender(
        <ChatMarkdown text={completedText} cwd="/repo/project" isStreaming={false} />,
      );
      expect(block.element()).toBe(initialElement);
      await expect.element(block).toHaveAttribute("data-expanded", "true");
    } finally {
      await screen.unmount();
    }
  });

  it("preserves nested Mermaid source and nearby math, native file links and ordinary code", async () => {
    const source =
      'graph TD\n  A["literal & <tag> \\(x\\) \\[y\\] $\\texttt{a_b}$"] --> B\n  B["\uE200cite\uE202turn3view0\uE201"]\n';
    const screen = await render(
      <ChatMarkdown
        text={[
          "> 1. Diagram",
          ">",
          ">    ~~~mermaid",
          ...source.split("\n").map((line) => `>    ${line}`),
          ">    ~~~",
          "",
          "$x^2$ and [source](src/example.ts)",
          "",
          "```text",
          "graph LR",
          "  X --> Y",
          "```",
        ].join("\n")}
        cwd="/repo/project"
        normalizeCodexCitations
      />,
    );

    try {
      const block = page.getByTestId("mermaid-block");
      await expect.element(block).toHaveAttribute("data-complete", "true");
      expect(block.element().textContent).toBe(source);
      expect(document.querySelectorAll('[data-testid="mermaid-block"]')).toHaveLength(1);
      expect(document.querySelector(".katex")).not.toBeNull();
      expect(document.querySelector(".chat-markdown-file-link")?.getAttribute("href")).toBe(
        "/repo/project/src/example.ts",
      );
      expect(document.querySelector(".chat-markdown-codeblock")?.textContent).toContain("graph LR");
    } finally {
      await screen.unmount();
    }
  });

  it("requires double tildes for strikethrough so single tildes in prose stay literal", async () => {
    const screen = await render(
      <ChatMarkdown
        text={[
          "Takes ~10ms to ~20ms across ~/foo and ~/bar.",
          "Does not pollute (`ClaudeAdapter.test.ts`~). Formatting cleared—see if anything fails~",
          "Keep ~~real strikethrough~~ intact.",
        ].join("\n\n")}
        cwd="/repo/project"
      />,
    );

    try {
      const container = document.querySelector(".chat-markdown");
      expect(container).not.toBeNull();
      const deleted = Array.from(container?.querySelectorAll("del") ?? []).map(
        (node) => node.textContent,
      );
      expect(deleted).toEqual(["real strikethrough"]);
      expect(container?.textContent).toContain("Takes ~10ms to ~20ms across ~/foo and ~/bar.");
      expect(container?.textContent).toContain(
        "Does not pollute (ClaudeAdapter.test.ts~). Formatting cleared—see if anything fails~",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("hides only the bounded final scheduled-result footer without mutating message bytes", async () => {
    const footer =
      '<!-- cafe-scheduled-followup: {"runId":"22222222-2222-4222-8222-222222222222","result":"no-change","summary":"Nothing changed.","finish":false} -->';
    const text = `The build is still running.\n\n${footer}`;
    const screen = await render(<ChatMarkdown text={text} cwd={undefined} />);
    try {
      expect(document.querySelector(".chat-markdown")?.textContent).toBe(
        "The build is still running.",
      );
      expect(text).toContain(footer);
      const malformed = "The build is still running.\n\n<!-- cafe-scheduled-followup: not-json -->";
      await screen.rerender(<ChatMarkdown text={malformed} cwd={undefined} />);
      expect(document.querySelector(".chat-markdown")?.textContent).toContain(
        "cafe-scheduled-followup: not-json",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("preserves numeric boundaries throughout streamed rerenders, including inline code and links", async () => {
    const deltas = [
      "record",
      " ",
      "**0",
      "87**",
      " and",
      " ",
      "`2",
      "7`",
      " from",
      " ",
      "[0",
      "78](https://example.test/078)",
      ".",
    ];
    const screen = await render(<ChatMarkdown text="" cwd={undefined} isStreaming />);
    let text = "";
    try {
      for (const delta of deltas) {
        text += delta;
        await screen.rerender(<ChatMarkdown text={text} cwd={undefined} isStreaming />);
      }
      expect(document.querySelector("p")?.textContent).toBe("record 087 and 27 from 078.");
      await screen.rerender(<ChatMarkdown text={text} cwd={undefined} />);
      expect(document.querySelector("p")?.textContent).toBe("record 087 and 27 from 078.");
      expect(document.querySelector("code")?.textContent).toBe("27");
      expect(document.querySelector("a")?.getAttribute("href")).toBe("https://example.test/078");
    } finally {
      await screen.unmount();
    }
  });

  it("does not fabricate spaces inside provider-authored words, identifiers, or URLs", async () => {
    const screen = await render(
      <ChatMarkdown
        text="record087 and27 from078. Identifier: `record087`; [from078](https://example.test/from078)."
        cwd={undefined}
      />,
    );
    try {
      expect(document.querySelector("p")?.textContent).toBe(
        "record087 and27 from078. Identifier: record087; from078.",
      );
      expect(document.querySelector("code")?.textContent).toBe("record087");
      expect(document.querySelector("a")?.getAttribute("href")).toBe(
        "https://example.test/from078",
      );
    } finally {
      await screen.unmount();
    }
  });
});
