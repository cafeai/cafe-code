import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cafecode/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { ProviderStatusBanner } from "./ProviderStatusBanner";

function makeProvider(id: string, expiresAt: string, checkedAt: string): ServerProvider {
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
      credentialExpiry: { source: "native-result", expiresAt, observedAt: checkedAt },
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
  };
}

let mounted: Awaited<ReturnType<typeof render>> | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  document.body.innerHTML = "";
});

function dayFromNow(days: number) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1_000).toISOString();
}

describe("ProviderStatusBanner credential expiry dismissal", () => {
  it("keeps dismissal across same-deadline polls and reopens on a new deadline or instance", async () => {
    const firstExpiry = dayFromNow(5);
    const secondExpiry = dayFromNow(6);

    mounted = await render(
      <ProviderStatusBanner status={makeProvider("claude-selected", firstExpiry, dayFromNow(0))} />,
    );
    await expect.element(page.getByRole("alert")).toBeVisible();

    await page.getByRole("button", { name: "Dismiss provider status", exact: true }).click();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

    // Subsequent poll updating checkedAt/observedAt for the same deadline stays dismissed.
    await mounted.rerender(
      <ProviderStatusBanner
        status={makeProvider("claude-selected", firstExpiry, dayFromNow(0.01))}
      />,
    );
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

    // A genuinely new deadline or different instance reopens the warning.
    await mounted.rerender(
      <ProviderStatusBanner
        status={makeProvider("claude-selected", secondExpiry, dayFromNow(0.02))}
      />,
    );
    await expect.element(page.getByRole("alert")).toBeVisible();

    await page.getByRole("button", { name: "Dismiss provider status", exact: true }).click();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

    await mounted.rerender(
      <ProviderStatusBanner
        status={makeProvider("claude-other", secondExpiry, dayFromNow(0.02))}
      />,
    );
    await expect.element(page.getByRole("alert")).toBeVisible();
  });
});
