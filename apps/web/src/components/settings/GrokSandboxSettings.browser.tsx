import "../../index.css";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@cafecode/contracts";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { TooltipProvider } from "../ui/tooltip";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";

const instanceId = ProviderInstanceId.make("grok-personal");
const baseInstance: ProviderInstanceConfig = {
  driver: ProviderDriverKind.make("grok"),
  displayName: "Personal Grok",
  enabled: true,
  accentColor: "#2563eb",
  config: {
    binaryPath: "/test/grok",
    homePath: "/test/grok-home",
    customModels: ["custom-model"],
    extensionSetting: { keep: true },
  },
  environment: [{ name: "XAI_API_KEY", value: "", sensitive: true, valueRedacted: true }],
  defaultModel: "grok-4.6",
  defaultModelOptions: [{ id: "reasoning_effort", value: "high" }],
};

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("grok"),
    enabled: true,
    installed: true,
    version: "1.0.34",
    status: "error",
    auth: { status: "authenticated", email: "test@example.invalid" },
    checkedAt: "2026-09-17T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    sandbox: { status: "unavailable", reason: "container-socket-symlink" },
    ...overrides,
  };
}

let mounted: Awaited<ReturnType<typeof render>> | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

async function mountCard(
  instance: ProviderInstanceConfig = baseInstance,
  provider: ServerProvider = makeProvider(),
) {
  const onUpdate = vi.fn<(next: ProviderInstanceConfig) => void>();
  mounted = await render(
    <TooltipProvider>
      <ProviderInstanceCard
        instanceId={provider.instanceId}
        instance={instance}
        driverOption={DRIVER_OPTION_BY_VALUE[instance.driver]}
        liveProvider={provider}
        isSettingsOpen={false}
        onSettingsOpenChange={vi.fn()}
        isDefaultProvider={false}
        onSetDefaultProvider={vi.fn()}
        onUpdate={onUpdate}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={vi.fn()}
        onFavoriteModelsChange={vi.fn()}
        onModelOrderChange={vi.fn()}
      />
    </TooltipProvider>,
  );
  return onUpdate;
}

describe("Grok sandbox consent in provider settings", () => {
  it("requires explicit confirmation before enabling unsandboxed checks and keeps existing settings intact", async () => {
    const onUpdate = await mountCard();
    await expect.element(page.getByText("Sandbox unavailable", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Use without sandbox", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Use Grok without sandbox?" });
    await expect.element(dialog).toBeVisible();
    expect(onUpdate).not.toHaveBeenCalled();

    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(onUpdate).not.toHaveBeenCalled();

    await page.getByRole("button", { name: "Use without sandbox", exact: true }).click();
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Use without sandbox", exact: true }).click();
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({
      ...baseInstance,
      config: { ...(baseInstance.config as Record<string, unknown>), allowUnsandboxedProbe: true },
    });
    await expect.element(dialog).not.toBeInTheDocument();
    expect(baseInstance.config).not.toHaveProperty("allowUnsandboxedProbe");
  });

  it("revokes consent without changing chat defaults or other instance settings", async () => {
    const instance: ProviderInstanceConfig = {
      ...baseInstance,
      config: { ...(baseInstance.config as Record<string, unknown>), allowUnsandboxedProbe: true },
    };
    const onUpdate = await mountCard(
      instance,
      makeProvider({ status: "ready", sandbox: { status: "not-checked" } }),
    );
    await expect.element(page.getByText("Unsandboxed connection checks enabled")).toBeVisible();
    await page.getByRole("button", { name: "Use protected checks", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Restore protected connection checks?" });
    expect(onUpdate).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Use protected checks", exact: true }).click();
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith({
      ...baseInstance,
      config: { ...(baseInstance.config as Record<string, unknown>), allowUnsandboxedProbe: false },
    });
  });
});
