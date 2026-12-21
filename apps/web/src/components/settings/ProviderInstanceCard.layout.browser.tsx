vi.mock("../../environments/workspaceApi", () => ({
  ensureWorkspaceApi: () => api.ensureLocalApi(),
}));
vi.mock("../../environments/runtime", () => ({
  requireEnvironmentConnection: () => api.ensureLocalApi(),
}));
import "../../index.css";

import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerProviderAccountRateLimits,
} from "@cafecode/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";

import { applyInterfaceScalePercent } from "../../interfaceScale";
import { TooltipProvider } from "../ui/tooltip";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";

const api = vi.hoisted(() => ({
  dataProfile: undefined as "production" | "debug" | undefined,
  providerDataProfiles: {} as Record<
    string,
    { scope: "profile-local" | "shared" | "unconfigured"; nativeHome?: string }
  >,
  ensureLocalApi: vi.fn(() => {
    throw new Error("Layout fixtures must not contact a provider or redeem usage resets");
  }),
}));
vi.mock("../../rpc/serverState", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../rpc/serverState")>();
  return {
    ...original,
    useServerConfig: () =>
      api.dataProfile
        ? {
            dataProfile: api.dataProfile,
            providerDataProfiles: api.providerDataProfiles,
            environment: { platform: { os: "unknown" } },
          }
        : null,
  };
});
vi.mock("../../localApi", () => ({ ensureLocalApi: api.ensureLocalApi }));

const checkedAt = "2026-09-29T00:00:00.000Z";
const bucket = {
  limitId: "codex",
  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
  secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 1_800_500_000 },
};

function accountQuota(): ServerProviderAccountRateLimits {
  return {
    checkedAt,
    rateLimits: bucket,
    rateLimitResetCredits: { availableCount: 0 },
  };
}

function cardFixture(kind: "minimal" | "login") {
  const displayName = kind === "login" ? "Login Codex" : "Personal Codex";
  const instanceId = ProviderInstanceId.make(`codex-${kind}`);
  const instance: ProviderInstanceConfig = {
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    config: {},
    environment: [],
  };
  const provider: ServerProvider = {
    instanceId,
    driver: instance.driver,
    enabled: true,
    installed: true,
    version: "0.163.0",
    status: "ready",
    auth:
      kind === "login"
        ? { status: "unauthenticated" }
        : {
            status: "authenticated",
            type: "chatgpt",
            label: "ChatGPT Pro (Max) Subscription",
          },
    ...(kind === "login" ? {} : { accountRateLimits: accountQuota() }),
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
  };
  return {
    kind,
    displayName,
    instanceId,
    instance,
    provider,
    onSettingsOpenChange: vi.fn<(open: boolean) => void>(),
    onSetDefaultProvider: vi.fn<(next: boolean) => void>(),
    onUpdate: vi.fn<(next: ProviderInstanceConfig) => void>(),
    onRestartRuntime: vi.fn<() => void>(),
    onLogIn: vi.fn<() => void>(),
  };
}

let mounted: Awaited<ReturnType<typeof render>> | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  host?.remove();
  host = undefined;
  applyInterfaceScalePercent(undefined);
  expect(api.ensureLocalApi).not.toHaveBeenCalled();
  api.ensureLocalApi.mockClear();
  api.dataProfile = undefined;
  api.providerDataProfiles = {};
});

async function mountCards(
  width: number,
  scale: number,
  fixtures = [cardFixture("minimal"), cardFixture("login")],
) {
  await page.viewport(width === 520 ? 1200 : width, 1000);
  applyInterfaceScalePercent(scale);
  host = document.createElement("div");
  host.style.width = `${width}px`;
  document.body.append(host);
  const content = () => (
    <TooltipProvider>
      {fixtures.map((fixture) => (
        <ProviderInstanceCard
          key={fixture.instanceId}
          instanceId={fixture.instanceId}
          instance={fixture.instance}
          driverOption={DRIVER_OPTION_BY_VALUE[fixture.instance.driver]}
          liveProvider={fixture.provider}
          isSettingsOpen={false}
          onSettingsOpenChange={fixture.onSettingsOpenChange}
          isDefaultProvider={fixture.kind !== "minimal"}
          onSetDefaultProvider={fixture.onSetDefaultProvider}
          onUpdate={fixture.onUpdate}
          onRestartRuntime={fixture.kind === "minimal" ? undefined : fixture.onRestartRuntime}
          onLogIn={fixture.kind === "login" ? fixture.onLogIn : undefined}
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onModelOrderChange={vi.fn()}
        />
      ))}
    </TooltipProvider>
  );
  mounted = await render(content(), { container: host });
  return { fixtures, host, rerender: () => mounted!.rerender(content()) };
}

