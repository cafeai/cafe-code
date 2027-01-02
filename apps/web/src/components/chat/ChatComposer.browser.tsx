import {
  ApprovalRequestId,
  EnvironmentId,
  type AstreaDraftInput,
  type AstreaDraftResult,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ComputerUseReport,
  type ComputerUseResult,
  type ProviderSessionQuotaInput,
  type ProviderSessionQuotaResult,
  type ServerProvider,
} from "@cafecode/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@cafecode/contracts/settings";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import { cdp, page, userEvent } from "vitest/browser";
import { deferred } from "../../../test/deferred";
import { ChatPaneContext } from "../../chatPaneContext";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  flushComposerDraftPersistence,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { flushAstreaDraft } from "../../astreaDrafts";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import type { WsRpcClient } from "../../rpc/wsRpcClient";
import "../../index.css";
import type { Thread } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { ChatComposer, type ChatComposerHandle, type ChatComposerProps } from "./ChatComposer";

const {
  astreaDraft,
  quotaConnection,
  subscribeQuota,
  subscribeGeminiQuotaRefresh,
  manageProviderMcp,
  subscribeComputerUse,
  clearComputerUse,
  refreshProviderModels,
  imageOptimizeTarget,
} = vi.hoisted(() => ({
  astreaDraft: vi.fn(async (input: AstreaDraftInput): Promise<AstreaDraftResult> => ({
    revision: input.action === "load" ? 0 : input.revision + 1,
    draft: input.action === "save" ? input.draft : null,
  })),
  quotaConnection: { connected: false },
  manageProviderMcp: vi.fn(),
  subscribeComputerUse: vi.fn<WsRpcClient["server"]["subscribeComputerUse"]>(),
  clearComputerUse: vi.fn<WsRpcClient["server"]["clearComputerUse"]>(),
  refreshProviderModels: vi.fn(),
  subscribeGeminiQuotaRefresh: vi.fn(),
  imageOptimizeTarget: { bytes: undefined as number | undefined },
  subscribeQuota:
    vi.fn<
      (
        input: ProviderSessionQuotaInput,
        listener: (result: ProviderSessionQuotaResult) => void,
      ) => () => void
    >(),
}));

vi.mock("../../attachments/providerImagePolicy", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../attachments/providerImagePolicy")>();
  return {
    ...original,
    getImageOptimizeTargetBytes: (
      providerKind: Parameters<typeof original.getImageOptimizeTargetBytes>[0],
    ) => imageOptimizeTarget.bytes ?? original.getImageOptimizeTargetBytes(providerKind),
  };
});

// Only the unrelated external environment integrations are replaced. Provider
// selection, draft resolution, menu placement, dialog ownership and outgoing
// composer snapshots all execute their production code without a live server.
vi.mock("../../hooks/useSettings", () => {
  return {
    useSettings: (select?: (value: typeof DEFAULT_UNIFIED_SETTINGS) => unknown) =>
      select ? select(DEFAULT_UNIFIED_SETTINGS) : DEFAULT_UNIFIED_SETTINGS,
    useUpdateSettings: () => vi.fn().mockResolvedValue(undefined),
    getClientSettings: () => DEFAULT_UNIFIED_SETTINGS,
  };
});
vi.mock("../../environments/runtime", () => {
  const connection = {
    client: {
      orchestration: {
        astreaDraft,
      },
      server: {
        subscribeProviderQuota: subscribeQuota,
        subscribeGeminiQuotaRefresh,
        manageProviderMcp,
        subscribeComputerUse,
        clearComputerUse,
        refreshProviders: refreshProviderModels,
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn().mockResolvedValue(undefined),
      },
      dictation: { getStatus: vi.fn().mockResolvedValue({ configured: false }) },
    },
  };
  return {
    requireEnvironmentConnection: () => connection,
    readEnvironmentConnection: () => null,
    getPrimaryEnvironmentConnection: () => null,
    getEnvironmentHttpBaseUrl: () => null,
    resolveEnvironmentHttpUrl: () => null,
    subscribeEnvironmentConnections: () => () => {},
    useSavedEnvironmentRuntimeStore: (
      select: (state: { byId: Record<string, { connectionState: string }> }) => unknown,
    ) =>
      select({
        byId: quotaConnection.connected
          ? { "composer-test-environment": { connectionState: "connected" } }
          : {},
      }),
  };
});

const environmentId = EnvironmentId.make("composer-test-environment");
const createdAt = "2026-10-07T00:00:00.000Z";

function provider(
  driver: "codex" | "claudeAgent" | "grok" | "axiom" | "gemini",
  id: string,
  label: string,
): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(id),
    displayName: label,
    ...(driver === "axiom"
      ? { contentStorage: "astrea-native", contentScope: "account-scope" }
      : {}),
    enabled: true,
    installed: true,
    version: "fixture-version",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: createdAt,
    slashCommands: [],
    skills: [],
    ...(driver === "claudeAgent"
      ? {
          runtimeCapabilities: {
            liveSteer: "supported",
            threadGoals: "unsupported",
            deliveryPriority: true,
          },
        }
      : {}),
    models: [
      {
        slug:
          driver === "codex"
            ? "gpt-5-codex"
            : driver === "claudeAgent"
              ? "claude-opus-4-6"
              : driver === "gemini"
                ? "gemini-4-neon"
                : "grok-code-fast-1",
        name: `${label} model`,
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ],
  };
}

const providers = [
  provider("codex", "codex", "Codex personal"),
  provider("codex", "codex-work", "Codex work"),
  provider("claudeAgent", "claudeAgent", "Claude personal"),
  provider("claudeAgent", "claude-work", "Claude work"),
  provider("grok", "grok", "Grok"),
];

function thread(id = "composer-test-chat"): Thread {
  return {
    id: ThreadId.make(id),
    environmentId,
    codexThreadId: "synthetic-codex-session",
    projectId: null,
    title: "Composer controls fixture",
    modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5-codex"),
    runtimeMode: "full-access",
    interactionMode: "default",
    session: {
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "ready",
      orchestrationStatus: "ready",
      createdAt,
      updatedAt: createdAt,
      subagentRuntimeId: "fixture-runtime",
    },
    messages: [],
    proposedPlans: [],
    error: null,
    createdAt,
    archivedAt: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    turnDiffSummaries: [],
    activities: [],
  };
}

type ComposerCasePhase =
  | "mount"
  | "viewport"
  | "render"
  | "selection"
  | "controls"
  | "tooltip"
  | "keyboard"
  | "tab"
  | "assertion";
let activeComposerOwner: { readonly cleanup: () => Promise<void> } | undefined;

/** Own the selected fixture's original work, never replacement input or deadlines. */
function createComposerOwner(
  context: TestContext,
  label: "composer-delivery" | "composer-controls" | "composer-connecting-question",
) {
  if (activeComposerOwner) throw new Error("The prior composer fixture is still retiring.");
  const signal = context.signal;
  const pending = new Set<Promise<unknown>>();
  const observations: Array<{
    phase: ComposerCasePhase;
    state: "entered" | "settled";
    elapsedMs: number;
  }> = [];
  const startedAt = performance.now();
  let retired = false;
  let bodyFailed = false;
  let disposeMount: (() => Promise<void>) | undefined;
  let completion: Promise<void> | undefined;
  const record = (phase: ComposerCasePhase, state: "entered" | "settled") => {
    try {
      if (retired || signal.aborted) return;
      if (observations.length === 16) observations.shift();
      const elapsed = performance.now() - startedAt;
      observations.push({
        phase,
        state,
        elapsedMs: Number.isFinite(elapsed)
          ? Math.min(60_000, Math.max(0, Math.round(elapsed)))
          : 0,
      });
    } catch {
      // Passive observations must not replace an original operation or error.
    }
  };
  const assertActive = () => {
    if (retired || signal.aborted) throw new Error("The exact composer fixture was retired.");
  };
  const observe = async <T,>(phase: ComposerCasePhase, start: () => PromiseLike<T>): Promise<T> => {
    assertActive();
    record(phase, "entered");
    const original = Promise.resolve(start());
    pending.add(original);
    try {
      const result = await original;
      assertActive();
      record(phase, "settled");
      return result;
    } finally {
      pending.delete(original);
    }
  };
  const cleanup = () => {
    if (completion) return completion;
    retired = true;
    signal.removeEventListener("abort", onAbort);
    // Publish this one completion before any continuation can request cleanup.
    // Keep actual input/render targets alive until their original work joins.
    completion = Promise.resolve().then(async () => {
      while (pending.size) await Promise.allSettled([...pending]);
      await disposeMount?.();
      // A rejected unmount or viewport restoration retains this exact lease.
      // Shared reset cannot authorize replacement controls after uncertainty.
      if (activeComposerOwner?.cleanup === cleanup) activeComposerOwner = undefined;
    });
    return completion;
  };
  const onAbort = () => {
    void cleanup().catch(() => undefined);
  };
  activeComposerOwner = { cleanup };
  context.onTestFinished(cleanup);
  context.onTestFailed(() => {
    // Fixed finite phases contain no DOM, input text, source or raw errors.
    try {
      console.error("Synthetic composer fixture phases", { label, phases: [...observations] });
    } catch {
      /* The public/shared hooks still report the exact original failure. */
    }
  });
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  return {
    assertActive,
    observe,
    cleanup,
    markBodyFailed() {
      bodyFailed = true;
    },
    ownCleanup(next: () => Promise<void>) {
      assertActive();
      if (disposeMount) throw new Error("The composer mount already owns its exact cleanup.");
      disposeMount = next;
    },
    async dispose() {
      try {
        await cleanup();
      } catch (failure) {
        // The shared hook still reports the same rejected cleanup. Preserve a
        // body failure instead of replacing it during await-using disposal.
        if (!bodyFailed) throw failure;
      }
    },
    async run(body: () => Promise<void>) {
      try {
        assertActive();
        await body();
      } catch (failure) {
        bodyFailed = true;
        throw failure;
      } finally {
        try {
          await cleanup();
        } catch (failure) {
          if (!bodyFailed) throw failure;
        }
      }
    },
  };
}
type ComposerOwner = ReturnType<typeof createComposerOwner>;
const button = (name: string) => page.getByRole("button", { name, exact: true });

