import type { EditorId } from "@cafecode/contracts";
import type { DefaultEditorSelection } from "@cafecode/contracts/settings";

// Tail following must stop as soon as the user moves far enough to review an
// earlier line. A viewport-sized tolerance makes ordinary review scrolling
// indistinguishable from being pinned to the tail.
const TIMELINE_AT_END_TOLERANCE_PX = 8;

/**
 * Fresh native geometry, not the virtualizer's optimistic follow/submit flag.
 * A hidden/empty/not-yet-measured list cannot consume a hide-until-bottom choice.
 * This read never scrolls or changes tail/review ownership.
 */
export function isTimelinePhysicallyAtEnd(metrics: {
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollTop: number;
}): boolean {
  const { scrollHeight, clientHeight, scrollTop } = metrics;
  if (
    !Number.isFinite(scrollHeight) ||
    !Number.isFinite(clientHeight) ||
    !Number.isFinite(scrollTop) ||
    scrollHeight <= 0 ||
    clientHeight <= 0 ||
    scrollTop < 0
  )
    return false;
  return (
    Math.abs(Math.max(0, scrollHeight - clientHeight) - scrollTop) <= TIMELINE_AT_END_TOLERANCE_PX
  );
}

export function shouldPreserveTimelineScrollReviewIntent(input: {
  readonly lastKnownAtEnd: boolean;
  readonly userScrollIntentSinceReset: boolean;
  readonly userScrollIntentSettleUntilMs: number;
  readonly nowMs: number;
}): boolean {
  return (
    input.lastKnownAtEnd &&
    input.userScrollIntentSinceReset &&
    input.nowMs <= input.userScrollIntentSettleUntilMs
  );
}

export function isTimelineScrolledToEnd(state: {
  readonly isAtEnd: boolean;
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
}): boolean {
  if (state.isAtEnd) {
    return true;
  }

  const { contentLength, scroll, scrollLength } = state;
  if (
    typeof contentLength !== "number" ||
    typeof scroll !== "number" ||
    typeof scrollLength !== "number" ||
    !Number.isFinite(contentLength) ||
    !Number.isFinite(scroll) ||
    !Number.isFinite(scrollLength)
  ) {
    return false;
  }

  const remainingScrollDistance = Math.max(0, contentLength - scroll - scrollLength);
  return remainingScrollDistance <= TIMELINE_AT_END_TOLERANCE_PX;
}

interface TimelineAnchorCandidate {
  readonly id?: unknown;
  readonly kind?: unknown;
  readonly turnId?: unknown;
  readonly message?: { readonly role?: unknown; readonly turnId?: unknown } | null | undefined;
  readonly proposedPlan?: { readonly turnId?: unknown } | null | undefined;
  readonly visualization?: { readonly turnId?: unknown } | null | undefined;
  readonly groupedEntries?:
    | ReadonlyArray<{ readonly turnId?: unknown } | null | undefined>
    | null
    | undefined;
}

function isUserTimelineRow(entry: TimelineAnchorCandidate | null | undefined): boolean {
  return entry?.kind === "message" && entry.message?.role === "user";
}

function isGeneratedTimelineRow(entry: TimelineAnchorCandidate | null | undefined): boolean {
  switch (entry?.kind) {
    case "message":
      return entry.message?.role !== "user";
    case "proposed-plan":
    case "provider-summary":
    case "visualization":
    case "work":
    case "historical-work":
      return true;
    default:
      return false;
  }
}

function isTurnMetadataNoticeRow(entry: TimelineAnchorCandidate | null | undefined): boolean {
  return entry?.kind === "question-resolution" || entry?.kind === "subagent-limit-warning";
}

function isTrailingChromeRow(entry: TimelineAnchorCandidate | null | undefined): boolean {
  return entry?.kind === "completion-divider" || entry?.kind === "working";
}

function readTimelineRowTurnIds(
  entry: TimelineAnchorCandidate | null | undefined,
): readonly string[] {
  if (!entry) return [];
  const turnIds: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.length > 0 && !turnIds.includes(value)) {
      turnIds.push(value);
    }
  };
  push(entry.message?.turnId);
  push(entry.proposedPlan?.turnId);
  push(entry.visualization?.turnId);
  push(entry.turnId);
  if (Array.isArray(entry.groupedEntries)) {
    for (const workEntry of entry.groupedEntries) {
      push(workEntry?.turnId);
    }
  }
  return turnIds;
}

function readPrimaryTurnId(entry: TimelineAnchorCandidate | null | undefined): string | null {
  return readTimelineRowTurnIds(entry).at(-1) ?? null;
}

function rowConflictsWithTurn(
  entry: TimelineAnchorCandidate | null | undefined,
  currentTurnId: string,
): boolean {
  const turnIds = readTimelineRowTurnIds(entry);
  return turnIds.length > 0 && !turnIds.includes(currentTurnId);
}

/**
 * Resolves the first timeline row belonging to the latest generated turn (or
 * the latest user message if no generated row has appeared after it yet), so a
 * multi-row assistant response never flips "Scroll to bottom" on while any part
 * of that response is still onscreen.
 */
