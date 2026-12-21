import "../../index.css";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderSessionQuotaInput,
  type ProviderSessionQuotaResult,
  type ServerProvider,
} from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { ProviderInstanceCard } from "../settings/ProviderInstanceCard";
import { DRIVER_OPTION_BY_VALUE } from "../settings/providerDriverMeta";
import { TooltipProvider } from "../ui/tooltip";
import { SessionRail } from "./SessionRail";
import { ContextWindowMeter } from "./ContextWindowMeter";
import type { ProviderQuotaContext } from "./useProviderQuota";

const { subscribe, unexpected } = vi.hoisted(() => ({
  subscribe:
    vi.fn<
      (
        input: ProviderSessionQuotaInput,
        listener: (result: ProviderSessionQuotaResult) => void,
      ) => () => void
    >(),
  unexpected: vi.fn(() => {
    throw new Error("Quota presentation must not invoke provider probes or native actions");
  }),
}));
vi.mock("../../environments/runtime", () => ({
  resolveEnvironmentHttpUrl: unexpected,
  getEnvironmentHttpBaseUrl: unexpected,
  getSavedEnvironmentRecord: () => null,
  getSavedEnvironmentRuntimeState: () => null,
  hasSavedEnvironmentRegistryHydrated: () => true,
  listSavedEnvironmentRecords: () => [],
  resetSavedEnvironmentRegistryStoreForTests: unexpected,
  resetSavedEnvironmentRuntimeStoreForTests: unexpected,
  useSavedEnvironmentRegistryStore: unexpected,
  useSavedEnvironmentRuntimeStore: unexpected,
  waitForSavedEnvironmentRegistryHydration: unexpected,
  subscribeEnvironmentConnections: () => () => {},
  readEnvironmentConnection: () => null,
  getPrimaryEnvironmentConnection: () => null,
  addSavedEnvironment: unexpected,
  disconnectSavedEnvironment: unexpected,
  ensureEnvironmentConnectionBootstrapped: unexpected,
  reconnectSavedEnvironment: unexpected,
  removeSavedEnvironment: unexpected,
  resetEnvironmentServiceForTests: unexpected,
  startEnvironmentConnectionService: unexpected,
  requireEnvironmentConnection: () => ({
    client: { server: { subscribeProviderQuota: subscribe } },
  }),
}));
vi.mock("../../environments/workspaceApi", () => ({
  ensureWorkspaceApi: unexpected,
  getWorkspaceServerConfig: () => null,
  patchWorkspaceServerConfig: unexpected,
}));
const instanceId = ProviderInstanceId.make("claude-personal");
const context: ProviderQuotaContext = {
  environmentId: EnvironmentId.make("local"),
  input: {
    instanceId,
    session: {
      threadId: ThreadId.make("exact-chat"),
      runtimeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
  },
  scopeRevision: "config-1",
  connected: true,
};
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  version: "2.1.288",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-09T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const usage = {
  usedTokens: 200,
  maxTokens: 1_000,
  usedPercentage: 20,
  remainingTokens: 800,
  remainingPercentage: 80,
  updatedAt: "2026-10-09T00:00:00.000Z",
  compactsAutomatically: true,
  totalProcessedTokens: null,
  autoCompactTokenLimit: null,
};
const result = (): ProviderSessionQuotaResult => ({
  report: {
    source: "claude-session",
    observedAt: new Date().toISOString(),
    meters: [
      {
        kind: "session",
        group: "session",
        usedPercent: 25,
        resetsAt: null,
        severity: "normal",
        isActive: true,
      },
      {
        kind: "weekly_all",
        group: "weekly",
        usedPercent: 40,
        resetsAt: null,
        severity: "normal",
        isActive: false,
      },
      {
        kind: "weekly_scoped",
        group: "weekly",
        usedPercent: 99,
        modelLabel: "Native model",
        resetsAt: null,
        severity: "warning",
        isActive: false,
      },
    ],
  },
});
let mounted: Awaited<ReturnType<typeof render>> | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  expect(unexpected).not.toHaveBeenCalled();
  vi.clearAllMocks();
});

