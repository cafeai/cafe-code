import {
  CHAT_IMAGES_PATH,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  type EnvironmentApi,
  type RuntimeMode,
} from "@cafecode/contracts";
import type {
  VisualizationDetailsResult,
  VisualizationInlineResult,
  VisualizationTimelineEntry,
} from "@cafecode/contracts/visualizationApi";
import {
  GeneratedVisualizationReference,
  VisualizationArtifactId,
  VisualizationRevisionId,
} from "@cafecode/contracts/visualizations";
import { getUiLocale, setUiLocale, uiText } from "@cafecode/shared/i18n";
import { GENERATED_VISUALIZATION_FONT_APPENDIX } from "@cafecode/shared/visualizationFonts";
import type { LegendListRef } from "@legendapp/list/react";
import * as Schema from "effect/Schema";
import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import { cdp, page, userEvent } from "vitest/browser";
import { fileRequest } from "../../attachments/fileAttachments";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import "../../index.css";
import { deriveTimelineEntries } from "../../session-logic";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { MessagesTimeline } from "../chat/MessagesTimeline";
import { VisualizationCard } from "./VisualizationCard";
import { visualizationClippingAncestors, visualizationGeometry } from "./visualizationGeometry";
import { readVisualizationPosterAccounting } from "./visualizationPoster";
import {
  VisualizationViewerProvider,
  readInlineVisualizationPoolDiagnostics,
  useVisualizationScope,
} from "./VisualizationViewerProvider";

vi.mock("../../attachments/fileAttachments", async (original) => ({
  ...(await original<typeof import("../../attachments/fileAttachments")>()),
  fileRequest: vi.fn(),
}));
const copy = vi.fn(async (_value: string) => undefined),
  download = vi.fn((_value: string) => () => undefined);
vi.mock("../../lib/copyToClipboard", () => ({
  copyTextToClipboard: (value: string) => copy(value),
}));
vi.mock("./visualizationDownload", () => ({
  downloadPortableVisualization: (value: string) => download(value),
}));
const environmentId = EnvironmentId.make("inline-visualization-environment"),
  threadId = ThreadId.make("inline-visualization-chat");
const artifactId = VisualizationArtifactId.make("8bdd2475-78f0-4563-9829-f29b073c0689"),
  revisionId = VisualizationRevisionId.make("4e27bd63-c586-4f50-99b5-a722994d41dc");
const entry: VisualizationTimelineEntry = {
  messageId: MessageId.make("inline-chart-message"),
  turnId: TurnId.make("inline-chart-turn"),
  originItemId: "inline-chart-call",
  occurredAt: "2026-10-12T12:14:15.000Z",
  actor: { type: "child", id: "inline-chart-child", label: "Layout reviewer" },
  reference: Schema.decodeUnknownSync(GeneratedVisualizationReference)({
    version: 1,
    purpose: "generated-visualization",
    artifactId,
    revisionId,
    title: "Revenue explorer",
    width: 640,
    height: 240,
    poster: { id: "945c84d1-2b36-4ff2-a6e5-554fa5df36cd", width: 16, height: 16 },
  }),
};
const source = `<main style="height:360px;padding:16px"><h2>Live chart</h2><button id="counter">Change range</button><output id="count">0</output><div style="height:240px"><svg viewBox="0 0 640 240" width="100%" height="240"><rect width="640" height="240" fill="var(--chart-1)"/><text x="30" y="50" fill="var(--foreground)">Visible data</text></svg></div></main><script>document.querySelector('#counter').onclick=()=>{const output=document.querySelector('#count');output.value=String(Number(output.value)+1)};</script>`;
const privateDetails: VisualizationDetailsResult = {
  threadId,
  artifactId,
  revisionId,
  source: {
    version: 1,
    purpose: "generated-visualization",
    artifactId,
    revisionId,
    source: "<script>window.__privateExecuted=true</script><p>private-source-marker</p>",
    assets: [],
  },
  diagnostics: {
    version: 1,
    artifactId,
    revisionId,
    records: [{ classification: "capture-failed", message: "private-diagnostic-marker" }],
    truncated: false,
  },
  rawJson: '{"private-json-marker":"<img src=x onerror=alert(1)>"}',
};
const originalBridge = window.desktopBridge,
  originalLocale = getUiLocale();
function deferred<Value>() {
  let resolve!: (value: Value) => void, reject!: (error: Error) => void;
  const promise = new Promise<Value>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function installApi() {
  const inline = vi.fn<NonNullable<NonNullable<EnvironmentApi["visualizations"]>["inline"]>>(
    async (input) => ({
      ...input,
      purpose: "generated-visualization",
      fullAccess: true,
      html: source,
      frameId: crypto.randomUUID(),
      ticket: "a".repeat(64),
      expiresAtMs: Date.now() + 30_000,
    }),
  );
  const touchInlineFrame = vi.fn<
    NonNullable<NonNullable<EnvironmentApi["visualizations"]>["touchInlineFrame"]>
  >(async ({ ticket: _ticket, ...input }) => ({ ...input, expiresAtMs: Date.now() + 30_000 }));
  const retireInlineFrame = vi.fn<
    NonNullable<NonNullable<EnvironmentApi["visualizations"]>["retireInlineFrame"]>
  >(async ({ ticket: _ticket, ...input }) => ({ ...input, retired: true }));
  const details = vi.fn(async () => privateDetails),
    exportHtml = vi.fn(async () => ({
      threadId,
      artifactId,
      revisionId,
      html: "<p>portable-source-marker</p>",
    }));
  const viewerTicket = vi.fn();
  const api = {
    visualizations: {
      inline,
      touchInlineFrame,
      retireInlineFrame,
      details,
      exportHtml,
      viewerTicket,
      list: vi.fn(async () => ({ entries: [entry] })),
    },
  };
  __setEnvironmentApiOverrideForTests(environmentId, api as unknown as EnvironmentApi);
  return { ...api.visualizations, api };
}
function Fixture({
  value = entry,
  permission = "full-access",
  ready = true,
  width = 900,
  count = 1,
  scroll = false,
  actions,
}: {
  value?: VisualizationTimelineEntry;
  permission?: RuntimeMode | null;
  ready?: boolean;
  width?: number;
  count?: number;
  scroll?: boolean;
  actions?: {
    changePermission?: (value: RuntimeMode | null) => void;
    complete?: () => void;
    recycle?: () => void;
  };
}) {
  const [mode, setMode] = useState(permission),
    [admitted, setAdmitted] = useState(ready),
    [mounted, setMounted] = useState(true);
  if (actions) {
    actions.changePermission = setMode;
    actions.complete = () => setAdmitted(true);
    actions.recycle = () => setMounted((old) => !old);
  }
  return (
    <VisualizationViewerProvider>
      <div
        data-inline-fixture
        style={{
          width,
          maxWidth: "100%",
          height: scroll ? 500 : undefined,
          overflow: scroll ? "auto" : undefined,
        }}
      >
        {mounted
          ? Array.from({ length: count }, (_, index) => (
              <VisualizationCard
                key={index}
                environmentId={environmentId}
                threadId={threadId}
                entry={
                  index === 0
                    ? value
                    : {
                        ...value,
                        originItemId: `inline-chart-${index}`,
                        reference: { ...value.reference, title: `Chart ${index}`, height: 80 },
                      }
                }
                timestampFormat="24-hour"
                runtimeMode={mode}
                generatedAdmissionReady={admitted}
              />
            ))
          : null}
        {scroll ? <div style={{ height: 900 }} /> : null}
      </div>
    </VisualizationViewerProvider>
  );
}
/** The real anchor begins in IO's threshold-zero intersecting bucket, but its
 * fractional crop contains no admitted whole CSS pixel. Native scrolling or
 * resizing the clipping parent must wake fresh geometry within that bucket. */
function FractionalEdgeFixture() {
  const scroller = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const parent = scroller.current!,
      spacer = parent.querySelector<HTMLElement>("[data-edge-spacer]")!,
      anchor = parent.querySelector<HTMLElement>("[data-visualization-inline-surface]")!;
    spacer.style.height = `${spacer.getBoundingClientRect().height + parent.getBoundingClientRect().bottom - 0.25 - anchor.getBoundingClientRect().top}px`;
  }, []);
  return (
    <VisualizationViewerProvider>
      <div
        ref={scroller}
        data-fractional-edge
        style={{ width: 700, maxWidth: "100%", height: 200, overflow: "auto" }}
      >
        <div data-edge-spacer style={{ height: 180 }} />
        <VisualizationCard
          environmentId={environmentId}
          threadId={threadId}
          entry={entry}
          timestampFormat="24-hour"
          runtimeMode="full-access"
        />
        <div style={{ height: 600 }} />
      </div>
    </VisualizationViewerProvider>
  );
}
function RealTimeline({ completed }: { completed: () => void }) {
  const list = useRef<LegendListRef | null>(null);
  return (
    <VisualizationViewerProvider>
      <div style={{ width: 900, maxWidth: "100%", height: 700 }}>
        <MessagesTimeline
          activeThreadId={threadId}
          activeThreadEnvironmentId={environmentId}
          activeProvider={ProviderDriverKind.make("codex")}
          visualizationRuntimeMode="full-access"
          activeTurnInProgress={false}
          activeTurnStartedAt={null}
          autoFollowTail
          completionDividerAfterEntryId={null}
          completionSummary={null}
          isRevertingCheckpoint={false}
          isWorking={false}
          listRef={list}
          markdownCwd={undefined}
          onImageExpand={() => undefined}
          onIsAtEndChange={() => undefined}
          onRevertUserMessage={() => undefined}
          onUserScrollIntent={() => undefined}
          onDebugScrollEvent={(event) => {
            if (event.reason === "initial-list-load") completed();
          }}
          revertTurnCountByUserMessageId={new Map()}
          stickToEndRevision={0}
          timelineEntries={deriveTimelineEntries([], [], [], [entry])}
          timestampFormat="24-hour"
          workspaceRoot={undefined}
        />
      </div>
    </VisualizationViewerProvider>
  );
}
function frameElement() {
  return document.querySelector<HTMLIFrameElement>("[data-visualization-card] iframe");
}
async function loadedFrame(assertActive?: () => void) {
  // The counter precedes the output and authored handlers in the real parser.
  // Replacement documents must finish loading before their state is inspected.
  await vi.waitFor(() => {
    assertActive?.();
    const child = frameElement()?.contentDocument;
    expect(child?.getElementById("counter")).toBeTruthy();
    expect(child?.readyState).toBe("complete");
  });
  return frameElement()!;
}
async function openMenu() {
  await userEvent.click(
    page.getByRole("button", { name: uiText("Visualization actions"), exact: true }).first(),
  );
}
async function inspect() {
  await openMenu();
  await userEvent.click(
    page.getByRole("menuitem", { name: uiText("Private source and JSON"), exact: true }),
  );
}
interface PoolInlineImage {
  id: string;
  source: string;
  name: string;
  width: number;
  height: number;
}
type MixedTimelinePhase =
  | "png"
  | "viewport"
  | "render"
  | "initial-list"
  | "held-loading"
  | "initial-frame"
  | "tail-growth"
  | "tail-image"
  | "tail-ready"
  | "review-frame"
  | "pointer"
  | "wheel"
  | "review-growth"
  | "review-image"
  | "review-anchor"
  | "close";
