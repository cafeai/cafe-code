import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cafecode/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderStatusBanner } from "./ProviderStatusBanner";

function makeProvider(id: string, daysFromNow: number): ServerProvider {
  const now = Date.now();
  const iso = (days: number) => new Date(now + days * 24 * 60 * 60 * 1_000).toISOString();
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: id,
    enabled: true,
    installed: true,
    version: "2.1.318",
    status: "ready",
    auth: {
      status: "authenticated",
      credentialExpiry: {
        source: "native-result",
        expiresAt: iso(daysFromNow),
        observedAt: iso(0),
      },
    },
    checkedAt: iso(0),
    models: [],
    slashCommands: [],
    skills: [],
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ProviderStatusBanner credential expiry presentation", () => {
  it("renders a ready Claude session's upcoming expiry banner with dismiss button", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-04T00:00:00.000Z"));
    const selected = makeProvider("claude-selected", 5);
    const other = makeProvider("claude-other", 2);

    const html = renderToStaticMarkup(createElement(ProviderStatusBanner, { status: selected }));
    expect(html).toContain("Claude sign-in may expire soon.");
    expect(html).toContain('aria-label="Dismiss provider status"');
    expect(html).not.toContain(
      new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(
        new Date(other.auth.credentialExpiry!.expiresAt),
      ),
    );
  });

  it("omits the banner when ready without an imminent credential expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-04T00:00:00.000Z"));
    const distant = makeProvider("claude-distant", 15);
    expect(renderToStaticMarkup(createElement(ProviderStatusBanner, { status: distant }))).toBe("");
  });
});
