import "../../index.css";

import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cafecode/contracts";
import { EnvironmentId } from "@cafecode/contracts";
import { createModelCapabilities } from "@cafecode/shared/model";
import type { CDPSession } from "@vitest/browser-playwright";
import { cdp, page, userEvent } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { ProviderModelPicker } from "./ProviderModelPicker";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import type { ModelEsque } from "./providerIconUtils";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@cafecode/contracts/settings";
import { __resetLocalApiForTests } from "../../localApi";
import { applyInterfaceScalePercent } from "../../interfaceScale";

// Mock the environments/runtime module to provide a mock primary environment connection
vi.mock("../../environments/runtime", () => {
  const primaryConnection = {
    kind: "primary" as const,
    knownEnvironment: {
      id: "environment-local",
      label: "Local environment",
      source: "manual" as const,
      environmentId: EnvironmentId.make("environment-local"),
      target: {
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      },
    },
    environmentId: EnvironmentId.make("environment-local"),
    client: {
      server: {
        getConfig: vi.fn(),
        updateSettings: vi.fn().mockResolvedValue(undefined),
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn().mockResolvedValue(undefined),
      },
    },
    ensureBootstrapped: async () => undefined,
    reconnect: async () => undefined,
    dispose: async () => undefined,
  };

  return {
    getEnvironmentHttpBaseUrl: () => "http://localhost:3000",
    resolveEnvironmentHttpUrl: (input: { readonly pathname: string }) =>
      new URL(input.pathname, "http://localhost:3000").toString(),
    ensureEnvironmentConnectionBootstrapped: async () => undefined,
    getPrimaryEnvironmentConnection: () => primaryConnection,
    readEnvironmentConnection: () => primaryConnection,
    requireEnvironmentConnection: () => primaryConnection,
    resetEnvironmentServiceForTests: vi.fn(),
    startEnvironmentConnectionService: vi.fn(),
    subscribeEnvironmentConnections: () => () => {},
  };
});

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

const TEST_PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.116.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "gpt-5-codex",
        name: "GPT-5 Codex",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("reasoningEffort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
            ]),
            booleanDescriptor("fastMode", "Fast Mode"),
          ],
        }),
      },
      {
        slug: "gpt-5.3-codex",
        name: "GPT-5.3 Codex",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("reasoningEffort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
            ]),
            booleanDescriptor("fastMode", "Fast Mode"),
          ],
        }),
      },
    ],
  },
  {
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("effort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
              { id: "max", label: "max" },
            ]),
            booleanDescriptor("thinking", "Thinking"),
          ],
        }),
      },
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("effort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
              { id: "max", label: "max" },
            ]),
            booleanDescriptor("thinking", "Thinking"),
          ],
        }),
      },
      {
        slug: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("effort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
            ]),
            booleanDescriptor("thinking", "Thinking"),
          ],
        }),
      },
    ],
  },
];

const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

function buildCodexProvider(models: ServerProvider["models"]): ServerProvider {
  return {
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.116.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    models,
    slashCommands: [],
    skills: [],
  };
}

