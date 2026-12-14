import {
  ApprovalRequestId,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderSessionQuotaInput,
  type ProviderSessionQuotaResult,
  type ServerProvider,
} from "@cafecode/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@cafecode/contracts/settings";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import { ChatPaneContext } from "../../chatPaneContext";
import { optimizeComposerImageFile } from "../../attachments/imageOptimization";
import { IMAGE_OPTIMIZE_TARGET_BYTES } from "../../attachments/providerImagePolicy";
import { useComposerDraftStore } from "../../composerDraftStore";
import "../../index.css";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import type { Thread } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { ChatComposer, type ChatComposerHandle, type ChatComposerProps } from "./ChatComposer";
import { ScrollToBottomControl } from "./ScrollToBottomControl";

const {
  quotaConnection,
  subscribeQuota,
  subscribeGeminiQuotaRefresh,
  manageProviderMcp,
  refreshProviderModels,
} = vi.hoisted(() => ({
  quotaConnection: { connected: false },
  manageProviderMcp: vi.fn(),
  refreshProviderModels: vi.fn().mockResolvedValue(undefined),
  subscribeGeminiQuotaRefresh: vi.fn(),
  subscribeQuota:
    vi.fn<
      (
        input: ProviderSessionQuotaInput,
        listener: (result: ProviderSessionQuotaResult) => void,
      ) => () => void
    >(),
}));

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
      server: {
        subscribeProviderQuota: subscribeQuota,
        subscribeGeminiQuotaRefresh,
        manageProviderMcp,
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
  if (overrides.scrollToBottomControl !== undefined) {
    // Provide headroom above the standalone composer fixture simulating the
    // message timeline viewport where the floating scroll pill anchors.
    host.style.paddingTop = "64px";
  }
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
    isPreparingWorktree: false,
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
    resolvedTheme: "dark",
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

describe("provider-specific composer menu actions", () => {
  it("checks a restored Astra selection when ready and respects a native list without Persistent", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const instanceId = ProviderInstanceId.make("codex");
      const fallback = astraProvider(instanceId, "fallback", false);
      const selection = createModelSelection(instanceId, "gpt-6.3-astra");
      await using fixture = await mountComposer(
        1100,
        {
          activeThread: { ...thread(), modelSelection: selection },
          activeThreadModelSelection: selection,
          providerStatuses: [{ ...fallback, auth: { status: "unknown" } }],
        },
        owner,
      );
      expect(refreshProviderModels).not.toHaveBeenCalled();
      await fixture.setPane({ active: false, visible: false });
      await fixture.update({ providerStatuses: [fallback] });
      expect(refreshProviderModels).not.toHaveBeenCalled();
      await fixture.setPane({ active: true, visible: true });
      await owner.observe("assertion", () =>
        vi.waitFor(() =>
          expect(refreshProviderModels).toHaveBeenCalledExactlyOnceWith({
            instanceId,
            scope: "models",
          }),
        ),
      );
      await fixture.update({ providerStatuses: [astraProvider(instanceId, "native", false)] });
      await owner.observe("controls", () =>
        page.getByRole("button", { name: "More composer controls", exact: true }).click(),
      );
      await owner.observe("assertion", () =>
        expect.element(page.getByRole("menuitemradio", { name: "Medium (default)" })).toBeVisible(),
      );
      expect(
        page.getByRole("menuitemradio", { name: "Persistent", exact: true }).query(),
      ).toBeNull();
      expect(page.getByText("Retry Persistent check").query()).toBeNull();
      expect(refreshProviderModels).toHaveBeenCalledOnce();
      expect(fixture.onSend).not.toHaveBeenCalled();
      await closeComposerControlsWithKeyboard(owner);
    });
  });

  it("discovers Persistent on a newly selected Astra account and sends it on the first message", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const instanceId = ProviderInstanceId.make("codex-work");
      const slug = "gpt-6.3-astra";
      const codex = astraProvider(instanceId, "native", true);
      const fallback = astraProvider(instanceId, "fallback", false);
      const onSend = vi.fn<ChatComposerProps["onSend"]>();
      const personal = providers[0]!;
      let failLookup!: () => void;
      const pending = new Promise<void>((resolve, reject) => {
        context.onTestFinished(() => resolve());
        failLookup = () => reject(new Error("Synthetic model list failure"));
      });
      refreshProviderModels.mockResolvedValueOnce(undefined).mockReturnValueOnce(pending);
      await using fixture = await mountComposer(
        1100,
        { providerStatuses: [personal, fallback], onSend },
        owner,
      );
      const trigger = fixture.host.querySelector<HTMLElement>(
        '[data-chat-provider-model-picker="true"]',
      )!;
      await owner.observe("selection", () => page.elementLocator(trigger).click());
      await owner.observe("selection", () =>
        page.getByRole("button", { name: "Codex work", exact: true }).click(),
      );
      await owner.observe("selection", () =>
        page.getByRole("listbox").getByText("GPT-6.3-Astra", { exact: true }).click(),
      );
      expect(refreshProviderModels.mock.calls).toEqual([
        [{ instanceId: personal.instanceId, scope: "models" }],
        [{ instanceId, scope: "models" }],
      ]);
      const submitSelection = vi.fn();
      onSend.mockImplementation((event) => {
        event?.preventDefault();
        submitSelection(fixture.composerRef.current?.getSendContext().selectedModelSelection);
      });

      await owner.observe("controls", () =>
        page.getByRole("button", { name: "More composer controls", exact: true }).click(),
      );
      await owner.observe("assertion", () =>
        expect.element(page.getByText("Checking Persistent…")).toBeVisible(),
      );
      const persistent = page.getByRole("menuitemradio", { name: "Persistent", exact: true });
      expect(persistent.query()).toBeNull();
      // The read can fail or finish without publishing a new catalogue. Retry
      // in the same open menu without changing the draft or sending a prompt.
      failLookup();
      await owner.observe("controls", () =>
        page.getByRole("menuitem", { name: "Retry Persistent check" }).click(),
      );
      expect(refreshProviderModels).toHaveBeenCalledTimes(3);
      expect(refreshProviderModels).toHaveBeenLastCalledWith({ instanceId, scope: "models" });
      await fixture.update({ providerStatuses: [personal, codex] });
      await owner.observe("controls", () => persistent.click());
      expect(onSend).not.toHaveBeenCalled();
      await closeComposerControlsWithKeyboard(owner);
      await owner.observe("controls", () =>
        page.getByRole("button", { name: "Send message", exact: true }).click(),
      );
      expect(submitSelection).toHaveBeenCalledExactlyOnceWith(
        createModelSelection(instanceId, slug, [{ id: "reasoningEffort", value: "persistent" }]),
      );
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

  it("places exact advertised Daybreak levels below Access and preserves the selected level on dispatch", async () => {
    const statuses = providers.map((entry) =>
      entry.instanceId === "codex"
        ? {
            ...entry,
            models: entry.models.map((model) => ({
              ...model,
              slug: "daybreak-model",
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    type: "select",
                    currentValue: "high",
                    options: [{ id: "high", label: "High" }],
                  },
                  {
                    id: "cyberAccessProgram",
                    label: "Daybreak",
                    type: "select",
                    currentValue: "standard",
                    options: [
                      { id: "standard", label: "Off" },
                      { id: "daybreakBlue", label: "Blue" },
                      { id: "daybreakRed", label: "Red" },
                    ],
                  },
                ],
              }),
            })),
          }
        : entry,
    );
    const activeThread = thread();
    activeThread.modelSelection = createModelSelection(
      ProviderInstanceId.make("codex"),
      "daybreak-model",
    );
    await using fixture = await mountComposer(1100, {
      providerStatuses: statuses,
      goalControlsSupported: true,
      activeThread,
      activeThreadModelSelection: activeThread.modelSelection,
    });
    const openControls = () =>
      page.getByRole("button", { name: "More composer controls", exact: true }).click();
    await openControls();
    const heading = page.getByText("Daybreak level", { exact: true });
    await expect.element(heading).toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: "Codex review", exact: true }))
      .not.toBeInTheDocument();
    const goal = page.getByRole("menuitem", { name: "Goal", exact: true });
    expect(
      heading.element().compareDocumentPosition(goal.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Off", exact: true }))
      .toHaveAttribute("aria-checked", "true");
    for (const [level, value] of [
      ["Blue", "daybreakBlue"],
      ["Red", "daybreakRed"],
    ] as const) {
      await page.getByRole("menuitemradio", { name: level, exact: true }).click();
      await closeComposerControlsWithKeyboard();
      expect(fixture.composerRef.current?.getSendContext().selectedModelSelection.options).toEqual([
        { id: "reasoningEffort", value: "high" },
        { id: "cyberAccessProgram", value },
      ]);
      await openControls();
      await expect
        .element(page.getByRole("menuitemradio", { name: level, exact: true }))
        .toHaveAttribute("aria-checked", "true");
    }
    await closeComposerControlsWithKeyboard();
    await fixture.select("codex-work");
    await openControls();
    await expect.element(heading).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Red", exact: true }))
      .not.toBeInTheDocument();
    expect(fixture.onSend).not.toHaveBeenCalled();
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

  it.each(["draft", "server"] as const)(
    "opens Claude account limits from the %s composer before sending a prompt",
    async (routeKind) => {
      quotaConnection.connected = true;
      subscribeQuota.mockReturnValue(vi.fn());
      const modelSelection = createModelSelection(
        ProviderInstanceId.make("claude-work"),
        "claude-opus-4-6",
      );
      const showOnSide = vi.fn();
      await using fixture = await mountComposer(860, {
        routeKind,
        isServerThread: routeKind === "server",
        isLocalDraftThread: routeKind === "draft",
        activeThread: { ...thread(), session: null, modelSelection },
        activeThreadModelSelection: modelSelection,
        activeThreadActivities: [],
        onShowSessionRail: showOnSide,
      });
      expect(subscribeQuota).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Usage", exact: true }).click();
      await expect.poll(() => subscribeQuota.mock.calls.length).toBe(1);
      expect(subscribeQuota).toHaveBeenCalledWith(
        { instanceId: modelSelection.instanceId },
        expect.any(Function),
        expect.any(Object),
      );
      subscribeQuota.mock.calls[0]![1]({
        report: {
          source: "claude-cli",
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
          ],
        },
      });
      await expect.element(page.getByText("75% left", { exact: true })).toBeVisible();
      expect(fixture.composerRef.current?.getSendContext().prompt).toBe(
        "Unsent prompt must remain here",
      );
      expect(fixture.onSend).not.toHaveBeenCalled();
      expect(subscribeQuota).toHaveBeenCalledOnce();
      await page.getByRole("button", { name: "Show on the side", exact: true }).click();
      expect(showOnSide).toHaveBeenCalledOnce();
    },
  );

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

  it("keeps scroll controls from submitting or changing the composer draft", async () => {
    const onScrollToBottom = vi.fn();
    const onHideUntilBottom = vi.fn();
    await using fixture = await mountComposer(860, {
      scrollToBottomControl: (
        <ScrollToBottomControl
          onScrollToBottom={onScrollToBottom}
          onHideUntilBottom={onHideUntilBottom}
        />
      ),
    });
    const prompt = fixture.props.promptRef.current;
    await page.getByRole("button", { name: "Scroll to bottom", exact: true }).click();
    expect(onScrollToBottom).toHaveBeenCalledOnce();
    expect(fixture.onSend).not.toHaveBeenCalled();
    expect(fixture.props.promptRef.current).toBe(prompt);
    await page.getByRole("button", { name: "Send message", exact: true }).hover();
    await page.getByRole("button", { name: "Scroll to bottom", exact: true }).hover();
    await page.getByRole("button", { name: "Hide until bottom", exact: true }).click();
    expect(onHideUntilBottom).toHaveBeenCalledOnce();
    expect(fixture.onSend).not.toHaveBeenCalled();
    expect(fixture.props.promptRef.current).toBe(prompt);
  });

  it.each([
    { width: 860, scale: 100, dark: true },
    { width: 860, scale: 100, dark: false },
    { width: 390, scale: 130, dark: false },
    { width: 390, scale: 80, dark: true },
  ])(
    "places Axiom web search inside the composer after thinking at $width and $scale% scale",
    async ({ width, scale, dark }) => {
      applyInterfaceScalePercent(scale);
      document.documentElement.classList.toggle("dark", dark);
      const axiom: ServerProvider = {
        ...provider("axiom", "axiom-personal", "Axiom personal"),
        models: [
          {
            slug: "native-model",
            name: "DeepSeek V4.1 Flash",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "thinkingLevel",
                  label: "Thinking",
                  type: "select",
                  options: [
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            }),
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
      await using fixture = await mountComposer(width, {
        providerStatuses: [...providers, axiom],
        activeThread,
        activeThreadModelSelection: activeThread.modelSelection,
      });
      const web = page.getByRole("button", { name: "Web search", exact: true });
      await expect.element(web).toHaveAttribute("aria-pressed", "false");
      expect(fixture.composerRef.current?.getSendContext().axiomWebEnabled).toBe(false);
      await web.click();
      await expect.element(web).toHaveAttribute("aria-pressed", "true");
      expect(fixture.composerRef.current?.getSendContext().axiomWebEnabled).toBe(true);
      const thinking = fixture.host.querySelector<HTMLButtonElement>(
        '[aria-label="More composer controls"]',
      )!;
      expect(thinking.textContent).toContain("Medium");
      const modelPicker = fixture.host.querySelector('[data-chat-provider-model-picker="true"]')!;
      expect(modelPicker.textContent).toContain("DeepSeek V4.1 Flash");
      expect(modelPicker.textContent).not.toContain("Tinfoil");
      expect(
        fixture.host
          .querySelector('[data-provider-model-trigger-title="true"]')
          ?.classList.contains("grid"),
      ).toBe(false);
      await expect
        .element(page.getByRole("button", { name: "MCP tools", exact: true }))
        .toBeVisible();
      const button = fixture.host.querySelector<HTMLButtonElement>(
        '[data-axiom-web-search="true"]',
      )!;
      const footer = fixture.host.querySelector('[data-chat-composer-footer="true"]')!;
      expect(footer.contains(button)).toBe(true);
      expect(fixture.host.querySelector(".cafe-composer-tab")?.contains(button)).toBe(false);
      useComposerDraftStore.getState().clearComposerContent(fixture.props.composerDraftTarget);
      await expect.element(web).toHaveAttribute("aria-pressed", "true");
      expect(fixture.composerRef.current?.getSendContext().axiomWebEnabled).toBe(true);
      useComposerDraftStore.getState().setPrompt(fixture.props.composerDraftTarget, "Next message");
      useComposerDraftStore.getState().clearComposerContent(fixture.props.composerDraftTarget);
      await expect.element(web).toHaveAttribute("aria-pressed", "true");
      expect(fixture.composerRef.current?.getSendContext().axiomWebEnabled).toBe(true);
      await web.click();
      useComposerDraftStore.getState().clearComposerContent(fixture.props.composerDraftTarget);
      await expect.element(web).toHaveAttribute("aria-pressed", "false");
      expect(fixture.composerRef.current?.getSendContext().axiomWebEnabled).toBe(false);
      expect(fixture.onSend).not.toHaveBeenCalled();
    },
  );
  it("uses the existing composer tab for Axiom and clears its inspector when the selected model changes", async () => {
    const axiom: ServerProvider = {
      ...provider("axiom", "axiom-personal", "Axiom personal"),
      models: [
        {
          slug: "axiom-model",
          name: "Axiom model",
          isCustom: false,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
        {
          slug: "axiom-other",
          name: "Axiom other model",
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
    await expect.element(page.getByRole("dialog", { name: "Axiom verification" })).toBeVisible();
    await expect.element(page.elementLocator(tab)).toHaveAttribute("data-popup-open", "true");
    useComposerDraftStore
      .getState()
      .setModelSelection(
        fixture.props.composerDraftTarget,
        createModelSelection(axiom.instanceId, "axiom-other"),
      );
    await expect
      .element(page.getByRole("dialog", { name: "Axiom verification" }))
      .not.toBeInTheDocument();
    await expect.element(page.elementLocator(tab)).toHaveAttribute("data-popup-open", "false");
    expect(fixture.onSend).not.toHaveBeenCalled();
  });
  it("mounts MCP review and carries only the acknowledged current-model revision into sends", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const axiom: ServerProvider = {
        ...provider("axiom", "axiom-personal", "Axiom personal"),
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
  it("marks Axiom compaction only after a deliberate menu selection and withdraws edited intent", async (context) => {
    const owner = createComposerOwner(context, "composer-controls");
    await owner.run(async () => {
      const axiom: ServerProvider = {
        ...provider("axiom", "axiom-personal", "Axiom personal"),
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
    subscribeQuota.mockReset();
    subscribeGeminiQuotaRefresh.mockReset();
    manageProviderMcp.mockReset();
    refreshProviderModels.mockReset().mockResolvedValue(undefined);
    useUiStateStore.setState({ composerTabCollapsed: false });
    applyInterfaceScalePercent(100);
    document.documentElement.classList.remove("dark");
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
    });
  });

  it.each(["connecting", "disconnected", "error"] as const)(
    "repaints the complete %s environment placeholder without changing the draft or actions",
    async (connectionState) => {
      const originalLocale = getUiLocale();
      const label = "Synthetic <iframe> server";
      setUiLocale("en");
      try {
        await using fixture = await mountComposer(1100, {
          environmentUnavailable: { label, connectionState },
        });
        const editor = document.querySelector<HTMLElement>("[aria-placeholder]")!;
        await expect
          .element(page.elementLocator(editor))
          .toHaveAttribute(
            "aria-placeholder",
            `${label} is ${connectionState === "connecting" ? "connecting" : "disconnected"}`,
          );
        setUiLocale("ko");
        await expect
          .element(page.elementLocator(editor))
          .toHaveAttribute(
            "aria-placeholder",
            connectionState === "connecting" ? `${label}에 연결 중` : `${label} 연결이 끊어짐`,
          );
        expect(fixture.props.promptRef.current).toBe("Unsent prompt must remain here");
        expect(fixture.composerRef.current?.getSendContext().prompt).toBe(
          "Unsent prompt must remain here",
        );
        expect(fixture.onSend).not.toHaveBeenCalled();
        expect(fixture.props.onSteer).not.toHaveBeenCalled();
      } finally {
        setUiLocale(originalLocale);
      }
    },
  );

  it("keeps connecting Stop independent from retained question progress and the unsent draft", async (context) => {
    const owner = createComposerOwner(context, "composer-connecting-question");
    const interrupt = vi.fn();
    const requestId = ApprovalRequestId.make("retained-connecting-question");
    const pending = {
      requestId,
      createdAt,
      isBlocking: true,
      supportsUnanswered: true,
      questions: [
        {
          id: "earlier",
          header: "Earlier",
          question: "Earlier retained question",
          options: [{ label: "Earlier", description: "A retained answer" }],
        },
        {
          id: "current",
          header: "Current",
          question: "Keep this retained question available?",
          options: [{ label: "Keep", description: "Keep the pending question state" }],
          multiSelect: true,
        },
      ],
    };
    await owner.run(async () => {
      await using fixture = await owner.observe("mount", () =>
        mountComposer(
          1100,
          {
            phase: "connecting",
            isConnecting: true,
            connectingStopAvailable: true,
            isSendBusy: true,
            onInterrupt: interrupt,
            pendingUserInputs: [pending],
            activePendingQuestionIndex: 1,
            activePendingProgress: {
              questionIndex: 1,
              isLastQuestion: true,
              canAdvance: true,
              customAnswer: "Retained custom answer",
              activeQuestion: { id: "current", multiSelect: true },
            },
            activePendingResolvedAnswers: { earlier: "Earlier", current: "Keep" },
            activePendingDraftAnswers: {
              earlier: { selectedOptionLabels: ["Earlier"] },
              current: { selectedOptionLabels: ["Keep"], customAnswer: "Retained custom answer" },
            },
            activePendingIsResponding: true,
            // Approval submission state is independent of question responses.
            respondingRequestIds: [],
          },
          owner,
        ),
      );
      try {
        const question = page.getByText("Keep this retained question available?", { exact: true });
        const previous = page.getByRole("button", { name: /^Previous(?: question)?$/ });
        const submitting = page.getByRole("button", { name: "Submitting…", exact: true });
        const stop = page.getByRole("button", { name: "Stop", exact: true });
        await owner.observe("assertion", () => expect.element(question).toBeVisible());
        await owner.observe("assertion", () => expect.element(previous).toBeDisabled());
        await owner.observe("assertion", () => expect.element(submitting).toBeDisabled());
        await owner.observe("assertion", () =>
          expect.element(page.getByRole("button", { name: "Skip", exact: true })).toBeDisabled(),
        );
        await owner.observe("assertion", () =>
          expect.element(page.getByRole("button", { name: "Dismiss", exact: true })).toBeDisabled(),
        );
        await owner.observe("controls", () => expect.element(stop).toBeEnabled());
        await owner.observe("controls", () => stop.click());
        expect(interrupt).toHaveBeenCalledExactlyOnceWith();
        expect(fixture.props.onAdvanceActivePendingUserInput).not.toHaveBeenCalled();
        expect(fixture.props.onPreviousActivePendingUserInputQuestion).not.toHaveBeenCalled();
        expect(fixture.props.onSkipActivePendingUserInputQuestion).not.toHaveBeenCalled();
        expect(fixture.props.onDismissActivePendingUserInput).not.toHaveBeenCalled();
        expect(fixture.props.onRespondToApproval).not.toHaveBeenCalled();
        expect(fixture.onSend).not.toHaveBeenCalled();
        expect(fixture.props.pendingUserInputs).toEqual([pending]);
        expect(fixture.props.activePendingDraftAnswers.current).toEqual({
          selectedOptionLabels: ["Keep"],
          customAnswer: "Retained custom answer",
        });
        expect(
          useComposerDraftStore.getState().getComposerDraft(fixture.props.composerDraftTarget)
            ?.prompt,
        ).toBe("Unsent prompt must remain here");
        await owner.observe("render", () => fixture.update({ stopInFlight: true }));
        await owner.observe("controls", () => expect.element(stop).toBeDisabled());
        await owner.observe("assertion", () => expect.element(question).toBeVisible());
        await owner.observe("assertion", () => expect.element(previous).toBeDisabled());
        await owner.observe("assertion", () => expect.element(submitting).toBeDisabled());
        expect(interrupt).toHaveBeenCalledExactlyOnceWith();
      } catch (failure) {
        owner.markBodyFailed();
        throw failure;
      }
    });
  });

  it("keeps delivery explanations in hover/focus tooltips and changes only the next message choice", async (context) => {
    const owner = createComposerOwner(context, "composer-delivery");
    await owner.run(async () => {
      await using fixture = await owner.observe("mount", () => mountComposer(390, {}, owner));
      try {
        await owner.observe("selection", () => fixture.select("claudeAgent"));
        const automaticHelp = "Use Cafe’s normal queue and Claude’s default priority.";
        const laterHelp = "Let Claude defer this behind more urgent messages—not a scheduled time.";
        expect(document.querySelector('[data-chat-composer-tab="true"]')).toBeNull();
        await owner.observe("assertion", () =>
          expect.element(page.getByText(automaticHelp, { exact: true })).not.toBeInTheDocument(),
        );
        await owner.observe("controls", () =>
          page.getByRole("button", { name: "More composer controls", exact: true }).click(),
        );
        const automatic = page.getByRole("menuitemradio", { name: "Automatic", exact: true });
        await owner.observe("tooltip", () => automatic.hover());
        await owner.observe("tooltip", () =>
          expect.element(page.getByRole("tooltip")).toHaveTextContent(automaticHelp),
        );
        const later = page.getByRole("menuitemradio", { name: "Later", exact: true });
        await owner.observe("controls", () => expect.element(later).toBeVisible());
        await owner.observe("assertion", () =>
          expect.element(page.getByText(laterHelp, { exact: true })).not.toBeInTheDocument(),
        );
        await owner.observe("controls", () =>
          vi.waitFor(() =>
            expect(page.getByRole("menu").element().contains(document.activeElement)).toBe(true),
          ),
        );
        owner.assertActive();
        automatic.element().focus();
        await owner.observe("keyboard", () =>
          userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}"),
        );
        await owner.observe("controls", () => expect.element(later).toHaveFocus());
        await owner.observe("tooltip", () =>
          expect.element(page.getByRole("tooltip")).toHaveTextContent(laterHelp),
        );
        await owner.observe("keyboard", () => userEvent.keyboard("{Enter}"));
        await owner.observe("controls", () => closeComposerControlsWithKeyboard(owner));
        expect(fixture.composerRef.current?.getSendContext().deliveryPriority).toBe("later");
        expect(fixture.onSend).not.toHaveBeenCalled();
        await owner.observe("controls", () =>
          page.getByRole("button", { name: "More composer controls", exact: true }).click(),
        );
        await owner.observe("assertion", () =>
          expect.element(later).toHaveAttribute("aria-checked", "true"),
        );
        await owner.observe("controls", () =>
          page.getByRole("menuitemradio", { name: "Automatic", exact: true }).click(),
        );
        await owner.observe("controls", () => closeComposerControlsWithKeyboard(owner));
        expect(fixture.composerRef.current?.getSendContext()).not.toHaveProperty(
          "deliveryPriority",
        );
      } catch (failure) {
        owner.markBodyFailed();
        throw failure;
      }
    });
  });

  it.for([
    { width: 1100, compact: "false" },
    { width: 390, compact: "true" },
  ])(
    "omits the Codex tab and keeps Claude delivery in the controls menu at width $width",
    async ({ width, compact }, context) => {
      const owner = createComposerOwner(context, "composer-controls");
      await owner.run(async () => {
        await using fixture = await owner.observe("mount", () => mountComposer(width, {}, owner));
        try {
          await owner.observe("assertion", () =>
            vi.waitFor(() =>
              expect(
                document
                  .querySelector("[data-chat-composer-footer]")
                  ?.getAttribute("data-chat-composer-footer-compact"),
              ).toBe(compact),
            ),
          );
          for (const id of ["codex", "codex-work"]) {
            await owner.observe("selection", () => fixture.select(id));
            expect(fixture.host.querySelector("[data-chat-composer-tab]")).toBeNull();
            await owner.observe("controls", () =>
              page.getByRole("button", { name: "More composer controls", exact: true }).click(),
            );
            await owner.observe("assertion", () =>
              expect
                .element(page.getByRole("menuitem", { name: /code(?:x)? review/i }))
                .not.toBeInTheDocument(),
            );
            await owner.observe("controls", () => closeComposerControlsWithKeyboard(owner));
          }
          await owner.observe("selection", () => fixture.select("claudeAgent"));
          expect(document.querySelector('[data-chat-composer-tab="true"]')).toBeNull();
          await owner.observe("assertion", () =>
            expect
              .element(page.getByText("Message delivery", { exact: true }))
              .not.toBeInTheDocument(),
          );
          await owner.observe("controls", () =>
            page.getByRole("button", { name: "More composer controls", exact: true }).click(),
          );
          await owner.observe("assertion", () =>
            expect
              .element(page.getByRole("menuitem", { name: "Codex review", exact: true }))
              .not.toBeInTheDocument(),
          );
          await owner.observe("assertion", () =>
            expect.element(page.getByText("Message delivery", { exact: true })).toBeVisible(),
          );
          await owner.observe("controls", () =>
            page.getByRole("menuitemradio", { name: "Next", exact: true }).click(),
          );
          await owner.observe("controls", () => closeComposerControlsWithKeyboard(owner));
          await owner.observe("assertion", () =>
            expect.element(page.getByRole("menu")).not.toBeInTheDocument(),
          );
          expect(fixture.composerRef.current?.getSendContext()).toMatchObject({
            selectedProvider: "claudeAgent",
            selectedModelSelection: { instanceId: "claudeAgent" },
            deliveryPriority: "next",
          });
          expect(fixture.onSend).not.toHaveBeenCalled();
        } catch (failure) {
          owner.markBodyFailed();
          throw failure;
        }
      });
    },
  );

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
        for (const id of ["claude-work", "codex", "grok"]) {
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
      const axiomProvider = provider("axiom", axiomInstance, "Axiom");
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

      // 2. Oversized Retina PNG (>3.5 MiB) is optimized to WebP and attached cleanly.
      const canvas = document.createElement("canvas");
      canvas.width = 1400;
      canvas.height = 1400;
      let largePng: File;
      try {
        const ctx = canvas.getContext("2d")!;
        const imageData = ctx.createImageData(1400, 1400);
        for (let offset = 0; offset < imageData.data.byteLength; offset += 65_536) {
          crypto.getRandomValues(
            imageData.data.subarray(offset, Math.min(offset + 65_536, imageData.data.byteLength)),
          );
        }
        for (let i = 3; i < imageData.data.byteLength; i += 4) {
          imageData.data[i] = 255;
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
      expect(largePng.size).toBeGreaterThan(3.5 * 1024 * 1024);

      setThreadError.mockClear();
      // commitComposerFiles reports the result after updating the draft, on
      // success AND on validation failure. Observe that exact submission before
      // dispatch instead of racing a polling interval against native WebP work.
      // Keep the original test deadline and release the observer on retirement.
      await owner.observe(
        "assertion",
        () =>
          new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error("Composer attachment fixture retired."));
            context.signal.addEventListener("abort", onAbort, { once: true });
            setThreadError.mockImplementationOnce(() => {
              context.signal.removeEventListener("abort", onAbort);
              resolve();
            });
            try {
              attachFiles([largePng]);
            } catch (error) {
              context.signal.removeEventListener("abort", onAbort);
              reject(error);
            }
          }),
      );
      const images = useComposerDraftStore.getState().getComposerDraft(geminiRef)?.images ?? [];
      expect(images).toHaveLength(1);
      expect(images[0]?.mimeType).toBe("image/webp");
      expect(images[0]?.name).toBe("retina-shot.webp");
      expect(images[0]?.sizeBytes).toBeLessThanOrEqual(3.5 * 1024 * 1024);
      expect(setThreadError).toHaveBeenLastCalledWith(geminiThread.id, null);

      // 3. Unoptimizable >5 MiB image on Axiom reports Axiom's 5MB limit.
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

  it("optimizes oversized static PNGs directly to decodable WebP while leaving GIFs and small PNGs untouched", async () => {
    const makePng = async (width: number, height: number, name: string) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      try {
        const ctx = canvas.getContext("2d")!;
        const imageData = ctx.createImageData(width, height);
        for (let offset = 0; offset < imageData.data.byteLength; offset += 65_536) {
          crypto.getRandomValues(
            imageData.data.subarray(offset, Math.min(offset + 65_536, imageData.data.byteLength)),
          );
        }
        for (let i = 3; i < imageData.data.byteLength; i += 4) {
          imageData.data[i] = 255;
        }
        ctx.putImageData(imageData, 0, 0);
        const blob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            (encoded) => (encoded ? resolve(encoded) : reject(new Error("no png"))),
            "image/png",
          ),
        );
        return new File([blob], name, { type: "image/png" });
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    };

    const largePng = await makePng(1400, 1400, "retina-screen.png");
    expect(largePng.size).toBeGreaterThan(IMAGE_OPTIMIZE_TARGET_BYTES);
    const optimized = await optimizeComposerImageFile(largePng, {
      targetMaxBytes: IMAGE_OPTIMIZE_TARGET_BYTES,
      hardMaxBytes: 5 * 1024 * 1024,
      allowedMimeTypes: new Set(["image/png", "image/jpeg", "image/webp"]),
    });
    expect(optimized.optimized).toBe(true);
    expect(optimized.file.type).toBe("image/webp");
    expect(optimized.file.name).toBe("retina-screen.webp");
    expect(optimized.file.size).toBeGreaterThan(0);
    expect(optimized.file.size).toBeLessThanOrEqual(IMAGE_OPTIMIZE_TARGET_BYTES);
    const decoded = await createImageBitmap(optimized.file);
    try {
      expect(decoded.width).toBeGreaterThan(0);
      expect(decoded.height).toBeGreaterThan(0);
    } finally {
      decoded.close();
    }

    const smallPng = await makePng(64, 64, "small.png");
    expect(smallPng.size).toBeLessThanOrEqual(IMAGE_OPTIMIZE_TARGET_BYTES);
    const smallResult = await optimizeComposerImageFile(smallPng, {
      targetMaxBytes: IMAGE_OPTIMIZE_TARGET_BYTES,
      hardMaxBytes: 5 * 1024 * 1024,
      allowedMimeTypes: new Set(["image/png", "image/jpeg", "image/webp"]),
    });
    expect(smallResult.optimized).toBe(false);
    expect(smallResult.file).toBe(smallPng);

    const largeGif = new File(
      [new Uint8Array(IMAGE_OPTIMIZE_TARGET_BYTES + 4096)],
      "animated.gif",
      { type: "image/gif" },
    );
    const gifResult = await optimizeComposerImageFile(largeGif, {
      targetMaxBytes: IMAGE_OPTIMIZE_TARGET_BYTES,
      hardMaxBytes: 10 * 1024 * 1024,
      allowedMimeTypes: new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]),
    });
    expect(gifResult.optimized).toBe(false);
    expect(gifResult.file).toBe(largeGif);
  });
});
