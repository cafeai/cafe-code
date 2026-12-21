import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FollowUpQueueShelf } from "./ChatComposer";

const noop = vi.fn();

describe("FollowUpQueueShelf safety display guards", () => {
  it.each([true, false])(
    "renders Retry delivery gated by canRetryDelivery=%s without offering Send",
    (allowed) => {
      const html = renderToStaticMarkup(
        createElement(FollowUpQueueShelf, {
          items: [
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
          ],
          actionLabel: "Send",
          actionTitle: "Send message",
          onToggleExpanded: noop,
          onAction: noop,
          onRemove: noop,
          onClear: noop,
          onExpandImage: noop,
        }),
      );

      expect(html).toContain("1 steer needs attention");
      expect(html).toContain("Retry delivery");
      expect(html).not.toContain("Waiting for compaction");
      expect(html).not.toContain(">Send<");
      const retryButtonMatch = html.match(
        /<button[^>]*>[^<]*(?:<svg[\s\S]*?<\/svg>)?Retry delivery<\/button>/,
      );
      expect(retryButtonMatch).not.toBeNull();
      if (allowed) {
        expect(retryButtonMatch![0]).not.toContain('disabled=""');
      } else {
        expect(retryButtonMatch![0]).toContain('disabled=""');
      }
    },
  );

  it("renders steering rows with status badge and omits Remove, Clear, and Send controls", () => {
    for (const { deliveryStatus, label } of [
      { deliveryStatus: "sending" as const, label: "Sending" },
      { deliveryStatus: "received" as const, label: "Accepted" },
      { deliveryStatus: "waiting" as const, label: "Waiting" },
      { deliveryStatus: "waiting-for-compaction" as const, label: "Waiting for compaction" },
    ]) {
      const html = renderToStaticMarkup(
        createElement(FollowUpQueueShelf, {
          items: [],
          steeringItems: [
            {
              id: "steer-1",
              preview: "Please check the current progress",
              promptText: "Please check the current progress",
              dispatchedAt: "2026-10-09T12:00:00.000Z",
              deliveryStatus,
            },
          ],
          actionLabel: "Send",
          actionTitle: "Send message",
          onToggleExpanded: noop,
          onAction: noop,
          onRemove: noop,
          onClear: noop,
          onExpandImage: noop,
        }),
      );

      expect(html).toContain(`data-steering-status="${deliveryStatus}"`);
      expect(html).toContain(label);
      expect(html).not.toContain("Remove queued message");
      expect(html).not.toContain(">Clear<");
      expect(html).not.toContain(">Send<");
    }
  });

  it("renders compact-blocked steer retries without Send while preserving Remove", () => {
    const html = renderToStaticMarkup(
      createElement(FollowUpQueueShelf, {
        items: [
          {
            id: "queued-steer-compact",
            preview: "keep going after compact",
            promptText: "keep going after compact",
            images: [],
            queuedAt: "2026-05-27T04:12:04.000Z",
            expanded: false,
            canExpand: false,
            blockedReason: null,
            automaticSteerRetry: { nonSteerableTurnKind: "compact" },
          },
        ],
        actionLabel: "Send",
        actionTitle: "Send message",
        onToggleExpanded: noop,
        onAction: noop,
        onRemove: noop,
        onClear: noop,
        onExpandImage: noop,
      }),
    );

    expect(html).toContain("1 steer waiting for compaction");
    expect(html).toContain("Waiting for compaction");
    expect(html).toContain('aria-label="Remove queued message"');
    expect(html).not.toContain(">Send<");
  });
});