async function mountPicker(props: {
  activeInstanceId?: ProviderInstanceId;
  model: string;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  providers?: ReadonlyArray<ServerProvider>;
  compact?: boolean;
  withQuota?: boolean;
  onRequestModelsRefresh?: (instanceId: ProviderInstanceId) => void;
}) {
  const host = document.createElement("div");
  document.body.append(host);
  const onInstanceModelChange = vi.fn();
  const onRequestModelsRefresh = props.onRequestModelsRefresh ?? vi.fn();
  const providers = props.providers ?? TEST_PROVIDERS;
  const instanceEntries = sortProviderInstanceEntries(deriveProviderInstanceEntries(providers));
  const activeInstanceId = props.activeInstanceId ?? CODEX_INSTANCE_ID;
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    DEFAULT_UNIFIED_SETTINGS,
    providers,
    activeInstanceId,
    props.model,
  );
  const screen = await render(
    <ProviderModelPicker
      activeInstanceId={activeInstanceId}
      quotaEnvironment={
        props.withQuota
          ? { environmentId: EnvironmentId.make("environment-local"), connected: true }
          : undefined
      }
      model={props.model}
      lockedProvider={props.lockedProvider}
      lockedContinuationGroupKey={props.lockedContinuationGroupKey ?? null}
      instanceEntries={instanceEntries}
      modelOptionsByInstance={modelOptionsByInstance}
      {...(props.compact !== undefined ? { compact: props.compact } : {})}
      onRequestModelsRefresh={onRequestModelsRefresh}
      onInstanceModelChange={onInstanceModelChange}
    />,
    { container: host },
  );

  return {
    host,
    onInstanceModelChange,
    onRequestModelsRefresh,
    cleanup: async () => {
      await screen.unmount();
      host.remove();
    },
  };
}

function getModelPickerListElement() {
  const modelPickerList = document.querySelector<HTMLElement>(".model-picker-list");
  expect(modelPickerList).not.toBeNull();
  return modelPickerList!;
}

function getModelPickerListText() {
  return getModelPickerListElement().textContent ?? "";
}

function getVisibleModelNames() {
  return Array.from(getModelPickerListElement().querySelectorAll<HTMLDivElement>("div.font-medium"))
    .map((element) => element.textContent?.replace(/New$/u, "").trim() ?? "")
    .filter((text) => text.length > 0);
}

function getSidebarProviderOrder() {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-model-picker-provider]")).map(
    (element) => element.dataset.modelPickerProvider ?? "",
  );
}

/**
 * Keep the account-scroll fixture entirely in memory. Every account has its
 * own model names and routing ids so a scroll-induced account/model change
 * cannot pass by accidentally finding an identically named provider model.
 */
function buildManyAccountProviders(): ReadonlyArray<ServerProvider> {
  return Array.from({ length: 24 }, (_, index) => {
    const ordinal = String(index + 1).padStart(2, "0");
    const isCodex = index % 2 === 0;
    const displayName = `${isCodex ? "Codex" : "Claude"} account ${ordinal}`;
    return {
      driver: ProviderDriverKind.make(isCodex ? "codex" : "claudeAgent"),
      instanceId: ProviderInstanceId.make(`scroll_${isCodex ? "codex" : "claude"}_${ordinal}`),
      displayName,
      enabled: true,
      installed: true,
      version: "fixture-only",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-10T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      // The first account also overflows the model pane. Other accounts use
      // short catalogues to verify that their bottom rail icons stay usable
      // independently of the selected catalogue's natural height.
      models: Array.from({ length: index === 0 ? 24 : 3 }, (_, modelIndex) => ({
        slug: `fixture-account-${ordinal}-model-${modelIndex + 1}`,
        name: `${displayName} model ${modelIndex + 1}`,
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      })),
    };
  });
}

/** CDP input uses the runner viewport, including the test iframe's scale. */
function modelPickerBrowserPoint(point: { x: number; y: number }) {
  let { x, y } = point;
  let frame = window.frameElement;
  while (frame) {
    const element = frame as HTMLElement;
    const rect = element.getBoundingClientRect();
    x = rect.left + (x + element.clientLeft) * (rect.width / element.offsetWidth);
    y = rect.top + (y + element.clientTop) * (rect.height / element.offsetHeight);
    frame = frame.ownerDocument.defaultView?.frameElement ?? null;
  }
  return { x, y };
}

/** Real Chromium wheel input exercises native scrolling; a DOM event cannot. */
async function wheelModelPickerViewport(input: CDPSession, viewport: HTMLElement, deltaY: number) {
  const rect = viewport.getBoundingClientRect();
  const point = modelPickerBrowserPoint({
    x: rect.left + rect.width / 2,
    y: rect.top + Math.min(rect.height / 2, 100),
  });
  await input.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await input.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    ...point,
    deltaX: 0,
    deltaY,
  });
}

