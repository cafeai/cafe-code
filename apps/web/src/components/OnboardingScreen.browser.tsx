import "../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@cafecode/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@cafecode/contracts/settings";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";

const fixture = vi.hoisted(() => ({
  config: null as Pick<
    ServerConfig,
    "providers" | "settings" | "providerInstallCapabilities"
  > | null,
  listeners: new Set<() => void>(),
  refresh: vi.fn(async () => {}),
  install: vi.fn(async () => ({ providers: [] })),
  login: vi.fn(async () => ({
    instanceId: "codex",
    provider: "codex",
    command: "codex login",
    message: "Opened",
    outcome: "started" as const,
  })),
  updateSettings: vi.fn(),
  theme: "dark" as "system" | "light" | "dark",
  setTheme: vi.fn(),
}));

// Native host identity is fixed before imports. Only server/settings projection
// and outbound actions are synthetic; status, titlebar hooks and CSS are real.
vi.mock("../env", () => ({ isElectron: true }));
vi.mock("../rpc/serverState", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useServerConfig: () =>
      useSyncExternalStore(
        (listener) => {
          fixture.listeners.add(listener);
          return () => fixture.listeners.delete(listener);
        },
        () => fixture.config,
      ),
  };
});
vi.mock("../hooks/useSettings", () => ({
  useSettings: (select: (settings: UnifiedSettings) => unknown) => select(DEFAULT_UNIFIED_SETTINGS),
  useUpdateSettings: () => ({ updateSettings: fixture.updateSettings }),
}));
vi.mock("../hooks/useTheme", () => ({
  useTheme: () => ({ theme: fixture.theme, resolvedTheme: "dark", setTheme: fixture.setTheme }),
  usePrimaryResolvedTheme: () => "dark",
}));
vi.mock("../localApi", () => ({
  ensureLocalApi: () => ({
    server: {
      refreshProviders: fixture.refresh,
      installProvider: fixture.install,
      loginProvider: fixture.login,
    },
    shell: { openExternal: vi.fn(async () => {}) },
  }),
  readLocalApi: () => null,
}));

import { applyInterfaceScalePercent } from "../interfaceScale";
import { OnboardingScreen } from "./OnboardingScreen";

const originalLocale = getUiLocale();
let mounted: Awaited<ReturnType<typeof render>> | undefined;

beforeEach(async () => {
  fixture.config = { providers: [], settings: DEFAULT_SERVER_SETTINGS };
  vi.clearAllMocks();
  setUiLocale("en");
  applyInterfaceScalePercent(100);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await page.viewport(1100, 900);
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  applyInterfaceScalePercent(100);
  setUiLocale(originalLocale);
  vi.restoreAllMocks();
});

async function openProviders() {
  mounted = await render(<OnboardingScreen />);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect.element(page.getByRole("heading", { name: "Connect a provider" })).toBeVisible();
}

function publishConfig(config: NonNullable<typeof fixture.config>) {
  fixture.config = config;
  for (const listener of fixture.listeners) listener();
}

describe("onboarding provider status", () => {
  it("offers one-click managed install, displays live progress phases, and handles unconfigured Gemini", async () => {
    await openProviders();
    const codexMissing: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      checkedAt: "2026-10-15T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      installCapabilities: { canInstall: true, strategy: "managed" },
    };
    publishConfig({
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [codexMissing],
      providerInstallCapabilities: {
        [ProviderDriverKind.make("codex")]: { canInstall: true, strategy: "managed" },
        [ProviderDriverKind.make("gemini")]: { canInstall: true, strategy: "managed" },
      },
    });

    const providerCard = (name: string) =>
      page.getByRole("listitem").filter({
        has: page.getByRole("heading", { name, exact: true }),
      });
    const codexCard = providerCard("Codex");
    const geminiCard = providerCard("Gemini");
    await expect.element(geminiCard.getByText("Not set up", { exact: true })).toBeVisible();
    await expect
      .element(geminiCard.getByRole("button", { name: "Install", exact: true }))
      .toBeVisible();
    await codexCard.getByRole("button", { name: "Install", exact: true }).click();
    expect(fixture.install).toHaveBeenCalledWith({
      provider: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
    });

    publishConfig({
      ...fixture.config!,
      providers: [
        {
          ...codexMissing,
          installState: {
            status: "running",
            phase: "downloading",
            targetVersion: "0.179.0",
            startedAt: "2026-10-15T00:00:01.000Z",
            finishedAt: null,
            message: "Downloading v0.179.0…",
          },
        },
      ],
    });
    await expect
      .element(codexCard.getByText("Downloading v0.179.0…", { exact: true }))
      .toBeVisible();

    publishConfig({
      ...fixture.config!,
      providers: [
        {
          ...codexMissing,
          installed: true,
          version: "0.179.0",
          status: "warning",
          runtimeSource: "managed",
          auth: { status: "unauthenticated" },
          authActions: { login: true },
          installState: {
            status: "succeeded",
            phase: "activating",
            targetVersion: "0.179.0",
            startedAt: "2026-10-15T00:00:01.000Z",
            finishedAt: "2026-10-15T00:00:10.000Z",
            message: "Installed v0.179.0.",
          },
        },
      ],
    });
    await expect.element(codexCard.getByText("Managed", { exact: true })).toBeVisible();
    await expect
      .element(codexCard.getByRole("button", { name: "Log in", exact: true }))
      .toBeVisible();
  });
});
