import "../../index.css";
import {
  EnvironmentId,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  type ProviderSecurityReport,
  type ProviderSecurityResult,
} from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { AxiomSecurityControl, axiomSecurityLabel } from "./AxiomSecurityControl";

const fixture = vi.hoisted(() => ({ subscribe: vi.fn(), refresh: vi.fn(), migration: vi.fn() }));
vi.mock("../../environments/runtime", () => ({
  requireEnvironmentConnection: () => ({
    client: {
      orchestration: { astreaMigration: fixture.migration },
      server: {
        subscribeProviderSecurity: fixture.subscribe,
        refreshProviderSecurity: fixture.refresh,
      },
    },
  }),
}));
vi.mock("../../lib/copyToClipboard", () => ({
  copyTextToClipboard: vi.fn(() => Promise.resolve()),
}));
const input = {
  instanceId: ProviderInstanceId.make("axiom-personal"),
  threadId: ThreadId.make("axiom-chat"),
  runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001"),
  modelId: "test-model",
};
const props = {
  environmentId: EnvironmentId.make("local"),
  input,
  connected: true,
  idle: true,
  nativeStorage: true,
};
const report = (): ProviderSecurityReport => {
  const now = Math.floor(Date.now() / 1000);
  return {
    runtimeId: input.runtimeId,
    modelId: input.modelId,
    providerId: "tinfoil",
    observedAt: new Date().toISOString(),
    attestation: { state: "verified" },
    reply: { state: "none" },
    evidence: {
      status: { state: "verified" },
      modelId: input.modelId,
      providerId: "tinfoil",
      attestationProtocol: "tinfoil-snp-sigstore-v1",
      e2eeProtocol: "tinfoil-ehbp-v1",
      e2eeEncryptionVersion: 1,
      trustPolicyVersion: "fixture-policy",
      verifiedAtUnixSeconds: now,
      hardExpiresAtUnixSeconds: now + 240,
      modelKeyFingerprint: "a".repeat(64),
      checks: [{ name: "SNP router", passed: true, detail: "Synthetic router evidence" }],
      providerClaims: [],
    },
  };
};
const publish = (value: ProviderSecurityReport | null) =>
  (fixture.subscribe.mock.calls.at(-1)![1] as (result: ProviderSecurityResult) => void)({
    report: value,
  });
const originalLocale = getUiLocale();
beforeEach(() => {
  setUiLocale("en");
  fixture.subscribe.mockReset().mockReturnValue(vi.fn());
  fixture.refresh.mockReset();
  fixture.migration.mockReset();
});
afterEach(() => {
  setUiLocale(originalLocale);
  vi.clearAllMocks();
});

