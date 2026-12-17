// This file owns only its feature journeys; the shared module owns fixture lifecycle.
import {
  registerChatViewBrowserHooks,
  chatViewFixture,
  THREAD_ID,
  THREAD_TITLE,
  LOCAL_ENVIRONMENT_ID,
  THREAD_REF,
  rpcHarness,
  wsRequests,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  COMPACT_FOOTER_VIEWPORT,
  isoAt,
  createSnapshotForTargetUser,
  serverThreadPath,
  waitForLayout,
  waitForElement,
  waitForComposerEditor,
  waitForComposerMenuItem,
  mountChatView,
  createSnapshotWithRuntimeTaskProgress,
} from "./ChatViewBrowser.shared";
import { scopeThreadRef } from "@cafecode/client-runtime";
import {
  DEFAULT_WORKSPACE_STATE_SNAPSHOT,
  EventId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  type OrchestrationReadModel,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  WS_METHODS,
  type WorkspaceDeskState,
  WorkspaceStateError,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import { describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { failBrowserWsRpc } from "../../test/wsRpcHarness";
import { useComposerDraftStore } from "../composerDraftStore";
import { deskTabKey, hydrateDesk } from "../deskModel";
import { deskStorageKey, useDeskStore } from "../deskStore";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
  readEnvironmentApi,
} from "../environmentApi";
import { updateDevicePreferences } from "../hooks/devicePreferencesState";
import { applyClientSettingsUpdated, getServerConfig } from "../rpc/serverState";
import { useUiStateStore } from "../uiStateStore";
import { createFollowUpQueuePersistence } from "./chat/followUpQueuePersistence";
import { createChatViewCallerOwner } from "./chatViewCallerOwner.test.fixture";

describe("ChatView full app (desk)", () => {
  registerChatViewBrowserHooks();

  const secondId = "thread-desk-secondary" as ThreadId;
  const secondRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, secondId);
  const firstTarget = { kind: "server" as const, threadRef: THREAD_REF };
  const secondTarget = { kind: "server" as const, threadRef: secondRef };
  const firstKey = deskTabKey(firstTarget);
  const secondKey = deskTabKey(secondTarget);
  const withSecondThread = (snapshot: OrchestrationReadModel): OrchestrationReadModel => ({
    ...snapshot,
    threads: [
      ...snapshot.threads,
      { ...snapshot.threads[0]!, id: secondId, title: "Second Desk chat" },
    ],
  });
  const splitChats = async (assertActive: () => void = () => undefined) => {
    assertActive();
    const dispatch = useDeskStore.getState().dispatch;
    dispatch({ type: "keepOpen", tabKey: firstKey });
    dispatch({ type: "open", target: secondTarget });
    dispatch({ type: "split", tabKey: secondKey, targetGroupId: "g1", edge: "right" });
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-testid="composer-editor"]')).toHaveLength(2),
    );
  };
  it.for([80, 100, 130] as const)(
    "uses sidebar navigation without tabs on narrow web clients at %i percent",
    async (interfaceScalePercent, { signal, onTestFinished, onTestFailed }) => {
      type Phase =
        | "await"
        | "mount"
        | "viewport"
        | "styles"
        | "render"
        | "websocket"
        | "bootstrap"
        | "layout"
        | "split"
        | "compact"
        | "snapshot"
        | "sidebar"
        | "selection"
        | "selected-ready"
        | "composer-press"
        | "composer-focus"
        | "character"
        | "draft"
        | "restore"
        | "composer-pointerdown"
        | "composer-pointerup"
        | "composer-click"
        | "retired"
        | "unmount";
      const started = performance.now();
      const records: {
        phase: Phase;
        state: "entered" | "settled" | "observed";
        ordinal: number;
        elapsedMs: number;
        trusted?: boolean;
        targetExact?: boolean;
      }[] = [];
      let ordinal = 0;
      let recording = true;
      let selectedTarget: Element | undefined;
      const mark = (
        phase: Phase,
        state: "entered" | "settled" | "observed",
        native?: { trusted: boolean; targetExact: boolean },
      ) => {
        if (!recording) return;
        try {
          if (records.length === 16) records.shift();
          const elapsed = performance.now() - started;
          records.push({
            phase,
            state,
            ordinal: Math.min(1_000_000, ordinal),
            elapsedMs: Number.isFinite(elapsed)
              ? Math.max(0, Math.min(60_000, Math.round(elapsed)))
              : 0,
            ...native,
          });
        } catch {
          /* Passive observations cannot change the native action's result. */
        }
      };
      let retired = false;
      let bodyFailed = false;
      let mounting: ReturnType<typeof mountChatView> | undefined;
      let mountCleanup: (() => Promise<void>) | undefined;
      let cleanupPromise: Promise<void> | undefined;
      const pendingOperations = new Set<Promise<unknown>>();
      const captured: { sheet: HTMLElement | null } = { sheet: null };
      const assertActive = () => {
        if (retired || signal.aborted)
          throw new Error("The exact mobile Desk navigation fixture was retired.");
      };
      const captureOpenedSheet = (event: PointerEvent) => {
        if (retired || captured.sheet || !event.isTrusted || !(event.target instanceof Node))
          return;
        const sheet = document.querySelector<HTMLElement>(
          '[data-sidebar="sidebar"][data-mobile="true"][data-open]',
        );
        // Capture the actual open sheet from the original thread-selection
        // press, not from a later animation/physical-unmount schedule.
        if (sheet?.contains(event.target)) captured.sheet = sheet;
      };
      const observeSelectedPress = (event: Event) => {
        try {
          if (
            retired ||
            !selectedTarget ||
            !(event.target instanceof Node) ||
            !selectedTarget.contains(event.target)
          )
            return;
          const phase =
            event.type === "pointerdown"
              ? "composer-pointerdown"
              : event.type === "pointerup"
                ? "composer-pointerup"
                : "composer-click";
          mark(phase, "observed", {
            trusted: event.isTrusted,
            targetExact: event.target === selectedTarget,
          });
        } catch {
          /* Never turn a diagnostic listener into an input handler. */
        }
      };
      const cleanup = () => {
        mark("retired", "entered");
        retired = true;
        signal.removeEventListener("abort", onAbort);
        window.removeEventListener("pointerdown", captureOpenedSheet, true);
        window.removeEventListener("pointerdown", observeSelectedPress, true);
        window.removeEventListener("pointerup", observeSelectedPress, true);
        window.removeEventListener("click", observeSelectedPress, true);
        // Publish completion before starting disposal, including reentrant
        // retirement. The body and cleanup never join their own promises.
        return (cleanupPromise ??= Promise.resolve().then(async () => {
          try {
            try {
              await mounting;
            } catch {
              // The original mount await still rejects the test. This await
              // only joins that same owned promise during retirement.
            }
            // No next fixture may provide replacement matching controls to an
            // already-admitted native operation. Its original caller retains
            // the result/error; this settlement is cleanup, never a pass.
            await Promise.allSettled([...pendingOperations]);
          } finally {
            // The caller's synchronous retirement already fences the shared
            // mount's continuations. Keep its controls alive until admitted
            // native actions settle; destructive disposal before that drain
            // could remove an exact locator's target while it is resolving.
            mark("unmount", "entered");
            try {
              await mountCleanup?.();
            } finally {
              mark("unmount", "settled");
              recording = false;
            }
          }
        }));
      };
      const onAbort = () => {
        void cleanup().catch(() => undefined);
      };
      const owned = async <T,>(
        operation: () => PromiseLike<T>,
        phase: Phase = "await",
      ): Promise<T> => {
        assertActive();
        ordinal += 1;
        mark(phase, "entered");
        const pending = Promise.resolve(operation());
        pendingOperations.add(pending);
        try {
          const result = await pending;
          assertActive();
          mark(phase, "settled");
          return result;
        } finally {
          pendingOperations.delete(pending);
        }
      };
      // Capture cleanup before the first mount await. The public signal fences
      // late input immediately; the finalizer joins disposal and admitted work.
      onTestFinished(cleanup);
      onTestFailed(() => {
        try {
          console.error("Synthetic mobile Desk navigation phases", { records });
        } catch {
          /* Preserve the original failure without DOM or error text. */
        }
      });
      signal.addEventListener("abort", onAbort, { once: true });
      window.addEventListener("pointerdown", captureOpenedSheet, { capture: true, passive: true });
      window.addEventListener("pointerdown", observeSelectedPress, {
        capture: true,
        passive: true,
      });
      window.addEventListener("pointerup", observeSelectedPress, { capture: true, passive: true });
      window.addEventListener("click", observeSelectedPress, { capture: true, passive: true });
      if (signal.aborted) onAbort();
      try {
        assertActive();
        localStorage.setItem("cafe-code:theme", interfaceScalePercent === 80 ? "light" : "dark");
        const mounted = await owned(
          () =>
            (mounting = mountChatView({
              viewport: WIDE_FOOTER_VIEWPORT,
              snapshot: withSecondThread(
                createSnapshotForTargetUser({
                  targetMessageId: MessageId.make(`mobile-desk-${interfaceScalePercent}`),
                  targetText: "Mobile navigation fixture",
                }),
              ),
              lifecycle: {
                assertActive,
                retire: cleanup,
                ownCleanup: (cleanupMount) => {
                  mountCleanup = cleanupMount;
                },
                observePhase: (phase) => {
                  assertActive();
                  mark(phase, "entered");
                },
              },
              configureFixture: (next) => {
                next.serverConfig = {
                  ...next.serverConfig,
                  clientSettings: { ...next.serverConfig.clientSettings, interfaceScalePercent },
                };
              },
            })),
          "mount",
        );
        await owned(splitChats, "split");
        useDeskStore.getState().dispatch({ type: "sidebarMode", mode: "desk" });
        useComposerDraftStore.getState().setPrompt(secondRef, "Keep my mobile draft");
        const editor = await owned(() =>
          waitForElement(
            () =>
              document.querySelector<HTMLElement>(
                '.desk-pane[data-active="true"] [data-testid="composer-editor"]',
              ),
            "active split composer",
          ),
        );
        const layout = useDeskStore.getState().desk.layout;
        const groups = useDeskStore.getState().desk.groups;
        await owned(() => mounted.setViewport(COMPACT_FOOTER_VIEWPORT), "compact");
        await owned(() =>
          vi.waitFor(() => {
            expect(document.querySelectorAll(".desk-pane")).toHaveLength(1);
            expect(document.querySelector(".desk-group-bar")).toBeNull();
            expect(document.querySelector('[role="tablist"]')).toBeNull();
            expect(document.querySelector(".desk-group-switcher")).toBeNull();
            const heading = document.querySelector<HTMLElement>("[data-chat-header-title]")!;
            expect(heading.textContent).toBe("Second Desk chat");
            expect(heading.getBoundingClientRect().width).toBeGreaterThan(50);
            expect(getComputedStyle(heading).clipPath).toBe("none");
          }),
        );
        await owned(() =>
          expect
            .element(page.getByTestId("composer-editor"))
            .toHaveTextContent("Keep my mobile draft"),
        );
        expect(page.getByTestId("composer-editor").element()).toBe(editor);
        expect(useDeskStore.getState().desk.layout).toBe(layout);
        expect(useDeskStore.getState().desk.groups).toBe(groups);
        await owned(
          () =>
            page.screenshot({
              path: `../../../../.explorations/mobile-tabs/mobile-${interfaceScalePercent}.png`,
            }),
          "snapshot",
        );

        if (interfaceScalePercent === 100) {
          await owned(() => mounted.setViewport({ ...COMPACT_FOOTER_VIEWPORT, width: 767 }));
          await owned(() =>
            vi.waitFor(() => expect(document.querySelector(".desk-group-bar")).toBeNull()),
          );
          await owned(() => mounted.setViewport({ ...COMPACT_FOOTER_VIEWPORT, width: 768 }));
          await owned(() => expect.element(page.getByRole("tablist")).toBeVisible());
          await owned(() => mounted.setViewport(COMPACT_FOOTER_VIEWPORT));
          await owned(() =>
            vi.waitFor(() => expect(document.querySelector(".desk-group-bar")).toBeNull()),
          );
          expect(page.getByTestId("composer-editor").element()).toBe(editor);
        }

        await owned(
          () => page.getByRole("button", { name: "Toggle Sidebar", exact: true }).click(),
          "sidebar",
        );
        await owned(
          () => page.getByRole("button", { name: THREAD_TITLE, exact: true }).click(),
          "selection",
        );
        await owned(() =>
          expect
            .element(page.getByRole("heading", { name: THREAD_TITLE, exact: true }))
            .toBeVisible(),
        );
        const openedSheet = captured.sheet;
        expect(openedSheet).not.toBeNull();
        if (!openedSheet)
          throw new Error("The native thread press had no exact open mobile sheet.");
        const selectedComposer = page.getByTestId("composer-editor");
        // Physical exit-paint retention is not the user-facing close contract.
        // Replace only that DOM-null schedule with actual nonblocking input:
        // one additional native click and one printable character, no replay,
        // forced focus/fill, Enter, submission or changed animation policy.
        await owned(() =>
          vi.waitFor(() => {
            expect(
              document.querySelector('[data-sidebar="sidebar"][data-mobile="true"][data-open]'),
            ).toBeNull();
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "",
            ).toBe("");
            expect(selectedComposer.element().textContent).toBe("");
          }),
        );
        const selectedEditor = selectedComposer.element();
        selectedTarget = selectedEditor;
        await owned(() => selectedComposer.click(), "composer-press");
        await owned(() => expect.element(selectedComposer).toHaveFocus(), "composer-focus");
        expect(openedSheet.contains(document.activeElement)).toBe(false);
        await owned(() => userEvent.keyboard("x"), "character");
        await owned(() =>
          vi.waitFor(() => {
            expect(selectedComposer.element()).toBe(selectedEditor);
            expect(document.activeElement).toBe(selectedEditor);
            expect(openedSheet.contains(document.activeElement)).toBe(false);
            expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe("x");
            expect(selectedEditor.textContent).toBe("x");
          }),
        );
        expect(useComposerDraftStore.getState().getComposerDraft(secondRef)?.prompt).toBe(
          "Keep my mobile draft",
        );
        expect(document.querySelectorAll(".desk-pane")).toHaveLength(1);

        await owned(() => mounted.setViewport(WIDE_FOOTER_VIEWPORT), "restore");
        await owned(() =>
          vi.waitFor(() => {
            expect(document.querySelectorAll(".desk-pane")).toHaveLength(2);
            expect(document.querySelectorAll('[role="tablist"]')).toHaveLength(2);
          }),
        );
        expect(useDeskStore.getState().desk.layout).toBe(layout);
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([firstKey]);
        expect(useDeskStore.getState().desk.groups.g2?.tabs).toEqual([secondKey]);
        expect(wsRequests.some((body) => body.type === "thread.turn.interrupt")).toBe(false);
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
  );
  it("shows each split chat's title in the top bar when Chat tabs is off", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: withSecondThread(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("hidden-desk-tabs"),
          targetText: "Hidden tabs fixture",
        }),
      ),
    });
    try {
      await splitChats();
      const layout = useDeskStore.getState().desk.layout;
      const groups = useDeskStore.getState().desk.groups;
      applyClientSettingsUpdated({
        ...getServerConfig()!.clientSettings,
        showDeskTabs: false,
      });
      await vi.waitFor(() => {
        expect(document.querySelector('[role="tablist"]')).toBeNull();
        const bars = [...document.querySelectorAll<HTMLElement>(".desk-group-bar")];
        expect(bars).toHaveLength(2);
        const headings = bars.map((bar) =>
          bar.querySelector<HTMLElement>("[data-chat-header-title]")!,
        );
        expect(headings.map((heading) => heading.textContent).toSorted()).toEqual(
          [THREAD_TITLE, "Second Desk chat"].toSorted(),
        );
        for (const heading of headings) {
          // Visible text, not the screen-reader-only title used beside tabs.
          expect(heading.getBoundingClientRect().width).toBeGreaterThan(50);
          expect(getComputedStyle(heading).clipPath).toBe("none");
        }
      });
      expect(document.querySelectorAll(".desk-pane")).toHaveLength(2);
      expect(useDeskStore.getState().desk.layout).toBe(layout);
      expect(useDeskStore.getState().desk.groups).toBe(groups);

      applyClientSettingsUpdated({
        ...getServerConfig()!.clientSettings,
        showDeskTabs: true,
      });
      await vi.waitFor(() => expect(document.querySelectorAll('[role="tablist"]')).toHaveLength(2));
    } finally {
      await mounted.cleanup();
    }
  });

  it("omits italic preview styling on the top title when Desk and Chat tabs are both off", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "desk-preview",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: withSecondThread(
          createSnapshotForTargetUser({
            targetMessageId: MessageId.make("single-view-title-style"),
            targetText: "Single-view title styling fixture",
          }),
        ),
      });
      updateDevicePreferences({ deskEnabled: false, showDeskTabs: false });
      await owner.own("config", () =>
        vi.waitFor(() => {
          expect(useDeskStore.getState().openPolicy).toBe("single");
          expect(document.querySelector('[role="tablist"]')).toBeNull();
        }),
      );
      await owner.own("second-row", () => page.getByTestId(`thread-row-${secondId}`).click());
      await owner.own("preview", () =>
        vi.waitFor(() => {
          expect(useDeskStore.getState().desk.groups.g1?.previewTabKey).toBe(secondKey);
          const heading = document.querySelector<HTMLElement>(
            ".desk-title-header [data-chat-header-title]",
          );
          expect(heading?.textContent).toBe("Second Desk chat");
          expect(heading?.closest<HTMLElement>(".desk-title-header")?.dataset.preview).toBe(
            "false",
          );
          expect(getComputedStyle(heading!).fontStyle).toBe("normal");
        }),
      );

      // Re-enabling Desk while keeping Chat tabs hidden restores the preview distinction.
      updateDevicePreferences({ deskEnabled: true });
      await owner.own("layout", () =>
        vi.waitFor(() => {
          expect(useDeskStore.getState().openPolicy).toBe("tabs");
          const heading = document.querySelector<HTMLElement>(
            ".desk-title-header [data-chat-header-title]",
          );
          expect(heading?.closest<HTMLElement>(".desk-title-header")?.dataset.preview).toBe("true");
          expect(getComputedStyle(heading!).fontStyle).toBe("italic");
        }),
      );
    });
  });

  it.for(["before switching", "while away"] as const)(
    "keeps one failed direct send with its own attachments when rejected %s",
    async (timing, context) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let restore: (() => void) | undefined;
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "failed-message-resend",
        beforeDrain: () => release(),
        afterUnmount: () => {
          restore?.();
          __resetEnvironmentApiOverridesForTests();
        },
      });
      await owner.run(async () => {
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot: withSecondThread(
            createSnapshotForTargetUser({
              targetMessageId: MessageId.make("failed-desk-source"),
              targetText: "Existing conversation",
              history: "essential",
            }),
          ),
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
        });
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        const dispatch = api.orchestration.dispatchCommand;
        let first = true;
        const spy = vi
          .spyOn(api.orchestration, "dispatchCommand")
          .mockImplementation(async (command) => {
            if (first && command.type === "thread.turn.start") {
              first = false;
              if (timing === "while away") await owner.own("ack", () => held);
              throw new Error("Synthetic rejection before admission");
            }
            return owner.own("ack", () => dispatch(command));
          });
        restore = () => spy.mockRestore();
        __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
        const sends = () =>
          spy.mock.calls
            .map(([command]) => command)
            .filter((command) => command.type === "thread.turn.start");
        const text = "Recover my rejected input";
        const nextText = "Keep my later draft";
        const base64 =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6dAAAAABJRU5ErkJggg==";
        const image = new File(
          [Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))],
          "unsent.png",
          { type: "image/png" },
        );
        const file = {
          type: "file" as const,
          id: "unsent-doc",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 13,
        };
        const editor = page.getByTestId("composer-editor");
        const retry = page.getByRole("button", { name: "Retry", exact: true });
        const sourceEditor = await owner.own("editor", () => waitForComposerEditor());
        owner.assertActive();
        const store = useComposerDraftStore.getState();
        store.addImage(THREAD_REF, {
          type: "image",
          id: "unsent-image",
          name: image.name,
          mimeType: image.type,
          sizeBytes: image.size,
          previewUrl: URL.createObjectURL(image),
          file: image,
        });
        store.setFiles(THREAD_REF, [
          {
            id: file.id,
            name: file.name,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            environmentId: LOCAL_ENVIRONMENT_ID,
            targetThreadId: THREAD_ID,
            status: "ready",
            attachment: file,
          },
        ]);
        store.setPrompt(THREAD_REF, text);
        await owner.own("draft", () => expect.element(editor).toHaveTextContent(text));
        await owner.own("send", () =>
          page.getByRole("button", { name: "Send message", exact: true }).click(),
        );
        await owner.own("request", () => vi.waitFor(() => expect(sends()).toHaveLength(1)));
        if (timing === "before switching") {
          await owner.own("controls", () => expect.element(retry).toBeEnabled());
        }
        await owner.own("second-row", () => page.getByTestId(`thread-row-${secondId}`).click());
        await owner.own("closed", () =>
          vi.waitFor(() => expect(sourceEditor.isConnected).toBe(false)),
        );
        expect(retry.query()).toBeNull();
        expect(document.body.textContent).not.toContain(text);
        // The older component's catch handler must not overwrite new input,
        // including the case where rejection happens entirely off-screen.
        owner.assertActive();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, nextText);
        release();
        await owner.own("first-row", () => page.getByTestId(`thread-row-${THREAD_ID}`).click());
        await owner.own("reopen", () => expect.element(retry).toBeEnabled());
        await owner.own("draft", () => expect.element(editor).toHaveTextContent(nextText));
        expect(sends()).toHaveLength(1);
        expect(document.querySelectorAll('[data-message-send-failed="true"]')).toHaveLength(1);
        await owner.own("send", () => retry.click());
        await owner.own("ack", () => vi.waitFor(() => expect(sends()).toHaveLength(2)));
        expect(sends()[1]?.message).toMatchObject({
          text,
          attachments: [
            { type: "image", name: image.name, dataUrl: `data:image/png;base64,${base64}` },
            file,
          ],
        });
        expect(sends()[1]?.message.messageId).not.toBe(sends()[0]?.message.messageId);
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          nextText,
        );
        expect(useComposerDraftStore.getState().getComposerDraft(secondRef)?.prompt ?? "").toBe("");
        await owner.own("controls", () => expect.element(retry).not.toBeInTheDocument());
      });
    },
  );
  it.for(["project", "standalone"] as const)(
    "previews %s chat rows, keeps them on double-click and retains input when dismissed",
    async (kind, context) => {
      const owner = createChatViewCallerOwner(context, mountChatView, { label: "desk-preview" });
      await owner.run(async () => {
        const initial = createSnapshotForTargetUser({
          targetMessageId: MessageId.make("preview-chat-navigation"),
          targetText: "Preview navigation fixture",
        });
        const snapshot = withSecondThread(initial);
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot:
            kind === "project"
              ? snapshot
              : {
                  ...snapshot,
                  threads: snapshot.threads.map((thread) => ({ ...thread, projectId: null })),
                },
        });
        const firstRow = page.getByTestId(`thread-row-${THREAD_ID}`);
        const secondRow = page.getByTestId(`thread-row-${secondId}`);
        // Explicitly keep the first chat before browsing another one.
        await owner.own("first-row", () => firstRow.dblClick());
        await owner.own("second-row", () => secondRow.click());
        await owner.own("preview", () =>
          vi.waitFor(() =>
            expect(useDeskStore.getState().desk.groups.g1?.previewTabKey).toBe(secondKey),
          ),
        );
        const tab = page.getByRole("tab", { name: "Second Desk chat", exact: true });
        await owner.own("tab", () => expect.element(tab).toHaveAttribute("data-preview", "true"));
        owner.assertActive();
        useComposerDraftStore.getState().setPrompt(secondRef, "Keep this unsent preview input");
        await owner.own("draft", () =>
          expect
            .element(page.getByTestId("composer-editor"))
            .toHaveTextContent("Keep this unsent preview input"),
        );
        await owner.own("first-row", () => firstRow.click());
        await owner.own("tab", () => expect.element(tab).not.toBeInTheDocument());
        expect(useComposerDraftStore.getState().getComposerDraft(secondRef)?.prompt).toBe(
          "Keep this unsent preview input",
        );
        expect(useDeskStore.getState().desk.closed).toEqual([]);
        await owner.own("second-row", () => secondRow.dblClick());
        await owner.own("tab", () => expect.element(tab).toHaveAttribute("data-preview", "false"));
        await owner.own("draft", () =>
          expect
            .element(page.getByTestId("composer-editor"))
            .toHaveTextContent("Keep this unsent preview input"),
        );
        await owner.own("first-row", () => firstRow.click());
        await owner.own("tab", () => expect.element(tab).toBeVisible());
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([firstKey, secondKey]);
        expect(
          wsRequests.some(
            (request) =>
              request.type === "thread.turn.start" ||
              request.type === "thread.turn.interrupt" ||
              request.type === "thread.archived" ||
              request.type === "thread.deleted",
          ),
        ).toBe(false);
      });
    },
  );
  it.for([
    ["project", "send"],
    ["standalone", "send"],
    ["project", "queue"],
    ["project", "steer"],
  ] as const)(
    "keeps a %s preview immediately when submitting a %s message",
    async ([kind, delivery], { signal, onTestFinished, onTestFailed }) => {
      type Step =
        | "mount"
        | "keep-first-row"
        | "open-second-row"
        | "preview-ready"
        | "prompt-ready"
        | "composer-ready"
        | "submit"
        | "preview-kept"
        | "delivery-observed"
        | "leave-preview"
        | "retained-tab";
      type Phase =
        | `${Step}:${"start" | "complete"}`
        | `mount:${"viewport" | "styles" | "render" | "websocket" | "bootstrap" | "layout"}`
        | "ack-held"
        | "cleanup-start"
        | "cleanup-complete";
      const startedAt = performance.now();
      const phases: { readonly phase: Phase; readonly elapsedMs: number }[] = [];
      let recording = true;
      let retired = false;
      let mounting: ReturnType<typeof mountChatView> | undefined;
      let mountCleanup: (() => Promise<void>) | undefined;
      let cleanupPromise: Promise<void> | undefined;
      const pendingOperations = new Set<Promise<unknown>>();
      let release!: (value: { sequence: number }) => void;
      let ackReleased = false;
      const pending = new Promise<{ sequence: number }>((resolve) => {
        release = resolve;
      });
      const recordPhase = (phase: Phase) => {
        if (recording && phases.length < 32)
          phases.push({ phase, elapsedMs: Math.round(performance.now() - startedAt) });
      };
      const assertActive = () => {
        if (retired || signal.aborted)
          throw new Error("The exact preview-submit fixture was retired.");
      };
      const cleanup = () => {
        // Vitest aborts this exact public signal synchronously on a hard
        // timeout. Fence continuation before any cleanup await or later input.
        retired = true;
        signal.removeEventListener("abort", onAbort);
        return (cleanupPromise ??= (async () => {
          recordPhase("cleanup-start");
          // Retire continuation admission above, then release only this case's
          // held response before joining work which may need that response.
          // Receipt of the RPC is not completion of its original native click:
          // keep the exact mounted controls alive until that action settles.
          if (!ackReleased) {
            ackReleased = true;
            release({ sequence: 2 });
          }
          try {
            try {
              await mounting;
            } catch {
              // The body retains its original mount/retirement failure. Join
              // that owned promise without replacing the original assertion.
            }
            // An already-admitted native locator action must settle before a
            // later test can supply matching controls. Join only this case's
            // original promises, under their unchanged native/assertion budgets.
            await Promise.allSettled([...pendingOperations]);
          } finally {
            try {
              // The caller's synchronous retirement fences mount continuations.
              // Destructive unmount must follow the native-action drain, not
              // remove an exact locator target while it is still resolving.
              // This also clears only this mount's resolver before another case.
              await mountCleanup?.();
            } finally {
              recordPhase("cleanup-complete");
              recording = false;
            }
          }
        })());
      };
      const onAbort = () => {
        // The registered finalizer joins this same promise and reports cleanup
        // failures; this reaction alone must not create an unhandled rejection.
        void cleanup().catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      onTestFinished(cleanup);
      onTestFailed(() => {
        console.error("Synthetic preview-submit phases", { kind, delivery, phases });
      });
      const observe = async <T,>(step: Step, operation: () => PromiseLike<T>): Promise<T> => {
        assertActive();
        recordPhase(`${step}:start`);
        const owned = Promise.resolve(operation());
        pendingOperations.add(owned);
        try {
          const result = await owned;
          assertActive();
          recordPhase(`${step}:complete`);
          return result;
        } finally {
          pendingOperations.delete(owned);
        }
      };
      const base = withSecondThread(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("preview-send"),
          targetText: "Preview send fixture",
        }),
      );
      const activeTurnId = TurnId.make("preview-send-active-turn");
      const snapshot = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          ...(kind === "standalone" ? { projectId: null } : {}),
          ...(thread.id === secondId && delivery !== "send"
            ? {
                latestTurn: {
                  turnId: activeTurnId,
                  state: "running" as const,
                  requestedAt: isoAt(1000),
                  startedAt: isoAt(1001),
                  completedAt: null,
                  assistantMessageId: null,
                },
                session: { ...thread.session!, status: "running" as const, activeTurnId },
              }
            : {}),
        })),
      };
      const prompt = `Keep this ${delivery} tab`;
      try {
        await observe(
          "mount",
          () =>
            (mounting = mountChatView({
              viewport: DEFAULT_VIEWPORT,
              snapshot,
              lifecycle: {
                assertActive,
                retire: cleanup,
                ownCleanup: (ownedCleanup) => {
                  mountCleanup = ownedCleanup;
                },
                observePhase: (phase) => recordPhase(`mount:${phase}`),
              },
              configureFixture: (next) => {
                next.serverConfig = {
                  ...next.serverConfig,
                  ...(delivery === "steer"
                    ? {
                        keybindings: [
                          {
                            command: "composer.steer",
                            shortcut: {
                              key: "enter",
                              modKey: false,
                              ctrlKey: true,
                              metaKey: false,
                              altKey: false,
                              shiftKey: false,
                            },
                          },
                        ],
                      }
                    : {}),
                  providers: next.serverConfig.providers.map((provider) => ({
                    ...provider,
                    runtimeCapabilities: {
                      liveSteer: delivery === "steer" ? "supported" : "unsupported",
                      threadGoals: "unsupported",
                    },
                  })),
                };
              },
              resolveRpc: (body) => {
                if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) return undefined;
                if (
                  body.threadId === secondId &&
                  (body.type === "thread.turn.start" || body.type === "thread.turn.steer")
                ) {
                  if (!retired) recordPhase("ack-held");
                  return pending;
                }
                return { sequence: 2 };
              },
            })),
        );
        const firstRow = page.getByTestId(`thread-row-${THREAD_ID}`);
        await observe("keep-first-row", () => firstRow.dblClick());
        await observe("open-second-row", () => page.getByTestId(`thread-row-${secondId}`).click());
        // Running tabs include their status in the accessible name.
        const tab = page.getByRole("tab", { name: /Second Desk chat$/ });
        await observe("preview-ready", () =>
          expect.element(tab).toHaveAttribute("data-preview", "true"),
        );
        assertActive();
        useComposerDraftStore.getState().setPrompt(secondRef, prompt);
        await observe("prompt-ready", () =>
          expect.element(page.getByTestId("composer-editor")).toHaveTextContent(prompt),
        );
        if (delivery === "steer") {
          const editor = await observe("composer-ready", waitForComposerEditor);
          assertActive();
          editor.focus();
          await observe("submit", () => userEvent.keyboard("{Control>}{Enter}{/Control}"));
        } else if (delivery === "queue") {
          await observe("submit", () =>
            page.getByRole("button", { name: "Queue message", exact: true }).click(),
          );
        } else {
          await observe("submit", () =>
            page.getByRole("button", { name: "Send message", exact: true }).click(),
          );
        }
        await observe("preview-kept", () =>
          expect.element(tab).toHaveAttribute("data-preview", "false"),
        );
        assertActive();
        expect(getComputedStyle(tab.element().querySelector(".desk-tab-title")!).fontStyle).toBe(
          "normal",
        );
        // The source request remains unacknowledged, but the tab is already
        // durable and selecting a different chat must no longer dismiss it.
        const restored = hydrateDesk(
          window.localStorage.getItem(deskStorageKey(LOCAL_ENVIRONMENT_ID)),
          LOCAL_ENVIRONMENT_ID,
        );
        expect(restored.groups.g1?.tabs).toContain(secondKey);
        expect(restored.groups.g1?.previewTabKey).toBeUndefined();
        if (delivery === "queue") {
          await observe("delivery-observed", () =>
            vi.waitFor(() =>
              expect(
                document.querySelector('[data-cafe-followup-queue="true"]')?.textContent,
              ).toContain(prompt),
            ),
          );
        } else {
          await observe("delivery-observed", () =>
            vi.waitFor(() =>
              expect(
                wsRequests.some(
                  (body) =>
                    body.threadId === secondId &&
                    body.type ===
                      (delivery === "steer" ? "thread.turn.steer" : "thread.turn.start"),
                ),
              ).toBe(true),
            ),
          );
        }
        await observe("leave-preview", () => firstRow.click());
        await observe("retained-tab", () => expect.element(tab).toBeVisible());
        assertActive();
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([firstKey, secondKey]);
        expect(wsRequests.some((body) => body.type === "thread.turn.interrupt")).toBe(false);
      } finally {
        await cleanup();
      }
    },
  );

  it("keeps preview tabs temporary when opening the model picker with a command", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, { label: "desk-preview" });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: withSecondThread(
          createSnapshotForTargetUser({
            targetMessageId: MessageId.make("preview-model-command"),
            targetText: "Preview model fixture",
          }),
        ),
      });
      await owner.own("first-row", () => page.getByTestId(`thread-row-${THREAD_ID}`).dblClick());
      await owner.own("second-row", () => page.getByTestId(`thread-row-${secondId}`).click());
      const tab = page.getByRole("tab", { name: "Second Desk chat", exact: true });
      await owner.own("tab", () => expect.element(tab).toHaveAttribute("data-preview", "true"));
      await owner.own("prompt", () => page.getByTestId("composer-editor").fill("/mod"));
      await owner.own("picker", async () => {
        const command = await waitForComposerMenuItem("slash:model");
        owner.assertActive();
        await page.elementLocator(command).click();
        await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();
      });
      await owner.own("tab", () => expect.element(tab).toHaveAttribute("data-preview", "true"));
      expect(
        wsRequests.some(
          (body) => body.type === "thread.turn.start" || body.type === "thread.turn.steer",
        ),
      ).toBe(false);
    });
  });

  it.each(["project", "standalone"] as const)(
    "keeps single-clicked %s chats open when the default behavior is Open",
    async (kind) => {
      const snapshot = withSecondThread(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("open-click-navigation"),
          targetText: "Open navigation fixture",
        }),
      );
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot:
          kind === "project"
            ? snapshot
            : {
                ...snapshot,
                threads: snapshot.threads.map((thread) => ({ ...thread, projectId: null })),
              },
        configureFixture: (next) => {
          next.serverConfig = {
            ...next.serverConfig,
            clientSettings: {
              ...next.serverConfig.clientSettings,
              chatClickBehavior: "open",
            },
          };
        },
      });
      try {
        await page.getByTestId(`thread-row-${secondId}`).click();
        await expect
          .element(page.getByRole("tab", { name: "Second Desk chat", exact: true }))
          .toHaveAttribute("data-preview", "false");
        await page.getByTestId(`thread-row-${THREAD_ID}`).click();
        await expect
          .element(page.getByRole("tab", { name: "Second Desk chat", exact: true }))
          .toBeVisible();
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([firstKey, secondKey]);
        expect(useDeskStore.getState().desk.groups.g1?.previewTabKey).toBeUndefined();
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it.each(["project", "standalone"] as const)(
    "applies Open to the already selected %s preview on the next click",
    async (kind) => {
      const initial = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("updated-click-navigation"),
        targetText: "Updated click preference fixture",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot:
          kind === "project"
            ? initial
            : {
                ...initial,
                threads: initial.threads.map((thread) => ({ ...thread, projectId: null })),
              },
      });
      try {
        await expect.element(page.getByRole("tab")).toHaveAttribute("data-preview", "true");
        applyClientSettingsUpdated({
          ...getServerConfig()!.clientSettings,
          chatClickBehavior: "open",
        });
        await page.getByTestId(`thread-row-${THREAD_ID}`).click();
        await expect.element(page.getByRole("tab")).toHaveAttribute("data-preview", "false");
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([firstKey]);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  const seedDeskQueue = async () => {
    const queue = createFollowUpQueuePersistence();
    expect(
      (
        await queue.save(LOCAL_ENVIRONMENT_ID, [
          {
            id: "desk-single-queue",
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: THREAD_ID,
            promptText: "Run this once",
            images: [],
            files: [],
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5",
            promptEffort: null,
            modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
            runtimeMode: "full-access",
            interactionMode: "default",
            queuedAt: isoAt(1000),
            blockedReason: null,
          },
        ])
      ).ok,
    ).toBe(true);
    useDeskStore.getState().bindEnvironment(LOCAL_ENVIRONMENT_ID);
    const dispatch = useDeskStore.getState().dispatch;
    dispatch({ type: "open", target: firstTarget });
    dispatch({ type: "open", target: secondTarget });
    dispatch({ type: "split", tabKey: secondKey, targetGroupId: "g1", edge: "right" });
    return queue;
  };

  it.each(["stopped", "running", "missing account", "wrong account"] as const)(
    "hides selected Claude fork actions for a %s source session",
    async (state) => {
      const initial = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("desk-unavailable-fork-source"),
        targetText: "Unavailable fork source",
        provider: "claudeAgent",
      });
      const snapshot: OrchestrationReadModel = {
        ...initial,
        threads: initial.threads.map((source) => ({
          ...source,
          session: {
            ...source.session!,
            status: state === "running" || state === "stopped" ? state : "ready",
            ...(state === "missing account"
              ? {}
              : {
                  providerInstanceId: ProviderInstanceId.make(
                    state === "wrong account" ? "other-claude" : "claudeAgent",
                  ),
                }),
          },
          latestTurn: {
            turnId: "desk-unavailable-fork-completed" as TurnId,
            state: "completed",
            requestedAt: isoAt(1),
            startedAt: isoAt(2),
            completedAt: isoAt(130),
            assistantMessageId: source.messages.at(-1)!.id,
          },
        })),
      };
      const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
      try {
        await waitForComposerEditor();
        await expect
          .element(page.getByRole("button", { name: "Fork from this message", exact: true }))
          .not.toBeInTheDocument();
        expect(wsRequests.filter((request) => request.type === "thread.fork")).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("does not let a late message-fork acknowledgement navigate an inactive mounted pane", async (testContext) => {
    const initial = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("desk-fork-source"),
      targetText: "Fork source",
      provider: "claudeAgent",
    });
    const snapshot = withSecondThread({
      ...initial,
      threads: initial.threads.map((thread) => ({
        ...thread,
        session: {
          ...thread.session!,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        latestTurn: {
          turnId: "desk-fork-completed" as TurnId,
          state: "completed" as const,
          requestedAt: isoAt(1),
          startedAt: isoAt(2),
          completedAt: isoAt(130),
          assistantMessageId: thread.messages.at(-1)!.id,
        },
      })),
    });
    let release!: (value: { sequence: number }) => void;
    const pending = new Promise<{ sequence: number }>((resolve) => {
      release = resolve;
    });
    let ackReleased = false;
    const releaseAck = () => {
      if (ackReleased) return;
      ackReleased = true;
      release({ sequence: 2 });
    };
    let restoreDispatch: (() => void) | undefined;
    let apiOverrideAcquired = false;
    const owner = createChatViewCallerOwner(testContext, mountChatView, {
      label: "desk-late-fork",
      beforeDrain: releaseAck,
      afterUnmount: () => {
        // Native actions and the actual wire completion join before this exact
        // mount is disposed. Only then restore overrides acquired by this case.
        try {
          restoreDispatch?.();
        } finally {
          if (apiOverrideAcquired) {
            __resetEnvironmentApiOverridesForTests();
            apiOverrideAcquired = false;
          }
        }
      },
    });
    await owner.run(async () => {
      const mounted = await owner.mount({
        viewport: { ...DEFAULT_VIEWPORT, width: 1800 },
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? body.type === "thread.fork"
              ? pending
              : { sequence: 2 }
            : undefined,
      });
      const forks = () => wsRequests.filter((request) => request.type === "thread.fork");
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const dispatchCommand = api.orchestration.dispatchCommand;
      let forkAcknowledged = false;
      const dispatchSpy = vi
        .spyOn(api.orchestration, "dispatchCommand")
        .mockImplementation(function (this: unknown, ...args) {
          // Preserve the original async call/result/error and actual receiver.
          // The owned duplicate joins its completion; it is not the API response.
          let completion: ReturnType<typeof dispatchCommand> | undefined;
          const joined = owner.own("ack", () => {
            completion = (async () => {
              const result = await dispatchCommand.apply(this, args);
              if (args[0].type === "thread.fork") forkAcknowledged = true;
              return result;
            })();
            return completion;
          });
          // Observe both duplicate outcomes without replacing the completion
          // returned to the component. Only that original wire success sets the
          // acknowledgement receipt above; cleanup release is not success.
          void joined.then(
            () => undefined,
            () => undefined,
          );
          return completion ?? joined;
        });
      restoreDispatch = () => {
        dispatchSpy.mockRestore();
      };
      // Observe completion of the actual wire call, not just release of the
      // server fixture promise, before asserting that navigation stayed put.
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
      apiOverrideAcquired = true;
      await owner.own("layout", () => splitChats());
      owner.assertActive();
      useDeskStore.getState().dispatch({ type: "select", tabKey: firstKey });
      const sourcePane = page.getByRole("region", { name: "Main chat group", exact: true });
      const sourceEditor = sourcePane.getByTestId("composer-editor").element();
      // Initial follow-tail layout can replace the last mounted row between
      // reading a live `.last()` locator and clicking it. Select one known
      // fixture message instead so the request identity assertion checks the
      // same message that the browser was actually asked to fork.
      const selectedMessageId = initial.threads[0]!.messages.at(-1)!.id;
      const action = sourcePane
        .getByTimelineMessageId(selectedMessageId)
        .getByRole("button", { name: "Fork from this message", exact: true });
      await owner.own("input", () => sourcePane.getByTimelineMessageId(selectedMessageId).hover());
      await owner.own("controls", () => expect.element(action).toBeVisible());
      expect(action.element().closest("[data-message-id]")?.getAttribute("data-message-id")).toBe(
        selectedMessageId,
      );
      await owner.own("input", () => action.click());
      const confirm = page.getByRole("button", { name: "Create fork", exact: true });
      await owner.own("controls", () => expect.element(confirm).toBeEnabled());
      await owner.own("send", () => confirm.click());
      await owner.own("request", () => vi.waitFor(() => expect(forks()).toHaveLength(1)));
      expect(forks()[0]).toMatchObject({
        sourceThreadId: THREAD_ID,
        sourceMessageId: selectedMessageId,
      });
      // External navigation can activate another group while the modal is
      // pending; the source ChatView remains mounted in the split layout.
      owner.assertActive();
      useDeskStore.getState().dispatch({ type: "select", tabKey: secondKey });
      await owner.own("route", () =>
        vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toBe(serverThreadPath(secondId)),
        ),
      );
      await owner.own("closed", () =>
        expect.element(page.getByRole("dialog")).not.toBeInTheDocument(),
      );
      expect(sourceEditor.isConnected).toBe(true);
      // Returning to the same mounted source must not reset its in-flight
      // guard just because the foreground-only confirmation was remounted.
      owner.assertActive();
      useDeskStore.getState().dispatch({ type: "select", tabKey: firstKey });
      await owner.own("route", () =>
        vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID)),
        ),
      );
      await owner.own("controls", () =>
        expect
          .element(page.getByRole("button", { name: "Create fork", exact: true }))
          .toBeDisabled(),
      );
      await owner.own("controls", () =>
        expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled(),
      );
      expect(forks()).toHaveLength(1);
      owner.assertActive();
      useDeskStore.getState().dispatch({ type: "select", tabKey: secondKey });
      await owner.own("route", () =>
        vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toBe(serverThreadPath(secondId)),
        ),
      );
      await owner.own("closed", () =>
        expect.element(page.getByRole("dialog")).not.toBeInTheDocument(),
      );
      const ownerBeforeAck = useDeskStore.getState().desk.activeGroupId;
      releaseAck();
      owner.mark("ack");
      await owner.own("receipt", () => vi.waitFor(() => expect(forkAcknowledged).toBe(true)));
      await owner.own("layout", () => waitForLayout());
      await owner.own("layout", () => waitForLayout());
      expect(mounted.router.state.location.pathname).toBe(serverThreadPath(secondId));
      expect(useDeskStore.getState().desk.activeGroupId).toBe(ownerBeforeAck);
      expect(sourceEditor.isConnected).toBe(true);
      expect(forks()).toHaveLength(1);
    });
  });

  it("retains pending fork admission after closing and reopening the source pane", async () => {
    const initial = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("desk-reopened-fork-source"),
      targetText: "Reopened fork source",
      provider: "claudeAgent",
    });
    const snapshot = withSecondThread({
      ...initial,
      threads: initial.threads.map((thread) => ({
        ...thread,
        session: {
          ...thread.session!,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        latestTurn: {
          turnId: "desk-reopened-fork-completed" as TurnId,
          state: "completed" as const,
          requestedAt: isoAt(1),
          startedAt: isoAt(2),
          completedAt: isoAt(130),
          assistantMessageId: thread.messages.at(-1)!.id,
        },
      })),
    });
    let release!: (value: { sequence: number }) => void;
    const pending = new Promise<{ sequence: number }>((resolve) => {
      release = resolve;
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? body.type === "thread.fork"
            ? pending
            : { sequence: 2 }
          : undefined,
    });
    const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
    const dispatchCommand = api.orchestration.dispatchCommand;
    let acknowledged = false;
    const dispatchSpy = vi
      .spyOn(api.orchestration, "dispatchCommand")
      .mockImplementation(async (command) => {
        const result = await dispatchCommand(command);
        if (command.type === "thread.fork") acknowledged = true;
        return result;
      });
    __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
    const forks = () => wsRequests.filter((request) => request.type === "thread.fork");
    try {
      useDeskStore.getState().dispatch({ type: "keepOpen", tabKey: firstKey });
      useDeskStore.getState().dispatch({ type: "open", target: secondTarget });
      useDeskStore.getState().dispatch({ type: "select", tabKey: firstKey });
      const originalEditor = await waitForComposerEditor();
      await page
        .getByRole("button", { name: "Fork from this message", exact: true })
        .last()
        .click();
      await page.getByRole("button", { name: "Create fork", exact: true }).click();
      await vi.waitFor(() => expect(forks()).toHaveLength(1));
      useDeskStore.getState().dispatch({ type: "close", tabKey: firstKey });
      await vi.waitFor(() => expect(originalEditor.isConnected).toBe(false));
      await vi.waitFor(() =>
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(secondId)),
      );
      useDeskStore.getState().dispatch({ type: "open", target: firstTarget });
      await vi.waitFor(() =>
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID)),
      );
      const reopenedEditor = await waitForComposerEditor();
      expect(reopenedEditor).not.toBe(originalEditor);
      await expect
        .element(page.getByRole("button", { name: "Fork from this message", exact: true }))
        .not.toBeInTheDocument();
      await waitForLayout();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      expect(forks()).toHaveLength(1);
      release({ sequence: 2 });
      await vi.waitFor(() => expect(acknowledged).toBe(true));
      await waitForLayout();
      expect(mounted.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID));
      expect(reopenedEditor.isConnected).toBe(true);
      expect(forks()).toHaveLength(1);
    } finally {
      release({ sequence: 2 });
      dispatchSpy.mockRestore();
      await mounted.cleanup();
      __resetEnvironmentApiOverridesForTests();
    }
  });

  it("restores a detached timeline review position after selecting another tab", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "desk-review-restoration",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: withSecondThread(
          createSnapshotForTargetUser({
            targetMessageId: MessageId.make("desk-review"),
            targetText: "Desk review fixture",
          }),
        ),
      });
      owner.assertActive();
      useDeskStore.getState().dispatch({ type: "keepOpen", tabKey: firstKey });
      const scroller = await owner.own("first-row", () =>
        waitForElement(
          () =>
            document
              .querySelector<HTMLElement>('[data-timeline-root="true"]')
              ?.closest<HTMLElement>(".overscroll-y-contain") ?? null,
          "Timeline scroller missing",
        ),
      );
      await owner.own("layout", () =>
        vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight)),
      );
      await owner.own("layout", () =>
        vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(1000)),
      );
      await owner.own("layout", waitForLayout);
      // Synthetic wheel events have no native scrolling default action, so
      // deliver the physical movement in the same gesture. Yielding frames
      // between them can let ChatView correctly settle the unmoved wheel as
      // a no-op at the tail, leaving the later programmatic scroll without
      // any user review intent under a busy browser's frame scheduling.
      owner.assertActive();
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -600, bubbles: true }));
      scroller.scrollTop = 300;
      scroller.dispatchEvent(new Event("scroll"));
      await owner.own("layout", waitForLayout);
      const scrollControl = page.getByRole("button", { name: "Scroll to bottom", exact: true });
      await owner.own("controls", () => expect.element(scrollControl).toBeVisible());
      expect(scrollControl.element().textContent?.trim()).toBe("");
      expect(document.querySelector('[data-chat-timeline-scroll-slot="true"]')).not.toBeNull();
      const reviewOffset = scroller.scrollTop;
      expect(reviewOffset).toBeLessThan(scroller.scrollHeight - scroller.clientHeight - 100);
      owner.assertActive();
      useDeskStore.getState().dispatch({ type: "open", target: secondTarget });
      await owner.own("tab", () => vi.waitFor(() => expect(scroller.isConnected).toBe(false)));
      const secondScroller = document
        .querySelector<HTMLElement>('[data-timeline-root="true"]')!
        .closest<HTMLElement>(".overscroll-y-contain")!;
      owner.assertActive();
      useDeskStore.getState().dispatch({ type: "select", tabKey: firstKey });
      await owner.own("tab", () =>
        vi.waitFor(() => expect(secondScroller.isConnected).toBe(false)),
      );
      const restored = await owner.own("reopen", () =>
        waitForElement(
          () =>
            document
              .querySelector<HTMLElement>('[data-timeline-root="true"]')
              ?.closest<HTMLElement>(".overscroll-y-contain") ?? null,
          "Restored timeline missing",
        ),
      );
      await owner.own("layout", () =>
        vi.waitFor(() => expect(Math.abs(restored.scrollTop - reviewOffset)).toBeLessThan(100)),
      );
      expect(restored.scrollTop).toBeLessThan(restored.scrollHeight - restored.clientHeight - 100);
      await owner.own("controls", () => expect.element(scrollControl).toBeVisible());
      await owner.own("controls", () => scrollControl.click());
      await owner.own("layout", () =>
        vi.waitFor(() =>
          expect(
            Math.abs(restored.scrollHeight - restored.clientHeight - restored.scrollTop),
          ).toBeLessThanOrEqual(16),
        ),
      );
      await owner.own("closed", () => expect.element(scrollControl).not.toBeInTheDocument());
    });
  });

  it("preserves a reopened chat's newer draft when its previous direct steer ACK arrives", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("desk-ack"),
      targetText: "Desk ACK fixture",
      sessionStatus: "running",
    });
    const activeTurnId = "desk-ack-turn" as TurnId;
    const snapshot = withSecondThread({
      ...base,
      threads: base.threads.map((thread) => ({
        ...thread,
        latestTurn: {
          turnId: activeTurnId,
          state: "running" as const,
          requestedAt: isoAt(1000),
          startedAt: isoAt(1001),
          completedAt: null,
          assistantMessageId: null,
        },
        session: { ...thread.session!, status: "running" as const, activeTurnId },
      })),
    });
    let release!: (value: { sequence: number }) => void;
    const pending = new Promise<{ sequence: number }>((resolve) => {
      release = resolve;
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          keybindings: [
            {
              command: "composer.steer",
              shortcut: {
                key: "enter",
                modKey: false,
                ctrlKey: true,
                metaKey: false,
                altKey: false,
                shiftKey: false,
              },
            },
          ],
          providers: next.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
          })),
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? body.type === "thread.turn.steer"
            ? pending
            : { sequence: 2 }
          : undefined,
    });
    const steers = () => wsRequests.filter((request) => request.type === "thread.turn.steer");
    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Older steer A");
      await waitForLayout();
      const oldEditor = await waitForComposerEditor();
      oldEditor.focus();
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      await vi.waitFor(() => expect(steers()).toHaveLength(1));
      useDeskStore.getState().dispatch({ type: "open", target: secondTarget });
      await vi.waitFor(() => expect(oldEditor.isConnected).toBe(false));
      useDeskStore.getState().dispatch({ type: "select", tabKey: firstKey });
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="composer-editor"]')).not.toBe(oldEditor),
      );
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Newer draft B");
      await waitForLayout();
      (await waitForComposerEditor()).focus();
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      expect(steers()).toHaveLength(1);
      release({ sequence: 2 });
      await waitForLayout();
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Newer draft B",
        ),
      );
      expect(steers()).toHaveLength(1);
    } finally {
      release({ sequence: 2 });
      await mounted.cleanup();
    }
  });

  it("dispatches a saved follow-up only once with two real chat panes mounted", async () => {
    const snapshot = withSecondThread(
      createSnapshotForTargetUser({
        targetMessageId: MessageId.make("desk-queue"),
        targetText: "Desk queue fixture",
      }),
    );
    let release!: (value: { sequence: number }) => void;
    const pending = new Promise<{ sequence: number }>((resolve) => {
      release = resolve;
    });
    await seedDeskQueue();
    const mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, width: 1800 },
      snapshot,
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? body.type === "thread.turn.start"
            ? pending
            : { sequence: 2 }
          : undefined,
    });
    try {
      await vi.waitFor(() =>
        expect(document.querySelectorAll('[data-testid="composer-editor"]')).toHaveLength(2),
      );
      await vi.waitFor(
        () =>
          expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toHaveLength(
            1,
          ),
        { timeout: 8000 },
      );
      useDeskStore.getState().dispatch({ type: "close", tabKey: firstKey });
      await waitForLayout();
      useDeskStore.getState().dispatch({ type: "open", target: firstTarget });
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Do not race pending queue");
      await waitForLayout();
      document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.click();
      await waitForLayout();
      expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toHaveLength(1);
    } finally {
      release({ sequence: 2 });
      await mounted.cleanup();
    }
  });

  it("keeps queued input unclaimed when Stop arrives during deferred preparation", async () => {
    const original = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("desk-stop"),
      targetText: "Desk Stop fixture",
      runtimeMode: "full-access",
    });
    const snapshot = withSecondThread({
      ...original,
      threads: original.threads.map((thread) => ({ ...thread, interactionMode: "plan" })),
    });
    const queue = await seedDeskQueue();
    let release!: (value: { sequence: number }) => void;
    const pending = new Promise<{ sequence: number }>((resolve) => {
      release = resolve;
    });
    const mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, width: 1800 },
      snapshot,
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? body.type === "thread.interaction-mode.set"
            ? pending
            : { sequence: 2 }
          : undefined,
    });
    try {
      await vi.waitFor(() =>
        expect(wsRequests.some((request) => request.type === "thread.interaction-mode.set")).toBe(
          true,
        ),
      );
      // A provider projection can catch up during settings preparation.
      // Exercise the genuine Stop control once that active turn is visible,
      // while the older queued-start continuation is still awaiting its ACK.
      const thread = chatViewFixture.fixture.snapshot.threads[0]!;
      const turnId = "desk-stop-live-turn" as TurnId;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 20,
          thread: {
            ...thread,
            latestTurn: {
              turnId,
              state: "running",
              requestedAt: isoAt(2000),
              startedAt: isoAt(2001),
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              ...thread.session!,
              status: "running",
              activeTurnId: turnId,
              updatedAt: isoAt(2001),
            },
          },
        },
      });
      const stop = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[aria-label="Main chat group"] button[aria-label="Stop generation"]',
          ),
        "Queued preparation must expose Stop",
      );
      stop.click();
      await vi.waitFor(() =>
        expect(wsRequests.some((request) => request.type === "thread.turn.interrupt")).toBe(true),
      );
      release({ sequence: 2 });
      await vi.waitFor(() => expect(document.body.textContent).toContain("Held after Stop"));
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
      const persisted = queue.load(LOCAL_ENVIRONMENT_ID);
      expect(persisted.ok).toBe(true);
      if (persisted.ok) {
        expect(persisted.value.pending).toHaveLength(1);
        expect(persisted.value.pending[0]?.blockedReason).not.toBeNull();
        expect(persisted.value.claimed).toHaveLength(0);
      }
    } finally {
      release({ sequence: 2 });
      await mounted.cleanup();
    }
  });

  it("pins the original context and task rail independently in each real pane", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "desk-context-rail",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: { ...DEFAULT_VIEWPORT, width: 2100 },
        snapshot: withSecondThread(
          createSnapshotWithRuntimeTaskProgress({ withContextWindow: true }),
        ),
      });
      await owner.own("layout", () => splitChats(owner.assertActive));
      const group = () => document.querySelector<HTMLElement>('[aria-label="Main chat group"]')!;
      const trigger = group().querySelector<HTMLButtonElement>(
        'button[aria-label^="Task progress:"]',
      );
      expect(trigger).not.toBeNull();
      owner.assertActive();
      trigger!.click();
      await owner.own("rail", () => page.getByRole("button", { name: "Show on the side" }).click());
      await owner.own("rail", () =>
        vi.waitFor(() =>
          expect(group().querySelector('[data-session-rail="true"]')).not.toBeNull(),
        ),
      );
      expect(useUiStateStore.getState().sessionRailDocked).toBe(false);
      expect(useDeskStore.getState().desk.groups.g1?.sessionRailDocked).toBe(true);
      expect(document.querySelectorAll('button[aria-label^="Context window"]')).toHaveLength(1);
      await owner.own("rail", () => page.getByRole("button", { name: "Show in composer" }).click());
      await owner.own("rail", () =>
        vi.waitFor(() =>
          expect(document.querySelectorAll('button[aria-label^="Context window"]')).toHaveLength(2),
        ),
      );
    });
  });

  it("switches between Scroll to top of current message and Scroll to bottom across a tall message in the timeline top-right corner", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "desk-scroll-current-message-offscreen",
    });
    await owner.run(async () => {
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("desk-scroll-threshold"),
        targetText: "Desk scroll threshold fixture",
      });
      const tallAssistantText = Array.from(
        { length: 100 },
        (_, index) => `Tall current assistant paragraph ${index + 1} with readable content.`,
      ).join("\n\n");
      const lastMessageIndex = base.threads[0]!.messages.length - 1;
      const lastMessageId = base.threads[0]!.messages[lastMessageIndex]!.id;
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          messages: thread.messages.map((message, index) =>
            index === lastMessageIndex ? { ...message, text: tallAssistantText } : message,
          ),
        })),
      };
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
      });
      owner.assertActive();
      const timeline = await owner.own("first-row", () =>
        waitForElement(
          () => document.querySelector<HTMLElement>('[data-timeline-root="true"]'),
          "Timeline root missing",
        ),
      );
      const fadeContainer = await owner.own("first-row", () =>
        waitForElement(
          () => timeline.closest<HTMLElement>("[data-bottom-fade]"),
          "Timeline fade container missing",
        ),
      );
      const scroller = await owner.own("first-row", () =>
        waitForElement(
          () => timeline.closest<HTMLElement>(".overscroll-y-contain") ?? null,
          "Timeline scroller missing",
        ),
      );
      const lastMessageElement = await owner.own("first-row", () =>
        waitForElement(
          () => document.querySelector<HTMLElement>(`[data-message-id="${lastMessageId}"]`),
          "Current message element missing",
        ),
      );
      await owner.own("layout", () =>
        vi.waitFor(() =>
          expect(lastMessageElement.getBoundingClientRect().height).toBeGreaterThan(
            scroller.clientHeight * 2 + 200,
          ),
        ),
      );
      await owner.own("layout", () =>
        vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(1000)),
      );
      await owner.own("layout", waitForLayout);

      const scrollTopControl = page.getByRole("button", {
        name: "Scroll to top of current message",
        exact: true,
      });
      const scrollBottomControl = page.getByRole("button", {
        name: "Scroll to bottom",
        exact: true,
      });

      // At the bottom of a tall current message, the top-right timeline square jumps to its start.
      await owner.own("controls", () => expect.element(scrollTopControl).toBeVisible());
      await owner.own("controls", () =>
        expect.element(scrollBottomControl).not.toBeInTheDocument(),
      );
      expect(scrollTopControl.element().textContent?.trim()).toBe("");
      const slot = document.querySelector<HTMLElement>('[data-chat-timeline-scroll-slot="true"]');
      expect(slot).not.toBeNull();
      expect(document.querySelector('[data-chat-composer-scroll-slot="true"]')).toBeNull();

      const scrollerRect = scroller.getBoundingClientRect();
      const buttonRect = scrollTopControl.element().getBoundingClientRect();
      expect(Math.abs(buttonRect.width - buttonRect.height)).toBeLessThanOrEqual(1);
      expect(buttonRect.top).toBeGreaterThanOrEqual(scrollerRect.top);
      expect(buttonRect.right).toBeLessThanOrEqual(scrollerRect.right);
      expect(buttonRect.bottom).toBeLessThanOrEqual(scrollerRect.top + 60);

      const lastRect = lastMessageElement.getBoundingClientRect();
      const lastMessageOffsetTop = scroller.scrollTop + (lastRect.top - scrollerRect.top);
      const stillOnscreenTop = Math.round(lastMessageOffsetTop + 200);
      expect(scroller.scrollHeight - stillOnscreenTop - scroller.clientHeight).toBeGreaterThan(
        scroller.clientHeight,
      );

      // Clicking "Scroll to top of current message" jumps to the message top and flips to Scroll to bottom.
      await owner.own("controls", () => scrollTopControl.click());
      await owner.own("layout", () =>
        vi.waitFor(() => {
          const currentTop = lastMessageElement.getBoundingClientRect().top;
          const viewportTop = scroller.getBoundingClientRect().top;
          expect(currentTop).toBeGreaterThanOrEqual(viewportTop - 8);
          expect(currentTop).toBeLessThanOrEqual(viewportTop + 32);
        }),
      );
      await owner.own("controls", () => expect.element(scrollBottomControl).toBeVisible());
      await owner.own("controls", () => expect.element(scrollTopControl).not.toBeInTheDocument());

      // Scrolling partway down the tall message switches back to Scroll to top of current message.
      owner.assertActive();
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 200, bubbles: true }));
      scroller.scrollTop = stillOnscreenTop;
      scroller.dispatchEvent(new Event("scroll"));
      await owner.own("layout", () =>
        vi.waitFor(() => expect(fadeContainer.getAttribute("data-bottom-fade")).toBe("true")),
      );
      await owner.own("controls", () => expect.element(scrollTopControl).toBeVisible());
      await owner.own("controls", () =>
        expect.element(scrollBottomControl).not.toBeInTheDocument(),
      );

      // Scrolling strictly above the current message switches to Scroll to bottom.
      const offscreenBelowTop = Math.max(
        0,
        Math.floor(lastMessageOffsetTop - scroller.clientHeight - 300),
      );
      owner.assertActive();
      scroller.scrollTop = offscreenBelowTop;
      scroller.dispatchEvent(new Event("scroll"));
      await owner.own("controls", () => expect.element(scrollBottomControl).toBeVisible());
      await owner.own("controls", () => expect.element(scrollTopControl).not.toBeInTheDocument());
      expect(document.querySelector("[data-scroll-to-bottom-options]")).toBeNull();
      expect(fadeContainer.getAttribute("data-bottom-fade")).toBe("true");

      // Clicking Scroll to bottom returns to the bottom of the tall message and restores Scroll to top.
      await owner.own("controls", () => scrollBottomControl.click());
      await owner.own("layout", () =>
        vi.waitFor(() =>
          expect(
            Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop),
          ).toBeLessThanOrEqual(16),
        ),
      );
      await owner.own("controls", () => expect.element(scrollTopControl).toBeVisible());
      await owner.own("controls", () =>
        expect.element(scrollBottomControl).not.toBeInTheDocument(),
      );
    });
  });

  it("targets the final message of a multi-row active turn for Scroll to top of current message and switches to Scroll to bottom above it", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "desk-scroll-current-message-offscreen",
    });
    await owner.run(async () => {
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("desk-scroll-multi-row-target"),
        targetText: "Desk multi-row scroll fixture",
        sessionStatus: "running",
      });
      const activeTurnId = TurnId.make("desk-streaming-multi-row-turn");
      const commentaryMessageId = MessageId.make("desk-streaming-commentary");
      const trailingMessageId = MessageId.make("desk-streaming-tail");
      const commentaryText = Array.from(
        { length: 50 },
        (_, index) => `Active turn commentary paragraph ${index + 1} before tool execution.`,
      ).join("\n\n");
      const trailingText = Array.from(
        { length: 45 },
        (_, index) => `Trailing streaming reply paragraph ${index + 1} still generating.`,
      ).join("\n\n");

      const baseMessages = base.threads[0]!.messages.slice(0, -1);
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          latestTurn: {
            turnId: activeTurnId,
            state: "running",
            requestedAt: isoAt(128),
            startedAt: isoAt(129),
            completedAt: null,
            assistantMessageId: trailingMessageId,
          },
          messages: [
            ...baseMessages,
            {
              id: commentaryMessageId,
              role: "assistant",
              text: commentaryText,
              turnId: activeTurnId,
              streaming: false,
              createdAt: isoAt(130),
              updatedAt: isoAt(131),
            },
            {
              id: trailingMessageId,
              role: "assistant",
              text: trailingText,
              turnId: activeTurnId,
              streaming: true,
              createdAt: isoAt(140),
              updatedAt: isoAt(141),
            },
          ],
          activities: [
            {
              id: EventId.make("desk-streaming-work-1"),
              tone: "tool",
              kind: "tool.completed",
              summary: "Inspect timeline scroll state",
              payload: {
                itemType: "command_execution",
                itemId: "cmd-scroll-1",
                title: "Inspect timeline scroll state",
                status: "completed",
              },
              turnId: activeTurnId,
              sequence: 1,
              createdAt: isoAt(135),
            },
          ],
          session: {
            ...thread.session!,
            status: "running",
            activeTurnId,
          },
        })),
      };

      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
      });
      owner.assertActive();
      const timeline = await owner.own("first-row", () =>
        waitForElement(
          () => document.querySelector<HTMLElement>('[data-timeline-root="true"]'),
          "Timeline root missing",
        ),
      );
      const fadeContainer = await owner.own("first-row", () =>
        waitForElement(
          () => timeline.closest<HTMLElement>("[data-bottom-fade]"),
          "Timeline fade container missing",
        ),
      );
      const scroller = await owner.own("first-row", () =>
        waitForElement(
          () => timeline.closest<HTMLElement>(".overscroll-y-contain") ?? null,
          "Timeline scroller missing",
        ),
      );
      const trailingMessageElement = await owner.own("first-row", () =>
        waitForElement(
          () => document.querySelector<HTMLElement>(`[data-message-id="${trailingMessageId}"]`),
          "Trailing streaming message element missing",
        ),
      );
      await owner.own("layout", () =>
        vi.waitFor(() =>
          expect(trailingMessageElement.getBoundingClientRect().height).toBeGreaterThan(
            scroller.clientHeight + 200,
          ),
        ),
      );
      await owner.own("layout", () =>
        vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(1000)),
      );
      await owner.own("layout", waitForLayout);

      const scrollTopControl = page.getByRole("button", {
        name: "Scroll to top of current message",
        exact: true,
      });
      const scrollBottomControl = page.getByRole("button", {
        name: "Scroll to bottom",
        exact: true,
      });
      await owner.own("controls", () => expect.element(scrollTopControl).toBeVisible());

      const initialScrollerRect = scroller.getBoundingClientRect();
      const trailingOffsetTop =
        scroller.scrollTop +
        (trailingMessageElement.getBoundingClientRect().top - initialScrollerRect.top);
      // Scroll up onto the earlier commentary/work rows while the trailing
      // streaming assistant row is completely offscreen below the viewport.
      const onEarlierTurnPartTop = Math.max(
        0,
        Math.floor(trailingOffsetTop - scroller.clientHeight - 150),
      );
      owner.assertActive();
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      scroller.scrollTop = onEarlierTurnPartTop;
      scroller.dispatchEvent(new Event("scroll"));
      await owner.own("layout", () =>
        vi.waitFor(() => expect(fadeContainer.getAttribute("data-bottom-fade")).toBe("true")),
      );
      await owner.own("layout", waitForLayout);
      const commentaryElement = await owner.own("layout", () =>
        waitForElement(
          () => document.querySelector<HTMLElement>(`[data-message-id="${commentaryMessageId}"]`),
          "Active commentary message element missing",
        ),
      );
      const workLogElement = await owner.own("layout", () =>
        waitForElement(
          () => document.querySelector<HTMLElement>('[data-work-log="true"]'),
          "Active turn work log element missing",
        ),
      );
      const scrollerRect = scroller.getBoundingClientRect();
      expect(workLogElement).toBeInstanceOf(HTMLElement);
      const commentaryRect = commentaryElement.getBoundingClientRect();
      expect(commentaryRect.top).toBeLessThan(scrollerRect.bottom);
      expect(commentaryRect.bottom).toBeGreaterThan(scrollerRect.top);
      expect(scroller.scrollTop + scroller.clientHeight).toBeLessThan(trailingOffsetTop);
      // Above the trailing reply (viewing earlier commentary/work): shows Scroll to bottom.
      await owner.own("controls", () => expect.element(scrollBottomControl).toBeVisible());
      await owner.own("controls", () => expect.element(scrollTopControl).not.toBeInTheDocument());

      // Now scroll even higher above the start of the active turn: Scroll to bottom stays visible.
      const commentaryOffsetTop =
        scroller.scrollTop + (commentaryElement.getBoundingClientRect().top - scrollerRect.top);
      expect(commentaryOffsetTop).toBeGreaterThan(scroller.clientHeight + 200);
      const offscreenAboveTurnTop = Math.max(
        0,
        Math.floor(commentaryOffsetTop - scroller.clientHeight - 200),
      );
      owner.assertActive();
      scroller.scrollTop = offscreenAboveTurnTop;
      scroller.dispatchEvent(new Event("scroll"));
      await owner.own("controls", () => expect.element(scrollBottomControl).toBeVisible());
      await owner.own("controls", () => expect.element(scrollTopControl).not.toBeInTheDocument());
      expect(fadeContainer.getAttribute("data-bottom-fade")).toBe("true");

      // Returning past the start of the final trailing message switches back to Scroll to top of current message.
      owner.assertActive();
      scroller.scrollTop = Math.round(trailingOffsetTop + 120);
      scroller.dispatchEvent(new Event("scroll"));
      await owner.own("controls", () => expect.element(scrollTopControl).toBeVisible());
      await owner.own("controls", () =>
        expect.element(scrollBottomControl).not.toBeInTheDocument(),
      );
      expect(fadeContainer.getAttribute("data-bottom-fade")).toBe("true");

      // Clicking Scroll to top jumps cleanly to the start of the final trailing message and switches to Scroll to bottom.
      await owner.own("controls", () => scrollTopControl.click());
      await owner.own("layout", () =>
        vi.waitFor(() => {
          const currentTrailing = document.querySelector<HTMLElement>(
            `[data-message-id="${trailingMessageId}"]`,
          );
          expect(currentTrailing).not.toBeNull();
          const currentTop = currentTrailing!.getBoundingClientRect().top;
          const viewportTop = scroller.getBoundingClientRect().top;
          expect(currentTop).toBeGreaterThanOrEqual(viewportTop - 8);
          expect(currentTop).toBeLessThanOrEqual(viewportTop + 32);
        }),
      );
      await owner.own("controls", () => expect.element(scrollBottomControl).toBeVisible());
      await owner.own("controls", () => expect.element(scrollTopControl).not.toBeInTheDocument());
    });
  });

  it("keeps a notification preview chat open and active when sending collides with a remote serverDesk update", async () => {
    const thirdId = "thread-desk-remote-peer" as ThreadId;
    const thirdKey = deskTabKey({
      kind: "server",
      threadRef: scopeThreadRef(LOCAL_ENVIRONMENT_ID, thirdId),
    });
    const base = withSecondThread(
      createSnapshotForTargetUser({
        targetMessageId: MessageId.make("desk-server-sync-conflict"),
        targetText: "Notification preview send conflict fixture",
      }),
    );
    const snapshot: OrchestrationReadModel = {
      ...base,
      threads: [...base.threads, { ...base.threads[0]!, id: thirdId, title: "Remote peer chat" }],
    };

    const rev1Desk: WorkspaceDeskState = {
      revision: 1,
      nextId: 2,
      groups: { g1: { id: "g1", name: "Main", threadIds: [THREAD_ID] } },
      layout: { kind: "leaf", groupId: "g1" },
    };

    let serverRevision = 2; // Another device already added thirdId at revision 2.
    let serverThreadIds: ThreadId[] = [THREAD_ID, thirdId];
    const updateCalls: Array<Record<string, unknown>> = [];

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          environment: {
            ...next.serverConfig.environment,
            capabilities: {
              ...next.serverConfig.environment.capabilities,
              serverDesk: true,
            },
          },
          workspaceState: {
            ...DEFAULT_WORKSPACE_STATE_SNAPSHOT,
            revision: 1,
            desk: rev1Desk,
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.workspaceUpdateDesk) {
          updateCalls.push(body);
          if (body.expectedRevision !== serverRevision) {
            return failBrowserWsRpc(
              new WorkspaceStateError({ message: "Workspace Desk revision conflict." }),
            );
          }
          serverRevision += 1;
          const nextDesk = body.desk as WorkspaceDeskState;
          serverThreadIds = [...(nextDesk.groups.g1?.threadIds ?? [])];
          return {
            ...DEFAULT_WORKSPACE_STATE_SNAPSHOT,
            revision: serverRevision,
            desk: { ...nextDesk, revision: serverRevision },
          };
        }
        if (body._tag === WS_METHODS.workspaceGetState) {
          return {
            ...DEFAULT_WORKSPACE_STATE_SNAPSHOT,
            revision: serverRevision,
            desk: {
              revision: serverRevision,
              nextId: 2,
              groups: { g1: { id: "g1", name: "Main", threadIds: serverThreadIds } },
              layout: { kind: "leaf", groupId: "g1" },
            },
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: 2 };
        }
        return undefined;
      },
    });

    try {
      await vi.waitFor(() => expect(useDeskStore.getState().serverDeskRevision).toBe(1));

      // Simulate clicking a notification for secondId: opens it as a preview tab.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: secondId },
      });

      const secondTab = page.getByRole("tab", { name: "Second Desk chat", exact: true });
      await expect.element(secondTab).toHaveAttribute("data-preview", "true");
      expect(mounted.router.state.location.pathname).toBe(serverThreadPath(secondId));
      expect(updateCalls).toHaveLength(0);

      // Type and send a message in the preview chat -> keepOpen collides with server rev 2 -> rebases to rev 3.
      await waitForComposerEditor();
      useComposerDraftStore.getState().setPrompt(secondRef, "Message from notification chat");
      await expect
        .element(page.getByTestId("composer-editor"))
        .toHaveTextContent("Message from notification chat");
      await page.getByRole("button", { name: "Send message", exact: true }).click();

      await vi.waitFor(() => expect(useDeskStore.getState().serverDeskRevision).toBe(3));
      expect(updateCalls).toHaveLength(2);
      await expect.element(secondTab).toHaveAttribute("data-preview", "false");
      await expect.element(secondTab).toHaveAttribute("aria-selected", "true");
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([firstKey, thirdKey, secondKey]);
      expect(mounted.router.state.location.pathname).toBe(serverThreadPath(secondId));

      await waitForLayout();
      expect(mounted.router.state.location.pathname).toBe(serverThreadPath(secondId));
      expect(useDeskStore.getState().desk.groups.g1?.activeTabKey).toBe(secondKey);
    } finally {
      await mounted.cleanup();
    }
  });
});