function getModelPickerScrollRegions() {
  const sidebar = document.querySelector<HTMLElement>("[data-model-picker-sidebar]");
  const railViewport = sidebar?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
  const modelViewport = getModelPickerListElement().closest<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  const surface = sidebar?.parentElement;
  const popupViewport = sidebar?.closest<HTMLElement>('[data-slot="popover-viewport"]');
  expect(railViewport).toBeInstanceOf(HTMLElement);
  expect(modelViewport).toBeInstanceOf(HTMLElement);
  expect(surface).toBeInstanceOf(HTMLElement);
  expect(popupViewport).toBeInstanceOf(HTMLElement);
  return {
    railViewport: railViewport!,
    modelViewport: modelViewport!,
    surface: surface!,
    popupViewport: popupViewport!,
  };
}

function assertModelPickerRailBounds(railViewport: HTMLElement, surface: HTMLElement) {
  const railBounds = railViewport.getBoundingClientRect();
  const surfaceBounds = surface.getBoundingClientRect();
  // Include concrete browser geometry in failure output so the regression
  // distinguishes a clipped, naturally sized viewport from a wheel issue.
  const geometry = JSON.stringify({
    rail: {
      clientHeight: railViewport.clientHeight,
      scrollHeight: railViewport.scrollHeight,
      top: railBounds.top,
      bottom: railBounds.bottom,
    },
    surface: { top: surfaceBounds.top, bottom: surfaceBounds.bottom, height: surfaceBounds.height },
  });
  expect(railViewport.clientHeight, geometry).toBeGreaterThan(0);
  expect(railBounds.bottom, geometry).toBeLessThanOrEqual(surfaceBounds.bottom + 1);
  expect(railViewport.scrollHeight, geometry).toBeGreaterThan(railViewport.clientHeight);
}

function assertAccountFitsRail(button: HTMLElement, railViewport: HTMLElement) {
  const buttonBounds = button.getBoundingClientRect();
  const railBounds = railViewport.getBoundingClientRect();
  expect(buttonBounds.top).toBeGreaterThanOrEqual(railBounds.top - 1);
  expect(buttonBounds.bottom).toBeLessThanOrEqual(railBounds.bottom + 1);
  // Account icons must retain their square hit area instead of shrinking to
  // make a long list appear to fit without providing an actual scroll owner.
  expect(buttonBounds.height).toBeCloseTo(buttonBounds.width, 0);
}