describe("AstreaAI composer attestation inspector", () => {
  it("reviews this chat without migrating until the user confirms the exact local inventory", async () => {
    const target = {
      instanceId: input.instanceId,
      threadId: input.threadId,
      contentScope: "active-account",
    };
    const counts = { messageCount: 2, eventCount: 7, attachmentCount: 1 };
    fixture.migration
      .mockResolvedValueOnce({ ...counts, state: "ready", confirmation: "review-token" })
      .mockResolvedValueOnce({ ...counts, state: "migrated" });
    await render(<AxiomSecurityControl {...props} migrationTarget={target} input={null} />);
    await page.getByRole("button", { name: "Verification unavailable" }).click();
    expect(fixture.migration).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Review local history" }).click();
    await expect.poll(() => fixture.migration.mock.calls.length).toBe(1);
    expect(fixture.migration).toHaveBeenCalledExactlyOnceWith({ ...target, action: "preview" });
    const migrate = page.getByRole("button", { name: "Move to AstreaAI" });
    await expect.element(migrate).toBeDisabled();
    await page.getByRole("checkbox", { name: /I agree to remove/ }).click();
    await migrate.click();
    await expect.poll(() => fixture.migration.mock.calls.length).toBe(2);
    expect(fixture.migration).toHaveBeenLastCalledWith({
      ...target,
      action: "migrate",
      confirmation: "review-token",
    });
    await expect
      .element(page.getByText(/Cafe Code removed the reviewed local history/))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
  });
  it("shows scoped evidence, opens without a provider call, copies only public evidence and restores focus", async () => {
    await render(<AxiomSecurityControl {...props} />);
    await expect.poll(() => fixture.subscribe.mock.calls.length).toBe(1);
    const value = report();
    publish(value);
    const trigger = page.getByRole("button", { name: "Attestation verified", exact: true });
    await trigger.click();
    await expect.element(page.getByRole("dialog", { name: "AstreaAI verification" })).toBeVisible();
    await expect
      .element(
        page.getByText(
          "AstreaAI encrypts new chat content and drafts. Cafe Code keeps project and thread metadata. Earlier local copies may remain. External tools have their own data policies.",
          { exact: true },
        ),
      )
      .toBeVisible();
    setUiLocale("ja");
    await expect
      .element(page.getByText(/新しいチャットの内容と下書きを暗号化します/))
      .toBeVisible();
    setUiLocale("ko");
    await expect.element(page.getByText(/새 채팅 내용과 초안을 암호화합니다/)).toBeVisible();
    setUiLocale("en");
    await expect.element(page.getByText("SNP router", { exact: true })).toBeVisible();
    expect(fixture.refresh).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Copy public report" }).click();
    expect(copyTextToClipboard).toHaveBeenCalledWith(JSON.stringify(value.evidence, null, 2));
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
  });
  it("requires explicit current-model consent and keeps degraded evidence separate from reply authentication", async () => {
    await render(<AxiomSecurityControl {...props} />);
    await expect.poll(() => fixture.subscribe.mock.calls.length).toBe(1);
    publish({
      ...report(),
      attestation: { state: "outdated" },
      providerId: "near",
      evidence: null,
    });
    await page.getByRole("button", { name: "Attestation needs review" }).click();
    const accept = page.getByRole("button", { name: "Accept outdated TEE", exact: true });
    await expect.element(accept).toBeDisabled();
    const degraded = {
      ...report(),
      attestation: { state: "degraded" as const },
      providerId: "near",
      evidence: {
        ...report().evidence!,
        status: { state: "degraded" as const },
        providerId: "near",
      },
    };
    fixture.refresh.mockResolvedValue({ report: degraded });
    await page.getByRole("checkbox").click();
    await accept.click();
    await expect.poll(() => fixture.refresh.mock.calls.length).toBe(1);
    expect(fixture.refresh).toHaveBeenCalledWith({ ...input, acceptOutdatedTee: true });
    await expect
      .element(page.getByText("Degraded attestation", { exact: true }).first())
      .toBeVisible();
    expect(axiomSecurityLabel(degraded, Math.floor(Date.now() / 1000))).not.toBe("Reply verified");
    const expired = report();
    expect(axiomSecurityLabel(expired, expired.evidence!.hardExpiresAtUnixSeconds)).toBe(
      "Report needs refresh",
    );
    expect(
      axiomSecurityLabel(
        { ...expired, reply: { state: "verified", turnId: "turn", modelId: input.modelId } },
        expired.evidence!.hardExpiresAtUnixSeconds,
      ),
    ).toBe("Reply verified");
    expect(
      axiomSecurityLabel(
        { ...expired, reply: { state: "incomplete" } },
        Math.floor(Date.now() / 1000),
      ),
    ).toBe("Reply not verified");
  });
  it("rejects retired callbacks and clears evidence across account/runtime changes and disconnect", async () => {
    const mounted = await render(<AxiomSecurityControl {...props} />);
    await expect.poll(() => fixture.subscribe.mock.calls.length).toBe(1);
    const old = fixture.subscribe.mock.calls[0]![1] as (result: ProviderSecurityResult) => void;
    old({ report: report() });
    await expect.element(page.getByRole("button", { name: "Attestation verified" })).toBeVisible();
    await mounted.rerender(
      <AxiomSecurityControl
        {...props}
        input={{ ...input, instanceId: ProviderInstanceId.make("another-account") }}
      />,
    );
    old({ report: report() });
    await expect
      .element(page.getByRole("button", { name: "Verification unavailable" }))
      .toBeVisible();
    await mounted.rerender(<AxiomSecurityControl {...props} connected={false} />);
    await expect
      .element(page.getByRole("button", { name: "Verification unavailable" }))
      .toBeVisible();
  });
  it("discards a report for another native model or runtime", async () => {
    await render(<AxiomSecurityControl {...props} />);
    await expect.poll(() => fixture.subscribe.mock.calls.length).toBe(1);
    publish({ ...report(), modelId: "another-model" });
    await expect
      .element(page.getByRole("button", { name: "Verification unavailable" }))
      .toBeVisible();
    publish({
      ...report(),
      runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000002"),
    });
    await expect
      .element(page.getByRole("button", { name: "Verification unavailable" }))
      .toBeVisible();
  });
  it("revokes checkbox consent when the report or connection scope changes", async () => {
    const mounted = await render(<AxiomSecurityControl {...props} />);
    await expect.poll(() => fixture.subscribe.mock.calls.length).toBe(1);
    const outdated: ProviderSecurityReport = {
      ...report(),
      providerId: "near",
      attestation: { state: "outdated" },
      evidence: null,
    };
    publish(outdated);
    await page.getByRole("button", { name: "Attestation needs review" }).click();
    await page.getByRole("checkbox").click();
    await expect
      .element(page.getByRole("button", { name: "Accept outdated TEE", exact: true }))
      .toBeEnabled();
    await mounted.rerender(<AxiomSecurityControl {...props} connected={false} />);
    await mounted.rerender(<AxiomSecurityControl {...props} />);
    await expect.poll(() => fixture.subscribe.mock.calls.length).toBe(2);
    publish(outdated);
    await expect.element(page.getByRole("checkbox")).not.toBeChecked();
    await expect
      .element(page.getByRole("button", { name: "Accept outdated TEE", exact: true }))
      .toBeDisabled();
    expect(fixture.refresh).not.toHaveBeenCalled();
  });
});