/** Use the real browser pointer, including the frame scaling Vitest applies.
 * Enclose the whole press in the fixture lease so retirement always joins the
 * matching release, even if a preview assertion or the press itself fails. */
async function dragComposerEffort(
  owner: ComposerOwner,
  target: Element,
  gesture: "raise" | "left" | "right",
  whileHeld: () => Promise<void>,
) {
  await owner.observe("controls", () => page.elementLocator(target).hover());
  await owner.observe("controls", async () => {
    const box = target.getBoundingClientRect();
    const point = (fraction: number, dy = 0) => {
      let x = box.left + box.width * fraction;
      let y = box.top + box.height / 2 + dy;
      let frame = window.frameElement as HTMLElement | null;
      while (frame) {
        const bounds = frame.getBoundingClientRect();
        x = bounds.left + (x + frame.clientLeft) * (bounds.width / frame.offsetWidth);
        y = bounds.top + (y + frame.clientTop) * (bounds.height / frame.offsetHeight);
        frame = frame.ownerDocument.defaultView?.frameElement as HTMLElement | null;
      }
      return { x, y };
    };
    const start = point(0.5);
    const end = gesture === "raise" ? point(0.5, -44) : point(gesture === "left" ? 0.04 : 0.96);
    const input = cdp();
    const held = { button: "left", buttons: 1 } as const;
    owner.assertActive();
    try {
      await input.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...start,
        ...held,
        clickCount: 1,
      });
      owner.assertActive();
      await input.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...end, ...held });
      owner.assertActive();
      await whileHeld();
    } finally {
      await input.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...end,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
    }
  });
}

async function mountComposer(
  width: number,
  overrides: Partial<ChatComposerProps> = {},
  owner?: ComposerOwner,
) {
  if (activeComposerOwner && activeComposerOwner.cleanup !== owner?.cleanup)
    throw new Error("The prior composer fixture still owns its mount boundary.");
  owner?.assertActive();
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  const resources: {
    queryClient?: QueryClient;
    host?: HTMLDivElement;
    rendering?: ReturnType<typeof render>;
  } = {};
  // Register before viewport or render acquisition, retaining even a render
  // whose native/React completion arrives after the test has retired.
  owner?.ownCleanup(async () => {
    const acquiredView = await resources.rendering?.catch(() => undefined);
    await acquiredView?.unmount();
    resources.queryClient?.clear();
    resources.host?.remove();
    await page.viewport(previousViewport.width, previousViewport.height);
  });
  if (owner) await owner.observe("viewport", () => page.viewport(Math.max(width + 24, 414), 900));
  else await page.viewport(Math.max(width + 24, 414), 900);
  owner?.assertActive();
  const activeThread = thread();
  const threadRef = { environmentId, threadId: activeThread.id };
  const composerRef = createRef<ChatComposerHandle>();
  const onSend = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  resources.queryClient = queryClient;
  const host = document.createElement("div");
  resources.host = host;
  host.style.width = `${width}px`;
  document.body.append(host);
  const props: ChatComposerProps = {
    composerDraftTarget: threadRef,
    environmentId,
    routeKind: "server",
    routeThreadRef: threadRef,
    draftId: null,
    activeThreadId: activeThread.id,
    activeThreadEnvironmentId: environmentId,
    activeThread,
    isServerThread: true,
    isLocalDraftThread: false,
    phase: "ready",
    isConnecting: false,
    isSendBusy: false,
    environmentUnavailable: null,
    activePendingApproval: null,
    pendingApprovals: [],
    pendingUserInputs: [],
    activePendingProgress: null,
    activePendingResolvedAnswers: null,
    activePendingIsResponding: false,
    activePendingAutoResolutionSnoozed: false,
    activePendingDraftAnswers: {},
    activePendingQuestionIndex: 0,
    respondingRequestIds: [],
    activePlan: null,
    sidebarProposedPlan: null,
    planSidebarOpen: false,
    goalControlsSupported: false,
    lockedProvider: null,
    providerStatuses: providers,
    activeProjectDefaultModelSelection: null,
    activeThreadModelSelection: activeThread.modelSelection,
    activeThreadActivities: [],
    settings: DEFAULT_UNIFIED_SETTINGS,
    keybindings: [],
    gitCwd: null,
    followUpQueueItems: [],
    steeringFollowUpItems: [],
    followUpQueueActionLabel: "Queue",
    followUpQueueActionTitle: "Queue message",
    promptRef: { current: "Unsent prompt must remain here" },
    composerImagesRef: { current: [] },
    composerRef,
    shouldAutoScrollRef: { current: false },
    scheduleStickToBottom: vi.fn(),
    onSend,
    onSteer: vi.fn(),
    onToggleFollowUpQueueItem: vi.fn(),
    onActivateFollowUpQueueItem: vi.fn(),
    onRemoveFollowUpQueueItem: vi.fn(),
    onClearFollowUpQueue: vi.fn(),
    onInterrupt: vi.fn(),
    onRespondToApproval: vi.fn().mockResolvedValue(undefined),
    onSelectActivePendingUserInputOption: vi.fn(),
    onAdvanceActivePendingUserInput: vi.fn(),
    onSkipActivePendingUserInputQuestion: vi.fn(),
    onDismissActivePendingUserInput: vi.fn(),
    onPreviousActivePendingUserInputQuestion: vi.fn(),
    onChangeActivePendingUserInputCustomAnswer: vi.fn(),
    onSnoozeActivePendingUserInput: vi.fn(),
    onProviderModelSelect: (instanceId, model, options) => {
      useComposerDraftStore
        .getState()
        .setModelSelection(
          props.composerDraftTarget,
          createModelSelection(instanceId, model, options),
        );
    },
    togglePlanSidebar: vi.fn(),
    onOpenGoalDialog: vi.fn(),
    focusComposer: vi.fn(),
    scheduleComposerFocus: vi.fn(),
    setThreadError: vi.fn(),
    onExpandImage: vi.fn(),
    ...overrides,
  };
  useComposerDraftStore.getState().setPrompt(threadRef, props.promptRef.current);
  let pane = { active: true, visible: true };
  const content = () => (
    <QueryClientProvider client={queryClient}>
      <ChatPaneContext value={pane}>
        <div hidden={!pane.visible}>
          <ChatComposer {...props} />
        </div>
      </ChatPaneContext>
    </QueryClientProvider>
  );
  const rendering = render(content(), { container: host });
  resources.rendering = rendering;
  const view = owner ? await owner.observe("render", () => rendering) : await rendering;
  return {
    props,
    host,
    composerRef,
    onSend,
    async setPane(next: typeof pane) {
      owner?.assertActive();
      pane = next;
      if (owner) await owner.observe("render", () => view.rerender(content()));
      else await view.rerender(content());
    },
    async update(next: Partial<ChatComposerProps>) {
      owner?.assertActive();
      Object.assign(props, next);
      if (owner) await owner.observe("render", () => view.rerender(content()));
      else await view.rerender(content());
    },
    async select(id: string) {
      const perform = <T,>(start: () => PromiseLike<T>) =>
        owner ? owner.observe("selection", start) : Promise.resolve(start());
      owner?.assertActive();
      const selected = providers.find((entry) => entry.instanceId === id)!;
      const trigger = host.querySelector<HTMLElement>('[data-chat-provider-model-picker="true"]')!;
      await perform(() => page.elementLocator(trigger).click());
      await perform(() =>
        page.getByRole("button", { name: selected.displayName!, exact: true }).click(),
      );
      await perform(() =>
        page.getByRole("listbox").getByText(selected.models[0]!.name, { exact: true }).click(),
      );
      await perform(() =>
        vi.waitFor(() =>
          expect(composerRef.current?.getSendContext().selectedModelSelection.instanceId).toBe(id),
        ),
      );
      await perform(() =>
        expect.element(page.elementLocator(trigger)).toHaveAttribute("aria-expanded", "false"),
      );
      await perform(() => expect.element(page.getByRole("dialog")).not.toBeInTheDocument());
    },
    async [Symbol.asyncDispose]() {
      if (owner) {
        await owner.dispose();
        return;
      }
      await view.unmount();
      queryClient.clear();
      host.remove();
      await page.viewport(previousViewport.width, previousViewport.height);
    },
  };
}

async function closeComposerControlsWithKeyboard(owner?: ComposerOwner) {
  const perform = <T,>(start: () => PromiseLike<T>) =>
    owner ? owner.observe("controls", start) : Promise.resolve(start());
  owner?.assertActive();
  const menu = page.getByRole("menu");
  await perform(() => expect.element(menu).toBeVisible());
  // Base UI queues initial popup focus on the next animation frame. A
  // negative provider-content assertion can pass before that handoff, so it
  // cannot establish that Escape will reach the menu. Observe the real focus
  // transition without forcing focus or bypassing the modal backdrop.
  await perform(() =>
    vi.waitFor(() => expect(menu.element().contains(document.activeElement)).toBe(true)),
  );
  await perform(() => userEvent.keyboard("{Escape}"));
  await perform(() => expect.element(menu).not.toBeInTheDocument());
  await perform(() =>
    expect
      .element(page.getByRole("button", { name: "More composer controls", exact: true }))
      .toHaveFocus(),
  );
}

async function waitForTabEntrance() {
  const tab = document.querySelector(".cafe-composer-tab-entry")!;
  await Promise.all(tab.getAnimations({ subtree: true }).map((animation) => animation.finished));
}

function astraProvider(
  id: ProviderInstanceId,
  source: "native" | "fallback",
  persistent: boolean,
): ServerProvider {
  return {
    ...provider("codex", id, "Codex work"),
    codexModelCatalogSource: source,
    models: [
      {
        slug: "gpt-6.3-astra",
        name: "GPT-6.3-Astra",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              currentValue: "medium",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                ...(persistent ? [{ id: "persistent", label: "Persistent" }] : []),
              ],
            },
          ],
        }),
      },
    ],
  };
}

function computerUseFixture() {
  const activeThread = thread();
  const instanceId = activeThread.modelSelection.instanceId;
  activeThread.session = { ...activeThread.session!, subagentRuntimeId: crypto.randomUUID() };
  activeThread.modelSelection = createModelSelection(instanceId, "gpt-6.3-astra");
  return {
    activeThread,
    activeThreadModelSelection: activeThread.modelSelection,
    providerStatuses: [astraProvider(instanceId, "native", false)],
    promptRef: { current: "Check the toolbar once more." },
  };
}

