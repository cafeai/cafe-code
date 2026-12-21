import "../index.css";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderUsageResetResult,
  type ServerProvider,
} from "@cafecode/contracts";
import {
  ProviderUsageResetButton,
  type RequestProviderUsageReset,
} from "./ProviderUsageResetButton";

const confirmationId = "00000000-0000-4000-8000-000000000001";
function provider(usedPercent = 96, secondaryUsedPercent = 50): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex-personal"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Personal Codex",
    enabled: true,
    installed: true,
    version: "0.153.4",
    status: "ready",
    checkedAt: "2026-09-09T00:00:00.000Z",
    auth: { status: "authenticated", type: "chatgpt", email: "user@example.test" },
    models: [],
    skills: [],
    slashCommands: [],
    accountRateLimits: {
      checkedAt: "2026-09-09T00:00:00.000Z",
      rateLimits: {
        primary: { usedPercent, windowDurationMins: 300 },
        secondary: { usedPercent: secondaryUsedPercent, windowDurationMins: 10_080 },
      },
      rateLimitResetCredits: { availableCount: 2, credits: null },
    },
  };
}
function preview(): ProviderUsageResetResult {
  return {
    rateLimits: provider().accountRateLimits!,
    confirmationId,
    outcome: null,
    retrying: false,
  };
}

describe("ProviderUsageResetButton (mocked account only)", () => {
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = undefined;
  });

  it("only reads on opening and cancellation when availability is positive", async () => {
    const request = vi.fn<RequestProviderUsageReset>().mockResolvedValue(preview());
    mounted = await render(<ProviderUsageResetButton provider={provider()} request={request} />);
    await page.getByRole("button", { name: "Redeem reset", exact: true }).click();
    await expect.element(page.getByText("2 usage limit resets available")).toBeVisible();
    await expect
      .element(page.getByText("This spends one of your earned resets", { exact: false }))
      .toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(request.mock.calls).toEqual([[{ action: "preview", instanceId: "codex-personal" }]]);
  });

  it("requires confirmation, prevents repeated clicks, and renders authoritative usage", async () => {
    let resolve!: (value: ProviderUsageResetResult) => void;
    const request = vi
      .fn<RequestProviderUsageReset>()
      .mockResolvedValueOnce(preview())
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
    mounted = await render(<ProviderUsageResetButton provider={provider()} request={request} />);
    await page.getByRole("button", { name: "Redeem reset", exact: true }).click();
    await page.getByRole("button", { name: "Redeem 1 reset", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Redeem 1 reset", exact: true }))
      .toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    resolve({
      ...preview(),
      outcome: "reset",
      rateLimits: {
        ...provider(0, 0).accountRateLimits!,
        rateLimitResetCredits: { availableCount: 1 },
      },
    });
    await expect.element(page.getByText("Your usage limit reset was redeemed.")).toBeVisible();
    await expect.element(page.getByText("1 usage limit reset available")).toBeVisible();
    expect(request.mock.calls[1]).toEqual([
      { action: "redeem", instanceId: "codex-personal", confirmationId },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("reuses the confirmation after a lost response and keeps the original account/transport", async () => {
    const request = vi
      .fn<RequestProviderUsageReset>()
      .mockResolvedValueOnce(preview())
      .mockRejectedValueOnce(new Error("lost ACK"))
      .mockResolvedValueOnce({ ...preview(), outcome: "alreadyRedeemed" });
    const otherRequest = vi.fn<RequestProviderUsageReset>();
    mounted = await render(<ProviderUsageResetButton provider={provider()} request={request} />);
    await page.getByRole("button", { name: "Redeem reset", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Redeem 1 reset", exact: true }))
      .toBeEnabled();
    await mounted.rerender(
      <ProviderUsageResetButton
        provider={{ ...provider(), instanceId: ProviderInstanceId.make("codex-work") }}
        request={otherRequest}
      />,
    );
    await page.getByRole("button", { name: "Redeem 1 reset", exact: true }).click();
    await page.getByRole("button", { name: "Retry same reset", exact: true }).click();
    await expect
      .element(page.getByText("This reset was already redeemed.", { exact: false }))
      .toBeVisible();
    expect(request.mock.calls[1]).toEqual(request.mock.calls[2]);
    expect(otherRequest).not.toHaveBeenCalled();
  });

  it("shows noCredit without offering a second spend", async () => {
    const request = vi
      .fn<RequestProviderUsageReset>()
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce({ ...preview(), outcome: "noCredit" });
    mounted = await render(<ProviderUsageResetButton provider={provider()} request={request} />);
    await page.getByRole("button", { name: "Redeem reset", exact: true }).click();
    await page.getByRole("button", { name: "Redeem 1 reset", exact: true }).click();
    await expect.element(page.getByRole("heading", { name: "Usage reset result" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Redeem 1 reset", exact: true }))
      .not.toBeInTheDocument();
  });

  it("disables redemption when a fresh read has zero or unknown credits", async () => {
    const request = vi.fn<RequestProviderUsageReset>().mockResolvedValue({
      ...preview(),
      confirmationId: null,
      rateLimits: { ...preview().rateLimits!, rateLimitResetCredits: { availableCount: 0 } },
    });
    mounted = await render(<ProviderUsageResetButton provider={provider()} request={request} />);
    await page.getByRole("button", { name: "Redeem reset", exact: true }).click();
    await expect
      .element(page.getByText("You have no earned resets available.", { exact: false }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Redeem 1 reset", exact: true }))
      .not.toBeInTheDocument();
  });

  it("can refresh an expired confirmation without attempting another redemption", async () => {
    const request = vi
      .fn<RequestProviderUsageReset>()
      .mockResolvedValueOnce(preview())
      .mockRejectedValueOnce({
        _tag: "ProviderUsageResetError",
        message: "This reset confirmation expired. Reopen the dialog.",
      })
      .mockResolvedValueOnce({
        ...preview(),
        confirmationId: "00000000-0000-4000-8000-000000000002",
      });
    mounted = await render(<ProviderUsageResetButton provider={provider()} request={request} />);
    await page.getByRole("button", { name: "Redeem reset", exact: true }).click();
    await page.getByRole("button", { name: "Redeem 1 reset", exact: true }).click();
    await expect
      .element(page.getByText("This reset confirmation expired.", { exact: false }))
      .toBeVisible();
    await page.getByRole("button", { name: "Check availability", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Redeem 1 reset", exact: true }))
      .toBeEnabled();
    expect(request.mock.calls.map(([input]) => input.action)).toEqual([
      "preview",
      "redeem",
      "preview",
    ]);
  });
});
