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
  type ServerProviderDataProfile,
} from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";

import { applyInterfaceScalePercent } from "../../interfaceScale";
import { TooltipProvider } from "../ui/tooltip";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";

const api = vi.hoisted(() => ({
  dataProfile: undefined as "production" | "debug" | undefined,
  providerDataProfiles: {} as Record<string, ServerProviderDataProfile>,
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

const privateEmail = `${"private-account".repeat(10)}@example.invalid`;
const creditBalance = "123456789012345678901234567890.0000001234";
const longName = `Research ${"UnbrokenProviderName".repeat(10)}`;
const checkedAt = "2026-09-29T00:00:00.000Z";
const bucket = {
  limitId: "codex",
  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
  secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 1_800_500_000 },
};

function accountQuota(multiple: boolean, realistic: boolean): ServerProviderAccountRateLimits {
  return {
    checkedAt,
    rateLimits: bucket,
    ...(multiple
      ? {
          rateLimitsByLimitId: {
            codex: bucket,
            research: {
              ...bucket,
              limitId: "research",
              limitName: "Research quota",
              credits: {
                hasCredits: true,
                unlimited: false,
                balance: realistic ? "120.000" : creditBalance,
              },
              ...(realistic ? { spendControlReached: false } : {}),
            },
            extended: {
              ...bucket,
              limitId: "extended",
              limitName: "Extended quota",
              credits: { hasCredits: true, unlimited: true, balance: null },
            },
          },
        }
      : {}),
    rateLimitResetCredits: { availableCount: 0 },
  };
}

function cardFixture(kind: "minimal" | "multiple" | "login", realistic: boolean) {
  const displayName =
    kind === "multiple"
      ? realistic
        ? "Research Codex"
        : longName
      : kind === "login"
        ? "Login Codex"
        : "Personal Codex";
  const instanceId = ProviderInstanceId.make(
    kind === "multiple" && !realistic
      ? `codex-${"long-instance-id-".repeat(3)}account`
      : `codex-${kind}`,
  );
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
            ...(kind === "multiple"
              ? { email: realistic ? "researcher@example.invalid" : privateEmail }
              : {}),
          },
    ...(kind === "multiple"
      ? {
          message: realistic
            ? "Account ready"
            : `Account detail: ${"unbroken-auth-detail".repeat(12)}`,
        }
      : {}),
    ...(kind === "login"
      ? {}
      : { accountRateLimits: accountQuota(kind === "multiple", realistic) }),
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
    onDelete: vi.fn<() => void>(),
    onRunUpdate: undefined as (() => void) | undefined,
  };
}