describe("ProviderModelPicker", () => {
  beforeEach(async () => {
    // Reset test environment before each test
    await __resetLocalApiForTests();
    localStorage.clear();
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    localStorage.clear();
    await __resetLocalApiForTests();
  });

  it("retains a disabled provider icon without granting selection", async () => {
    const mounted = await mountPicker({
      model: "gpt-5-codex",
      lockedProvider: null,
      providers: [
        ...TEST_PROVIDERS,
        {
          driver: ProviderDriverKind.make("axiom"),
          instanceId: ProviderInstanceId.make("axiom"),
          enabled: false,
          installed: false,
          version: null,
          status: "disabled",
          auth: { status: "unknown" },
          checkedAt: "2026-10-15T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
    });
    try {
      await page.getByRole("button", { name: "GPT-5 Codex", exact: true }).click();
      await expect.element(page.getByRole("button", { name: /^AstreaAI —/ })).toBeDisabled();
      expect(getSidebarProviderOrder()).toContain("axiom");
      expect(mounted.onInstanceModelChange).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("requests one bounded catalogue refresh for each closed-to-open transition", async () => {
    const onRequestModelsRefresh = vi.fn();
    const mounted = await mountPicker({
      activeInstanceId: CODEX_INSTANCE_ID,
      model: "gpt-5.6-sol",
      lockedProvider: ProviderDriverKind.make("codex"),
      onRequestModelsRefresh,
    });

    try {
      // Keep the trigger distinct from favorite buttons that can remain in
      // the closing popup until its exit transition retires the portal.
      const trigger = page.getByRole("button", { name: "GPT-5 Codex", exact: true });
      await trigger.click();
      await vi.waitFor(() => {
        expect(onRequestModelsRefresh).toHaveBeenCalledTimes(1);
        expect(onRequestModelsRefresh).toHaveBeenLastCalledWith(CODEX_INSTANCE_ID);
      });

      // Rerenders while the picker remains open must not generate duplicate
      // model/list requests; close and reopen is the next explicit refresh.
      await userEvent.keyboard("{Escape}");
      await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
      await trigger.click();
      await vi.waitFor(() => {
        expect(onRequestModelsRefresh).toHaveBeenCalledTimes(2);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("independently scrolls many account icons and models at narrow 130%", async () => {
    const root = document.documentElement;
    const originalFontSize = root.style.fontSize;
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    const input: CDPSession = cdp();
    const providers = buildManyAccountProviders();
    const firstAccount = providers[0]!;
    const lastAccount = providers.at(-1)!;
    const firstModel = firstAccount.models[0]!;
    const lastAccountModel = lastAccount.models[0]!;
    let mounted: Awaited<ReturnType<typeof mountPicker>> | undefined;

    try {
      await page.viewport(390, 700);
      applyInterfaceScalePercent(130);
      mounted = await mountPicker({
        activeInstanceId: firstAccount.instanceId,
        model: firstModel.slug,
        lockedProvider: null,
        providers,
      });
      await page.getByRole("button", { name: firstModel.name, exact: true }).click();
      await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
      const { railViewport, modelViewport, surface, popupViewport } = getModelPickerScrollRegions();
      await vi.waitFor(() => assertModelPickerRailBounds(railViewport, surface));
      expect(getSidebarProviderOrder()[0]).toBe("favorites");
      expect(modelViewport.scrollHeight).toBeGreaterThan(modelViewport.clientHeight);
      const lastButton = page
        .getByRole("button", { name: lastAccount.displayName!, exact: true })
        .element() as HTMLElement;
      expect(lastButton.getBoundingClientRect().top).toBeGreaterThan(
        railViewport.getBoundingClientRect().bottom,
      );
      const initialModelScrollTop = modelViewport.scrollTop;
      const initialPopupScrollTop = popupViewport.scrollTop;
      const initialListText = getModelPickerListText();

      await wheelModelPickerViewport(input, railViewport, 10_000);
      await vi.waitFor(() => {
        expect(railViewport.scrollTop).toBeGreaterThan(0);
        assertAccountFitsRail(lastButton, railViewport);
      });
      expect(modelViewport.scrollTop).toBe(initialModelScrollTop);
      expect(popupViewport.scrollTop).toBe(initialPopupScrollTop);
      expect(getModelPickerListText()).toBe(initialListText);
      expect(mounted.onInstanceModelChange).not.toHaveBeenCalled();
      const railScrollTop = railViewport.scrollTop;

      await wheelModelPickerViewport(input, modelViewport, 240);
      await vi.waitFor(() =>
        expect(modelViewport.scrollTop).toBeGreaterThan(initialModelScrollTop),
      );
      expect(railViewport.scrollTop).toBe(railScrollTop);
      expect(popupViewport.scrollTop).toBe(initialPopupScrollTop);
      expect(getModelPickerListText()).toBe(initialListText);
      expect(mounted.onInstanceModelChange).not.toHaveBeenCalled();

      // Restore only the rail with native wheel input, then focus the last
      // account. Native focus must reveal it inside its own scroll viewport
      // without moving the model pane or committing the composer choice.
      const modelScrollTop = modelViewport.scrollTop;
      await wheelModelPickerViewport(input, railViewport, -10_000);
      await vi.waitFor(() => expect(railViewport.scrollTop).toBe(0));
      expect(modelViewport.scrollTop).toBe(modelScrollTop);
      expect(popupViewport.scrollTop).toBe(initialPopupScrollTop);
      lastButton.focus();
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(lastButton);
        assertAccountFitsRail(lastButton, railViewport);
      });
      expect(modelViewport.scrollTop).toBe(modelScrollTop);
      expect(popupViewport.scrollTop).toBe(initialPopupScrollTop);
      expect(mounted.onInstanceModelChange).not.toHaveBeenCalled();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
      await vi.waitFor(() => {
        expect(getModelPickerListText()).toContain(lastAccountModel.name);
        expect(getModelPickerListText()).not.toContain(firstModel.name);
      });
      expect(mounted.onInstanceModelChange).not.toHaveBeenCalled();
      // Browsing another account is local picker state. Only the explicit
      // model row choice may publish the exact account-and-model tuple.
      await page.getByText(lastAccountModel.name, { exact: true }).click();
      expect(mounted.onInstanceModelChange).toHaveBeenCalledExactlyOnceWith(
        lastAccount.instanceId,
        lastAccountModel.slug,
      );
      expect(mounted.onRequestModelsRefresh).toHaveBeenCalledExactlyOnceWith(
        firstAccount.instanceId,
      );
    } finally {
      await mounted?.cleanup();
      root.style.fontSize = originalFontSize;
      await page.viewport(originalViewport.width, originalViewport.height);
    }
  });

  it("keeps bottom accounts reachable in the locked picker", async () => {
    const lockedProvider = ProviderDriverKind.make("codex");
    const providers = buildManyAccountProviders();
    const firstAccount = providers[0]!;
    const eligibleProviders = providers.filter((provider) => provider.driver === lockedProvider);
    const lastAccount = eligibleProviders.at(-1)!;
    const lastModel = lastAccount.models[0]!;
    const mounted = await mountPicker({
      activeInstanceId: firstAccount.instanceId,
      model: firstAccount.models[0]!.slug,
      lockedProvider,
      compact: true,
      providers,
    });
    try {
      await page.getByRole("button").click();
      await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
      const { railViewport, surface, popupViewport } = getModelPickerScrollRegions();
      await vi.waitFor(() => assertModelPickerRailBounds(railViewport, surface));
      expect(getSidebarProviderOrder()).toEqual(
        sortProviderInstanceEntries(deriveProviderInstanceEntries(eligibleProviders)).map(
          (entry) => entry.instanceId,
        ),
      );
      const initialPopupScrollTop = popupViewport.scrollTop;
      await wheelModelPickerViewport(cdp(), railViewport, 10_000);
      const lastButton = page.getByRole("button", { name: lastAccount.displayName!, exact: true });
      await vi.waitFor(() =>
        assertAccountFitsRail(lastButton.element() as HTMLElement, railViewport),
      );
      expect(popupViewport.scrollTop).toBe(initialPopupScrollTop);
      await lastButton.click();
      await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();
      expect(getModelPickerListText()).toContain(lastModel.name);
      expect(mounted.onInstanceModelChange).not.toHaveBeenCalled();
      await page.getByText(lastModel.name, { exact: true }).click();
      expect(mounted.onInstanceModelChange).toHaveBeenCalledExactlyOnceWith(
        lastAccount.instanceId,
        lastModel.slug,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows locked provider header and only its models in locked mode", async () => {
    localStorage.setItem(
      "cafecode:client-settings:v1",
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        favorites: [
          { provider: "codex", model: "gpt-5-codex" },
          { provider: "claudeAgent", model: "claude-sonnet-4-6" },
        ],
      }),
    );

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });

    try {
      await page.getByRole("button").click();

      await vi.waitFor(() => {
        const text = document.body.textContent ?? "";
        // Should show locked provider label
        expect(text).toContain("Claude");
        expect(getVisibleModelNames()).toEqual([
          "Claude Sonnet 4.6",
          "Claude Opus 4.6",
          "Claude Haiku 4.5",
        ]);
      });
    } finally {
      localStorage.removeItem("cafecode:client-settings:v1");
      await mounted.cleanup();
    }
  });

  it("refreshes only the visited Codex accounts once each in a locked picker", async () => {
    const defaultCodexModels: ServerProvider["models"] = [
      {
        slug: "gpt-work",
        name: "GPT Work",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ];
    const personalCodexModels: ServerProvider["models"] = [
      {
        slug: "gpt-personal",
        name: "GPT Personal",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ];
    const isolatedCodexModels: ServerProvider["models"] = [
      {
        slug: "gpt-isolated",
        name: "GPT Isolated",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ];
    const providers: ReadonlyArray<ServerProvider> = [
      {
        ...buildCodexProvider(defaultCodexModels),
        instanceId: "codex" as ProviderInstanceId,
        displayName: "Codex Work",
        accentColor: "#2563eb",
        continuation: { groupKey: "codex:home:/Users/julius/.codex" },
      },
      {
        ...buildCodexProvider(personalCodexModels),
        instanceId: "codex_personal" as ProviderInstanceId,
        displayName: "Codex Personal",
        accentColor: "#dc2626",
        continuation: { groupKey: "codex:home:/Users/julius/.codex" },
      },
      {
        ...buildCodexProvider(isolatedCodexModels),
        instanceId: "codex_isolated" as ProviderInstanceId,
        displayName: "Codex Isolated",
        accentColor: "#16a34a",
        continuation: { groupKey: "codex:home:/Users/julius/.codex_isolated" },
      },
      TEST_PROVIDERS[1]!,
    ];
    const mounted = await mountPicker({
      activeInstanceId: "codex" as ProviderInstanceId,
      model: "gpt-work",
      lockedProvider: ProviderDriverKind.make("codex"),
      lockedContinuationGroupKey: "codex:home:/Users/julius/.codex",
      providers,
    });

    try {
      await page.getByRole("button").click();

      await vi.waitFor(() => {
        expect(getSidebarProviderOrder()).toEqual(["codex", "codex_personal"]);
        expect(getModelPickerListText()).not.toContain("Codex Isolated");
        expect(
          document.querySelector<HTMLElement>('[data-model-picker-provider="codex_personal"]')
            ?.dataset.providerAccentColor,
        ).toBe("#dc2626");
        // The sidebar names the single selected instance; rows don't repeat it.
        expect(getModelPickerListText()).not.toContain("Codex Work");
        expect(getVisibleModelNames()).toEqual(["GPT Work"]);
      });

      expect(mounted.onRequestModelsRefresh).toHaveBeenCalledExactlyOnceWith(CODEX_INSTANCE_ID);
      await page.getByRole("button", { name: "Codex Personal" }).click();

      await vi.waitFor(() => {
        expect(getModelPickerListText()).not.toContain("Codex Personal");
        expect(getVisibleModelNames()).toEqual(["GPT Personal"]);
      });
      expect(mounted.onRequestModelsRefresh).toHaveBeenCalledTimes(2);
      expect(mounted.onRequestModelsRefresh).toHaveBeenLastCalledWith("codex_personal");
      expect(mounted.onInstanceModelChange).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Codex Work" }).click();
      await page.getByRole("button", { name: "Codex Personal" }).click();
      await page.getByText("GPT Personal", { exact: true }).click();
      expect(mounted.onInstanceModelChange).toHaveBeenCalledExactlyOnceWith(
        "codex_personal",
        personalCodexModels[0]!.slug,
      );
      expect(mounted.onRequestModelsRefresh).toHaveBeenCalledTimes(2);
    } finally {
      await mounted.cleanup();
    }
  });

  it("falls back to the active provider's first model when props.model belongs to another provider (#1982)", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onInstanceModelChange = vi.fn();
    const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>([
      [
        "claudeAgent" as ProviderInstanceId,
        [
          { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
          { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        ],
      ],
      ["codex" as ProviderInstanceId, [{ slug: "gpt-5-codex", name: "GPT-5 Codex" }]],
    ]);
    const instanceEntries = sortProviderInstanceEntries(
      deriveProviderInstanceEntries(TEST_PROVIDERS),
    );
    const screen = await render(
      <ProviderModelPicker
        activeInstanceId={"claudeAgent" as ProviderInstanceId}
        model="gpt-5-codex"
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={modelOptionsByInstance}
        onInstanceModelChange={onInstanceModelChange}
      />,
      { container: host },
    );

    try {
      const trigger = document.querySelector<HTMLElement>(
        '[data-chat-provider-model-picker="true"]',
      );
      expect(trigger).not.toBeNull();
      const label = trigger?.textContent ?? "";
      expect(label).not.toContain("gpt-5-codex");
      expect(label).toContain("Claude Opus 4.6");
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("supports arrow-key navigation in the model picker", async () => {
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });

    try {
      await page.getByRole("button").click();

      const searchInput = page.getByPlaceholder("Search models...");
      await userEvent.click(searchInput);
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        const highlightedItem = document.querySelector<HTMLElement>(
          '[data-slot="combobox-item"][data-highlighted]',
        );
        expect(highlightedItem).not.toBeNull();
        expect(highlightedItem?.textContent).toContain("Claude Opus 4.6");
      });
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        const highlightedItem = document.querySelector<HTMLElement>(
          '[data-slot="combobox-item"][data-highlighted]',
        );
        expect(highlightedItem).not.toBeNull();
        expect(highlightedItem?.textContent).toContain("Claude Sonnet 4.6");
      });
      await userEvent.keyboard("{Enter}");

      expect(mounted.onInstanceModelChange).toHaveBeenCalledWith(
        "claudeAgent",
        "claude-sonnet-4-6",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("toggles favorite stars when clicked", async () => {
    localStorage.removeItem("cafecode:client-settings:v1");

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await page.getByRole("button").click();

      await vi.waitFor(() => {
        const text = document.body.textContent ?? "";
        expect(text).toContain("Claude Opus 4.6");
      });

      const getFirstStarButton = () => {
        const starButton = document.querySelector<HTMLButtonElement>(
          'button[aria-label*="favorites"]',
        );
        expect(starButton).not.toBeNull();
        return starButton!;
      };

      const firstStar = getFirstStarButton();
      const initialAriaLabel = firstStar.getAttribute("aria-label");
      expect(
        initialAriaLabel === "Add to favorites" || initialAriaLabel === "Remove from favorites",
      ).toBe(true);

      await page.getByRole("button", { name: initialAriaLabel! }).first().click();

      const expectedAriaLabel =
        initialAriaLabel === "Add to favorites" ? "Remove from favorites" : "Add to favorites";

      await vi.waitFor(() => {
        expect(getFirstStarButton().getAttribute("aria-label")).toBe(expectedAriaLabel);
      });
    } finally {
      await mounted.cleanup();
      localStorage.removeItem("cafecode:client-settings:v1");
    }
  });

  it("does not duplicate favorited models across favorites and all models sections", async () => {
    localStorage.removeItem("cafecode:client-settings:v1");

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await page.getByRole("button").click();

      await vi.waitFor(() => {
        const text = document.body.textContent ?? "";
        expect(text).toContain("Claude Opus 4.6");
      });

      const favoriteButton = page.getByRole("button", {
        name: "Add to favorites",
      });
      await favoriteButton.first().click();

      await vi.waitFor(async () => {
        const favoritedModelRows = Array.from(
          getModelPickerListElement().querySelectorAll<HTMLDivElement>("div.font-medium"),
        ).filter((element) => element.textContent?.trim() === "Claude Opus 4.6");
        expect(favoritedModelRows.length).toBe(1);
      });
    } finally {
      await mounted.cleanup();
      localStorage.removeItem("cafecode:client-settings:v1");
    }
  });
});