export function findCurrentTimelineMessageIndex(data: readonly unknown[]): number {
  if (data.length === 0) {
    return -1;
  }

  let lastUserIndex = -1;
  for (let index = data.length - 1; index >= 0; index -= 1) {
    if (isUserTimelineRow(data[index] as TimelineAnchorCandidate | null | undefined)) {
      lastUserIndex = index;
      break;
    }
  }

  let latestGeneratedIndex = -1;
  for (let index = data.length - 1; index > lastUserIndex; index -= 1) {
    if (isGeneratedTimelineRow(data[index] as TimelineAnchorCandidate | null | undefined)) {
      latestGeneratedIndex = index;
      break;
    }
  }

  if (latestGeneratedIndex >= 0) {
    let currentTurnId = readPrimaryTurnId(
      data[latestGeneratedIndex] as TimelineAnchorCandidate | null | undefined,
    );
    if (currentTurnId === null && lastUserIndex >= 0) {
      for (let index = latestGeneratedIndex - 1; index > lastUserIndex; index -= 1) {
        const candidate = data[index] as TimelineAnchorCandidate | null | undefined;
        if (candidate?.kind === "completion-divider") break;
        currentTurnId = readPrimaryTurnId(candidate);
        if (currentTurnId !== null) break;
      }
    }

    let anchorIndex = latestGeneratedIndex;
    if (lastUserIndex >= 0 || currentTurnId !== null) {
      for (let index = latestGeneratedIndex - 1; index > lastUserIndex; index -= 1) {
        const candidate = data[index] as TimelineAnchorCandidate | null | undefined;
        if (candidate?.kind === "completion-divider") break;
        if (currentTurnId !== null && rowConflictsWithTurn(candidate, currentTurnId)) break;
        if (isGeneratedTimelineRow(candidate)) {
          anchorIndex = index;
          continue;
        }
        if (isTurnMetadataNoticeRow(candidate)) {
          continue;
        }
        break;
      }
    }
    return anchorIndex;
  }

  if (lastUserIndex >= 0) {
    return lastUserIndex;
  }

  for (let index = data.length - 1; index >= 0; index -= 1) {
    if (!isTrailingChromeRow(data[index] as TimelineAnchorCandidate | null | undefined)) {
      return index;
    }
  }

  return data.length - 1;
}

export function isTimelineCurrentMessageOffscreenBelow(
  state: {
    readonly isAtEnd?: boolean;
    readonly data?: readonly unknown[];
    readonly contentLength?: number;
    readonly scroll?: number;
    readonly scrollLength?: number;
    readonly end?: number;
    readonly positionAtIndex?: (index: number) => number;
    readonly elementAtIndex?: (index: number) => HTMLElement | null | undefined;
  },
  options?: {
    readonly scroller?:
      | (Pick<HTMLElement, "getBoundingClientRect"> & {
          readonly querySelector?: HTMLElement["querySelector"];
        })
      | null;
    readonly headerOffset?: number;
  },
): boolean {
  if (!state.data || state.data.length === 0) {
    return false;
  }

  const targetIndex = findCurrentTimelineMessageIndex(state.data);
  if (targetIndex < 0) {
    return false;
  }

  if (
    isTimelineScrolledToEnd({
      isAtEnd: Boolean(state.isAtEnd),
      ...(state.contentLength !== undefined ? { contentLength: state.contentLength } : {}),
      ...(state.scroll !== undefined ? { scroll: state.scroll } : {}),
      ...(state.scrollLength !== undefined ? { scrollLength: state.scrollLength } : {}),
    })
  ) {
    return false;
  }

  const scroller = options?.scroller;
  const targetElement = scroller ? state.elementAtIndex?.(targetIndex) : null;
  const targetRow = state.data[targetIndex] as TimelineAnchorCandidate | null | undefined;
  const targetRowId =
    typeof targetRow?.id === "string" && targetRow.id.length > 0 ? targetRow.id : null;
  const renderedRowId =
    targetElement?.dataset?.timelineRowId ??
    targetElement?.querySelector?.<HTMLElement>("[data-timeline-row-id]")?.dataset?.timelineRowId;
  const renderedIndexAttr =
    targetElement && typeof targetElement.getAttribute === "function"
      ? targetElement.getAttribute("data-index")
      : null;
  // LegendList updates containerItemKeys synchronously during onScroll before
  // React commits the recycled row's DOM content and position. Ignore stale
  // recycled containers and fall back to positionAtIndex.
  const targetElementMatchesRow =
    (renderedRowId === undefined || targetRowId === null || renderedRowId === targetRowId) &&
    (renderedIndexAttr === null || renderedIndexAttr === String(targetIndex));
  const isParkedOutOfView =
    targetElement != null &&
    targetElement.style.top !== "" &&
    Number.parseFloat(targetElement.style.top) < -1000;
  if (
    scroller &&
    targetElement &&
    targetElement.isConnected &&
    !isParkedOutOfView &&
    targetElementMatchesRow
  ) {
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = targetElement.getBoundingClientRect();
    if (
      scrollerRect.height > 0 &&
      Number.isFinite(scrollerRect.bottom) &&
      Number.isFinite(targetRect.top) &&
      (targetRect.height > 0 || targetRect.width > 0)
    ) {
      return targetRect.top >= scrollerRect.bottom;
    }
  }

  const { contentLength, scroll, scrollLength } = state;
  if (
    typeof scroll !== "number" ||
    !Number.isFinite(scroll) ||
    typeof scrollLength !== "number" ||
    !Number.isFinite(scrollLength) ||
    scrollLength <= 0 ||
    (contentLength !== undefined &&
      (typeof contentLength !== "number" || !Number.isFinite(contentLength) || contentLength <= 0))
  ) {
    return false;
  }

  let headerOffset = options?.headerOffset;
  if (headerOffset === undefined) {
    const headerRect = scroller
      ?.querySelector?.<HTMLElement>('[data-timeline-list-header="true"]')
      ?.getBoundingClientRect();
    headerOffset =
      headerRect && Number.isFinite(headerRect.height) && headerRect.height > 0
        ? headerRect.height
        : 0;
  }

  const clampedScroll = Math.max(0, scroll);
  const viewportBottom = clampedScroll + scrollLength;
  const rawPosition = state.positionAtIndex?.(targetIndex);
  if (typeof rawPosition === "number" && Number.isFinite(rawPosition) && rawPosition >= 0) {
    return rawPosition + headerOffset >= viewportBottom;
  }

  if (typeof state.end === "number" && Number.isFinite(state.end) && state.end >= 0) {
    return targetIndex > state.end;
  }

  return false;
}

