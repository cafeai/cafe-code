import "../../index.css";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { ClaudeCommandWorkEntry, ProviderSummaryWorkEntry } from "./ProviderOperationWorkEntry";
import { ProviderSummaryDialog } from "./ProviderSummaryDialog";
import type { ClaudeCommandInspection, ProviderPublicSummary } from "./providerOperationVisibility";

async function waitForExpandedPanelGeometry(row: HTMLElement) {
  await vi.waitFor(() => {
    const panel = row.querySelector<HTMLElement>('[data-slot="collapsible-panel"]');
    expect(panel).not.toBeNull();
    const bottom = Math.max(
      ...Array.from(panel!.children, (child) => child.getBoundingClientRect().bottom),
    );
    expect(panel!.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(panel!.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(bottom - 1);
  });
}

describe("inspectable received Claude operation text", () => {
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await mounted?.unmount();
    mounted = undefined;
    await page.viewport(originalViewport.width, originalViewport.height);
  });

  it("keeps command/output collapsed, keyboard accessible, and inert at 430px", async () => {
    const width = 430;
    const inspection: ClaudeCommandInspection = {
      description: "Run focused tests",
      descriptionTruncated: true,
      command: `yarn test --filter=${"long-command".repeat(40)}`,
      commandTruncated: false,
      output: `<img src=x onerror=alert('not executed')>\n${"received output ".repeat(100)}`,
      outputTruncated: true,
      status: "failed",
      startedAt: "2026-10-09T00:00:00.000Z",
      completedAt: "2026-10-09T00:00:02.000Z",
    };
    mounted = await render(
      <div style={{ width, maxWidth: "100%" }}>
        <ClaudeCommandWorkEntry inspection={inspection} exitCode={2} timestampFormat="24-hour" />
      </div>,
    );
    const trigger = page.getByRole("button", { name: "Inspect command: Run focused tests" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger.element().textContent).not.toMatch(/Failed|Exit/);
    expect(document.querySelector("[data-command-inspection-output]")).toBeNull();
    trigger.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Failed", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Exit code 2", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Output truncated to the retained preview.", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Description truncated to the retained preview.", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("Observed duration 2s", { exact: true })).toBeVisible();
    const row = document.querySelector<HTMLElement>("[data-claude-command-inspection]")!;
    await waitForExpandedPanelGeometry(row);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    expect(row.querySelector("img, script")).toBeNull();
    expect(row.querySelector("[data-command-inspection-output]")?.textContent).toBe(
      inspection.output,
    );
    // A received snapshot updates the same open disclosure without provider
    // actions, a second scroll owner, or control/approval surfaces.
    await mounted.rerender(
      <div style={{ width, maxWidth: "100%" }}>
        <ClaudeCommandWorkEntry
          inspection={{
            ...inspection,
            output: "Final received output",
            outputTruncated: false,
            status: "completed",
          }}
          timestampFormat="24-hour"
        />
      </div>,
    );
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Completed", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Final received output", { exact: true })).toBeVisible();
    trigger.element().focus();
    await userEvent.keyboard(" ");
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("expands a streaming summary, updates it in place and folds it once finished", async () => {
    mounted = await render(
      <div style={{ width: 430 }}>
        <ProviderSummaryWorkEntry
          summary={{
            provider: "claudeAgent",
            text: "Checking the repository before editing.",
            truncated: false,
            status: "inProgress",
          }}
        />
      </div>,
    );
    await expect.element(page.getByText("Claude summary", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Checking the repository before editing.", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("Updating…", { exact: true })).toBeVisible();
    // Streaming traces are open so they can be followed live.
    expect(
      document
        .querySelector("[data-provider-public-summary] button")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await mounted.rerender(
      <div style={{ width: 430 }}>
        <ProviderSummaryWorkEntry
          summary={{
            provider: "claudeAgent",
            text: "Checks complete.\nProceeding with the fix.",
            truncated: true,
            status: "completed",
          }}
        />
      </div>,
    );
    // Once finished the trace folds itself away after the auto-collapse delay.
    await vi.advanceTimersByTimeAsync(450);
    vi.useRealTimers();
    await expect
      .poll(() =>
        document.querySelector("[data-provider-public-summary]")?.getAttribute("data-summary-open"),
      )
      .toBe("false");
    await expect.poll(() => document.querySelector("[data-summary-text]")).toBeNull();
    // The reader can reopen it to see the full text.
    await page.getByRole("button", { name: /Claude summary/ }).click();
    await expect
      .element(page.getByText("Summary truncated to the retained preview.", { exact: true }))
      .toBeVisible();
    expect(document.querySelectorAll("[data-summary-text]")).toHaveLength(1);
    expect(document.querySelector("[data-summary-text]")?.textContent).toBe(
      "Checks complete.\nProceeding with the fix.",
    );
    expect(document.querySelector("textarea, input, [contenteditable=true]")).toBeNull();
  });

  it("caps auto-expanded thinking to the latest lines and pops out a live scrollable dialog", async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `Thinking line ${index + 1}`);
    const initialSummary: ProviderPublicSummary = {
      provider: "gemini",
      text: lines.join("\n"),
      truncated: false,
      status: "inProgress",
    };

    function Harness(props: { readonly summary: ProviderPublicSummary }) {
      const [dialogOpen, setDialogOpen] = useState(false);
      return (
        <div style={{ width: 460 }}>
          <ProviderSummaryWorkEntry summary={props.summary} onPopOut={() => setDialogOpen(true)} />
          <ProviderSummaryDialog
            open={dialogOpen}
            summary={props.summary}
            onOpenChange={setDialogOpen}
          />
        </div>
      );
    }

    await page.viewport(640, 480);
    mounted = await render(<Harness summary={initialSummary} />);

    // Auto-expanded inline viewport is height-capped and pinned to the latest lines.
    await expect
      .poll(() =>
        document.querySelector("[data-summary-capped]")?.getAttribute("data-summary-capped"),
      )
      .toBe("true");
    await expect
      .poll(() =>
        document.querySelector("[data-summary-clipped]")?.getAttribute("data-summary-clipped"),
      )
      .toBe("true");
    const inlineViewport = document.querySelector<HTMLElement>("[data-summary-capped]")!;
    expect(inlineViewport.clientHeight).toBeLessThanOrEqual(125);
    expect(inlineViewport.scrollHeight).toBeGreaterThan(inlineViewport.clientHeight);
    expect(inlineViewport.scrollTop).toBeGreaterThan(0);
    expect(inlineViewport.scrollTop + inlineViewport.clientHeight).toBeGreaterThanOrEqual(
      inlineViewport.scrollHeight - 2,
    );

    // Pop out the full live scrollable dialog.
    await page.getByRole("button", { name: "Pop out full thinking", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText("Thinking line 1", { exact: false })).toBeInTheDocument();
    await expect
      .element(dialog.getByText("Thinking line 30", { exact: false }))
      .toBeInTheDocument();

    const dialogScroll = document.querySelector<HTMLElement>("[data-summary-dialog-scroll]")!;
    expect(dialogScroll.scrollHeight).toBeGreaterThan(dialogScroll.clientHeight);
    await expect
      .poll(
        () => dialogScroll.scrollTop + dialogScroll.clientHeight >= dialogScroll.scrollHeight - 2,
      )
      .toBe(true);

    // Scrolling up pauses auto-follow and surfaces "Jump to latest".
    dialogScroll.scrollTop = 0;
    dialogScroll.dispatchEvent(new Event("scroll"));
    const jumpButton = dialog.getByRole("button", { name: "Jump to latest", exact: true });
    await expect.element(jumpButton).toBeVisible();

    // Live updates arrive without yanking the reader back down while scrolled up.
    const updatedSummary: ProviderPublicSummary = {
      ...initialSummary,
      text: [...lines, "Thinking line 31", "Thinking line 32"].join("\n"),
      truncated: true,
    };
    await mounted.rerender(<Harness summary={updatedSummary} />);
    await expect
      .element(dialog.getByText("Thinking line 32", { exact: false }))
      .toBeInTheDocument();
    expect(dialogScroll.textContent).toBe(updatedSummary.text);
    expect(dialogScroll.scrollTop).toBe(0);

    // Clicking "Jump to latest" snaps back to the live tail.
    await jumpButton.click();
    await expect
      .poll(
        () => dialogScroll.scrollTop + dialogScroll.clientHeight >= dialogScroll.scrollHeight - 2,
      )
      .toBe(true);

    // Closing returns cleanly.
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector("[data-provider-summary-dialog]")).toBeNull();
  });
});
