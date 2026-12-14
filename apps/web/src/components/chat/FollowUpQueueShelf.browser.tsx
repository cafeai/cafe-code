import "../../index.css";

import { page } from "vitest/browser";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { FollowUpQueueShelf } from "./ChatComposer";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
import { applyAppAccentColor, applySidebarAccentColor } from "../../themeAccent";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import {
  createQueuedFollowUpFeedback,
  formatQueuedFollowUpFeedback,
} from "./queuedFollowUpFeedback";

describe("FollowUpQueueShelf", () => {
  it("retranslates retained Cafe queue feedback without submitting or replacing saved input", async () => {
    const previousLocale = getUiLocale();
    setUiLocale("en");
    const feedback = createQueuedFollowUpFeedback({ code: "missing-attachments", count: 2 });
    const onAction = vi.fn();
    const onRemove = vi.fn();
    function RetainedQueue() {
      const locale = useUiLocale();
      return (
        <FollowUpQueueShelf
          items={[
            {
              id: "exact-retry-id",
              preview: "Received user prompt",
              promptText: "Received user prompt",
              images: [],
              queuedAt: "2026-09-09T00:00:00.000Z",
              expanded: true,
              canExpand: true,
              blockedReason: formatQueuedFollowUpFeedback(
                feedback.blockedReason,
                feedback.blockedFeedback,
                locale,
              ),
              canRetryDelivery: false,
              automaticSteerRetry: { nonSteerableTurnKind: "compact" },
            },
          ]}
          actionLabel="Send"
          actionTitle="Send message"
          onToggleExpanded={vi.fn()}
          onAction={onAction}
          onRemove={onRemove}
          onClear={vi.fn()}
          onExpandImage={vi.fn()}
        />
      );
    }
    const screen = await render(<RetainedQueue />);
    try {
      await expect.element(page.getByText(feedback.blockedReason, { exact: true })).toBeVisible();
      const prompt = page.getByLabelText("Queued message prompt");
      const promptNode = prompt.element();
      for (const locale of ["ja", "ko", "en"] as const) {
        setUiLocale(locale);
        const message = formatQueuedFollowUpFeedback(
          feedback.blockedReason,
          feedback.blockedFeedback,
          locale,
        )!;
        await expect.element(page.getByText(message, { exact: true })).toBeVisible();
        expect(document.body.textContent).toContain("Received user prompt");
        expect(promptNode.isConnected).toBe(true);
        expect(onAction).not.toHaveBeenCalled();
        expect(onRemove).not.toHaveBeenCalled();
      }
    } finally {
      await screen.unmount();
      setUiLocale(previousLocale);
    }
  });
  it.each([
    { deliveryStatus: "sending" as const, label: "Sending" },
    { deliveryStatus: "received" as const, label: "Accepted" },
    { deliveryStatus: "waiting" as const, label: "Waiting" },
    { deliveryStatus: "waiting-for-compaction" as const, label: "Waiting for compaction" },
  ])(
    "shows $label beside the exact steering message without resend controls",
    async ({ deliveryStatus, label }) => {
      const screen = await render(
        <div style={{ width: 280 }}>
          <FollowUpQueueShelf
            items={[]}
            steeringItems={[
              {
                id: "message-1",
                preview: "Please check the current progress",
                promptText: "Please check the current progress",
                dispatchedAt: "2026-10-09T12:00:00.000Z",
                deliveryStatus,
              },
            ]}
            actionLabel="Send"
            actionTitle="Send message"
            onToggleExpanded={vi.fn()}
            onAction={vi.fn()}
            onRemove={vi.fn()}
            onClear={vi.fn()}
            onExpandImage={vi.fn()}
          />
        </div>,
      );
      try {
        const status = page.getByRole("status");
        await expect.element(status).toHaveTextContent(label);
        await expect.element(status).toHaveAttribute("data-steering-status", deliveryStatus);
        await expect.element(page.getByRole("button")).not.toBeInTheDocument();
        const row = document.querySelector<HTMLElement>('[data-cafe-followup-steering="true"]')!;
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
        const badge = document.querySelector<HTMLElement>("[data-steering-status]")!;
        expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(
          row.getBoundingClientRect().right,
        );
      } finally {
        await screen.unmount();
      }
    },
  );

  it("gives each blocked row one status line in its tone and keeps its actions", async () => {
    const onAction = vi.fn();
    const row = (id: string, blockedReason: string, blockedTone?: "attention" | "muted") => ({
      id,
      preview: `Prompt ${id}`,
      promptText: `Prompt ${id}`,
      images: [],
      queuedAt: "2026-09-09T00:00:00.000Z",
      expanded: false,
      canExpand: false,
      blockedReason,
      ...(blockedTone ? { blockedTone } : {}),
    });
    const screen = await render(
      <div style={{ width: 280 }}>
        <FollowUpQueueShelf
          items={[
            row("failed", "Selected provider is unavailable or disabled."),
            row("review", "Review this queued follow-up before sending.", "attention"),
            row("held", "Held after Stop. Send it when you're ready.", "muted"),
          ]}
          actionLabel="Send"
          actionTitle="Send message"
          onToggleExpanded={vi.fn()}
          onAction={onAction}
          onRemove={vi.fn()}
          onClear={vi.fn()}
          onExpandImage={vi.fn()}
        />
      </div>,
    );
    try {
      await expect
        .element(page.getByText("Held after Stop. Send it when you're ready.", { exact: true }))
        .toBeVisible();
      const statuses = [...document.querySelectorAll<HTMLElement>("[data-cafe-followup-status]")];
      expect(statuses.map((status) => status.dataset.cafeFollowupStatus)).toEqual([
        "error",
        "attention",
        "muted",
      ]);
      for (const item of document.querySelectorAll<HTMLElement>("[data-cafe-followup-item]")) {
        expect(item.querySelectorAll("[data-cafe-followup-status]")).toHaveLength(1);
        expect(item.scrollWidth).toBeLessThanOrEqual(item.clientWidth);
      }
      const sends = page.getByRole("button", { name: "Send", exact: true });
      await expect.element(sends.nth(2)).toBeEnabled();
      await sends.nth(2).click();
      expect(onAction).toHaveBeenCalledExactlyOnceWith("held");
    } finally {
      await screen.unmount();
    }
  });

  it.each([true, false])("exposes explicit paused retry with allowed=%s", async (allowed) => {
    const onAction = vi.fn();
    const screen = await render(
      <FollowUpQueueShelf
        items={[
          {
            id: "failed-steer",
            preview: "Exact saved input",
            promptText: "Exact saved input",
            images: [],
            queuedAt: "2026-09-09T00:00:00.000Z",
            expanded: false,
            canExpand: false,
            blockedReason: "Delivery paused. Your message and attachments are preserved.",
            canRetryDelivery: allowed,
            automaticSteerRetry: { nonSteerableTurnKind: "compact", dispatchFailed: true },
          },
        ]}
        actionLabel="Send"
        actionTitle="Send message"
        onToggleExpanded={vi.fn()}
        onAction={onAction}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onExpandImage={vi.fn()}
      />,
    );
    try {
      const retry = page.getByRole("button", { name: "Retry delivery" });
      expect(document.body.textContent).toContain("1 steer needs attention");
      expect(document.body.textContent).not.toContain("Waiting for compaction");
      await expect
        .element(page.getByRole("button", { name: "Send", exact: true }))
        .not.toBeInTheDocument();
      if (allowed) {
        await expect.element(retry).toBeEnabled();
        await retry.click();
        expect(onAction).toHaveBeenCalledExactlyOnceWith("failed-steer");
      } else {
        await expect.element(retry).toBeDisabled();
        expect(onAction).not.toHaveBeenCalled();
      }
    } finally {
      await screen.unmount();
    }
  });

  it("renders queue controls and expands bounded prompt details", async () => {
    const onToggleExpanded = vi.fn();
    const onAction = vi.fn();
    const onRemove = vi.fn();
    const onClear = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);

    const screen = await render(
      <FollowUpQueueShelf
        items={[
          {
            id: "queued-1",
            preview: "Short preview",
            promptText: "Full queued prompt\nwith details",
            images: [],
            queuedAt: "2026-05-22T00:00:00.000Z",
            expanded: true,
            canExpand: true,
            blockedReason: null,
          },
        ]}
        actionLabel="Send"
        actionTitle="Cafe Code will send this follow-up as soon as the active turn can accept it."
        onToggleExpanded={onToggleExpanded}
        onAction={onAction}
        onRemove={onRemove}
        onClear={onClear}
        onExpandImage={vi.fn()}
      />,
      { container: host },
    );

    try {
      expect(document.body.textContent ?? "").toContain("1 message queued");
      expect(document.body.textContent ?? "").toContain("Send");
      expect(document.body.textContent ?? "").toContain("Full queued prompt");
      await expect.element(page.getByLabelText("Queued message prompt")).toBeInTheDocument();

      await page.getByText("Send").click();
      expect(onAction).toHaveBeenCalledWith("queued-1");

      await page.getByLabelText("Remove queued message").click();
      expect(onRemove).toHaveBeenCalledWith("queued-1");

      await page.getByText("Clear").click();
      expect(onClear).toHaveBeenCalledOnce();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("does not expose expansion for prompts that fit in the collapsed row", async () => {
    const onToggleExpanded = vi.fn();
    const onAction = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);

    const screen = await render(
      <FollowUpQueueShelf
        items={[
          {
            id: "queued-short",
            preview: "say yes",
            promptText: "say yes",
            images: [],
            queuedAt: "2026-05-22T00:00:00.000Z",
            expanded: true,
            canExpand: false,
            blockedReason: null,
          },
        ]}
        actionLabel="Send"
        actionTitle="Cafe Code will send this follow-up as soon as the active turn can accept it."
        onToggleExpanded={onToggleExpanded}
        onAction={onAction}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onExpandImage={vi.fn()}
      />,
      { container: host },
    );

    try {
      await expect.element(page.getByText("say yes", { exact: true })).toBeInTheDocument();
      await expect.element(page.getByLabelText("Expand queued message")).not.toBeInTheDocument();

      await page.getByText("say yes", { exact: true }).click();
      expect(onToggleExpanded).not.toHaveBeenCalled();
      expect((document.body.textContent ?? "").match(/say yes/g)).toHaveLength(1);

      await page.getByText("Send").click();
      expect(onAction).toHaveBeenCalledWith("queued-short");
      await expect
        .element(page.getByRole("button", { name: "Send" }))
        .toHaveAttribute(
          "title",
          "Cafe Code will send this follow-up as soon as the active turn can accept it.",
        );
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders accepted steers as non-cancelable steering rows", async () => {
    const onRemove = vi.fn();
    const onClear = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);

    const screen = await render(
      <FollowUpQueueShelf
        items={[]}
        steeringItems={[
          {
            id: "steer-1",
            preview: "check whether the design finished",
            promptText: "check whether the design finished",
            dispatchedAt: "2026-05-25T16:05:10.616Z",
          },
        ]}
        actionLabel="Send"
        actionTitle="Cafe Code will send this follow-up as soon as the active turn can accept it."
        onToggleExpanded={vi.fn()}
        onAction={vi.fn()}
        onRemove={onRemove}
        onClear={onClear}
        onExpandImage={vi.fn()}
      />,
      { container: host },
    );

    try {
      expect(document.body.textContent ?? "").toContain("1 message steering");
      expect(document.body.textContent ?? "").toContain("Steering");
      await expect
        .element(page.getByLabelText("Follow-up steering into active turn"))
        .toBeInTheDocument();
      await expect.element(page.getByLabelText("Remove queued message")).not.toBeInTheDocument();
      await expect.element(page.getByText("Clear")).not.toBeInTheDocument();
      expect(onRemove).not.toHaveBeenCalled();
      expect(onClear).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("renders compact-blocked steer retries as automatic steering waits", async () => {
    const onAction = vi.fn();
    const onRemove = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);

    const screen = await render(
      <FollowUpQueueShelf
        items={[
          {
            id: "queued-steer-compact",
            preview: "keep going after compact",
            promptText: "keep going after compact",
            images: [],
            queuedAt: "2026-05-27T04:12:04.000Z",
            expanded: false,
            canExpand: false,
            blockedReason: null,
            automaticSteerRetry: {
              nonSteerableTurnKind: "compact",
            },
          },
        ]}
        actionLabel="Send"
        actionTitle="Cafe Code will send this follow-up as soon as the active turn can accept it."
        onToggleExpanded={vi.fn()}
        onAction={onAction}
        onRemove={onRemove}
        onClear={vi.fn()}
        onExpandImage={vi.fn()}
      />,
      { container: host },
    );

    try {
      expect(document.body.textContent ?? "").toContain("1 steer waiting for compaction");
      expect(document.body.textContent ?? "").toContain("Waiting for compaction");
      await expect
        .element(page.getByLabelText("Queued steer waiting for Codex context compaction"))
        .toBeInTheDocument();
      await expect.element(page.getByText("Send")).not.toBeInTheDocument();

      await page.getByLabelText("Remove queued message").click();
      expect(onRemove).toHaveBeenCalledWith("queued-steer-compact");
      expect(onAction).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("shows a provider-rejected live steer as a preserved queued follow-up", async () => {
    const host = document.createElement("div");
    document.body.append(host);

    const screen = await render(
      <FollowUpQueueShelf
        items={[
          {
            id: "queued-provider-rejection",
            preview: "wrap it up quickly",
            promptText: "wrap it up quickly",
            images: [],
            queuedAt: "2026-08-16T19:44:41.000Z",
            expanded: false,
            canExpand: false,
            blockedReason: null,
            automaticSteerRetry: {
              nonSteerableTurnKind: null,
            },
          },
        ]}
        actionLabel="Send"
        actionTitle="Cafe Code will send this follow-up as soon as the active turn can accept it."
        onToggleExpanded={vi.fn()}
        onAction={vi.fn()}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onExpandImage={vi.fn()}
      />,
      { container: host },
    );

    try {
      expect(document.body.textContent ?? "").toContain("1 follow-up requeued");
      expect(document.body.textContent ?? "").toContain("Requeued");
      await expect
        .element(page.getByLabelText("Follow-up requeued after provider steer rejection"))
        .toBeInTheDocument();
      await expect.element(page.getByText("Send")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("exposes expansion and image previews for queued attachments", async () => {
    const onToggleExpanded = vi.fn();
    const onExpandImage = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);

    const screen = await render(
      <FollowUpQueueShelf
        items={[
          {
            id: "queued-image",
            preview: "short",
            promptText: "short",
            images: [
              {
                type: "image",
                id: "img-1",
                name: "cat.png",
                mimeType: "image/png",
                sizeBytes: 64,
                previewUrl:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
                file: new File(["image"], "cat.png", { type: "image/png" }),
              },
            ],
            queuedAt: "2026-05-22T00:00:00.000Z",
            expanded: true,
            canExpand: true,
            blockedReason: null,
          },
        ]}
        actionLabel="Send"
        actionTitle="Cafe Code will send this follow-up as soon as the active turn can accept it."
        onToggleExpanded={onToggleExpanded}
        onAction={vi.fn()}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onExpandImage={onExpandImage}
      />,
      { container: host },
    );

    try {
      await expect.element(page.getByLabelText("Collapse queued message")).toBeInTheDocument();
      await page.getByLabelText("Preview queued image cat.png").click();
      expect(onExpandImage).toHaveBeenCalledWith({
        images: [{ src: expect.stringContaining("data:image/png;base64,"), name: "cat.png" }],
        index: 0,
      });
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("shows Paused badge and Resume button when paused and invokes onResume", async () => {
    const onResume = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);

    const screen = await render(
      <FollowUpQueueShelf
        paused
        items={[
          {
            id: "queued-paused-1",
            preview: "Follow up after pause",
            promptText: "Follow up after pause",
            images: [],
            queuedAt: "2026-05-22T00:00:00.000Z",
            expanded: false,
            canExpand: false,
            blockedReason: null,
          },
        ]}
        actionLabel="Send"
        actionTitle="Send message"
        onToggleExpanded={vi.fn()}
        onAction={vi.fn()}
        onRemove={vi.fn()}
        onResume={onResume}
        onClear={vi.fn()}
        onExpandImage={vi.fn()}
      />,
      { container: host },
    );

    try {
      const pausedBadge = host.querySelector('[data-cafe-followup-queue-paused="true"]');
      expect(pausedBadge?.textContent).toBe("Paused");
      const resumeButton = page.getByRole("button", { name: "Resume" });
      await expect.element(resumeButton).toBeVisible();
      await resumeButton.click();
      expect(onResume).toHaveBeenCalledTimes(1);

      await screen.rerender(
        <FollowUpQueueShelf
          paused={false}
          items={[
            {
              id: "queued-paused-1",
              preview: "Follow up after pause",
              promptText: "Follow up after pause",
              images: [],
              queuedAt: "2026-05-22T00:00:00.000Z",
              expanded: false,
              canExpand: false,
              blockedReason: null,
            },
          ]}
          actionLabel="Send"
          actionTitle="Send message"
          onToggleExpanded={vi.fn()}
          onAction={vi.fn()}
          onRemove={vi.fn()}
          onResume={onResume}
          onClear={vi.fn()}
          onExpandImage={vi.fn()}
        />,
      );
      expect(host.querySelector('[data-cafe-followup-queue-paused="true"]')).toBeNull();
      await expect.element(page.getByRole("button", { name: "Resume" })).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it.for(["light", "dark"] as const)(
    "derives queue shelf, star dots, and steer button colors from theme accent in %s mode",
    async (theme, context) => {
      const scoped = createScopedBrowserRender(context);
      const root = document.documentElement;
      const wasDark = root.classList.contains("dark");
      const hadNoTransitions = root.classList.contains("no-transitions");
      const previousPrimary = root.style.getPropertyValue("--primary");
      const previousRing = root.style.getPropertyValue("--ring");
      const previousSidebarAccent = root.style.getPropertyValue("--cafe-sidebar-accent");

      root.classList.toggle("dark", theme === "dark");
      root.classList.add("no-transitions");

      try {
        await scoped.render(
          <FollowUpQueueShelf
            items={[
              {
                id: "queued-accent-1",
                preview: "Respect the active color scheme",
                promptText: "Respect the active color scheme",
                images: [],
                queuedAt: "2026-05-22T00:00:00.000Z",
                expanded: false,
                canExpand: false,
                blockedReason: null,
              },
            ]}
            actionLabel="Send"
            actionTitle="Send message"
            onToggleExpanded={vi.fn()}
            onAction={vi.fn()}
            onRemove={vi.fn()}
            onClear={vi.fn()}
            onExpandImage={vi.fn()}
          />,
        );

        const shelf = document.querySelector<HTMLElement>('[data-cafe-followup-queue="true"]')!;
        const sendButton = page.getByRole("button", { name: "Send", exact: true });
        const clearButton = page.getByRole("button", { name: "Clear", exact: true });
        const sendElement = sendButton.element() as HTMLButtonElement;

        const readShelfAndHover = async (accent: string) => {
          applySidebarAccentColor(accent);
          applyAppAccentColor(accent, theme);

          await scoped.run(() => clearButton.hover());
          const unhoveredStyle = getComputedStyle(sendElement);
          const unhoveredColor = unhoveredStyle.color;
          const unhoveredBackgroundColor = unhoveredStyle.backgroundColor;

          const shelfBackground = getComputedStyle(shelf).backgroundImage;
          const starsBackground = getComputedStyle(shelf, "::before").backgroundImage;
          const sheenBackground = getComputedStyle(shelf, "::after").backgroundImage;

          await scoped.run(() => sendButton.hover());
          const hoveredStyle = getComputedStyle(sendElement);
          const hoverColor = hoveredStyle.color;
          const hoverBackgroundColor = hoveredStyle.backgroundColor;

          return {
            shelfBackground,
            starsBackground,
            sheenBackground,
            unhoveredColor,
            unhoveredBackgroundColor,
            hoverColor,
            hoverBackgroundColor,
          };
        };

        const red = await readShelfAndHover("#e66e6c");
        const green = await readShelfAndHover("#24b373");

        expect(red.shelfBackground).not.toBe("none");
        expect(red.starsBackground).not.toBe("none");
        expect(red.sheenBackground).not.toBe("none");
        expect(green.shelfBackground).not.toBe("none");
        expect(green.starsBackground).not.toBe("none");
        expect(green.sheenBackground).not.toBe("none");

        expect(red.shelfBackground).not.toBe(green.shelfBackground);
        expect(red.starsBackground).not.toBe(green.starsBackground);
        expect(red.sheenBackground).not.toBe(green.sheenBackground);

        expect(red.hoverColor).not.toBe(red.unhoveredColor);
        expect(red.hoverBackgroundColor).not.toBe(red.unhoveredBackgroundColor);
        expect(red.hoverBackgroundColor).not.toBe("rgba(0, 0, 0, 0)");

        expect(green.hoverColor).not.toBe(green.unhoveredColor);
        expect(green.hoverBackgroundColor).not.toBe(green.unhoveredBackgroundColor);
        expect(green.hoverBackgroundColor).not.toBe("rgba(0, 0, 0, 0)");

        expect(red.hoverColor).not.toBe(green.hoverColor);
        expect(red.hoverBackgroundColor).not.toBe(green.hoverBackgroundColor);
      } finally {
        await scoped.cleanup();
        root.classList.toggle("dark", wasDark);
        root.classList.toggle("no-transitions", hadNoTransitions);
        if (previousPrimary) root.style.setProperty("--primary", previousPrimary);
        else root.style.removeProperty("--primary");
        if (previousRing) root.style.setProperty("--ring", previousRing);
        else root.style.removeProperty("--ring");
        if (previousSidebarAccent) {
          root.style.setProperty("--cafe-sidebar-accent", previousSidebarAccent);
        } else {
          root.style.removeProperty("--cafe-sidebar-accent");
        }
      }
    },
  );
});