function Card({ snapshot = provider }: { snapshot?: ServerProvider }) {
  return (
    <ProviderInstanceCard
      instanceId={instanceId}
      instance={{
        driver: provider.driver,
        displayName: "Personal Claude",
        config: {},
        environment: [],
      }}
      driverOption={DRIVER_OPTION_BY_VALUE[provider.driver]}
      liveProvider={snapshot}
      quotaContext={{ ...context, input: { instanceId } }}
      isSettingsOpen={false}
      onSettingsOpenChange={() => {}}
      isDefaultProvider={false}
      onSetDefaultProvider={() => {}}
      onUpdate={unexpected}
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onHiddenModelsChange={() => {}}
      onFavoriteModelsChange={() => {}}
      onModelOrderChange={() => {}}
    />
  );
}
describe("shared passive quota surfaces", () => {
  it("uses instance-only Settings and exact chat/runtime rail input, with the same common report presentation", async () => {
    subscribe.mockReturnValue(vi.fn());
    mounted = await render(
      <TooltipProvider>
        <div data-testid="settings">
          <Card />
        </div>
        <div data-testid="rail" style={{ height: 600 }}>
          <SessionRail
            plan={null}
            usage={usage}
            quotaContext={context}
            onShowInComposer={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    await expect.poll(() => subscribe.mock.calls.length).toBe(2);
    expect(subscribe.mock.calls.map((call) => call[0])).toEqual([{ instanceId }, context.input]);
    const report = result();
    for (const call of subscribe.mock.calls) call[1](report);
    await expect.element(page.getByTestId("settings")).toMatchTextContent(/75% left/u);
    await expect.element(page.getByTestId("rail")).toMatchTextContent(/75% left/u);
    for (const surface of ["settings", "rail"]) {
      const element = page.getByTestId(surface).element();
      expect(element.querySelectorAll("[data-claude-quota-meter]")).toHaveLength(2);
      expect(element.textContent).toContain("60% left");
      expect(element.textContent).not.toContain("1% left");
      expect(element.textContent).not.toContain("Session-reported · not account-verified");
    }
    expect(page.getByTestId("rail").element().textContent).toContain("20%⋅200/1k context used");
  });

  it("requests only metadata while context details are open and clears on dismissal", async () => {
    const close = vi.fn();
    subscribe.mockReturnValue(close);
    mounted = await render(<ContextWindowMeter usage={usage} quotaContext={context} />);
    expect(subscribe).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Context window 20% used", exact: true }).click();
    await expect.poll(() => subscribe.mock.calls.length).toBe(1);
    expect(subscribe).toHaveBeenCalledWith(context.input, expect.any(Function), expect.any(Object));
    subscribe.mock.calls[0]![1](result());
    await expect.element(page.getByText("75% left", { exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("75% left", { exact: true })).not.toBeInTheDocument();
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps a missing or mismatched Claude runtime unavailable without borrowing legacy account numbers", async () => {
    const close = vi.fn();
    subscribe.mockReturnValue(close);
    const rateLimits = {
      checkedAt: new Date().toISOString(),
      rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } },
    };
    mounted = await render(
      <SessionRail
        plan={null}
        usage={usage}
        rateLimits={rateLimits}
        quotaContext={context}
        onShowInComposer={() => {}}
      />,
    );
    await expect.poll(() => subscribe.mock.calls.length).toBe(1);
    const old = subscribe.mock.calls[0]![1];
    old(result());
    await expect.element(page.getByText("75% left", { exact: true })).toBeVisible();
    await mounted.rerender(
      <SessionRail
        plan={null}
        usage={usage}
        rateLimits={rateLimits}
        quotaContext={{ ...context, input: null }}
        onShowInComposer={() => {}}
      />,
    );
    old(result());
    await expect
      .element(page.getByText("Claude limits are unavailable.", { exact: true }))
      .toBeVisible();
    expect(document.body.textContent).not.toContain("75% left");
    expect(document.body.textContent).not.toContain("90% left");
    expect(subscribe).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