let activeMixedTimelineOwner: { readonly cleanup: () => Promise<void> } | undefined;

/** Own the real fixture operations before PNG creation or native acquisition.
 * This mirrors the image-only timeline's established public-signal boundary;
 * a hard timeout cannot leave a late render or held transfer using reset mocks.
 */
function createMixedTimelineOwner(context: TestContext) {
  if (activeMixedTimelineOwner) throw new Error("The prior mixed timeline fixture is retiring.");
  const signal = context.signal;
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  const pending = new Set<Promise<unknown>>();
  let retired = false;
  let phase: MixedTimelinePhase = "png";
  let failureReported = false;
  let viewportAdmitted = false;
  let rendering: ReturnType<typeof render> | undefined;
  let retireTransfers: (() => Promise<void>) | undefined;
  let removeReviewListeners: (() => void) | undefined;
  let completion: Promise<void> | undefined;
  const assertActive = () => {
    if (retired || signal.aborted) throw new Error("The exact mixed timeline fixture was retired.");
  };
  const track = <Value,>(original: Promise<Value>) => {
    pending.add(original);
    void original.then(
      () => pending.delete(original),
      () => pending.delete(original),
    );
    return original;
  };
  const own = async <Value,>(next: MixedTimelinePhase, start: () => PromiseLike<Value>) => {
    assertActive();
    phase = next;
    const value = await track(Promise.resolve(start()));
    assertActive();
    return value;
  };
  const reportFailure = () => {
    if (failureReported) return;
    failureReported = true;
    // Fixed phase only: no source, paths, native errors or provider content.
    console.error(`[Cafe Code mixed timeline fixture] phase=${phase}`);
  };
  const drain = async () => {
    while (pending.size) await Promise.allSettled([...pending]);
  };
  const cleanup = () => {
    if (completion) return completion;
    retired = true;
    signal.removeEventListener("abort", onAbort);
    completion = Promise.resolve().then(async () => {
      // The original native actions and every admitted PNG/render settle
      // before their DOM target or viewport is removed. Held image responses
      // instead retire after unmount, whose native abort normally owns them.
      await drain();
      removeReviewListeners?.();
      const view = await rendering?.catch(() => undefined);
      await view?.unmount();
      await retireTransfers?.();
      await drain();
      if (viewportAdmitted) await page.viewport(originalViewport.width, originalViewport.height);
      if (activeMixedTimelineOwner?.cleanup === cleanup) activeMixedTimelineOwner = undefined;
    });
    return completion;
  };
  const onAbort = () => {
    reportFailure();
    void cleanup().catch(() => undefined);
  };
  activeMixedTimelineOwner = { cleanup };
  context.onTestFailed(reportFailure);
  context.onTestFinished(cleanup);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  return {
    assertActive,
    isActive: () => !retired && !signal.aborted,
    track,
    own,
    waitFor: (next: MixedTimelinePhase, check: () => void) =>
      own(next, () =>
        vi.waitFor(() => {
          assertActive();
          check();
        }),
      ),
    cleanup,
    viewport: (width: number, height: number) =>
      own("viewport", () => {
        viewportAdmitted = true;
        return page.viewport(width, height);
      }),
    render: (start: () => ReturnType<typeof render>) =>
      own("render", () => {
        rendering = start();
        return rendering;
      }),
    setTransfers(value: () => Promise<void>) {
      assertActive();
      retireTransfers = value;
    },
    setReviewCleanup(value: () => void) {
      assertActive();
      removeReviewListeners = value;
    },
  };
}
/** Real shared list, actual frame geometry and real image decode; transport
 * replies contain only these fixture-owned synthetic PNGs. */
function MixedTimelineFixture({
  actions,
  provider,
  inlineImages,
  width = 700,
}: {
  actions: {
    grow?: () => void;
    readState?: () => ReturnType<LegendListRef["getState"]> | undefined;
    initialListLoaded?: () => void;
  };
  provider: "codex" | "claudeAgent";
  inlineImages: readonly PoolInlineImage[];
  width?: number;
}) {
  const pane = useVisualizationScope(environmentId, threadId, true);
  const listRef = useRef<LegendListRef | null>(null);
  const [following, setFollowing] = useState(true),
    [growth, setGrowth] = useState(0);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  actions.grow = () => setGrowth((old) => old + 1);
  actions.readState = () => listRef.current?.getState();
  const messages = Array.from({ length: 40 }, (_, index) => ({
    id: `mixed-message-${index}`,
    kind: "message" as const,
    createdAt: entry.occurredAt,
    message: {
      id: MessageId.make(`mixed-message-${index}`),
      role: "user" as const,
      createdAt: entry.occurredAt,
      text: `Earlier message ${index}\nMeasured browser history.`,
      streaming: false,
    },
  }));
  const last = {
    id: "mixed-streaming",
    kind: "message" as const,
    createdAt: entry.occurredAt,
    message: {
      id: MessageId.make("mixed-streaming"),
      role: "assistant" as const,
      createdAt: entry.occurredAt,
      text: `Current answer\n${"Measured content.\n".repeat(3 + growth)}`,
      streaming: true,
    },
  };
  return (
    <div
      data-pool-timeline
      data-following={following}
      style={{ width, maxWidth: "100%", height: 500 }}
    >
      <MessagesTimeline
        activeThreadId={threadId}
        activeThreadEnvironmentId={environmentId}
        activeProvider={ProviderDriverKind.make(provider)}
        visualizationRuntimeMode="full-access"
        activeTurnId={null}
        activeTurnInProgress
        activeTurnStartedAt={null}
        autoFollowTail={following}
        completionDividerAfterEntryId={null}
        completionSummary={null}
        isRevertingCheckpoint={false}
        isWorking
        listRef={listRef}
        markdownCwd={undefined}
        onImageExpand={setExpandedImage}
        onIsAtEndChange={() => undefined}
        onRevertUserMessage={() => undefined}
        onUserScrollIntent={() => setFollowing(false)}
        onDebugScrollEvent={(event) => {
          if (event.reason === "initial-list-load") actions.initialListLoaded?.();
        }}
        revertTurnCountByUserMessageId={new Map()}
        stickToEndRevision={0}
        timelineEntries={[
          ...messages,
          ...deriveTimelineEntries([], [], [], [entry]),
          ...inlineImages.map((image) => ({
            id: image.id,
            kind: "message" as const,
            createdAt: entry.occurredAt,
            message: {
              id: MessageId.make(image.id),
              role: "assistant" as const,
              createdAt: entry.occurredAt,
              text: `![${image.name}](<${image.source}>)`,
              streaming: false,
            },
          })),
          last,
        ]}
        timestampFormat="24-hour"
        workspaceRoot={undefined}
        visualizationPane={pane}
      />
      {expandedImage ? (
        <ExpandedImageDialog preview={expandedImage} onClose={() => setExpandedImage(null)} />
      ) : null}
    </div>
  );
}