function isTruncatedOpenPath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.includes("…") || trimmed.includes("[truncated]") || trimmed.includes("...");
}

function normalizePathForOpen(path: string): string | null {
  if (path.includes("\0") || isTruncatedOpenPath(path) || /^[a-z][a-z0-9+.-]*:/iu.test(path)) {
    return null;
  }
  const normalized = path.replaceAll("\\", "/");
  const absolute = normalized.startsWith("/");
  const output: string[] = [];
  for (const part of normalized.split("/")) {
    if (part.length === 0 || part === ".") {
      continue;
    }
    if (part === "..") {
      if (output.length === 0) {
        return null;
      }
      output.pop();
      continue;
    }
    output.push(part);
  }
  return `${absolute ? "/" : ""}${output.join("/")}`;
}

export function resolveWorkspaceFilePath(
  filePath: string,
  workspaceRoot: string | undefined,
): string | null {
  const normalizedFilePath = normalizePathForOpen(filePath);
  if (!normalizedFilePath) {
    return null;
  }
  const normalizedWorkspaceRoot = workspaceRoot ? normalizePathForOpen(workspaceRoot) : null;
  if (!normalizedWorkspaceRoot) {
    return normalizedFilePath.startsWith("/") ? normalizedFilePath : null;
  }

  const absolutePath = normalizedFilePath.startsWith("/")
    ? normalizedFilePath
    : normalizePathForOpen(`${normalizedWorkspaceRoot}/${normalizedFilePath}`);
  if (!absolutePath) {
    return null;
  }
  if (
    absolutePath !== normalizedWorkspaceRoot &&
    !absolutePath.startsWith(`${normalizedWorkspaceRoot}/`)
  ) {
    return null;
  }
  return absolutePath;
}

export function resolveFileOpenEditor(
  defaultEditor: DefaultEditorSelection,
  availableEditors: ReadonlyArray<EditorId>,
): EditorId | null {
  if (defaultEditor === "system-default") {
    return null;
  }
  return availableEditors.includes(defaultEditor) ? defaultEditor : null;
}

const COMMAND_PATH_STRIP_PATTERN = /^[`'"[(<]+|[`'"\])>,;]+$/g;
const COMMAND_PATH_TOKEN_REJECT_PATTERN = /[{}"]/u;

function isOpenableCommandPathToken(token: string): boolean {
  if (COMMAND_PATH_TOKEN_REJECT_PATTERN.test(token) || isTruncatedOpenPath(token)) {
    return false;
  }
  const colonIndex = token.indexOf(":");
  if (colonIndex >= 0 && !/^[a-zA-Z]:[\\/]/u.test(token)) {
    return false;
  }
  return true;
}

export function extractOpenablePathTokens(
  text: string,
  workspaceRoot: string | undefined,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const rawToken of text.split(/\s+/u)) {
    const token = rawToken.trim().replace(COMMAND_PATH_STRIP_PATTERN, "");
    if (!token || token.startsWith("-") || !isOpenableCommandPathToken(token)) {
      continue;
    }
    if (!token.includes("/") && !token.startsWith(".")) {
      continue;
    }
    if (resolveWorkspaceFilePath(token, workspaceRoot) === null) {
      continue;
    }
    if (seen.has(token)) {
      continue;
    }
    seen.add(token);
    paths.push(token);
  }
  return paths.slice(0, 4);
}