function computerUseReport(
  state: ComputerUseReport["state"],
  platform: ComputerUseReport["platform"] = "macos",
): ComputerUseReport {
  return {
    platform,
    state,
    revision: crypto.randomUUID(),
    canClear: state !== "active" && state !== "cleaning",
  };
}

async function captureComputerUse(owner: ComposerOwner, variant: string) {
  const directory = import.meta.env.VITE_COMPUTER_USE_SCREENSHOT_DIR;
  if (!directory) return;
  await owner.observe("assertion", async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    );
    await page.screenshot({ path: `${directory}/computer-use-${variant}.png` });
  });
}

describe("provider-specific composer menu actions", () => {
  it("uses only the active Codex account’s models, efforts and tiers in opt-in Celestial mode", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      // Use a named account alongside the built-in Codex instance. A model
      // change must keep the exact account, and only Astra offers Persistent.
      const instanceId = ProviderInstanceId.make("codex-work");
      const sol = "gpt-6.2-sol";
      const astra = "gpt-6.3-astra";
      const work: ServerProvider = {
        ...provider("codex", instanceId, "Codex work"),
        codexModelCatalogSource: "native",
        models: [sol, astra].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                currentValue: "low",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  ...(slug === astra ? [{ id: "persistent", label: "Persistent" }] : []),
                ],
              },
              {
                id: "serviceTier",
                label: "Service tier",
                type: "select",
                options: [
                  { id: "default", label: "Standard" },
                  { id: "priority", label: "Fast" },
                ],
              },
            ],
          }),
        })),
      };
      const activeThread = thread();
      activeThread.session = { ...activeThread.session!, providerInstanceId: instanceId };
      activeThread.modelSelection = createModelSelection(instanceId, sol);
      await using fixture = await mountComposer(
        1100,
        {
          activeThread,
          activeThreadModelSelection: activeThread.modelSelection,
          providerStatuses: providers.map((entry) =>
            entry.instanceId === instanceId ? work : entry,
          ),
        },
        owner,
      );
      const selection = () => fixture.composerRef.current?.getSendContext().selectedModelSelection;
      const option = (id: string) => selection()?.options?.find((entry) => entry.id === id)?.value;
      const trigger = page.getByRole("button", { name: /Celestial mode/ });
      const click = (name: string) => owner.observe("selection", () => button(name).click());
      expect(selection()).toMatchObject({ instanceId, model: sol });
      expect(trigger.elements()).toHaveLength(0);
      await fixture.update({ settings: { ...DEFAULT_UNIFIED_SETTINGS, celestialMode: true } });
      await owner.observe("controls", () => trigger.click());

      // Interact through the real native range, then read the same dispatch
      // snapshot as Send. The scene alone cannot attest to an option change.
      const slider = page.getByRole("slider", { name: "Reasoning effort" });
      await owner.observe("controls", () => slider.click());
      expect(button("Persistent").elements()).toHaveLength(0);
      await owner.observe("keyboard", () => userEvent.keyboard("{End}"));
      await owner.observe("assertion", () =>
        expect.poll(() => option("reasoningEffort")).toBe("high"),
      );
      expect(option("serviceTier")).toBe("default");
      await click("Next model");
      await owner.observe("assertion", () =>
        expect.poll(selection).toMatchObject({ instanceId, model: astra }),
      );
      await click("Fast mode");
      await click("Persistent");
      await owner.observe("assertion", () =>
        expect.poll(() => option("reasoningEffort")).toBe("persistent"),
      );
      expect(option("serviceTier")).toBe("priority");
      await click("Persistent");
      await owner.observe("assertion", () =>
        expect.poll(() => option("reasoningEffort")).toBe("high"),
      );
      // The adjacent controls still own the full menu, including actions
      // unrelated to choosing a model, even with the dial folded into the sky.
      await owner.observe("keyboard", () => userEvent.keyboard("{Escape}"));
      await click("More composer controls");
      for (const name of ["Subagent limit…", "Context window…"]) {
        await owner.observe("assertion", () =>
          expect.element(page.getByRole("menuitem", { name, exact: true })).toBeVisible(),
        );
      }
      await owner.observe("keyboard", () => userEvent.keyboard("{Escape}"));
      await owner.observe("controls", () => trigger.click());

      // The ordinary picker still owns cross-provider changes, including
      // returning the composer to its conventional controls on another driver.
      await click("All models");
      await click("Claude personal");
      await owner.observe("selection", () =>
        page.getByRole("listbox").getByText("Claude personal model", { exact: true }).click(),
      );
      await owner.observe("assertion", () =>
        expect.poll(() => selection()?.instanceId).toBe("claudeAgent"),
      );
      expect(trigger.elements()).toHaveLength(0);
      expect(fixture.composerRef.current?.readSnapshot().value).toBe(
        "Unsent prompt must remain here",
      );
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });

  it("opts Gemini into Twin Suns independently and dispatches the exact account's advertised effort", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const instanceId = ProviderInstanceId.make("gemini-work");
      const neon = "gemini-4-neon";
      const helium = "gemini-helium";
      const carbon = "gemini-4-carbon";
      const hosted = "claude-sonnet-5-5";
      // Neon normally advertises Extra. This account has a narrower selector,
      // and its next visible Gemini model differs from native catalog order.
      const work: ServerProvider = {
        ...provider("gemini", instanceId, "Gemini work"),
        models: [helium, neon, carbon, hosted].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Thinking",
                type: "select",
                currentValue: "low",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  ...(slug === helium ? [{ id: "xhigh", label: "Extra" }] : []),
                ],
              },
            ],
          }),
        })),
      };
      const modelSelection = createModelSelection(instanceId, neon);
      await using fixture = await mountComposer(
        1100,
        {
          providerStatuses: [provider("gemini", "gemini-personal", "Gemini personal"), work],
          activeThread: { ...thread(), session: null, modelSelection },
          activeThreadModelSelection: modelSelection,
          settings: { ...DEFAULT_UNIFIED_SETTINGS, celestialMode: true },
        },
        owner,
      );
      const selection = () => fixture.composerRef.current?.getSendContext().selectedModelSelection;
      const trigger = page.getByRole("button", { name: /Celestial mode/ });
      const click = (name: string) => owner.observe("selection", () => button(name).click());
      expect(selection()).toMatchObject({ instanceId, model: neon });
      expect(trigger.elements()).toHaveLength(0);
      await fixture.update({
        settings: {
          ...DEFAULT_UNIFIED_SETTINGS,
          geminiCelestialMode: true,
          providerModelPreferences: {
            [instanceId]: { hiddenModels: [carbon], modelOrder: [neon, carbon, hosted, helium] },
          },
        },
      });
      await owner.observe("controls", () => trigger.click());
      await owner.observe("controls", () =>
        page.getByRole("slider", { name: "Reasoning effort" }).click(),
      );
      for (const absent of ["Fast mode", "Persistent", "Extra"]) {
        expect(button(absent).elements()).toHaveLength(0);
      }
      await owner.observe("keyboard", () => userEvent.keyboard("{End}"));
      await owner.observe("assertion", () =>
        expect
          .poll(selection)
          .toEqual(
            createModelSelection(instanceId, neon, [{ id: "reasoningEffort", value: "high" }]),
          ),
      );

      // Changing models keeps the picker open. Confirm the outgoing selection
      // rather than inferring an effort change from the animated readout.
      await click("Next model");
      await click("Extra");
      await owner.observe("assertion", () =>
        expect
          .poll(selection)
          .toEqual(
            createModelSelection(instanceId, helium, [{ id: "reasoningEffort", value: "xhigh" }]),
          ),
      );
      // Extra must not leak back onto an account/model selector that
      // advertises only three levels. Respect its current native choice.
      await click("Previous model");
      await owner.observe("assertion", () =>
        expect
          .poll(selection)
          .toEqual(
            createModelSelection(instanceId, neon, [{ id: "reasoningEffort", value: "low" }]),
          ),
      );
      expect(button("Extra").elements()).toHaveLength(0);
      // The full picker still exposes the same account's hosted Claude model.
      await click("All models");
      await owner.observe("selection", () =>
        page.getByRole("listbox").getByText(hosted, { exact: true }).click(),
      );
      await owner.observe("assertion", () =>
        expect.poll(selection).toMatchObject({ instanceId, model: hosted }),
      );
      expect(trigger.elements()).toHaveLength(0);
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });

  it("keeps Grok 5 Beta selectable in both pickers and commits Event Horizon drags on release", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const instanceId = ProviderInstanceId.make("grok-work");
      const beta = "grok-5-beta";
      const work: ServerProvider = {
        ...provider("grok", instanceId, "Grok work"),
        models: [
          {
            slug: "grok-4.7",
            name: "Grok 4.7",
            isCustom: false,
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
          {
            slug: beta,
            name: "Grok 5 Beta",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  currentValue: "medium",
                  options: [
                    { id: "max", label: "Max" },
                    { id: "high", label: "High" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "low", label: "Low" },
                  ],
                },
              ],
            }),
          },
        ],
      };
      const modelSelection = createModelSelection(instanceId, "grok-4.7");
      await using fixture = await mountComposer(
        1100,
        {
          activeThread: { ...thread(), session: null, modelSelection },
          activeThreadModelSelection: modelSelection,
          providerStatuses: [provider("grok", "grok-personal", "Grok personal"), work],
          settings: {
            ...DEFAULT_UNIFIED_SETTINGS,
            claudePaperSun: true,
            geminiCelestialMode: true,
            celestialMode: true,
          },
        },
        owner,
      );
      const selection = () => fixture.composerRef.current?.getSendContext().selectedModelSelection;
      const trigger = page.getByRole("button", { name: /Celestial mode/ });
      const slider = page.getByRole("slider", { name: "Reasoning effort" });
      const click = (name: string) => owner.observe("selection", () => button(name).click());
      expect(trigger.elements()).toHaveLength(0);
      await fixture.update({ settings: { ...DEFAULT_UNIFIED_SETTINGS, grokEventHorizon: true } });
      await owner.observe("controls", () => trigger.click());
      // A model with no native reasoning selector must still offer navigation.
      await click("Next model");
      await owner.observe("assertion", () =>
        expect.element(slider).toHaveAttribute("aria-valuetext", "Medium"),
      );
      expect(button("All models").element()).toHaveTextContent("Grok 5 Beta");
      expect(button("Fast mode").elements()).toHaveLength(0);
      const art = document.querySelector<HTMLElement>(".grok-horizon .claude-paper-art")!;
      await dragComposerEffort(owner, art, "right", async () => {
        await owner.observe("assertion", () =>
          expect.element(slider).toHaveAttribute("aria-valuetext", "Max"),
        );
        expect(selection()).toEqual(
          createModelSelection(instanceId, beta, [{ id: "reasoningEffort", value: "medium" }]),
        );
      });
      await owner.observe("assertion", () =>
        expect
          .poll(selection)
          .toEqual(
            createModelSelection(instanceId, beta, [{ id: "reasoningEffort", value: "max" }]),
          ),
      );
      await click("Previous model");
      await click("All models");
      await owner.observe("selection", () =>
        page.getByRole("listbox").getByText("Grok 5 Beta", { exact: true }).click(),
      );
      await owner.observe("assertion", () =>
        expect.poll(selection).toMatchObject({ instanceId, model: beta }),
      );
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });

  it("uses live Claude names and commits Paper Sun drags only on release for the same selector", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const instanceId = ProviderInstanceId.make("claude-work");
      const opus = "claude-opus-preview";
      const future = "claude-fixture-new-family";
      const work: ServerProvider = {
        ...provider("claudeAgent", instanceId, "Claude work"),
        models: [
          {
            slug: opus,
            name: "Claude Opus preview",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  type: "select",
                  currentValue: "high",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra High" },
                    { id: "max", label: "Max" },
                    { id: "ultrathink", label: "Ultrathink" },
                  ],
                  promptInjectedValues: ["ultrathink"],
                },
                { id: "fastMode", label: "Fast Mode", type: "boolean" },
              ],
            }),
          },
          {
            slug: future,
            name: "Claude New Family preview",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  type: "select",
                  currentValue: "medium",
                  options: [
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            }),
          },
        ],
      };
      const personal = provider("claudeAgent", "claudeAgent", "Claude personal");
      const modelSelection = createModelSelection(instanceId, opus);
      await using fixture = await mountComposer(
        1100,
        {
          activeThread: { ...thread(), session: null, modelSelection },
          activeThreadModelSelection: modelSelection,
          providerStatuses: [personal, work],
          settings: { ...DEFAULT_UNIFIED_SETTINGS, celestialMode: true, geminiCelestialMode: true },
        },
        owner,
      );
      const selection = () => fixture.composerRef.current?.getSendContext().selectedModelSelection;
      const option = (id: string) => selection()?.options?.find((entry) => entry.id === id)?.value;
      const click = (name: string) => owner.observe("selection", () => button(name).click());
      const trigger = page.getByRole("button", { name: /Celestial mode/ });
      const slider = page.getByRole("slider", { name: "Reasoning effort" });
      const preview = (label: string) =>
        owner.observe("assertion", () =>
          expect.element(slider).toHaveAttribute("aria-valuetext", label),
        );
      expect(trigger.elements()).toHaveLength(0);
      await fixture.update({ settings: { ...DEFAULT_UNIFIED_SETTINGS, claudePaperSun: true } });
      await owner.observe("controls", () => trigger.click());
      await preview("High");
      expect(button("Ultrathink").elements()).toHaveLength(0);
      // The native catalog can refresh while the panel is visible. The title
      // must follow the refreshed display name without changing the wire ID.
      await fixture.update({
        providerStatuses: [
          personal,
          {
            ...work,
            models: work.models.map((row) =>
              row.slug === opus ? Object.assign({}, row, { name: "Claude Opus updated" }) : row,
            ),
          },
        ],
      });
      await owner.observe("assertion", () =>
        expect.element(button("All models")).toHaveTextContent("Claude Opus updated"),
      );
      await dragComposerEffort(owner, slider.element(), "right", async () => {
        await preview("Max");
        expect(option("effort")).toBe("high");
      });
      await owner.observe("assertion", () => expect.poll(() => option("effort")).toBe("max"));
      await click("Fast mode");
      const art = document.querySelector<HTMLElement>(".claude-paper-art")!;
      await dragComposerEffort(owner, art, "left", async () => {
        await preview("Low");
        expect(option("effort")).toBe("max");
      });
      await owner.observe("assertion", () => expect.poll(() => option("effort")).toBe("low"));
      expect(option("fastMode")).toBe(true);
      expect(selection()).toMatchObject({ instanceId, model: opus });

      // A new native family is selectable before it has dedicated artwork.
      // Neither the previous model's Fast switch nor its Low stop is offered.
      await click("Next model");
      await preview("Medium");
      expect(button("All models").element()).toHaveTextContent("Claude New Family preview");
      expect(button("Fast mode").elements()).toHaveLength(0);
      expect(button("Low").elements()).toHaveLength(0);
      const narrow = createModelSelection(instanceId, future, [{ id: "effort", value: "medium" }]);
      expect(selection()).toEqual(narrow);
      // Disabling the effect during capture retires this gesture. A late
      // release must not update the selection in the conventional picker.
      await dragComposerEffort(owner, slider.element(), "right", async () => {
        await preview("High");
        expect(selection()).toEqual(narrow);
        await fixture.update({ settings: DEFAULT_UNIFIED_SETTINGS });
      });
      expect(trigger.elements()).toHaveLength(0);
      expect(selection()).toEqual(narrow);
      expect(fixture.composerRef.current?.readSnapshot().value).toBe(
        "Unsent prompt must remain here",
      );
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });

  it("keeps vertical effort dragging on the closed Claude trigger without opening Paper Sun", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const slug = "claude-opus-5-5";
      const modelSelection = createModelSelection(instanceId, slug);
      const claude: ServerProvider = {
        ...provider("claudeAgent", instanceId, "Claude personal"),
        models: [
          {
            slug,
            name: "Claude Opus 5.5",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  type: "select",
                  currentValue: "low",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            }),
          },
        ],
      };
      await using fixture = await mountComposer(
        1100,
        {
          activeThread: { ...thread(), session: null, modelSelection },
          activeThreadModelSelection: modelSelection,
          providerStatuses: [claude],
          settings: { ...DEFAULT_UNIFIED_SETTINGS, claudePaperSun: true },
        },
        owner,
      );
      const selection = () => fixture.composerRef.current?.getSendContext().selectedModelSelection;
      const trigger = page.getByRole("button", { name: /Celestial mode/ });
      await dragComposerEffort(owner, trigger.element(), "raise", async () => {
        expect(selection()?.options).toEqual([{ id: "effort", value: "low" }]);
      });
      await owner.observe("assertion", () =>
        expect
          .poll(selection)
          .toEqual(createModelSelection(instanceId, slug, [{ id: "effort", value: "high" }])),
      );
      expect(trigger.element()).toHaveAttribute("aria-expanded", "false");
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });

  it("sends the saved Codex model and options before the live catalog arrives", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const instanceId = ProviderInstanceId.make("codex");
      const savedSelection = createModelSelection(instanceId, "gpt-6.2-sol", [
        { id: "reasoningEffort", value: "max" },
        { id: "serviceTier", value: "default" },
      ]);
      const fallback: ServerProvider = {
        ...provider("codex", instanceId, "Codex personal"),
        codexModelCatalogSource: "fallback",
        models: [{ slug: "gpt-6-astra", name: "GPT-6-Astra", isCustom: false, capabilities: null }],
      };
      const onSend = vi.fn<ChatComposerProps["onSend"]>();
      await using fixture = await mountComposer(
        1100,
        {
          activeThread: { ...thread(), modelSelection: savedSelection },
          activeThreadModelSelection: savedSelection,
          providerStatuses: [fallback],
          onSend,
        },
        owner,
      );
      const submitSelection = vi.fn();
      onSend.mockImplementation((event) => {
        event?.preventDefault();
        submitSelection(fixture.composerRef.current?.getSendContext().selectedModelSelection);
      });

      await owner.observe("controls", () =>
        page.getByRole("button", { name: "Send message", exact: true }).click(),
      );
      expect(submitSelection).toHaveBeenCalledExactlyOnceWith(savedSelection);
    });
  });

  it("keeps secret text editable and excludes its complete/incomplete ranges from native spellcheck", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      await using fixture = await mountComposer(1100, { promptRef: { current: "" } }, owner);
      const editor = fixture.host.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
      const text = "ordinary prose [sec:synthetic-spelling-key] ordinary tail";
      await owner.observe("keyboard", () => page.elementLocator(editor).fill(text));
      await owner.observe("assertion", () =>
        vi.waitFor(() => {
          expect(editor.textContent).toBe(text);
          expect(
            [...editor.querySelectorAll('[spellcheck="false"]')].map(
              (element) => element.textContent,
            ),
          ).toEqual(["[sec:synthetic-spelling-key]"]);
          expect(editor.spellcheck).toBe(true);
          expect(fixture.composerRef.current?.readSnapshot().value).toBe(text);
        }),
      );
      await owner.observe("keyboard", () =>
        page.elementLocator(editor).fill("prose [sec:still-typing"),
      );
      await owner.observe("assertion", () =>
        vi.waitFor(() =>
          expect(editor.querySelector('[spellcheck="false"]')?.textContent).toBe(
            "[sec:still-typing",
          ),
        ),
      );
      await owner.observe("keyboard", () => userEvent.keyboard("{Backspace}{Backspace}"));
      await owner.observe("assertion", () =>
        vi.waitFor(() => expect(editor.textContent).toBe("prose [sec:still-typi")),
      );
      await owner.observe("keyboard", () =>
        page.elementLocator(editor).fill("[sec:first][sec:second]"),
      );
      await owner.observe("assertion", () =>
        vi.waitFor(() => {
          expect(editor.textContent).toBe("[sec:first][sec:second]");
          expect(editor.querySelector('[spellcheck="false"]')?.textContent).toBe(
            "[sec:first][sec:second]",
          );
        }),
      );
      await owner.observe("keyboard", () =>
        page.elementLocator(editor).fill("ordinary prose again"),
      );
      await owner.observe("assertion", () =>
        vi.waitFor(() => expect(editor.querySelector('[spellcheck="false"]')).toBeNull()),
      );
    });
  });

  it("sends the thinking level reached by scrolling, never turning into a prompt-based level", async () => {
    const instanceId = ProviderInstanceId.make("codex");
    const statuses = providers.map((entry) =>
      entry.instanceId === instanceId
        ? {
            ...entry,
            models: [
              {
                slug: "scrolling-model",
                name: "Scrolling model",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Thinking",
                      type: "select",
                      // Highest first, as some providers report them.
                      options: [
                        { id: "ultrathink", label: "Ultrathink" },
                        { id: "max", label: "Max" },
                        { id: "high", label: "High", isDefault: true },
                        { id: "low", label: "Low" },
                      ],
                      promptInjectedValues: ["ultrathink"],
                    },
                  ],
                }),
              },
            ],
          }
        : entry,
    );
    const activeThread = thread();
    activeThread.modelSelection = createModelSelection(instanceId, "scrolling-model", [
      { id: "effort", value: "high" },
    ]);
    await using fixture = await mountComposer(1100, {
      providerStatuses: statuses,
      activeThread,
      activeThreadModelSelection: activeThread.modelSelection,
    });
    const controls = page.getByRole("button", { name: "More composer controls", exact: true });
    const effort = () =>
      fixture.composerRef.current
        ?.getSendContext()
        .selectedModelSelection.options?.find((option) => option.id === "effort")?.value;
    expect(effort()).toBe("high");
    for (const [deltaY, label, value] of [
      [100, "Max", "max"],
      [100, "Max", "max"],
      [-100, "High", "high"],
      [-100, "Low", "low"],
    ] as const) {
      await controls.wheel({ delta: { y: deltaY } });
      await expect.element(controls).not.toHaveAttribute("data-dial-turning");
      expect(controls.element().textContent).toBe(label);
      expect(effort()).toBe(value);
    }
    expect(fixture.composerRef.current?.readSnapshot().value).toBe(
      "Unsent prompt must remain here",
    );
    await expect.element(controls).toHaveAttribute("aria-expanded", "false");
  });

  it("saves Daybreak Off when switching to an unsupported model and keeps it Off when switching back", async () => {
    const instanceId = ProviderInstanceId.make("codex");
    const effort = {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select" as const,
      currentValue: "high",
      options: [{ id: "high", label: "High" }],
    };
    const statuses = providers.map((entry) =>
      entry.instanceId === instanceId
        ? {
            ...entry,
            models: [
              {
                slug: "blue-capable-model",
                name: "Blue capable model",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    effort,
                    {
                      id: "cyberAccessProgram",
                      label: "Daybreak",
                      type: "select",
                      currentValue: "standard",
                      options: [
                        { id: "standard", label: "Off" },
                        { id: "daybreakBlue", label: "Blue" },
                      ],
                    },
                  ],
                }),
              },
              {
                slug: "standard-model",
                name: "Standard model",
                isCustom: false,
                capabilities: createModelCapabilities({ optionDescriptors: [effort] }),
              },
            ],
          }
        : entry,
    );
    const activeThread = thread();
    activeThread.modelSelection = createModelSelection(instanceId, "blue-capable-model", [
      { id: "reasoningEffort", value: "high" },
      { id: "cyberAccessProgram", value: "daybreakBlue" },
    ]);
    await using fixture = await mountComposer(1100, {
      providerStatuses: statuses,
      activeThread,
      activeThreadModelSelection: activeThread.modelSelection,
    });
    expect(
      fixture.composerRef.current?.getSendContext().selectedModelSelection.options,
    ).toContainEqual({ id: "cyberAccessProgram", value: "daybreakBlue" });
    const selectModel = async (name: string, slug: string) => {
      const trigger = fixture.host.querySelector<HTMLElement>(
        '[data-chat-provider-model-picker="true"]',
      )!;
      await page.elementLocator(trigger).click();
      await page.getByRole("button", { name: "Codex personal", exact: true }).click();
      await page.getByText(name, { exact: true }).click();
      await vi.waitFor(() =>
        expect(fixture.composerRef.current?.getSendContext().selectedModelSelection.model).toBe(
          slug,
        ),
      );
      await expect.element(page.elementLocator(trigger)).toHaveAttribute("aria-expanded", "false");
    };
    const offOptions = [
      { id: "reasoningEffort", value: "high" },
      { id: "cyberAccessProgram", value: "standard" },
    ];
    await selectModel("Standard model", "standard-model");
    expect(
      useComposerDraftStore.getState().getComposerDraft(fixture.props.composerDraftTarget)
        ?.modelSelectionByProvider[instanceId]?.options,
    ).toEqual(offOptions);
    expect(fixture.composerRef.current?.getSendContext().selectedModelSelection.options).toEqual(
      offOptions,
    );
    await selectModel("Blue capable model", "blue-capable-model");
    expect(fixture.composerRef.current?.getSendContext().selectedModelSelection.options).toEqual(
      offOptions,
    );
    await page.getByRole("button", { name: "More composer controls", exact: true }).click();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Off", exact: true }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("menuitemradio", { name: "Blue", exact: true }))
      .toHaveAttribute("aria-checked", "false");
    expect(fixture.onSend).not.toHaveBeenCalled();
  });

  it("shows the selected Gemini account quota before context usage and retains an out-of-date reading", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      quotaConnection.connected = true;
      const stopQuotaRefresh = vi.fn();
      subscribeGeminiQuotaRefresh.mockReturnValue(stopQuotaRefresh);
      const accounts = [
        { id: "gemini-personal", label: "Gemini personal", usedPercent: 85 },
        { id: "gemini-work", label: "Gemini work", usedPercent: 25 },
      ].map(({ id, label, usedPercent }): ServerProvider => {
        const quotaGroup = {
          limitId: "gemini-models",
          limitName: "Gemini models",
          primary: {
            usedPercent,
            windowDurationMins: 300,
            resetsAt: Math.floor(Date.now() / 1000) + 3600,
          },
        };
        return {
          ...provider("gemini", id, label),
          accountRateLimits: {
            checkedAt: new Date().toISOString(),
            rateLimits: quotaGroup,
            rateLimitsByLimitId: { [quotaGroup.limitId]: quotaGroup },
          },
        };
      });
      const modelSelection = createModelSelection(
        ProviderInstanceId.make("gemini-work"),
        "gemini-4-neon",
      );
      const fixture = await mountComposer(
        860,
        {
          providerStatuses: accounts,
          activeThread: { ...thread(), session: null, modelSelection },
          activeThreadModelSelection: modelSelection,
          activeThreadActivities: [],
        },
        owner,
      );
      expect(subscribeGeminiQuotaRefresh).not.toHaveBeenCalled();
      await owner.observe("controls", () =>
        page.getByRole("button", { name: "Usage", exact: true }).click(),
      );
      await owner.observe("assertion", async () => {
        await expect.element(page.getByText("Gemini models", { exact: true })).toBeVisible();
        await expect
          .poll(() => subscribeGeminiQuotaRefresh.mock.calls.map(([input]) => input))
          .toEqual([{ instanceId: modelSelection.instanceId }]);
        await expect.element(page.getByText("75% left", { exact: true })).toBeVisible();
        await expect.element(page.getByText(/^5h reset:/u)).toBeVisible();
        expect(stopQuotaRefresh).not.toHaveBeenCalled();
        await expect.element(page.getByText("15% left", { exact: true })).not.toBeInTheDocument();
      });

      await fixture.update({
        providerStatuses: accounts.map((account) =>
          account.instanceId === modelSelection.instanceId && account.accountRateLimits
            ? {
                ...account,
                auth: { status: "unknown" },
                accountRateLimits: { ...account.accountRateLimits, stale: true },
              }
            : account,
        ),
      });
      await owner.observe("assertion", async () => {
        const observed = document.querySelector<HTMLElement>("[data-account-quota-observed]");
        expect(observed?.textContent).toMatch(/^As of /u);
        await expect
          .element(page.getByText("Showing last reported quota.", { exact: true }))
          .not.toBeInTheDocument();
        await expect.poll(() => stopQuotaRefresh.mock.calls.length).toBe(1);
        await expect.element(page.getByText("75% left", { exact: true })).toBeVisible();
        await expect.element(page.getByText(/^5h reset:/u)).toBeVisible();
      });

      await fixture.update({
        providerStatuses: accounts.map((account) =>
          account.instanceId === modelSelection.instanceId
            ? provider("gemini", account.instanceId, "Gemini work")
            : account,
        ),
      });
      await owner.observe("assertion", async () => {
        await expect
          .element(page.getByText("Antigravity quota is unavailable.", { exact: true }))
          .toBeVisible();
        await expect.element(page.getByText("75% left", { exact: true })).not.toBeInTheDocument();
        await expect.element(page.getByText("15% left", { exact: true })).not.toBeInTheDocument();
        expect(fixture.onSend).not.toHaveBeenCalled();
        expect(subscribeQuota).not.toHaveBeenCalled();
        await expect.poll(() => subscribeGeminiQuotaRefresh.mock.calls.length).toBe(2);
      });
      await owner.observe("keyboard", () => userEvent.keyboard("{Escape}"));
      await owner.observe("assertion", () =>
        expect.poll(() => stopQuotaRefresh.mock.calls.length).toBe(2),
      );
    });
  });

  it("keeps Stop beside the draft through Computer Use and fences late actions by runtime", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    const root = document.documentElement;
    const originalFontSize = root.style.fontSize;
    const originalClassName = root.className;
    try {
      await owner.run(async () => {
        quotaConnection.connected = true;
        const unsubscribe = vi.fn();
        subscribeComputerUse.mockReturnValue(unsubscribe);
        const sample = computerUseFixture();
        const { activeThread } = sample;
        const activity = {
          label: "Working…",
          attention: false,
          agentCount: 1,
          taskCount: 0,
          canInspect: true,
        };
        const fixture = await mountComposer(740, { ...sample, phase: "running", activity }, owner);
        fixture.host.style.marginInline = "auto";
        fixture.host.style.paddingTop = "1rem";
        root.classList.remove("dark");
        applyInterfaceScalePercent(100);
        await owner.observe("viewport", () => page.viewport(800, 220));
        const [input, publish, options] = subscribeComputerUse.mock.calls[0]!;
        expect(input).toEqual({
          threadId: activeThread.id,
          instanceId: "codex",
          runtimeId: activeThread.session?.subagentRuntimeId,
        });
        const stop = page.getByRole("button", { name: "Stop", exact: true });
        const send = page.getByRole("button", { name: "Queue message" });
        const live = page.getByRole("button", { name: "Using computer…. Show tasks" });
        const trigger = page.getByRole("button", { name: "Clear cursor", exact: true });
        expect(fixture.host.querySelector("[data-computer-use]")).toBeNull();
        expect(stop.query()).toBeNull();
        publish({ report: computerUseReport("active") });
        await owner.observe("assertion", () => expect.element(live).toBeVisible());
        expect(page.getByText("Working…").query()).toBeNull();
        expect(trigger.query()).toBeNull();
        await owner.observe("assertion", () => expect.element(stop).toBeVisible());
        await owner.observe("assertion", () => expect.element(send).toBeVisible());
        await captureComputerUse(owner, "active");
        root.classList.add("dark");
        applyInterfaceScalePercent(130);
        fixture.host.style.width = "406px";
        await owner.observe("viewport", () => page.viewport(430, 295));
        await owner.observe("assertion", () =>
          vi.waitFor(() => {
            const a = stop.element().getBoundingClientRect(),
              b = send.element().getBoundingClientRect();
            expect(a.right).toBeLessThanOrEqual(b.left);
            expect(b.right).toBeLessThanOrEqual(window.innerWidth);
            const picker = fixture.host.querySelector<HTMLElement>(
              "[data-chat-provider-model-picker]",
            )!;
            const controls = picker.parentElement!;
            expect(controls.scrollWidth).toBeLessThanOrEqual(controls.clientWidth + 1);
            expect(picker.getBoundingClientRect().width).toBeGreaterThan(30);
            expect(
              document
                .elementFromPoint(a.left + a.width / 2, a.top + a.height / 2)
                ?.closest("button"),
            ).toBe(stop.element());
          }),
        );
        await captureComputerUse(owner, "active-narrow");
        await owner.observe("controls", () => stop.click());
        expect(fixture.props.onInterrupt).toHaveBeenCalledOnce();
        const approval = {
          requestId: ApprovalRequestId.make("computer-approval"),
          requestKind: "file-read" as const,
          createdAt,
        };
        await fixture.update({
          activePendingApproval: approval,
          pendingApprovals: [approval],
          activity: {
            ...activity,
            label: "Waiting for approval",
            attention: true,
            canInspect: false,
          },
        });
        await owner.observe("assertion", () =>
          expect.element(page.getByText("Waiting for approval")).toBeVisible(),
        );
        expect(live.query()).toBeNull();
        await owner.observe("controls", () => stop.click());
        expect(fixture.props.onInterrupt).toHaveBeenCalledTimes(2);
        expect(fixture.props.onRespondToApproval).not.toHaveBeenCalled();
        await fixture.update({
          activePendingApproval: null,
          pendingApprovals: [],
          activity: { ...activity, label: "Waiting for a background task to finish…" },
        });
        const pending = computerUseReport("pending");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          publish({ report: pending });
          await owner.observe("assertion", () => expect.element(live).toBeVisible());
          await vi.advanceTimersByTimeAsync(7999);
          expect(trigger.query()).toBeNull();
          await vi.advanceTimersByTimeAsync(1);
        } finally {
          vi.useRealTimers();
        }
        await owner.observe("assertion", () => expect.element(trigger).toBeVisible());
        expect(stop.query()).not.toBeNull();
        await captureComputerUse(owner, "pending");
        fixture.host.style.paddingTop = "240px";
        await owner.observe("viewport", () => page.viewport(430, 530));
        await owner.observe("controls", () => trigger.click());
        const panel = page.getByRole("dialog");
        await owner.observe("assertion", () =>
          vi.waitFor(() => expect(panel.element().textContent).toContain("Codex keeps working")),
        );
        const clear = panel.getByRole("button", { name: "Clear cursor" });
        const ack = deferred<ComputerUseResult>();
        clearComputerUse.mockReturnValueOnce(ack.promise);
        await owner.observe("controls", () => clear.click());
        await owner.observe("assertion", () => expect.element(clear).toBeDisabled());
        expect(clearComputerUse).toHaveBeenCalledExactlyOnceWith({
          ...input,
          revision: pending.revision,
        });
        publish({ report: computerUseReport("cleaning") });
        await owner.observe("assertion", () =>
          vi.waitFor(() => expect(panel.element().textContent).toContain("Releasing control…")),
        );
        publish({ report: computerUseReport("active") });
        ack.resolve({ report: computerUseReport("idle") });
        await owner.observe("assertion", () =>
          vi.waitFor(() =>
            expect(panel.element().textContent).toContain("using the computer again"),
          ),
        );
        expect(clear.query()).toBeNull();
        await fixture.update({
          activeThread: {
            ...activeThread,
            session: { ...activeThread.session!, subagentRuntimeId: crypto.randomUUID() },
          },
        });
        expect(unsubscribe).toHaveBeenCalledOnce();
        publish({ report: computerUseReport("active") });
        await owner.observe("assertion", () => expect.element(live).not.toBeInTheDocument());
        expect(panel.query()).toBeNull();
        const [, current, currentOptions] = subscribeComputerUse.mock.calls[1]!;
        current({ report: computerUseReport("active") });
        await owner.observe("assertion", () => expect.element(live).toBeVisible());
        currentOptions?.onResubscribe?.();
        await owner.observe("assertion", () => expect.element(live).not.toBeInTheDocument());
        expect(stop.query()).toBeNull();
        options?.onResubscribe?.();
        current({ report: null });
        await fixture.setPane({ active: false, visible: false });
        expect(unsubscribe).toHaveBeenCalledTimes(2);
        expect(fixture.onSend).not.toHaveBeenCalled();
      });
    } finally {
      root.style.fontSize = originalFontSize;
      root.className = originalClassName;
    }
  });

  it("hides unused Computer Use and discloses recovery only when relevant", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    const root = document.documentElement;
    const originalFontSize = root.style.fontSize;
    const originalClassName = root.className;
    try {
      await owner.run(async () => {
        quotaConnection.connected = true;
        subscribeComputerUse.mockReturnValue(vi.fn());
        const fixture = await mountComposer(406, computerUseFixture(), owner);
        const [, publish] = subscribeComputerUse.mock.calls[0]!;
        const trigger = page.getByRole("button", { name: "Clear cursor", exact: true });
        const dialog = page.getByRole("dialog");
        const clear = dialog.getByRole("button", { name: "Clear cursor" });
        const escape = async () => {
          await owner.observe("keyboard", () => userEvent.keyboard("{Escape}"));
          await owner.observe("assertion", () => expect.element(dialog).not.toBeInTheDocument());
        };
        fixture.host.style.marginInline = "auto";
        fixture.host.style.paddingTop = "1rem";
        root.classList.add("dark");
        applyInterfaceScalePercent(130);
        await owner.observe("viewport", () => page.viewport(430, 295));
        const idle = { ...computerUseReport("idle"), canClear: false };
        publish({ report: idle });
        await owner.observe("assertion", () => expect.element(trigger).not.toBeInTheDocument());
        expect(fixture.host.querySelector("[data-computer-use]")).toBeNull();
        await captureComputerUse(owner, "unused");
        publish({ report: computerUseReport("idle") });
        await owner.observe("assertion", () => expect.element(trigger).toBeVisible());
        await captureComputerUse(owner, "finished");
        for (const [dark, scale] of [
          [false, 80],
          [true, 130],
        ] as const) {
          root.classList.toggle("dark", dark);
          applyInterfaceScalePercent(scale);
          fixture.host.style.paddingTop = scale === 80 ? "158px" : "242px";
          await owner.observe("viewport", () => page.viewport(430, scale === 80 ? 335 : 525));
          await owner.observe("controls", () => trigger.click());
          await owner.observe("assertion", () => expect.element(clear).toBeVisible());
          expect(dialog.element().textContent).toContain("temporary computer session");
          expect(dialog.element().textContent).toContain("chat and app permissions");
          await owner.observe("assertion", () =>
            vi.waitFor(() => {
              const popup = dialog.element().getBoundingClientRect(),
                control = clear.element().getBoundingClientRect();
              expect(popup.left).toBeGreaterThanOrEqual(0);
              expect(popup.right).toBeLessThanOrEqual(window.innerWidth);
              expect(popup.top).toBeGreaterThanOrEqual(0);
              expect(popup.bottom).toBeLessThanOrEqual(window.innerHeight);
              expect(control.right).toBeLessThanOrEqual(popup.right);
              expect(control.bottom).toBeLessThanOrEqual(popup.bottom);
              expect(
                document.elementFromPoint(
                  control.x + control.width / 2,
                  control.y + control.height / 2,
                ),
              ).toBe(clear.element());
            }),
          );
          await captureComputerUse(owner, String(scale));
          if (scale === 80) await escape();
        }
        clearComputerUse.mockRejectedValueOnce(new Error("private provider details"));
        await owner.observe("controls", () => clear.click());
        await owner.observe("assertion", () =>
          expect.element(dialog.getByRole("alert")).toBeVisible(),
        );
        expect(document.body.textContent).not.toContain("private provider details");
        clearComputerUse.mockResolvedValueOnce({ report: idle });
        await owner.observe("controls", () => clear.click());
        await owner.observe("assertion", () =>
          vi.waitFor(() => expect(dialog.element().textContent).toContain("Release confirmed")),
        );
        expect(trigger.query()).toBeNull();
        expect(page.getByRole("button", { name: "Released", exact: true }).query()).not.toBeNull();
        await captureComputerUse(owner, "confirmed");
        await escape();
        expect(fixture.props.focusComposer).toHaveBeenCalled();
        expect(trigger.query()).toBeNull();
        const warning = page.getByRole("button", { name: "Release not confirmed" });
        for (const canClear of [true, false]) {
          publish({ report: { ...computerUseReport("failed", "windows"), canClear } });
          await owner.observe("assertion", () => expect.element(warning).toBeVisible());
          await owner.observe("controls", () => warning.click());
          await owner.observe("assertion", () =>
            vi.waitFor(() => expect(dialog.element().textContent).toContain("Check the computer")),
          );
          const release = dialog.getByRole("button", { name: "Release control" });
          expect(Boolean(release.query())).toBe(canClear);
          expect(dialog.element().textContent).toContain("Codex didn’t confirm the release");
          expect(dialog.element().textContent).toContain(canClear ? "reset" : "can’t try again");
          await captureComputerUse(owner, canClear ? "failed" : "failed-unavailable");
          if (canClear) {
            clearComputerUse.mockResolvedValueOnce({
              report: { ...computerUseReport("failed", "windows"), canClear: false },
            });
            await owner.observe("controls", () => release.click());
            await owner.observe("assertion", () =>
              vi.waitFor(() => expect(dialog.element().textContent).toContain("can’t try again")),
            );
            expect(release.query()).toBeNull();
            expect(dialog.element().textContent).not.toContain("Release confirmed");
          }
          await escape();
        }
        await fixture.update({
          environmentUnavailable: { label: "Offline", connectionState: "disconnected" },
        });
        await owner.observe("assertion", () => expect.element(warning).not.toBeInTheDocument());
        expect(fixture.onSend).not.toHaveBeenCalled();
      });
    } finally {
      root.style.fontSize = originalFontSize;
      root.className = originalClassName;
    }
  });

  it("restores native AstreaAI image and text drafts, writes only routing metadata and locks on sign-out", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const account = provider("axiom", "custom", "Personal");
      const activeThread = thread();
      activeThread.modelSelection = createModelSelection(account.instanceId, "grok-code-fast-1");
      activeThread.session = {
        ...activeThread.session!,
        provider: ProviderDriverKind.make("axiom"),
        providerInstanceId: account.instanceId,
      };
      const value = "private-acp-prompt";
      const dataUrl =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aTcAAAAASUVORK5CYII=";
      astreaDraft.mockClear().mockResolvedValueOnce({
        revision: 3,
        draft: {
          prompt: value,
          attachments: [
            {
              type: "image",
              name: "private-file.png",
              mimeType: "image/png",
              sizeBytes: 68,
              dataUrl,
            },
          ],
        },
      });
      await using fixture = await mountComposer(
        860,
        {
          providerStatuses: [...providers, account],
          activeThread,
          activeThreadModelSelection: activeThread.modelSelection,
          promptRef: { current: "" },
        },
        owner,
      );
      const editor = fixture.host.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
      await owner.observe("assertion", () => expect.poll(() => editor.textContent).toBe(value));
      expect(fixture.composerRef.current?.getSendContext().images[0]?.name).toBe(
        "private-file.png",
      );
      await owner.observe("keyboard", () => page.elementLocator(editor).fill("next-private-text"));
      expect(await flushAstreaDraft(fixture.props.composerDraftTarget)).toBe(true);
      const saved = astreaDraft.mock.calls.find(([input]) => input.action === "save")?.[0];
      expect(saved).toMatchObject({
        action: "save",
        revision: 3,
        instanceId: "custom",
        threadId: activeThread.id,
        contentScope: "account-scope",
        draft: { prompt: "next-private-text", attachments: [{ dataUrl }] },
      });
      expect(flushComposerDraftPersistence()).toBe(true);
      const raw = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      expect(raw).toContain('"nativeInstanceId":"custom"');
      for (const content of [
        value,
        "private-file.png",
        dataUrl,
        "next-private-text",
        "account-scope",
      ])
        expect(raw).not.toContain(content);
      await fixture.update({
        providerStatuses: [...providers, { ...account, auth: { status: "unauthenticated" } }],
      });
      await owner.observe("assertion", () =>
        expect.element(page.getByText(/Sign in and update AstreaAI/)).toBeVisible(),
      );
      expect(editor.textContent).not.toContain("next-private-text");
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });

  it("uses the existing composer tab for AstreaAI and clears its inspector when the selected model changes", async () => {
    const axiom: ServerProvider = {
      ...provider("axiom", "axiom-personal", "AstreaAI personal"),
      models: [
        {
          slug: "axiom-model",
          name: "AstreaAI model",
          isCustom: false,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
        {
          slug: "axiom-other",
          name: "AstreaAI other model",
          isCustom: false,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
      ],
    };
    const activeThread = thread();
    activeThread.modelSelection = createModelSelection(axiom.instanceId, "axiom-model");
    activeThread.session = {
      ...activeThread.session!,
      provider: ProviderDriverKind.make("axiom"),
      providerInstanceId: axiom.instanceId,
    };
    await using fixture = await mountComposer(860, {
      providerStatuses: [...providers, axiom],
      activeThread,
      activeThreadModelSelection: activeThread.modelSelection,
    });
    await waitForTabEntrance();
    const tab = document.querySelector<HTMLElement>(".cafe-composer-tab")!;
    await expect.element(page.elementLocator(tab)).toHaveAttribute("data-popup-open", "false");
    await page.getByRole("button", { name: "Verification unavailable", exact: true }).click();
    await expect.element(page.getByRole("dialog", { name: "AstreaAI verification" })).toBeVisible();
    await expect.element(page.elementLocator(tab)).toHaveAttribute("data-popup-open", "true");
    useComposerDraftStore
      .getState()
      .setModelSelection(
        fixture.props.composerDraftTarget,
        createModelSelection(axiom.instanceId, "axiom-other"),
      );
    await expect
      .element(page.getByRole("dialog", { name: "AstreaAI verification" }))
      .not.toBeInTheDocument();
    await expect.element(page.elementLocator(tab)).toHaveAttribute("data-popup-open", "false");
    expect(fixture.onSend).not.toHaveBeenCalled();
  });
  it("mounts MCP review and carries only the acknowledged current-model revision into sends", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const axiom: ServerProvider = {
        ...provider("axiom", "axiom-personal", "AstreaAI personal"),
        models: ["axiom-model", "axiom-other"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        })),
      };
      const activeThread = thread();
      activeThread.modelSelection = createModelSelection(axiom.instanceId, "axiom-model");
      activeThread.session = {
        ...activeThread.session!,
        provider: ProviderDriverKind.make("axiom"),
        providerInstanceId: axiom.instanceId,
      };
      const mcp = {
        revision: 4,
        selectedTools: ["mcp__fixture__example"],
        servers: [
          {
            name: "fixture",
            command: "fixture-command",
            args: [],
            enabled: true,
            environmentKeys: [],
            status: "tested",
            error: null,
            tools: [
              {
                name: "mcp__fixture__example",
                description: "Fixture tool",
                schemaHash: "a".repeat(64),
              },
            ],
          },
        ],
      };
      manageProviderMcp.mockResolvedValue({ state: mcp });
      await using fixture = await mountComposer(
        860,
        {
          providerStatuses: [...providers, axiom],
          activeThread,
          activeThreadModelSelection: activeThread.modelSelection,
        },
        owner,
      );
      expect(fixture.composerRef.current?.getSendContext().axiomMcpRevision).toBeUndefined();
      await owner.observe("controls", () =>
        page.getByRole("button", { name: "MCP tools", exact: true }).click(),
      );
      expect(manageProviderMcp).not.toHaveBeenCalled();
      await owner.observe("controls", () =>
        page.getByRole("button", { name: "Refresh", exact: true }).click(),
      );
      await owner.observe("assertion", () =>
        expect
          .element(page.getByRole("checkbox", { name: "mcp__fixture__example Fixture tool" }))
          .toBeChecked(),
      );
      await owner.observe("assertion", () =>
        expect.poll(() => fixture.composerRef.current?.getSendContext().axiomMcpRevision).toBe(4),
      );
      expect(manageProviderMcp.mock.calls[0]?.[0]).toMatchObject({
        instanceId: axiom.instanceId,
        threadId: activeThread.id,
        runtimeId: activeThread.session.subagentRuntimeId,
        modelId: "axiom-model",
        action: { kind: "list" },
      });
      await owner.observe("keyboard", () => userEvent.keyboard("{Escape}"));
      useComposerDraftStore
        .getState()
        .setModelSelection(
          fixture.props.composerDraftTarget,
          createModelSelection(axiom.instanceId, "axiom-other"),
        );
      await owner.observe("assertion", () =>
        expect
          .poll(() => fixture.composerRef.current?.getSendContext().selectedModel)
          .toBe("axiom-other"),
      );
      expect(fixture.composerRef.current?.getSendContext().axiomMcpRevision).toBeUndefined();
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });
  it("marks AstreaAI compaction only after a deliberate menu selection and withdraws edited intent", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const axiom: ServerProvider = {
        ...provider("axiom", "axiom-personal", "AstreaAI personal"),
        models: [
          {
            slug: "native-model",
            name: "Native model",
            isCustom: false,
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
        ],
      };
      const activeThread = thread();
      activeThread.modelSelection = createModelSelection(axiom.instanceId, "native-model");
      activeThread.session = {
        ...activeThread.session!,
        provider: ProviderDriverKind.make("axiom"),
        providerInstanceId: axiom.instanceId,
      };
      await using fixture = await mountComposer(
        860,
        {
          providerStatuses: [...providers, axiom],
          activeThread,
          activeThreadModelSelection: activeThread.modelSelection,
          promptRef: { current: "" },
        },
        owner,
      );
      const editor = fixture.host.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
      await owner.observe("keyboard", () => page.elementLocator(editor).fill("/compact"));
      expect(fixture.composerRef.current?.getSendContext().axiomCommand).toBeUndefined();
      await owner.observe("controls", () =>
        page.getByRole("option", { name: /^\/compact\b/ }).click(),
      );
      await owner.observe("assertion", () =>
        expect
          .poll(() => fixture.composerRef.current?.getSendContext().axiomCommand)
          .toEqual({ name: "compact" }),
      );
      useComposerDraftStore
        .getState()
        .setPrompt(fixture.props.composerDraftTarget, "ordinary prompt");
      expect(fixture.composerRef.current?.getSendContext().axiomCommand).toBeUndefined();
      expect(fixture.onSend).not.toHaveBeenCalled();
    });
  });
  afterEach(async () => {
    // afterEach runs before onTestFinished. Join the same exact owner before
    // any shared draft, mock, locale or viewport reset can expose new controls.
    await activeComposerOwner?.cleanup();
    quotaConnection.connected = false;
    imageOptimizeTarget.bytes = undefined;
    subscribeQuota.mockReset();
    subscribeGeminiQuotaRefresh.mockReset();
    manageProviderMcp.mockReset();
    subscribeComputerUse.mockReset();
    clearComputerUse.mockReset();
    refreshProviderModels.mockReset().mockResolvedValue(undefined);
    useUiStateStore.setState({ composerTabCollapsed: false });
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
    });
  });

  it("binds message priority to the selected Claude account, capability and chat", async (context) => {
    // Register retirement before the first viewport/render await. A hard test
    // timeout must join this journey's native selections before shared reset.
    const owner = createComposerOwner(context, "composer-delivery");
    await owner.run(async () => {
      await using fixture = await owner.observe("mount", () => mountComposer(1100, {}, owner));
      const expectNoDeliveryControls = async () => {
        const controls = document.querySelector('button[aria-label="More composer controls"]');
        if (controls === null) return;
        await owner.observe("controls", () => page.elementLocator(controls).click());
        const menu = page.getByRole("menu");
        await owner.observe("assertion", () => expect.element(menu).toBeVisible());
        await owner.observe("assertion", () =>
          expect
            .element(menu.getByText("Message delivery", { exact: true }))
            .not.toBeInTheDocument(),
        );
        await closeComposerControlsWithKeyboard(owner);
      };
      try {
        await owner.observe("selection", () => fixture.select("claudeAgent"));
        await owner.observe("controls", () =>
          page.getByRole("button", { name: "More composer controls", exact: true }).click(),
        );
        await owner.observe("controls", () =>
          page.getByRole("menuitemradio", { name: "Later", exact: true }).click(),
        );
        await closeComposerControlsWithKeyboard(owner);
        await owner.observe("assertion", () =>
          expect.element(page.getByRole("menu")).not.toBeInTheDocument(),
        );
        expect(fixture.composerRef.current?.getSendContext().deliveryPriority).toBe("later");
        for (const id of ["claude-work", "codex"]) {
          await owner.observe("selection", () => fixture.select(id));
          expect(fixture.composerRef.current?.getSendContext()).not.toHaveProperty(
            "deliveryPriority",
          );
          if (id !== "claude-work") await expectNoDeliveryControls();
        }
        await owner.observe("selection", () => fixture.select("claudeAgent"));
        await owner.observe("render", () =>
          fixture.update({
            providerStatuses: providers.map((entry) =>
              entry.instanceId === "claudeAgent"
                ? {
                    ...entry,
                    runtimeCapabilities: {
                      liveSteer: "supported",
                      threadGoals: "unsupported",
                      deliveryPriority: false,
                    },
                  }
                : entry,
            ),
          }),
        );
        expect(fixture.composerRef.current?.getSendContext()).not.toHaveProperty(
          "deliveryPriority",
        );
        await expectNoDeliveryControls();
        expect(document.querySelector('[data-chat-composer-tab="true"]')).toBeNull();
        await owner.observe("render", () => fixture.update({ providerStatuses: providers }));
        await owner.observe("controls", () =>
          page.getByRole("button", { name: "More composer controls", exact: true }).click(),
        );
        await owner.observe("controls", () =>
          page.getByRole("menuitemradio", { name: "Now", exact: true }).click(),
        );
        await closeComposerControlsWithKeyboard(owner);
        await owner.observe("assertion", () =>
          expect.element(page.getByRole("menu")).not.toBeInTheDocument(),
        );
        expect(fixture.composerRef.current?.getSendContext().deliveryPriority).toBe("now");
        const nextThread = thread("other-chat");
        const nextRef = { environmentId, threadId: nextThread.id };
        owner.assertActive();
        useComposerDraftStore
          .getState()
          .setModelSelection(
            nextRef,
            createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-6"),
          );
        await owner.observe("render", () =>
          fixture.update({
            activeThread: nextThread,
            activeThreadId: nextThread.id,
            routeThreadRef: nextRef,
            composerDraftTarget: nextRef,
          }),
        );
        expect(fixture.composerRef.current?.getSendContext()).not.toHaveProperty(
          "deliveryPriority",
        );
        expect(fixture.onSend).not.toHaveBeenCalled();
      } catch (failure) {
        owner.markBodyFailed();
        throw failure;
      }
    });
  });

  it("reports provider attachment validation errors and auto-optimizes oversized PNG screenshots", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const geminiInstance = ProviderInstanceId.make("gemini");
      const axiomInstance = ProviderInstanceId.make("axiom");
      const geminiProvider = provider("gemini", geminiInstance, "Gemini");
      const axiomProvider = provider("axiom", axiomInstance, "AstreaAI");
      const geminiThread = {
        ...thread("composer-attachment-chat"),
        modelSelection: createModelSelection(geminiInstance, "gemini-4-neon"),
        session: {
          provider: ProviderDriverKind.make("gemini"),
          providerInstanceId: geminiInstance,
          status: "ready" as const,
          orchestrationStatus: "ready" as const,
          createdAt,
          updatedAt: createdAt,
          subagentRuntimeId: "fixture-runtime",
        },
      };
      const geminiRef = { environmentId, threadId: geminiThread.id };
      const setThreadError = vi.fn();

      await using fixture = await mountComposer(
        1100,
        {
          activeThread: geminiThread,
          activeThreadId: geminiThread.id,
          routeThreadRef: geminiRef,
          composerDraftTarget: geminiRef,
          activeThreadModelSelection: geminiThread.modelSelection,
          lockedProvider: ProviderDriverKind.make("gemini"),
          providerStatuses: [...providers, geminiProvider, axiomProvider],
          setThreadError,
        },
        owner,
      );

      const fileInput = fixture.host.querySelector<HTMLInputElement>('input[type="file"]')!;
      const attachFiles = (files: File[]) => {
        const transfer = new DataTransfer();
        for (const file of files) transfer.items.add(file);
        fileInput.files = transfer.files;
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      };

      // 1. GIFs are rejected on Gemini with actionable format feedback.
      attachFiles([new File([new Uint8Array(64)], "clip.gif", { type: "image/gif" })]);
      await owner.observe("assertion", () =>
        vi.waitFor(() => {
          expect(setThreadError).toHaveBeenLastCalledWith(
            geminiThread.id,
            "'clip.gif' uses an image format not supported by this provider. Use PNG, JPEG, or WebP.",
          );
        }),
      );

      // 2. Oversized PNG (above synthetic targetMaxBytes) is optimized to decodable WebP and attached cleanly.
      const syntheticTargetBytes = 12 * 1024;
      imageOptimizeTarget.bytes = syntheticTargetBytes;
      const canvas = document.createElement("canvas");
      canvas.width = 256;
      canvas.height = 256;
      let largePng: File;
      try {
        const ctx = canvas.getContext("2d")!;
        const imageData = ctx.createImageData(256, 256);
        for (let y = 0; y < 256; y++) {
          for (let x = 0; x < 256; x++) {
            const offset = (y * 256 + x) * 4;
            imageData.data[offset] = 128 + Math.round(127 * Math.sin(x / 18) * Math.cos(y / 22));
            imageData.data[offset + 1] = 128 + Math.round(127 * Math.cos((x + y) / 24));
            imageData.data[offset + 2] = 128 + Math.round(127 * Math.sin((x - y) / 20));
            imageData.data[offset + 3] = 255;
          }
        }
        ctx.putImageData(imageData, 0, 0);
        const blob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            (encoded) => (encoded ? resolve(encoded) : reject(new Error("no png"))),
            "image/png",
          ),
        );
        largePng = new File([blob], "retina-shot.png", { type: "image/png" });
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
      expect(largePng.size).toBeGreaterThan(syntheticTargetBytes);

      setThreadError.mockClear();
      attachFiles([largePng]);
      await owner.observe("assertion", () =>
        vi.waitFor(() => {
          const images = useComposerDraftStore.getState().getComposerDraft(geminiRef)?.images ?? [];
          expect(images).toHaveLength(1);
          expect(images[0]?.mimeType).toBe("image/webp");
          expect(images[0]?.name).toBe("retina-shot.webp");
          expect(images[0]?.sizeBytes).toBeGreaterThan(0);
          expect(images[0]?.sizeBytes).toBeLessThanOrEqual(syntheticTargetBytes);
          expect(setThreadError).toHaveBeenLastCalledWith(geminiThread.id, null);
        }),
      );
      imageOptimizeTarget.bytes = undefined;

      // The existing image and a multi-select share one count. Keep every
      // accepted image in order when the user also picks a 33rd.
      const batch = Array.from(
        { length: 32 },
        (_, i) => new File([largePng], `plot-${i}.png`, { type: "image/png" }),
      );
      attachFiles(batch);
      await owner.observe("assertion", () =>
        vi.waitFor(() => {
          const images = useComposerDraftStore.getState().getComposerDraft(geminiRef)?.images ?? [];
          expect(images.map((image) => image.name)).toEqual([
            "retina-shot.webp",
            ...batch.slice(0, 31).map((file) => file.name),
          ]);
          expect(setThreadError).toHaveBeenLastCalledWith(
            geminiThread.id,
            "You can attach up to 32 files or images per message.",
          );
        }),
      );

      // 3. Unoptimizable >5 MiB image on AstreaAI reports AstreaAI's 5MB limit.
      const axiomThread = {
        ...thread("composer-axiom-chat"),
        modelSelection: createModelSelection(axiomInstance, "grok-code-fast-1"),
        session: {
          provider: ProviderDriverKind.make("axiom"),
          providerInstanceId: axiomInstance,
          status: "ready" as const,
          orchestrationStatus: "ready" as const,
          createdAt,
          updatedAt: createdAt,
          subagentRuntimeId: "fixture-runtime",
        },
      };
      const axiomRef = { environmentId, threadId: axiomThread.id };
      await owner.observe("render", () =>
        fixture.update({
          activeThread: axiomThread,
          activeThreadId: axiomThread.id,
          routeThreadRef: axiomRef,
          composerDraftTarget: axiomRef,
          activeThreadModelSelection: axiomThread.modelSelection,
          lockedProvider: ProviderDriverKind.make("axiom"),
        }),
      );
      attachFiles([
        new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.gif", { type: "image/gif" }),
      ]);
      await owner.observe("assertion", () =>
        vi.waitFor(() => {
          expect(setThreadError).toHaveBeenLastCalledWith(
            axiomThread.id,
            "'huge.gif' exceeds the 5MB attachment limit.",
          );
        }),
      );
    });
  });
});
