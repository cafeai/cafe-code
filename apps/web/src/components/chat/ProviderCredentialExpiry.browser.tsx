import "../../index.css";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cafecode/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { applyInterfaceScalePercent } from "../../interfaceScale";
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

it("distinguishes an unverified Claude login from a limit and a rejected login", async () => {
  const root = document.documentElement;
  const previousClass = root.className;
  const previousFont = root.style.fontSize;
  const previousWidth = innerWidth;
  const previousHeight = innerHeight;
  const timeout: ServerProvider = {
    ...makeProvider("claude-selected", dayFromNow(15), dayFromNow(0)),
    displayName: "Work Claude",
    status: "warning",
    auth: { status: "unknown" },
    probePhases: [{ phase: "login-status", outcome: "timeout", durationMs: 8_000 }],
    message: "The Claude sign-in check timed out.",
  };
  try {
    await page.viewport(360, 520);
    mounted = await render(<ProviderStatusBanner status={timeout} />);
    const alert = page.getByRole("alert");
    await expect.element(alert).toBeVisible();
    expect(alert.element().textContent).toContain("Work Claude sign-in not verified");
    expect(alert.element().textContent).toContain(
      "The background check timed out. Cafe will check again.",
    );
    expect(alert.element().textContent).not.toContain("limited");
    for (const dark of [false, true]) {
      root.classList.toggle("dark", dark);
      for (const scale of [80, 130]) {
        applyInterfaceScalePercent(scale);
        const node = alert.element();
        expect(node.scrollWidth).toBeLessThanOrEqual(node.clientWidth);
        const description = node.querySelector('[data-slot="alert-description"]')!;
        expect(description.scrollHeight).toBeLessThanOrEqual(description.clientHeight + 1);
      }
    }
    await page.getByRole("button", { name: "Dismiss provider status", exact: true }).click();
    await mounted.rerender(
      <ProviderStatusBanner status={{ ...timeout, checkedAt: dayFromNow(0.1) }} />,
    );
    await expect.element(alert).not.toBeInTheDocument();
    await mounted.rerender(
      <ProviderStatusBanner
        status={{
          ...timeout,
          status: "error",
          auth: { status: "unauthenticated" },
          message: "Sign in to Claude.",
        }}
      />,
    );
    await expect.element(alert).toBeVisible();
    expect(alert.element().textContent).toContain("Work Claude unavailable");
    expect(alert.element().textContent).toContain("Sign in to Claude.");
  } finally {
    root.className = previousClass;
    root.style.fontSize = previousFont;
    await page.viewport(previousWidth, previousHeight);
  }
});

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