/**
 * Hold only the authenticated response boundary. Both metadata-driven flow and
 * binary decoding use the production MarkdownImage path, with real scoped PNGs
 * and exact message/source routing; no browser fetch or provider is contacted.
 */
interface PoolImageTransfer {
  messageId: string;
  kind: "manifest" | "bytes";
  signal: AbortSignal;
  outcome: "pending" | "response" | "aborted";
}
async function installPoolInlineImagePeer(
  images: readonly PoolInlineImage[],
  fixtureOwner?: ReturnType<typeof createMixedTimelineOwner>,
) {
  fixtureOwner?.assertActive();
  const transfers: PoolImageTransfer[] = [];
  const held = new Set<{ readonly promise: Promise<Response>; readonly retire: () => void }>();
  const peers = await Promise.all(
    images.map((image) => {
      const preparation = (async () => {
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.getContext("2d")!.fillRect(0, 0, image.width, image.height);
        const blob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            (value) => (value ? resolve(value) : reject(new Error("fixture-png-unavailable"))),
            "image/png",
          ),
        );
        fixtureOwner?.assertActive();
        const png = new Uint8Array(await blob.arrayBuffer());
        fixtureOwner?.assertActive();
        const manifest = deferred<void>();
        const bytes = deferred<void>();
        return {
          image,
          manifest,
          bytes,
          // Readiness is shared, never a one-use Response body. Initial list
          // measurement can cancel a row and then admit its current replacement.
          // Every actual request must receive its own fresh bounded body.
          manifestResponse: () =>
            new Response(
              JSON.stringify([
                {
                  source: image.source,
                  mimeType: "image/png",
                  width: image.width,
                  height: image.height,
                  sizeBytes: png.length,
                },
              ]),
            ),
          bytesResponse: () =>
            new Response(png.slice().buffer, { headers: { "content-type": "image/png" } }),
          releaseManifest: () => manifest.resolve(undefined),
          releaseBytes: () => bytes.resolve(undefined),
        };
      })();
      // Promise.all can reject before another native toBlob completes. Keep
      // each admitted preparation owned independently until actual settlement.
      return fixtureOwner ? fixtureOwner.track(preparation) : preparation;
    }),
  );
  fixtureOwner?.assertActive();
  const retireTransfers = async () => {
    const owned = [...held];
    for (const transfer of owned) transfer.retire();
    await Promise.allSettled(owned.map((transfer) => transfer.promise));
  };
  fixtureOwner?.setTransfers(retireTransfers);
  vi.mocked(fileRequest).mockImplementation(async (environment, path, init, query) => {
    fixtureOwner?.assertActive();
    expect(environment).toBe(environmentId);
    expect(path).toBe(CHAT_IMAGES_PATH);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const peer = peers.find((candidate) => candidate.image.id === query?.messageId);
    if (!peer) throw new Error("fixture-image-owner-mismatch");
    expect(query).toEqual({
      threadId,
      messageId: peer.image.id,
      ...(query?.source === undefined ? {} : { source: peer.image.source }),
    });
    // This finite fixture must fail on an unbounded refetch, not mask it in
    // a flexible count. The post-admission baselines below are stricter still.
    expect(transfers.length).toBeLessThan(8);
    const signal = init!.signal!;
    const kind = query?.source === undefined ? "manifest" : "bytes";
    const transfer: PoolImageTransfer = {
      messageId: peer.image.id,
      kind,
      signal,
      outcome: "pending",
    };
    transfers.push(transfer);
    if (signal.aborted) throw new Error("fixture-image-cancelled");
    let retire!: () => void;
    const promise = new Promise<Response>((resolve, reject) => {
      const abort = () => {
        if (transfer.outcome !== "pending") return;
        transfer.outcome = "aborted";
        signal.removeEventListener("abort", abort);
        reject(new Error("fixture-image-cancelled"));
      };
      retire = abort;
      signal.addEventListener("abort", abort, { once: true });
      void (kind === "manifest" ? peer.manifest.promise : peer.bytes.promise).then(
        () => {
          signal.removeEventListener("abort", abort);
          if (transfer.outcome !== "pending") return;
          if (fixtureOwner && !fixtureOwner.isActive()) {
            abort();
            return;
          }
          transfer.outcome = "response";
          resolve(kind === "manifest" ? peer.manifestResponse() : peer.bytesResponse());
        },
        (error: Error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
    const owned = { promise, retire };
    held.add(owned);
    void promise.then(
      () => held.delete(owned),
      () => held.delete(owned),
    );
    return promise;
  });
  return { peers, transfers };
}
async function prepareVisualizationScrollerWheel(element: HTMLElement) {
  const bounds = element.getBoundingClientRect();
  let x = bounds.left + bounds.width / 2;
  let y = bounds.top + Math.min(bounds.height / 2, 100);
  let frame = window.frameElement;
  while (frame) {
    const owner = frame as HTMLElement;
    const rect = owner.getBoundingClientRect();
    x = rect.left + (x + owner.clientLeft) * (rect.width / owner.offsetWidth);
    y = rect.top + (y + owner.clientTop) * (rect.height / owner.offsetHeight);
    frame = owner.ownerDocument.defaultView?.frameElement ?? null;
  }
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  return { x, y };
}
async function wheelVisualizationScroller({ x, y }: { x: number; y: number }, deltaY: number) {
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
}

beforeEach(() => {
  if (activeMixedTimelineOwner) throw new Error("The prior mixed timeline fixture is retiring.");
});
afterEach(async () => {
  // The shared hook precedes onTestFinished; join the same exact owner before
  // resetting its mocks, document styles or viewport for another case.
  await activeMixedTimelineOwner?.cleanup();
  __resetEnvironmentApiOverridesForTests();
  if (originalBridge) window.desktopBridge = originalBridge;
  else delete window.desktopBridge;
  setUiLocale(originalLocale);
  copy.mockClear();
  download.mockClear();
  vi.mocked(fileRequest).mockReset();
  document.documentElement.classList.remove("dark");
  document.documentElement.style.removeProperty("font-size");
});

describe("Full-access live inline visualizations", () => {
  it("keeps codex image growth and full-width chart layout in one real list without losing tail or review ownership", async (context) => {
    const owner = createMixedTimelineOwner(context);
    try {
      owner.assertActive();
      setUiLocale("en");
      const images: readonly PoolInlineImage[] = [
        {
          id: "pool-image-tail",
          source: "/repo/pool-follow-tail.png",
          name: "Tail image",
          width: 640,
          height: 128,
        },
        {
          id: "pool-image-review",
          source: "/repo/pool-review.png",
          name: "Review image",
          width: 640,
          height: 96,
        },
      ];
      const { peers, transfers } = await owner.own("png", () =>
        installPoolInlineImagePeer(images, owner),
      );
      let initialListLoaded = false;
      const api = installApi(),
        actions: {
          grow?: () => void;
          readState?: () => ReturnType<LegendListRef["getState"]> | undefined;
          initialListLoaded?: () => void;
        } = {
          initialListLoaded: () => {
            if (owner.isActive()) initialListLoaded = true;
          },
        };
      const read = api.inline.getMockImplementation()!;
      api.inline.mockImplementation(async (input) => {
        owner.assertActive();
        const value = await owner.track(read(input));
        owner.assertActive();
        return {
          ...value,
          html: '<main style="height:180px;padding:8px"><button id="counter">Change range</button><output id="count">0</output><svg viewBox="0 0 640 100" width="100%" height="100"><rect width="640" height="100" fill="var(--chart-1)"/><text x="10" y="25" fill="var(--foreground)">Current chart data</text></svg></main>',
        };
      });
      // This case deliberately contrasts full-pane charts with capped prose.
      // Use the runner's supported viewport API, not CSS/media overrides, and
      // restore its exact incoming dimensions even if render/assertion fails.
      await owner.viewport(1200, 900);
      await owner.render(() =>
        render(
          <VisualizationViewerProvider>
            <MixedTimelineFixture
              actions={actions}
              provider="codex"
              inlineImages={images}
              width={1100}
            />
          </VisualizationViewerProvider>,
        ),
      );
      // Two independent completed messages have exact separate manifests.
      // Keep both binary replies held so metadata, not image load timing,
      // is what reserves the first larger row in the real virtualized list.
      await owner.waitFor("initial-list", () => {
        expect(initialListLoaded).toBe(true);
        const current = transfers.filter((transfer) => transfer.outcome === "pending");
        expect(current.map((transfer) => transfer.messageId).sort()).toEqual(
          images.map((image) => image.id).sort(),
        );
        expect(
          current.every((transfer) => transfer.kind === "manifest" && !transfer.signal.aborted),
        ).toBe(true);
        expect(transfers.filter((transfer) => transfer.kind === "bytes")).toHaveLength(0);
        for (const transfer of transfers.filter((transfer) => transfer.outcome !== "pending")) {
          expect(transfer.outcome).toBe("aborted");
          expect(transfer.signal.aborted).toBe(true);
        }
      });
      const startupRequests = transfers.length;
      expect(fileRequest).toHaveBeenCalledTimes(startupRequests);
      const anchor = document.querySelector<HTMLElement>(
        '[data-pool-timeline] [data-visualization-inline-surface="inline"]',
      )!;
      const scroller = visualizationClippingAncestors(anchor)!.find(
        (element) =>
          /auto|scroll/.test(getComputedStyle(element).overflowY) &&
          element.scrollHeight > element.clientHeight,
      )!;
      const hosts = images.map((image) =>
        document.querySelector<HTMLElement>(
          `[data-chat-copy-message-id="${image.id}"] span[style]`,
        )!,
      );
      // Observe the held loading state itself; its CSS height/border are not a feature contract.
      await owner.waitFor("held-loading", () => {
        for (const host of hosts) {
          expect(host).toHaveTextContent(uiText("Loading image…"));
          expect(host.style.aspectRatio).toBe("");
          expect(host.getBoundingClientRect().height).toBeGreaterThan(0);
        }
      });
      // The list may legitimately retire a fully offscreen bootstrap
      // document while the held loading rows finish their layout. Inspect
      // the current complete frame only after that public list boundary;
      // no-refetch/no-replacement proof starts at the visible review owner.
      await owner.own("initial-frame", () => loadedFrame(owner.assertActive));
      const initialImageHeights = hosts.map((host) => host.getBoundingClientRect().height);
      const expectSharedWidth = () => {
        const style = getComputedStyle(scroller);
        const available =
          scroller.clientWidth -
          Number.parseFloat(style.paddingLeft) -
          Number.parseFloat(style.paddingRight);
        expect(Math.abs(anchor.getBoundingClientRect().width - available)).toBeLessThanOrEqual(1);
        expect(anchor.getBoundingClientRect().width).toBeGreaterThan(768);
        expect(scroller.scrollWidth).toBe(scroller.clientWidth);
        expect(anchor.scrollWidth).toBe(anchor.clientWidth);
        for (const host of hosts) {
          const proseWidth = host
            .closest<HTMLElement>('[data-timeline-row-kind="message"]')!
            .getBoundingClientRect().width;
          expect(proseWidth).toBeLessThanOrEqual(768);
          expect(host.getBoundingClientRect().width).toBeLessThanOrEqual(proseWidth);
          // Unknown metadata cannot establish a 640px natural-width cap.
          // Once the real manifest supplies aspect ratio, retain that exact
          // image cap in addition to the unchanged prose/overflow bounds.
          if (host.style.aspectRatio)
            expect(host.getBoundingClientRect().width).toBeLessThanOrEqual(640);
          expect(host.scrollWidth).toBe(host.clientWidth);
        }
      };
      expectSharedWidth();
      peers[0]!.releaseManifest();

      await owner.waitFor("tail-growth", () => {
        expect(hosts[0]!.getBoundingClientRect().height).toBeGreaterThan(initialImageHeights[0]!);
        expect(hosts[0]!.style.aspectRatio).toBe("640 / 128");
        expect(anchor.getBoundingClientRect().height).toBe(180);
        expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThan(1);
        expect(fileRequest).toHaveBeenCalledTimes(startupRequests + 1);
      });
      expect(document.querySelector('[data-pool-timeline][data-following="true"]')).not.toBeNull();
      peers[0]!.releaseBytes();
      const firstImage = page.getByRole("img", { name: "Tail image", exact: true });
      await owner.waitFor("tail-image", () =>
        expect((firstImage.element() as HTMLImageElement).naturalWidth).toBe(640),
      );
      const imageNode = firstImage.element();
      const imageSource = imageNode.getAttribute("src");
      expect(imageSource).toMatch(/^blob:/);
      // Establish review ownership only after the image is decoded and the real list is at tail.
      // Bootstrap and metadata can legitimately take a unit fully offscreen before this point.
      await owner.waitFor("tail-ready", () => {
        expect((imageNode as HTMLImageElement).complete).toBe(true);
        expect(actions.readState?.()?.isAtEnd).toBe(true);
        expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThan(1);
      });
      const frame = await owner.own("review-frame", () => loadedFrame(owner.assertActive));
      const frameDocument = frame.contentDocument;
      const inlineReadsAtReview = api.inline.mock.calls.length;
      const retireCallsAtReview = api.retireInlineFrame.mock.calls.length;
      // Await native pointer preparation before sampling the physical
      // baseline, then dispatch the unchanged wheel without another wait.
      // Passive capture can observe an already-applied compositor scroll,
      // so its event proves trusted delta/owner admission, not pre-default
      // position. Child events do not bubble across the iframe boundary;
      // observe both legitimate surfaces without altering input handlers.
      expect(frameDocument).not.toBeNull();
      const timeline = scroller.closest<HTMLElement>("[data-pool-timeline]")!;
      const expectOriginalOwner = (phase: string) => {
        const geometry = visualizationGeometry(anchor, true);
        // Do not adopt a replacement after metadata/measurement or native
        // pointer preparation. These content-free witnesses localize an
        // ownership transition while preserving the original document proof.
        const witness = {
          phase,
          scrollerConnected: scroller.isConnected,
          currentFrame: frameElement() === frame,
          currentDocument: frame.contentDocument === frameDocument,
          clipWidth: geometry?.clipBounds.width ?? null,
          clipHeight: geometry?.clipBounds.height ?? null,
          inlineReads: api.inline.mock.calls.length,
          retireCalls: api.retireInlineFrame.mock.calls.length,
        };
        const diagnostic = JSON.stringify(witness);
        expect(witness.scrollerConnected, diagnostic).toBe(true);
        expect(witness.currentFrame, diagnostic).toBe(true);
        expect(witness.currentDocument, diagnostic).toBe(true);
        expect(geometry, diagnostic).not.toBeNull();
        expect(geometry!.clipBounds.width, diagnostic).toBeGreaterThan(0);
        expect(geometry!.clipBounds.height, diagnostic).toBeGreaterThan(0);
        expect(api.inline.mock.calls.length, diagnostic).toBe(inlineReadsAtReview);
        expect(api.retireInlineFrame.mock.calls.length, diagnostic).toBe(retireCallsAtReview);
      };
      let wheelCount = 0;
      let admission:
        | {
            trusted: boolean;
            deltaY: number;
            deltaMode: number;
            following: boolean;
            exactOwner: boolean;
            scrollerConnected: boolean;
            currentFrame: boolean;
            currentDocument: boolean;
            currentEventTarget: boolean;
          }
        | undefined;
      const observeWheel = (event: WheelEvent) => {
        if (!owner.isActive()) return;
        wheelCount += 1;
        if (admission) return;
        const nativeOwner = {
          scrollerConnected: scroller.isConnected,
          currentFrame: frameElement() === frame,
          currentDocument: frame.contentDocument === frameDocument,
          currentEventTarget:
            event.currentTarget === scroller || event.currentTarget === frameDocument,
        };
        admission = {
          trusted: event.isTrusted,
          deltaY: event.deltaY,
          deltaMode: event.deltaMode,
          following: timeline.dataset.following === "true",
          ...nativeOwner,
          exactOwner: Object.values(nativeOwner).every((value) => value),
        };
      };
      owner.setReviewCleanup(() => {
        scroller.removeEventListener("wheel", observeWheel, true);
        frameDocument!.removeEventListener("wheel", observeWheel, true);
      });
      scroller.addEventListener("wheel", observeWheel, { capture: true, passive: true });
      frameDocument!.addEventListener("wheel", observeWheel, { capture: true, passive: true });
      try {
        expectOriginalOwner("before native pointer preparation");
        const wheelPosition = await owner.own("pointer", () =>
          prepareVisualizationScrollerWheel(scroller),
        );
        expectOriginalOwner("after native pointer preparation");
        const beforeWheel = scroller.scrollTop;
        expect(Number.isFinite(beforeWheel)).toBe(true);
        expect(timeline.dataset.following).toBe("true");
        await owner.own("wheel", () => wheelVisualizationScroller(wheelPosition, -64));
        await owner.waitFor("wheel", () => {
          expect(wheelCount).toBe(1);
          expect(admission).toBeDefined();
          expect(admission!.trusted).toBe(true);
          expect(admission!.deltaY).toBe(-64);
          expect(admission!.deltaMode).toBe(0);
          expect(admission!.following).toBe(true);
          const diagnostic = JSON.stringify(admission);
          expect(admission!.scrollerConnected, diagnostic).toBe(true);
          expect(admission!.currentFrame, diagnostic).toBe(true);
          expect(admission!.currentDocument, diagnostic).toBe(true);
          expect(admission!.currentEventTarget, diagnostic).toBe(true);
          expect(admission!.exactOwner, diagnostic).toBe(true);
          expect(
            document.querySelector('[data-pool-timeline][data-following="false"]'),
          ).not.toBeNull();
          expect(scroller.scrollTop).toBeCloseTo(beforeWheel - 64, 0);
        });
      } finally {
        scroller.removeEventListener("wheel", observeWheel, true);
        frameDocument!.removeEventListener("wheel", observeWheel, true);
      }
      const reviewTop = scroller.scrollTop;
      const anchorTop = anchor.getBoundingClientRect().top;
      // New image metadata and an actual child natural-height change arrive after
      // real review intent. Neither may take over the user's scroll owner,
      // rebuild the already decoded first image, or replace the chart document.
      peers[1]!.releaseManifest();
      frame.contentDocument!.querySelector<HTMLElement>("main")!.style.height = "240px";
      actions.grow?.();
      await owner.waitFor("review-growth", () => {
        expect(hosts[1]!.getBoundingClientRect().height).toBeGreaterThan(initialImageHeights[1]!);
        expect(hosts[1]!.style.aspectRatio).toBe("640 / 96");
        expect(anchor.getBoundingClientRect().height).toBe(240);
        expect(fileRequest).toHaveBeenCalledTimes(startupRequests + 2);
      });
      peers[1]!.releaseBytes();
      await owner.waitFor("review-image", () =>
        expect(
          (
            page
              .getByRole("img", { name: "Review image", exact: true })
              .element() as HTMLImageElement
          ).naturalWidth,
        ).toBe(640),
      );
      // The resized box is visible before the timeline's ResizeObserver and
      // animation-frame correction have restored the retained review anchor.
      // Observe that actual restoration within the existing wait; keep the
      // same exact position/offset assertions after the readiness boundary.
      await owner.waitFor("review-anchor", () => {
        expect(anchor.getBoundingClientRect().height).toBe(240);
        expect(scroller.scrollTop).toBeCloseTo(reviewTop, 0);
        expect(anchor.getBoundingClientRect().top).toBeCloseTo(anchorTop, 0);
      });
      expect(scroller.scrollTop).toBeCloseTo(reviewTop, 0);
      expect(anchor.getBoundingClientRect().top).toBeCloseTo(anchorTop, 0);
      expect(firstImage.element()).toBe(imageNode);
      expect(firstImage.element().getAttribute("src")).toBe(imageSource);
      expectSharedWidth();
      expect(fileRequest).toHaveBeenCalledTimes(startupRequests + 2);
      expect(api.inline.mock.calls.length).toBe(inlineReadsAtReview);
      expect(api.retireInlineFrame.mock.calls.length).toBe(retireCallsAtReview);
      expect(frameElement()).toBe(frame);
      expect(frame.contentDocument).toBe(frameDocument);
      expect(api.details).not.toHaveBeenCalled();
    } finally {
      await owner.cleanup();
    }
  });
  it("preserves the exact codex ordinary frame through its real Markdown image dialog without reloading or refetching", async () => {
    setUiLocale("en");
    const images: readonly PoolInlineImage[] = [
      {
        id: "pool-image-dialog",
        source: "/repo/pool-dialog.png",
        name: "Dialog image",
        width: 640,
        height: 128,
      },
    ];
    const {
      peers: [peer],
      transfers,
    } = await installPoolInlineImagePeer(images);
    peer!.releaseManifest();
    peer!.releaseBytes();
    const api = installApi(),
      actions: { grow?: () => void } = {};
    const read = api.inline.getMockImplementation()!;
    api.inline.mockImplementation(async (input) => ({
      ...(await read(input)),
      html: '<main style="height:180px;padding:8px"><button id="counter">Change range</button><output id="count">0</output><svg viewBox="0 0 640 100" width="100%" height="100"><rect width="640" height="100" fill="var(--chart-1)"/><text x="10" y="25" fill="var(--foreground)">Current chart data</text></svg></main>',
    }));
    const view = await render(
      <VisualizationViewerProvider>
        <MixedTimelineFixture actions={actions} provider="codex" inlineImages={images} />
      </VisualizationViewerProvider>,
    );
    try {
      const frame = await loadedFrame();
      const frameDocument = frame.contentDocument;
      expect(api.inline).toHaveBeenCalledOnce();
      const image = page.getByRole("img", { name: "Dialog image", exact: true });
      await vi.waitFor(() => expect((image.element() as HTMLImageElement).naturalWidth).toBe(640));
      const imageNode = image.element();
      const source = imageNode.getAttribute("src");
      expect(source).toMatch(/^blob:/);
      const currentBytes = transfers.filter(
        (transfer) => transfer.kind === "bytes" && !transfer.signal.aborted,
      );
      expect(currentBytes).toHaveLength(1);
      expect(currentBytes[0]!.messageId).toBe(images[0]!.id);
      expect(currentBytes[0]!.outcome).toBe("response");
      expect(transfers.filter((transfer) => transfer.outcome === "pending")).toHaveLength(0);
      for (const transfer of transfers.filter((transfer) => transfer.outcome === "aborted"))
        expect(transfer.signal.aborted).toBe(true);
      const decodedRequests = transfers.length;
      expect(fileRequest).toHaveBeenCalledTimes(decodedRequests);
      await userEvent.click(
        page.getByRole("button", { name: "Enlarge Dialog image", exact: true }),
      );
      const dialog = page.getByRole("dialog", { name: "Expanded image preview", exact: true });
      await expect.element(dialog).toBeVisible();
      expect(dialog.element().parentElement).toBe(document.body);
      expect(dialog.element().querySelector("img")!.getAttribute("src")).toBe(source);
      expect(frameElement()).toBe(frame);
      expect(frame.contentDocument).toBe(frameDocument);
      expect(api.retireInlineFrame).not.toHaveBeenCalled();
      // Ordinary same-origin DOM stays under the image modal naturally.
      // Closing the modal preserves the same actual chart document, not a
      // destroyed native lease or a saved preview replacement.
      await userEvent.click(
        page.getByRole("button", { name: "Close image preview", exact: true }).last(),
      );
      await expect.element(dialog).not.toBeInTheDocument();
      frame.contentDocument!.querySelector<HTMLElement>("main")!.style.height = "300px";
      actions.grow?.();
      for (let frame = 0; frame < 6; frame += 1)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(api.inline).toHaveBeenCalledOnce();
      expect(api.retireInlineFrame).not.toHaveBeenCalled();
      expect(frameElement()).toBe(frame);
      expect(frame.contentDocument).toBe(frameDocument);
      expect(fileRequest).toHaveBeenCalledTimes(decodedRequests);
      expect(image.element()).toBe(imageNode);
      expect(image.element().getAttribute("src")).toBe(source);
      expect(api.details).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it.each([null, "approval-required" as const])(
    "refuses missing/non-Full-access policy %s before any source read",
    async (permission) => {
      const api = installApi();
      await render(<Fixture permission={permission} />);
      await expect
        .element(page.getByText("Visualizations require Full access.", { exact: true }))
        .toBeVisible();
      expect(api.inline).not.toHaveBeenCalled();
      expect(frameElement()).toBeNull();
      expect(fileRequest).not.toHaveBeenCalled();
      expect(document.querySelector("[data-visualization-loading]")).toBeNull();
    },
  );
  it("runs automatically in an ordinary browser, has no saved poster, and accepts real chart input", async () => {
    const api = installApi();
    delete window.desktopBridge;
    await render(<Fixture />);
    const frame = await loadedFrame();
    expect(frame.hasAttribute("sandbox")).toBe(false);
    expect(api.inline).toHaveBeenCalledOnce();
    expect(api.viewerTicket).not.toHaveBeenCalled();
    expect(fileRequest).not.toHaveBeenCalled();
    expect(readVisualizationPosterAccounting().retainedBytes).toBe(0);
    expect(document.querySelector("[data-visualization-card] img")).toBeNull();
    expect(frame.contentDocument?.defaultView?.parent).toBe(window);
    await userEvent.click(
      page
        .frameLocator(page.elementLocator(frame))
        .getByRole("button", { name: "Change range", exact: true }),
    );
    expect(frame.contentDocument?.getElementById("count")?.textContent).toBe("1");
    expect(document.body.textContent).not.toContain("private-json-marker");
  });
  it("does not read source or a preview while exact initial layout admission is pending", async () => {
    const api = installApi(),
      actions: Parameters<typeof Fixture>[0]["actions"] = {};
    await render(<Fixture ready={false} actions={actions} />);
    expect(api.inline).not.toHaveBeenCalled();
    expect(frameElement()).toBeNull();
    expect(fileRequest).not.toHaveBeenCalled();
    expect(document.querySelector("[data-visualization-loading]")).toBeNull();
    actions.complete?.();
    await loadedFrame();
    expect(api.inline).toHaveBeenCalledOnce();
  });
  it.each(["scroll", "resize"] as const)(
    "admits a genuine fractional edge crop after owning %s without an IO threshold transition",
    async (wake) => {
      const api = installApi();
      const view = await render(<FractionalEdgeFixture />);
      const scroller = document.querySelector<HTMLElement>("[data-fractional-edge]")!,
        anchor = scroller.querySelector<HTMLElement>("[data-visualization-inline-surface]")!;
      const samples: IntersectionObserverEntry[] = [];
      let resizeStyle: HTMLStyleElement | null = null;
      const observer = new IntersectionObserver((entries) => samples.push(...entries), {
        threshold: 0,
      });
      observer.observe(anchor);
      try {
        await vi.waitFor(() => expect(samples).toHaveLength(1));
        expect(samples[0]!.isIntersecting).toBe(true);
        expect(samples[0]!.intersectionRect.height).toBeCloseTo(0.25, 2);
        expect(visualizationGeometry(anchor, true)).toBeNull();
        expect(api.inline).not.toHaveBeenCalled();
        expect(frameElement()).toBeNull();
        expect(document.querySelector("[data-visualization-loading]")).toBeNull();
        if (wake === "scroll") {
          const point = await prepareVisualizationScrollerWheel(scroller);
          await wheelVisualizationScroller(point, 2);
          await vi.waitFor(() => expect(scroller.scrollTop).toBe(2));
        } else {
          // A real stylesheet layout change has no owner-chain attribute
          // mutation. Only actual resize/geometry delivery can wake this crop.
          resizeStyle = document.createElement("style");
          resizeStyle.textContent = "[data-fractional-edge]{height:202px!important}";
          document.head.append(resizeStyle);
        }
        const frame = await loadedFrame(),
          documentAtEntry = frame.contentDocument;
        expect(visualizationGeometry(anchor, true)!.clipBounds.height).toBeGreaterThanOrEqual(1);
        // Independent native IO evidence: positive finite geometry was admitted
        // without another threshold-zero notification, not via widened margins.
        expect(samples).toHaveLength(1);
        expect(api.inline).toHaveBeenCalledOnce();
        const point = await prepareVisualizationScrollerWheel(scroller);
        await wheelVisualizationScroller(point, 100);
        await vi.waitFor(() => expect(scroller.scrollTop).toBe(wake === "scroll" ? 102 : 100));
        expect(frameElement()).toBe(frame);
        expect(frame.contentDocument).toBe(documentAtEntry);
        await userEvent.click(
          page
            .frameLocator(page.elementLocator(frame))
            .getByRole("button", { name: "Change range", exact: true }),
        );
        expect(frame.contentDocument!.getElementById("count")!.textContent).toBe("1");
        expect(api.inline).toHaveBeenCalledOnce();
        expect(api.retireInlineFrame).not.toHaveBeenCalled();
        expect(document.querySelector("[data-visualization-loading]")).toBeNull();
        await wheelVisualizationScroller(await prepareVisualizationScrollerWheel(scroller), 600);
        await vi.waitFor(() => expect(frameElement()).toBeNull());
        expect(document.querySelector("[data-visualization-loading]")).toBeNull();
        expect(api.retireInlineFrame).toHaveBeenCalledOnce();
        await wheelVisualizationScroller(await prepareVisualizationScrollerWheel(scroller), -600);
        const replacement = await loadedFrame();
        expect(replacement).not.toBe(frame);
        expect(replacement.contentDocument).not.toBe(documentAtEntry);
        expect(replacement.contentDocument!.getElementById("count")!.textContent).toBe("0");
        expect(api.inline).toHaveBeenCalledTimes(2);
        expect(fileRequest).not.toHaveBeenCalled();
      } finally {
        observer.disconnect();
        resizeStyle?.remove();
        await view.unmount();
      }
    },
  );
  it("does not treat unsupported visible geometry as a scroll-out that clears Stop intent", async () => {
    const api = installApi();
    await render(<Fixture />);
    await loadedFrame();
    await openMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Stop", exact: true }));
    await vi.waitFor(() => expect(frameElement()).toBeNull());
    const anchor = document.querySelector<HTMLElement>("[data-visualization-inline-surface]")!;
    const observations: IntersectionObserverEntry[] = [];
    const observer = new IntersectionObserver((entries) => observations.push(...entries), {
      threshold: 0,
    });
    observer.observe(anchor);
    try {
      await vi.waitFor(() => expect(observations).toHaveLength(1));
      expect(observations[0]!.isIntersecting).toBe(true);
      anchor.style.width = "32769px";
      expect(anchor.getBoundingClientRect().width).toBe(32769);
      expect(visualizationGeometry(anchor, true)).toBeNull();
      // Native owner-page frames deliver actual resize/IO observation without
      // inventing callbacks, retrying work or changing geometry limits.
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      expect(observations).toHaveLength(1);
      anchor.style.width = "100%";
      await vi.waitFor(() => expect(visualizationGeometry(anchor, true)).not.toBeNull());
      await expect
        .element(
          page.getByText("Viewer stopped. Run again to start a new document.", { exact: true }),
        )
        .toBeVisible();
      expect(frameElement()).toBeNull();
      expect(document.querySelector("[data-visualization-loading]")).toBeNull();
      expect(api.inline).toHaveBeenCalledOnce();
      expect(api.retireInlineFrame).toHaveBeenCalledOnce();
    } finally {
      observer.disconnect();
    }
  });
  it.each(["failure", "permission", "offscreen"] as const)(
    "removes pending presentation immediately on %s and never installs a stale source reply",
    async (outcome) => {
      const api = installApi(),
        read = api.inline.getMockImplementation()!,
        request = deferred<VisualizationInlineResult>(),
        actions: Parameters<typeof Fixture>[0]["actions"] = {};
      api.inline.mockImplementationOnce(() => request.promise);
      await render(<Fixture scroll actions={actions} />);
      await expect.element(page.getByText("Loading visualization…", { exact: true })).toBeVisible();
      expect(api.inline).toHaveBeenCalledOnce();
      if (outcome === "failure")
        request.reject(new Error("private-source-error-must-not-be-presented"));
      else if (outcome === "permission") actions.changePermission?.("approval-required");
      else {
        const scroller = document.querySelector<HTMLElement>("[data-inline-fixture]")!;
        const expectedScroll = Math.min(700, scroller.scrollHeight - scroller.clientHeight);
        await wheelVisualizationScroller(await prepareVisualizationScrollerWheel(scroller), 700);
        await vi.waitFor(() => expect(scroller.scrollTop).toBe(expectedScroll));
      }
      await vi.waitFor(() =>
        expect(document.querySelector("[data-visualization-loading]")).toBeNull(),
      );
      expect(frameElement()).toBeNull();
      expect(document.body.textContent).not.toContain("private-source-error-must-not-be-presented");
      if (outcome === "failure") {
        await expect
          .element(page.getByText("Visualization unavailable.", { exact: true }))
          .toBeVisible();
        expect(api.retireInlineFrame).not.toHaveBeenCalled();
      } else {
        const late = await read({ threadId, artifactId, revisionId });
        request.resolve(late);
        await vi.waitFor(() =>
          expect(api.retireInlineFrame).toHaveBeenCalledExactlyOnceWith({
            threadId,
            artifactId,
            revisionId,
            frameId: late.frameId,
            ticket: late.ticket,
          }),
        );
        expect(frameElement()).toBeNull();
        expect(api.inline).toHaveBeenCalledOnce();
      }
      expect(fileRequest).not.toHaveBeenCalled();
    },
  );
  it("bounds actual concurrent source reads to two and live frames to four, then admits the oldest waiting unit", async () => {
    const api = installApi(),
      read = api.inline.getMockImplementation()!;
    const pending: {
      request: ReturnType<typeof deferred<VisualizationInlineResult>>;
      value: Promise<VisualizationInlineResult>;
    }[] = [];
    let active = 0,
      maximum = 0;
    api.inline.mockImplementation((input) => {
      active++;
      maximum = Math.max(maximum, active);
      const request = deferred<VisualizationInlineResult>();
      const value = read(input).then((result) => ({
        ...result,
        html: '<main style="height:80px"><button id="counter">Change range</button><output id="count">0</output></main>',
      }));
      pending.push({ request, value });
      return request.promise.finally(() => {
        active--;
      });
    });
    const original = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1000, 900);
    const view = await render(<Fixture count={5} />);
    try {
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      expect(document.querySelectorAll("[data-visualization-card] iframe")).toHaveLength(0);
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-visualization-loading]")).toHaveLength(5),
      );
      for (let index = 0; index < 4; index++) {
        await vi.waitFor(() => expect(pending.length).toBeGreaterThan(index));
        pending[index]!.request.resolve(await pending[index]!.value);
      }
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-visualization-card] iframe")).toHaveLength(4),
      );
      expect(api.inline).toHaveBeenCalledTimes(4);
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-visualization-loading]")).toHaveLength(1),
      );
      const waitingCard = document.querySelectorAll<HTMLElement>("[data-visualization-card]")[4]!;
      expect(waitingCard.querySelector("[data-visualization-loading]")).not.toBeNull();
      expect(waitingCard.querySelector("iframe")).toBeNull();
      expect(maximum).toBe(2);
      expect(readInlineVisualizationPoolDiagnostics()).toMatchObject({
        mode: "inline-browser",
        fullAccessRequired: true,
        runningFrames: 4,
        grantedFrames: 4,
        anchors: 5,
        activeReads: 0,
        waitingReads: 0,
      });
      await openMenu();
      await userEvent.click(page.getByRole("menuitem", { name: "Stop", exact: true }));
      await vi.waitFor(() => expect(pending).toHaveLength(5));
      pending[4]!.request.resolve(await pending[4]!.value);
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-visualization-card] iframe")).toHaveLength(4),
      );
      expect(api.inline).toHaveBeenCalledTimes(5);
      expect(api.retireInlineFrame).toHaveBeenCalledOnce();
      expect(fileRequest).not.toHaveBeenCalled();
    } finally {
      for (const value of pending) value.request.resolve(await value.value);
      await view.unmount();
      await page.viewport(original.width, original.height);
    }
  });
  it("waits for the actual virtualized list public completion in StrictMode", async () => {
    const api = installApi();
    let complete = false;
    const observations: boolean[] = [];
    const sourceRead = api.inline.getMockImplementation()!;
    api.inline.mockImplementation(async (input) => {
      observations.push(complete);
      return sourceRead(input);
    });
    const fixture = (
      <RealTimeline
        completed={() => {
          expect(api.inline).not.toHaveBeenCalled();
          complete = true;
        }}
      />
    );
    await render(<StrictMode>{fixture}</StrictMode>);
    await loadedFrame();
    expect(observations).toEqual([true]);
    expect(api.inline).toHaveBeenCalledOnce();
  });
  it("retains the same interactive document through partial scrolling and unloads after whole offscreen", async () => {
    const api = installApi();
    await render(<Fixture scroll />);
    const frame = await loadedFrame(),
      original = frame.contentDocument;
    await userEvent.click(
      page
        .frameLocator(page.elementLocator(frame))
        .getByRole("button", { name: "Change range", exact: true }),
    );
    const scroller = document.querySelector<HTMLElement>("[data-inline-fixture]")!;
    scroller.scrollTop = 100;
    await vi.waitFor(() => expect(frameElement()).toBe(frame));
    expect(frame.contentDocument).toBe(original);
    expect(frame.contentDocument?.getElementById("count")?.textContent).toBe("1");
    expect(api.inline).toHaveBeenCalledOnce();
    scroller.scrollTop = 700;
    await vi.waitFor(() => expect(frameElement()).toBeNull());
    await vi.waitFor(() => expect(api.retireInlineFrame).toHaveBeenCalledOnce());
    expect(frame.isConnected).toBe(false);
    scroller.scrollTop = 0;
    const replacement = await loadedFrame();
    expect(replacement).not.toBe(frame);
    expect(api.inline).toHaveBeenCalledTimes(2);
  });
  it("preserves standards mode and authored document attributes when the exact fixed font appendix precedes source", async () => {
    const api = installApi(),
      read = api.inline.getMockImplementation()!;
    const authored = `<!doctype html><html class="fixed-font-root" data-authored-root="kept" style="--owned-font-color:teal"><head data-authored-head="kept"><script>document.documentElement.dataset.authoredCompatMode=document.compatMode;document.documentElement.dataset.authoredFontFaces=String(Array.from(document.fonts).filter(face=>face.family.includes("DM Sans Variable")).length);</script><style>.fixed-font-root main{height:320px}</style></head><body class="fixed-font-body" data-authored-body="kept"><main><button id="counter">Change range</button><output id="count">0</output></main></body></html>`;
    api.inline.mockImplementationOnce(async (input) => ({
      ...(await read(input)),
      // This is the exact server-minted derivative order, not a reconstructed
      // lookalike style. The frame composer must relocate only this fixed font
      // prefix into the real head without changing immutable authored source.
      html: GENERATED_VISUALIZATION_FONT_APPENDIX + authored,
    }));
    await render(<Fixture />);
    const frame = await loadedFrame(),
      frameDocument = frame.contentDocument!;
    expect(frameDocument.compatMode).toBe("CSS1Compat");
    expect(frameDocument.documentElement.dataset.authoredCompatMode).toBe("CSS1Compat");
    expect(frameDocument.documentElement.dataset.authoredFontFaces).toBe("4");
    expect(frameDocument.documentElement.classList.contains("fixed-font-root")).toBe(true);
    expect(frameDocument.documentElement.dataset.authoredRoot).toBe("kept");
    expect(frameDocument.documentElement.style.getPropertyValue("--owned-font-color")).toBe("teal");
    expect(frameDocument.head.dataset.authoredHead).toBe("kept");
    expect(frameDocument.body.className).toBe("fixed-font-body");
    expect(frameDocument.body.dataset.authoredBody).toBe("kept");
    expect(frameDocument.head.querySelectorAll("[data-cafe-chat-typography]")).toHaveLength(1);
    expect(
      frameDocument.documentElement.querySelectorAll("[data-cafe-chat-typography]"),
    ).toHaveLength(1);
    await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBe(320));
    expect(api.inline).toHaveBeenCalledOnce();
    expect(api.retireInlineFrame).not.toHaveBeenCalled();
  });
  it("measures normal-flow descendant overflow beyond a fixed root wrapper without counting absolute decoration", async () => {
    const api = installApi(),
      read = api.inline.getMockImplementation()!;
    api.inline.mockImplementationOnce(async (input) => ({
      ...(await read(input)),
      html: '<main style="height:160px"><section style="height:700px"><button id="counter">Change range</button><output id="count">0</output></section><div style="position:absolute;top:0;height:9000px;pointer-events:none">Decoration</div></main>',
    }));
    await render(<Fixture scroll />);
    const frame = await loadedFrame();
    await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBe(700));
    expect(frame.contentDocument!.documentElement.scrollHeight).toBe(9000);
    // The absolute background is deliberately excluded from flow. It cannot
    // inflate the conversation to9000px; the complete actual flow fits700px.
    expect(frame.contentDocument!.querySelector("section")!.getBoundingClientRect().height).toBe(
      700,
    );
  });
  it("changes theme, locale and interface size without replacing or replaying the document", async () => {
    const api = installApi();
    await render(<Fixture />);
    const frame = await loadedFrame(),
      original = frame.contentDocument;
    await userEvent.click(
      page
        .frameLocator(page.elementLocator(frame))
        .getByRole("button", { name: "Change range", exact: true }),
    );
    document.documentElement.classList.add("dark");
    document.documentElement.style.fontSize = "130%";
    setUiLocale("ja");
    await vi.waitFor(() => expect(frame.contentDocument?.documentElement.lang).toBe("ja"));
    expect(frame.contentDocument?.documentElement.classList.contains("dark")).toBe(true);
    expect(frame.contentDocument).toBe(original);
    expect(frame.contentDocument?.getElementById("count")?.textContent).toBe("1");
    expect(api.inline).toHaveBeenCalledOnce();
  });
  it("destroys a running document on a received Full-access downgrade and retires its exact action grant", async () => {
    const api = installApi(),
      actions: Parameters<typeof Fixture>[0]["actions"] = {};
    await render(<Fixture actions={actions} />);
    const frame = await loadedFrame();
    const result = await api.inline.mock.results[0]!.value;
    actions.changePermission?.("approval-required");
    await vi.waitFor(() => expect(frameElement()).toBeNull());
    await vi.waitFor(() =>
      expect(api.retireInlineFrame).toHaveBeenCalledWith({
        threadId,
        artifactId,
        revisionId,
        frameId: result.frameId,
        ticket: result.ticket,
      }),
    );
    expect(frame.isConnected).toBe(false);
  });
  it.each(["thread", "revision", "purpose", "permission"] as const)(
    "rejects a mismatched backend %s source before executing it",
    async (mismatch) => {
      const api = installApi(),
        read = api.inline.getMockImplementation()!;
      api.inline.mockImplementationOnce(
        async (input) =>
          ({
            ...(await read(input)),
            ...(mismatch === "thread"
              ? { threadId: ThreadId.make("other-chat") }
              : mismatch === "revision"
                ? {
                    revisionId: VisualizationRevisionId.make(
                      "1c1dc11a-d3a8-429f-85e1-530ff85a44c1",
                    ),
                  }
                : mismatch === "purpose"
                  ? { purpose: "mcp-app" as const }
                  : { fullAccess: false }),
          }) as VisualizationInlineResult,
      );
      await render(<Fixture />);
      await expect
        .element(page.getByText("Visualization unavailable.", { exact: true }))
        .toBeVisible();
      expect(frameElement()).toBeNull();
      expect(document.querySelector("[data-visualization-card] img")).toBeNull();
    },
  );
  it("revokes a pending source on exact environment API replacement without admitting its late bytes", async () => {
    const api = installApi(),
      pending = deferred<VisualizationInlineResult>();
    api.inline.mockImplementationOnce(() => pending.promise);
    await render(<Fixture />);
    await vi.waitFor(() => expect(api.inline).toHaveBeenCalledOnce());
    installApi();
    pending.resolve({
      threadId,
      artifactId,
      revisionId,
      purpose: "generated-visualization",
      fullAccess: true,
      html: source,
      frameId: crypto.randomUUID(),
      ticket: "a".repeat(64),
      expiresAtMs: Date.now() + 30_000,
    });
    await vi.waitFor(() => expect(api.retireInlineFrame).toHaveBeenCalledOnce());
    expect(frameElement()).toBeNull();
  });
  it("keeps source and raw JSON private until explicit inspection, escapes them, and erases them on close", async () => {
    const api = installApi();
    await render(<Fixture />);
    const frame = await loadedFrame();
    expect(api.details).not.toHaveBeenCalled();
    await inspect();
    await expect.element(page.getByText("private-json-marker", { exact: false })).toBeVisible();
    expect(api.details).toHaveBeenCalledOnce();
    expect(
      (window as unknown as { __privateExecuted?: boolean }).__privateExecuted,
    ).toBeUndefined();
    await userEvent.click(page.getByRole("button", { name: "Copy JSON", exact: true }));
    expect(copy).toHaveBeenLastCalledWith(privateDetails.rawJson);
    await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("private-json-marker"));
    expect(frameElement()).toBe(frame);
    expect(api.inline).toHaveBeenCalledOnce();
  });
  it("rejects wrong private revisions and never displays received exception bodies", async () => {
    const api = installApi();
    api.details.mockResolvedValueOnce({
      ...privateDetails,
      revisionId: VisualizationRevisionId.make("1c1dc11a-d3a8-429f-85e1-530ff85a44c1"),
    });
    await render(<Fixture />);
    await loadedFrame();
    await inspect();
    await expect
      .element(page.getByText("Private details unavailable.", { exact: true }))
      .toBeVisible();
    expect(document.body.textContent).not.toContain("private-source-marker");
    api.details.mockRejectedValueOnce(new Error("private-received-error-marker"));
    await userEvent.click(page.getByRole("button", { name: "Retry", exact: true }));
    await vi.waitFor(() => expect(api.details).toHaveBeenCalledTimes(2));
    expect(document.body.textContent).not.toContain("private-received-error-marker");
  });
  it("does not publish a late private detail response after closing its inspector", async () => {
    const api = installApi(),
      pending = deferred<VisualizationDetailsResult>();
    api.details.mockImplementationOnce(() => pending.promise);
    await render(<Fixture />);
    await loadedFrame();
    await inspect();
    await vi.waitFor(() => expect(api.details).toHaveBeenCalledOnce());
    await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
    pending.resolve(privateDetails);
    await Promise.resolve();
    expect(document.body.textContent).not.toContain("private-json-marker");
  });
  it("preserves exact private JSON pages and full-copy content without overflowing the reader", async () => {
    const api = installApi(),
      rawJson = JSON.stringify({ text: `${"x".repeat(40_000)}private-final-page-marker` });
    api.details.mockResolvedValueOnce({ ...privateDetails, rawJson });
    await render(<Fixture />);
    await loadedFrame();
    await inspect();
    await expect.element(page.getByText("Page 1 of 2", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain("private-final-page-marker");
    await userEvent.click(page.getByRole("button", { name: "Next details page", exact: true }));
    await expect
      .element(page.getByText("private-final-page-marker", { exact: false }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Copy JSON", exact: true }));
    expect(copy).toHaveBeenLastCalledWith(rawJson);
  });
  it("requires explicit executable HTML consent and rejects a foreign export revision", async () => {
    const api = installApi();
    await render(<Fixture />);
    await loadedFrame();
    await openMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Export HTML…", exact: true }));
    await expect
      .element(
        page.getByRole("dialog", {
          name: "Export executable HTML? · Revenue explorer",
          exact: true,
        }),
      )
      .toBeVisible();
    expect(api.exportHtml).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Download HTML", exact: true }));
    await vi.waitFor(() => expect(download).toHaveBeenCalledWith("<p>portable-source-marker</p>"));
    api.exportHtml.mockResolvedValueOnce({
      threadId,
      artifactId,
      revisionId: VisualizationRevisionId.make("1c1dc11a-d3a8-429f-85e1-530ff85a44c1"),
      html: "foreign-export-marker",
    });
    await openMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "Export HTML…", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Download HTML", exact: true }));
    await vi.waitFor(() => expect(api.exportHtml).toHaveBeenCalledTimes(2));
    expect(download).toHaveBeenCalledOnce();
  });
});