function usageResetCardFixture(availableCount: 1 | 0 | null | undefined) {
  const fixture = cardFixture("multiple", true);
  const availabilityId =
    availableCount === undefined ? "omitted" : availableCount === null ? "null" : availableCount;
  const instanceId = ProviderInstanceId.make(`codex-reset-${availabilityId}`);
  const accountRateLimits: ServerProviderAccountRateLimits = {
    checkedAt,
    rateLimits: {
      ...bucket,
      // Only the weekly window is low. A positive account-wide reset count
      // should make the action available without inventing per-window credits
      // or requiring the otherwise healthy primary window to be exhausted.
      secondary: { ...bucket.secondary, usedPercent: 99 },
    },
    ...(availableCount === undefined
      ? {}
      : { rateLimitResetCredits: availableCount === null ? null : { availableCount } }),
  };
  return {
    ...fixture,
    instanceId,
    provider: {
      ...fixture.provider,
      instanceId,
      auth: { ...fixture.provider.auth, email: privateEmail },
      accountRateLimits,
    },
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
  realistic = false,
  fixtures = [
    cardFixture("minimal", realistic),
    cardFixture("multiple", realistic),
    cardFixture("login", realistic),
  ],
) {
  // The middle width deliberately lives inside a large desktop viewport.
  // A viewport breakpoint would miss narrow cards in a settings column.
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
          onDelete={fixture.kind === "multiple" ? fixture.onDelete : undefined}
          onRunUpdate={fixture.onRunUpdate}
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

it("replaces cached signed-in identity with Not signed in and exposes Log in after rejection", async () => {
  const fixture = cardFixture("login", true);
  fixture.provider = {
    ...fixture.provider,
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", email: "stale-login@example.invalid" },
  };
  const screen = await mountCards(520, 100, true, [fixture]);
  await expect.element(page.getByText("Authenticated as", { exact: true })).toBeVisible();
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

it.each(["debug", "production"] as const)(
  "dispatches a qualified Claude update in %s",
  async (profile) => {
    api.dataProfile = profile;
    const onRunUpdate = vi.fn();
    const fixture = cardFixture("minimal", true);
    fixture.onRunUpdate = onRunUpdate;
    fixture.instance = { ...fixture.instance, driver: ProviderDriverKind.make("claudeAgent") };
    fixture.provider = {
      ...fixture.provider,
      driver: fixture.instance.driver,
      version: "2.1.301",
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "2.1.301",
        latestVersion: "2.1.302",
        checkedAt,
        canUpdate: true,
        updateCommand: "claude update",
        message: "Install the update now or review provider settings.",
      },
    };
    await mountCards(700, 100, true, [fixture]);
    await page
      .getByRole("button", { name: "Update available — view details", exact: true })
      .click();
    await expect
      .element(
        page.getByText("Install the update now or review provider settings.", { exact: true }),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Update now", exact: true }))
      .toBeEnabled();
    expect(onRunUpdate).not.toHaveBeenCalled();
    if (profile === "debug" && import.meta.env.VITE_PROVIDER_SCREENSHOTS === "1") {
      const wasDark = document.documentElement.classList.contains("dark");
      document.documentElement.classList.add("dark");
      try {
        await page.screenshot({
          element: document.querySelector<HTMLElement>('[data-slot="popover-popup"]')!,
          path: "../../../../../.explorations/claude-provider-minimal/debug-update.png",
        });
      } finally {
        if (!wasDark) document.documentElement.classList.remove("dark");
      }
    }
    await expect.element(page.getByText("claude update", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Update now", exact: true }).click();
    expect(onRunUpdate).toHaveBeenCalledTimes(1);
    expect(fixture.onRestartRuntime).not.toHaveBeenCalled();
  },
);

function expectNoHorizontalOverflow(element: HTMLElement) {
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
}

function openAccountCard(fixture: ReturnType<typeof cardFixture>) {
  return (instance: ProviderInstanceConfig) => (
    <TooltipProvider>
      <ProviderInstanceCard
        instanceId={fixture.instanceId}
        instance={instance}
        driverOption={DRIVER_OPTION_BY_VALUE[instance.driver]}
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
}

it("shows the private Gemini profile and shared tool home without offering to switch sign-ins", async () => {
  api.dataProfile = "debug";
  const fixture = cardFixture("minimal", true);
  const driver = ProviderDriverKind.make("gemini");
  fixture.instanceId = ProviderInstanceId.make("gemini");
  fixture.instance = { driver, nativeHomeMode: "private", debugStateSharing: true };
  fixture.provider = { ...fixture.provider, driver, instanceId: fixture.instanceId };
  const card = openAccountCard(fixture);
  const nativeHome = "fixture-gemini-profile";
  api.providerDataProfiles[fixture.instanceId] = {
    scope: "profile-local",
    nativeHome,
    toolHome: "user",
  };
  mounted = await render(card(fixture.instance));
  await page.getByRole("tab", { name: "Advanced", exact: true }).click();
  await expect.element(page.getByText(nativeHome, { exact: true })).toBeVisible();
  const toolHome = page.getByText(/Git and other shell tools/);
  await expect.element(toolHome).toBeVisible();
  const sharing = page.getByRole("switch", { name: "Allow shared native provider state" });
  await expect.element(sharing).not.toBeInTheDocument();
  expect(fixture.onUpdate).not.toHaveBeenCalled();

  // An older remote server may still select its terminal login for this card.
  api.providerDataProfiles[fixture.instanceId] = { scope: "shared" };
  await mounted.rerender(card(fixture.instance));
  await expect.element(toolHome).not.toBeInTheDocument();
  await expect.element(sharing).toBeChecked();
  await sharing.click();
  expect(fixture.onUpdate).toHaveBeenCalledExactlyOnceWith({
    ...fixture.instance,
    debugStateSharing: false,
  });
});

it("requires an explicit Debug native-state sharing choice and keeps it out of Production", async () => {
  api.dataProfile = "debug";
  const fixture = cardFixture("minimal", true);
  const privateHome = "fixture-private-debug-provider-home";
  api.providerDataProfiles[fixture.instanceId] = { scope: "unconfigured", nativeHome: privateHome };
  const card = openAccountCard(fixture);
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

it("shows one merged subagent limit and migrates a legacy runtime value only on edit", async () => {
  const fixture = cardFixture("minimal", true);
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
  const input = page.getByRole("spinbutton", { name: "Subagents at once", exact: true });
  // Reading shows the legacy runtime value and warns that saving moves it.
  await expect.element(input).toHaveValue(6);
  await expect
    .element(page.getByText(/Saving moves this out of the runtime settings/))
    .toBeVisible();
  expect(fixture.onUpdate).not.toHaveBeenCalled();
  await input.fill("12");
  await page.getByRole("heading", { name: `${fixture.displayName} settings`, exact: true }).click();
  // One update stores the account default and removes the legacy key, so
  // the two stored limits can no longer disagree.
  expect(fixture.onUpdate).toHaveBeenLastCalledWith(
    expect.objectContaining({ defaultMaxConcurrentSubagents: 12, config: {} }),
  );
  // Mirror the settings acknowledgement before testing reset: an unchanged
  // blank value is deliberately not an update in the shared blur editor.
  await mounted.rerender(card({ ...instance, config: {}, defaultMaxConcurrentSubagents: 12 }));
  await expect
    .element(page.getByText(/Saving moves this out of the runtime settings/))
    .not.toBeInTheDocument();
  fixture.onUpdate.mockClear();
  await input.fill("65");
  await page.getByRole("heading", { name: `${fixture.displayName} settings`, exact: true }).click();
  expect(fixture.onUpdate).not.toHaveBeenCalled();
  await input.fill("");
  await page.getByRole("heading", { name: `${fixture.displayName} settings`, exact: true }).click();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ defaultMaxConcurrentSubagents: expect.anything() }),
  );
  expect(fixture.onRestartRuntime).not.toHaveBeenCalled();
});

it("validates Codex context and after-reply defaults without runtime writes or restart", async () => {
  const fixture = cardFixture("minimal", true);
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
  // A manual runtime setting suppresses the account preference. Editing the
  // latter must neither clear the former nor reset the account's window.
  const account = {
    ...instance,
    defaultCodexContextWindowOverride: 500_000,
    config: { ...instance.config, autoCompactTokenLimit: 300_000 },
  };
  await mounted.rerender(card(account));
  const group = page.getByRole("group", { name: "Compact after final replies" });
  await expect
    .element(
      group.getByText(
        "Your manual token limit takes priority. A chat can still set a custom percentage.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await group.getByText("Native", { exact: true }).click();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith({ ...account, defaultCodexPostTurnPercent: 0 });
  await mounted.rerender(card({ ...account, defaultCodexPostTurnPercent: 0 }));
  await group.getByText("Custom", { exact: true }).click();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith({
    ...account,
    defaultCodexPostTurnPercent: 50,
  });
  await mounted.rerender(card({ ...account, defaultCodexPostTurnPercent: 50 }));
  const percent = group.getByRole("spinbutton", { name: "Context used (%)" });
  fixture.onUpdate.mockClear();
  await percent.fill("0");
  await blur();
  expect(fixture.onUpdate).not.toHaveBeenCalled();
  await expect.element(percent).toHaveAttribute("aria-invalid", "true");
  await percent.fill("80");
  await blur();
  expect(fixture.onUpdate).toHaveBeenCalledExactlyOnceWith({
    ...account,
    defaultCodexPostTurnPercent: 80,
  });
  await mounted.rerender(card({ ...account, defaultCodexPostTurnPercent: 80 }));
  await group.getByText("50% default", { exact: true }).click();
  expect(fixture.onUpdate).toHaveBeenLastCalledWith(account);
  expect(fixture.onRestartRuntime).not.toHaveBeenCalled();
  expect(api.ensureLocalApi).not.toHaveBeenCalled();
});

it("keeps runtime settings in the Advanced tab with the reload warning", async () => {
  const fixture = cardFixture("minimal", true);
  const instance = {
    ...fixture.instance,
    config: { homePath: "/test/codex-home", binaryPath: "codex" },
  };
  mounted = await render(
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
        hiddenModels={[]}
        favoriteModels={[]}
        modelOrder={[]}
        onHiddenModelsChange={vi.fn()}
        onFavoriteModelsChange={vi.fn()}
        onModelOrderChange={vi.fn()}
      />
    </TooltipProvider>,
  );
  const trigger = page.getByRole("tab", { name: "Advanced", exact: true });
  await expect.element(trigger).toHaveAttribute("aria-selected", "false");
  await expect
    .element(page.getByRole("textbox", { name: "Codex home folder" }))
    .not.toBeInTheDocument();
  await trigger.click();
  await expect.element(trigger).toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByText("Saving these reloads the account and can end active chats."))
    .toBeVisible();
  await expect
    .element(page.getByRole("textbox", { name: "Codex home folder" }))
    .toHaveValue("/test/codex-home");
  // The legacy runtime limit is merged into Defaults → Subagents at once.
  await expect
    .element(page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("textbox", { name: "VARIABLE_NAME" }))
    .not.toBeInTheDocument();
  // The bundled runtime is Windows-only, so a server that did not report
  // Windows hides the Runtime choice.
  await expect.element(page.getByText("Runtime", { exact: true })).not.toBeInTheDocument();
  expect(fixture.onUpdate).not.toHaveBeenCalled();
});

function expectContentSizedQuotaWindow(quotaWindow: HTMLElement) {
  expect(quotaWindow).toBeVisible();
  expect(quotaWindow.scrollWidth).toBeLessThanOrEqual(quotaWindow.clientWidth + 1);
}

function expectControlsWithinHeader(card: HTMLElement, inline: boolean) {
  const header = card.querySelector<HTMLElement>("[data-provider-card-header]")!;
  const actions = card.querySelector<HTMLElement>("[data-provider-card-actions]")!;
  const details = card.querySelector<HTMLElement>("[data-provider-card-details]")!;
  const identity = header.firstElementChild!;
  const headerBounds = header.getBoundingClientRect();
  const actionsBounds = actions.getBoundingClientRect();
  const detailsBounds = details.getBoundingClientRect();
  const identityBounds = identity.getBoundingClientRect();

  expect(header.contains(actions)).toBe(true);
  expect(header.contains(details)).toBe(false);
  expect(actionsBounds.bottom).toBeLessThanOrEqual(headerBounds.bottom + 1);
  expect(detailsBounds.top).toBeGreaterThanOrEqual(headerBounds.bottom);
  if (inline) {
    expect(identityBounds.right).toBeLessThanOrEqual(actionsBounds.left + 1);
  } else {
    expect(actionsBounds.top).toBeGreaterThanOrEqual(identityBounds.bottom);
  }

  const controls = Array.from(actions.querySelectorAll<HTMLElement>("button, [role='switch']"));
  for (const [index, control] of controls.entries()) {
    const bounds = control.getBoundingClientRect();
    expect(bounds.width).toBeGreaterThan(0);
    expect(bounds.height).toBeGreaterThan(0);
    expect(bounds.left).toBeGreaterThanOrEqual(headerBounds.left - 1);
    expect(bounds.right).toBeLessThanOrEqual(headerBounds.right + 1);
    expect(bounds.top).toBeGreaterThanOrEqual(headerBounds.top - 1);
    expect(bounds.bottom).toBeLessThanOrEqual(headerBounds.bottom + 1);
    for (const sibling of controls.slice(index + 1)) {
      const other = sibling.getBoundingClientRect();
      const horizontalIntersection =
        Math.min(bounds.right, other.right) - Math.max(bounds.left, other.left);
      const verticalIntersection =
        Math.min(bounds.bottom, other.bottom) - Math.max(bounds.top, other.top);
      expect(horizontalIntersection <= 1 || verticalIntersection <= 1).toBe(true);
    }
  }
  for (const element of [card, header, actions, details]) expectNoHorizontalOverflow(element);
}

describe("Provider instance card layout", () => {
  it.each([320, 520, 1152].flatMap((width) => [100].map((scale) => ({ width, scale }))))(
    "keeps eligible reset actions in the header without a quota spacer at $width px / $scale% scale",
    async ({ width, scale }) => {
      const availabilities = [1, 0, null, undefined] as const;
      const { fixtures, host } = await mountCards(
        width,
        scale,
        true,
        availabilities.map(usageResetCardFixture),
      );
      const cards = Array.from(host.querySelectorAll<HTMLElement>("[data-provider-card]"));
      expect(cards).toHaveLength(availabilities.length);
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const quotaGaps: number[] = [];

      for (const [index, card] of cards.entries()) {
        expectControlsWithinHeader(card, card.clientWidth >= 32 * rem);
        const actions = card.querySelector<HTMLElement>("[data-provider-card-actions]")!;
        const details = card.querySelector<HTMLElement>("[data-provider-card-details]")!;
        const auth = details.firstElementChild!;
        const quota = card.querySelector<HTMLElement>("[data-account-quota]")!;
        const quotaScroll = card.querySelector<HTMLElement>("[data-account-quota-scroll]")!;
        const resetButton = Array.from(card.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Redeem reset",
        );
        if (availabilities[index] === 1) {
          expect(resetButton).toBeDefined();
          expect(actions.contains(resetButton!)).toBe(true);
          expect(quota.contains(resetButton!)).toBe(false);
        } else {
          expect(resetButton).toBeUndefined();
        }

        // Measure the first quota facts, not the outer quota container: an
        // action rendered above those facts can leave an empty full-width row
        // even when the container itself has the correct authentication gap.
        // These cards differ only in reset availability, so that gap must be
        // independent of whether a reset action is visible or unavailable.
        const quotaGap =
          quotaScroll.getBoundingClientRect().top - auth.getBoundingClientRect().bottom;
        quotaGaps.push(quotaGap);
        expect(quotaGap).toBeGreaterThanOrEqual(0);
        expect(quotaGap).toBeLessThanOrEqual(0.5 * rem + 1);
        expect(quota.dataset.accountQuotaLayout).toBe("settings");

        const windows = Array.from(
          quota.querySelectorAll<HTMLElement>("[data-account-quota-window]"),
        );
        expect(windows).toHaveLength(2);
        for (const quotaWindow of windows) expectContentSizedQuotaWindow(quotaWindow);
        const percentages = Array.from(quota.querySelectorAll("span"))
          .map((span) => span.textContent)
          .filter((text) => /^\d+(?:\.\d+)?% left$/.test(text ?? ""));
        expect(percentages).toEqual(["75% left", "1% left"]);
        const resetCount = Array.from(quota.querySelectorAll("p")).find((element) =>
          element.textContent?.startsWith("Usage limit resets available:"),
        );
        const availableCount = availabilities[index];
        if (typeof availableCount === "number") {
          expect(resetCount?.textContent).toBe(`Usage limit resets available: ${availableCount}`);
          expect(quota.lastElementChild).toBe(resetCount);
          expect(quotaScroll.contains(resetCount!)).toBe(false);
          expect(resetCount!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
            quotaScroll.getBoundingClientRect().bottom - 1,
          );
        } else {
          expect(resetCount).toBeUndefined();
        }
        for (const element of [quota, quotaScroll]) expectNoHorizontalOverflow(element);
        expect(card.textContent).not.toContain(privateEmail);
        expect(card.innerHTML).not.toContain(privateEmail);
        expect(fixtures[index]!.onUpdate).not.toHaveBeenCalled();
      }
      expect(Math.max(...quotaGaps) - Math.min(...quotaGaps)).toBeLessThanOrEqual(1);
      expectNoHorizontalOverflow(host);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
      await expect
        .element(page.getByRole("button", { name: "Redeem reset", exact: true }))
        .toBeVisible();

      // The extra reset control must not cover the usual controls when the
      // action row wraps. Only injected callbacks are invoked here; opening
      // the reset preview would cross the provider-I/O boundary of this suite.
      const eligible = fixtures[0]!;
      await page
        .getByRole("button", { name: `Open ${eligible.displayName} settings`, exact: true })
        .first()
        .click();
      expect(eligible.onSettingsOpenChange).toHaveBeenCalledExactlyOnceWith(true);
      const actions = page
        .getByRole("button", { name: `More actions for ${eligible.displayName}`, exact: true })
        .first();
      await actions.click();
      await page
        .getByRole("menuitem", {
          name: `Clear ${eligible.displayName} as default provider`,
          exact: true,
        })
        .click();
      expect(eligible.onSetDefaultProvider).toHaveBeenCalledExactlyOnceWith(false);
      await actions.click();
      await page
        .getByRole("menuitem", { name: `Restart ${eligible.displayName} runtime`, exact: true })
        .click();
      expect(eligible.onRestartRuntime).toHaveBeenCalledOnce();
      await page
        .getByRole("switch", { name: `Enable ${eligible.displayName}`, exact: true })
        .first()
        .click();
      expect(eligible.onUpdate).toHaveBeenCalledExactlyOnceWith({
        ...eligible.instance,
        enabled: false,
      });
      expect(api.ensureLocalApi).not.toHaveBeenCalled();
    },
  );

  it.each([320, 1152])(
    "keeps reset-only windows full-width without inventing utilization at %s px",
    async (width) => {
      const fixture = cardFixture("minimal", true);
      const resetOnlyFixture = {
        ...fixture,
        provider: {
          ...fixture.provider,
          accountRateLimits: {
            checkedAt,
            rateLimits: {
              primary: { windowDurationMins: 300, resetsAt: 1_800_000_000 },
              secondary: { usedPercent: null, windowDurationMins: 10_080, resetsAt: 1_800_500_000 },
            },
            rateLimitResetCredits: { availableCount: 0 },
          },
        },
      };
      const { host } = await mountCards(width, 100, true, [resetOnlyFixture]);
      const quota = host.querySelector<HTMLElement>("[data-account-quota]")!;
      expect(quota.dataset.accountQuotaLayout).toBe("settings");
      const windows = quota.querySelectorAll<HTMLElement>("[data-account-quota-window]");
      expect(windows).toHaveLength(2);
      for (const [index, quotaWindow] of Array.from(windows).entries()) {
        const reset = quotaWindow.querySelector("p")!;
        expect(reset.textContent).toMatch(index === 0 ? /^5h reset:/ : /^7d reset:/);
        expect(quotaWindow.querySelector("span")).toBeNull();
        expect(quotaWindow.textContent).not.toMatch(/% left/);
        expectNoHorizontalOverflow(quotaWindow);
      }
      const resetCount = page
        .getByText("Usage limit resets available: 0", { exact: true })
        .element();
      expect(quota.querySelector("[data-account-quota-scroll]")!.contains(resetCount)).toBe(false);
      expect(fixture.onUpdate).not.toHaveBeenCalled();
      expectNoHorizontalOverflow(host);
    },
  );

  it("keeps wrapped controls interactive without provider I/O or exposing email by default", async () => {
    const { fixtures, host } = await mountCards(320, 130);
    const [minimal, multiple, login] = fixtures;
    const emailToggle = page.getByRole("button", { name: "Toggle account email visibility" });
    await expect.element(page.getByText(privateEmail, { exact: true })).not.toBeInTheDocument();
    await emailToggle.click();
    await expect.element(page.getByText(privateEmail, { exact: true })).toBeVisible();
    for (const card of host.querySelectorAll<HTMLElement>("[data-provider-card]"))
      expectControlsWithinHeader(card, false);
    await emailToggle.click();
    await expect.element(page.getByText(privateEmail, { exact: true })).not.toBeInTheDocument();

    await page
      .getByRole("button", { name: `Open ${minimal!.displayName} settings`, exact: true })
      .click();
    expect(minimal!.onSettingsOpenChange).toHaveBeenCalledExactlyOnceWith(true);
    await page
      .getByRole("button", { name: `More actions for ${minimal!.displayName}`, exact: true })
      .click();
    await page
      .getByRole("menuitem", {
        name: `Set ${minimal!.displayName} as default provider`,
        exact: true,
      })
      .click();
    expect(minimal!.onSetDefaultProvider).toHaveBeenCalledExactlyOnceWith(true);
    const more = page.getByRole("button", {
      name: `More actions for ${multiple!.displayName}`,
      exact: true,
    });
    await more.click();
    await page
      .getByRole("menuitem", {
        name: `Clear ${multiple!.displayName} as default provider`,
        exact: true,
      })
      .click();
    expect(multiple!.onSetDefaultProvider).toHaveBeenCalledExactlyOnceWith(false);
    await more.click();
    await page
      .getByRole("menuitem", { name: `Restart ${multiple!.displayName} runtime`, exact: true })
      .click();
    expect(multiple!.onRestartRuntime).toHaveBeenCalledOnce();
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    expect(login!.onLogIn).toHaveBeenCalledOnce();
    await more.click();
    await page
      .getByRole("menuitem", {
        name: `Delete provider instance ${multiple!.instanceId}`,
        exact: true,
      })
      .click();
    expect(multiple!.onDelete).toHaveBeenCalledOnce();
    await page.getByRole("switch", { name: `Enable ${login!.displayName}`, exact: true }).click();
    expect(login!.onUpdate).toHaveBeenCalledExactlyOnceWith({ ...login!.instance, enabled: false });
    expect(minimal!.onUpdate).not.toHaveBeenCalled();
    expect(multiple!.onUpdate).not.toHaveBeenCalled();
    expect(api.ensureLocalApi).not.toHaveBeenCalled();
  });
});