it("replaces cached signed-in identity with Not signed in and exposes Log in after rejection, while hiding email by default", async () => {
  const fixture = cardFixture("login");
  fixture.provider = {
    ...fixture.provider,
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", email: "stale-login@example.invalid" },
  };
  const screen = await mountCards(520, 100, [fixture]);
  await expect.element(page.getByText("Authenticated as", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("stale-login@example.invalid", { exact: true }))
    .not.toBeInTheDocument();
  const emailToggle = page.getByRole("button", { name: "Toggle account email visibility" });
  await emailToggle.click();
  await expect
    .element(page.getByText("stale-login@example.invalid", { exact: true }))
    .toBeVisible();
  await emailToggle.click();
  await expect
    .element(page.getByText("stale-login@example.invalid", { exact: true }))
    .not.toBeInTheDocument();

  fixture.provider = { ...fixture.provider, status: "error", auth: { status: "unauthenticated" } };
  await screen.rerender();
  await expect.element(page.getByText("Not signed in", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Authenticated as", { exact: true })).not.toBeInTheDocument();
  await expect
    .element(page.getByText("stale-login@example.invalid", { exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  expect(fixture.onLogIn).toHaveBeenCalledTimes(1);
  expect(api.ensureLocalApi).not.toHaveBeenCalled();
});

it("requires an explicit Debug native-state sharing choice and keeps it out of Production", async () => {
  api.dataProfile = "debug";
  const fixture = cardFixture("minimal");
  const privateHome = "fixture-private-debug-provider-home";
  api.providerDataProfiles[fixture.instanceId] = { scope: "unconfigured", nativeHome: privateHome };
  const card = (instance: ProviderInstanceConfig) => (
    <TooltipProvider>
      <ProviderInstanceCard
        instanceId={fixture.instanceId}
        instance={instance}
        driverOption={DRIVER_OPTION_BY_VALUE[fixture.instance.driver]}
        liveProvider={fixture.provider}
        isSettingsOpen
        onSettingsOpenChange={fixture.onSettingsOpenChange}
        isDefaultProvider={false}
        onSetDefaultProvider={fixture.onSetDefaultProvider}
        onUpdate={fixture.onUpdate}
        onRestartRuntime={fixture.onRestartRuntime}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={vi.fn()}
        onFavoriteModelsChange={vi.fn()}
        onModelOrderChange={vi.fn()}
      />
    </TooltipProvider>
  );
  mounted = await render(card(fixture.instance));
  await page.getByRole("tab", { name: "Advanced", exact: true }).click();
  const sharing = page.getByRole("switch", {
    name: "Allow shared native provider state",
    exact: true,
  });
  await expect.element(sharing).not.toBeChecked();
  await expect.element(page.getByText("Private Debug native home", { exact: true })).toBeVisible();
  await expect.element(page.getByText(privateHome, { exact: true })).toBeVisible();
  await expect.element(page.getByText("Debug-only opt-in:", { exact: false })).toBeVisible();
  await sharing.click();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith({
    ...fixture.instance,
    debugStateSharing: true,
  });
  await mounted.rerender(card({ ...fixture.instance, debugStateSharing: true }));
  await expect.element(sharing).toBeChecked();
  await sharing.click();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith({
    ...fixture.instance,
    debugStateSharing: false,
  });
  api.dataProfile = "production";
  await mounted.rerender(card(fixture.instance));
  await expect.element(sharing).not.toBeInTheDocument();
  expect(fixture.onRestartRuntime).not.toHaveBeenCalled();
});

it("validates and clears the Codex account context default without runtime writes or restart", async () => {
  const fixture = cardFixture("minimal");
  const instance = { ...fixture.instance, config: { maxConcurrentSubagents: 6 } };
  const card = (current: ProviderInstanceConfig) => (
    <TooltipProvider>
      <ProviderInstanceCard
        instanceId={fixture.instanceId}
        instance={current}
        driverOption={DRIVER_OPTION_BY_VALUE[fixture.instance.driver]}
        liveProvider={fixture.provider}
        isSettingsOpen
        onSettingsOpenChange={fixture.onSettingsOpenChange}
        isDefaultProvider={false}
        onSetDefaultProvider={fixture.onSetDefaultProvider}
        onUpdate={fixture.onUpdate}
        onRestartRuntime={fixture.onRestartRuntime}
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={vi.fn()}
        onFavoriteModelsChange={vi.fn()}
        onModelOrderChange={vi.fn()}
      />
    </TooltipProvider>
  );
  mounted = await render(card(instance));
  const input = page.getByRole("spinbutton", {
    name: "Default context window (tokens)",
    exact: true,
  });
  const blur = () =>
    page.getByRole("heading", { name: `${fixture.displayName} settings`, exact: true }).click();
  await input.fill("500000");
  await blur();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      defaultCodexContextWindowOverride: 500_000,
      config: { maxConcurrentSubagents: 6 },
    }),
  );
  await mounted.rerender(card({ ...instance, defaultCodexContextWindowOverride: 500_000 }));
  fixture.onUpdate.mockClear();
  for (const value of ["0", "1.5", "9007199254740992"]) {
    await input.fill(value);
    await blur();
    expect(fixture.onUpdate).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Enter a positive whole token count within the supported numeric range.");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
  }
  await input.fill("");
  await blur();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith(
    expect.not.objectContaining({
      defaultCodexContextWindowOverride: expect.anything(),
    }),
  );
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  expect(fixture.onRestartRuntime).not.toHaveBeenCalled();
  expect(api.ensureLocalApi).not.toHaveBeenCalled();
});
