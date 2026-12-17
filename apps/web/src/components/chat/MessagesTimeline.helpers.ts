import type { EditorId } from "@cafecode/contracts";
import type { DefaultEditorSelection } from "@cafecode/contracts/settings";

// Tail following must stop as soon as the user moves far enough to review an
// earlier line. A viewport-sized tolerance makes ordinary review scrolling
// indistinguishable from being pinned to the tail.
const TIMELINE_AT_END_TOLERANCE_PX = 8;
const TIMELINE_CURRENT_MESSAGE_TOP_TOLERANCE_PX = 8;

export type TimelineScrollControlMode = "bottom" | "current-message-top";

export interface TimelineCurrentMessagePosition {
  readonly offscreenBelow: boolean;
  readonly topOffscreenAbove: boolean;
}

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
  readonly message?:
    | {
        readonly role?: unknown;
        readonly turnId?: unknown;
        readonly streaming?: unknown;
        readonly text?: unknown;
        readonly attachments?: unknown;
      }
    | null
    | undefined;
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

function isSubstantiveLastMessageRow(entry: TimelineAnchorCandidate | null | undefined): boolean {
  switch (entry?.kind) {
    case "proposed-plan":
    case "visualization":
    case "provider-summary":
    case "response-failure":
      return true;
    case "message": {
      if (entry.message?.role === "user") {
        return true;
      }
      if (
        entry.message?.streaming === true &&
        typeof entry.message?.text === "string" &&
        entry.message.text.trim().length === 0 &&
        !(Array.isArray(entry.message?.attachments) && entry.message.attachments.length > 0)
      ) {
        return false;
      }
      return true;
    }
    default:
      return false;
  }
}

/**
 * Resolves the actual last substantive message/card row in the timeline (ignoring
 * trailing chrome and empty streaming placeholders). Used so scrolling anywhere above
 * the final reply shows "Scroll to bottom", while scrolling past the start of that
 * final reply shows "Scroll to top of current message".
 */
export function findLastTimelineMessageIndex(data: readonly unknown[]): number {
  if (data.length === 0) {
    return -1;
  }

  for (let index = data.length - 1; index >= 0; index -= 1) {
    if (isSubstantiveLastMessageRow(data[index] as TimelineAnchorCandidate | null | undefined)) {
      return index;
    }
  }

  for (let index = data.length - 1; index >= 0; index -= 1) {
    const candidate = data[index] as TimelineAnchorCandidate | null | undefined;
    if (!isTrailingChromeRow(candidate) && !isTurnMetadataNoticeRow(candidate)) {
      return index;
    }
  }

  return data.length - 1;
}

export interface TimelineCurrentMessageMeasureState {
  readonly isAtEnd?: boolean;
  readonly data?: readonly unknown[];
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
  readonly start?: number;
  readonly end?: number;
  readonly positionAtIndex?: (index: number) => number;
  readonly elementAtIndex?: (index: number) => HTMLElement | null | undefined;
}

export interface TimelineCurrentMessageMeasureOptions {
  readonly scroller?:
    | (Pick<HTMLElement, "getBoundingClientRect"> & {
        readonly querySelector?: HTMLElement["querySelector"];
        readonly scrollTop?: number;
      })
    | null;
  readonly headerOffset?: number;
}

function resolveTimelineHeaderOffset(
  scroller: TimelineCurrentMessageMeasureOptions["scroller"],
  explicitHeaderOffset?: number,
): number {
  if (explicitHeaderOffset !== undefined) {
    return explicitHeaderOffset;
  }
  const headerRect = scroller
    ?.querySelector?.<HTMLElement>('[data-timeline-list-header="true"]')
    ?.getBoundingClientRect();
  return headerRect && Number.isFinite(headerRect.height) && headerRect.height > 0
    ? headerRect.height
    : 0;
}

function resolveVerifiedCurrentMessageRects(
  state: Pick<TimelineCurrentMessageMeasureState, "data" | "elementAtIndex">,
  targetIndex: number,
  scroller: TimelineCurrentMessageMeasureOptions["scroller"],
): { scrollerRect: DOMRect; targetRect: DOMRect } | null {
  if (!scroller || !state.data) {
    return null;
  }
  const targetElement = state.elementAtIndex?.(targetIndex);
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
    !targetElement ||
    !targetElement.isConnected ||
    isParkedOutOfView ||
    !targetElementMatchesRow
  ) {
    return null;
  }
  const scrollerRect = scroller.getBoundingClientRect();
  const targetRect = targetElement.getBoundingClientRect();
  if (
    scrollerRect.height > 0 &&
    Number.isFinite(scrollerRect.top) &&
    Number.isFinite(scrollerRect.bottom) &&
    Number.isFinite(targetRect.top) &&
    (targetRect.height > 0 || targetRect.width > 0)
  ) {
    return { scrollerRect, targetRect };
  }
  return null;
}

function measureAnchorRowPosition(
  state: TimelineCurrentMessageMeasureState,
  targetIndex: number,
  options: TimelineCurrentMessageMeasureOptions | undefined,
  atEnd: boolean,
): TimelineCurrentMessagePosition {
  const scroller = options?.scroller;
  const verifiedRects = resolveVerifiedCurrentMessageRects(state, targetIndex, scroller);
  if (verifiedRects) {
    return {
      offscreenBelow: !atEnd && verifiedRects.targetRect.top >= verifiedRects.scrollerRect.bottom,
      topOffscreenAbove:
        verifiedRects.targetRect.top <
        verifiedRects.scrollerRect.top - TIMELINE_CURRENT_MESSAGE_TOP_TOLERANCE_PX,
    };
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
    return { offscreenBelow: false, topOffscreenAbove: false };
  }

  const headerOffset = resolveTimelineHeaderOffset(scroller, options?.headerOffset);
  const clampedScroll = Math.max(0, scroll);
  const viewportBottom = clampedScroll + scrollLength;
  const rawPosition = state.positionAtIndex?.(targetIndex);
  if (typeof rawPosition === "number" && Number.isFinite(rawPosition) && rawPosition >= 0) {
    const targetTop = rawPosition + headerOffset;
    return {
      offscreenBelow: !atEnd && targetTop >= viewportBottom,
      topOffscreenAbove: targetTop < clampedScroll - TIMELINE_CURRENT_MESSAGE_TOP_TOLERANCE_PX,
    };
  }

  return {
    offscreenBelow:
      !atEnd && typeof state.end === "number" && Number.isFinite(state.end) && state.end >= 0
        ? targetIndex > state.end
        : false,
    topOffscreenAbove:
      typeof state.start === "number" && Number.isFinite(state.start) && state.start >= 0
        ? targetIndex < state.start
        : false,
  };
}

export function measureTimelineCurrentMessagePosition(
  state: TimelineCurrentMessageMeasureState,
  options?: TimelineCurrentMessageMeasureOptions,
): TimelineCurrentMessagePosition {
  if (!state.data || state.data.length === 0) {
    return { offscreenBelow: false, topOffscreenAbove: false };
  }

  const turnAnchorIndex = findCurrentTimelineMessageIndex(state.data);
  const lastMessageIndex = findLastTimelineMessageIndex(state.data);
  if (turnAnchorIndex < 0 && lastMessageIndex < 0) {
    return { offscreenBelow: false, topOffscreenAbove: false };
  }

  const atEnd = isTimelineScrolledToEnd({
    isAtEnd: Boolean(state.isAtEnd),
    ...(state.contentLength !== undefined ? { contentLength: state.contentLength } : {}),
    ...(state.scroll !== undefined ? { scroll: state.scroll } : {}),
    ...(state.scrollLength !== undefined ? { scrollLength: state.scrollLength } : {}),
  });

  const turnPosition =
    turnAnchorIndex >= 0
      ? measureAnchorRowPosition(state, turnAnchorIndex, options, atEnd)
      : { offscreenBelow: false, topOffscreenAbove: false };
  if (lastMessageIndex === turnAnchorIndex) {
    return turnPosition;
  }

  const lastPosition =
    lastMessageIndex >= 0
      ? measureAnchorRowPosition(state, lastMessageIndex, options, atEnd)
      : { offscreenBelow: false, topOffscreenAbove: false };
  return {
    offscreenBelow: turnPosition.offscreenBelow,
    topOffscreenAbove: lastPosition.topOffscreenAbove,
  };
}

export function isTimelineCurrentMessageOffscreenBelow(
  state: TimelineCurrentMessageMeasureState,
  options?: TimelineCurrentMessageMeasureOptions,
): boolean {
  return measureTimelineCurrentMessagePosition(state, options).offscreenBelow;
}

function resolveTargetOffsetForIndex(
  state: Pick<TimelineCurrentMessageMeasureState, "data" | "positionAtIndex" | "elementAtIndex">,
  targetIndex: number,
  options?: TimelineCurrentMessageMeasureOptions,
): { readonly index: number; readonly offset: number } | null {
  if (!state.data || targetIndex < 0 || targetIndex >= state.data.length) {
    return null;
  }

  const scroller = options?.scroller;
  const headerOffset = resolveTimelineHeaderOffset(scroller, options?.headerOffset);
  const verifiedRects = resolveVerifiedCurrentMessageRects(state, targetIndex, scroller);
  if (
    verifiedRects &&
    scroller &&
    typeof scroller.scrollTop === "number" &&
    Number.isFinite(scroller.scrollTop)
  ) {
    const rawTop =
      scroller.scrollTop + (verifiedRects.targetRect.top - verifiedRects.scrollerRect.top);
    return {
      index: targetIndex,
      offset: Math.max(0, Math.round(rawTop - headerOffset)),
    };
  }

  const rawPosition = state.positionAtIndex?.(targetIndex);
  if (typeof rawPosition === "number" && Number.isFinite(rawPosition) && rawPosition >= 0) {
    return {
      index: targetIndex,
      offset: Math.max(0, Math.round(rawPosition)),
    };
  }

  return null;
}

export function resolveTimelineCurrentMessageTopTarget(
  state: Pick<
    TimelineCurrentMessageMeasureState,
    "data" | "scroll" | "positionAtIndex" | "elementAtIndex"
  >,
  options?: TimelineCurrentMessageMeasureOptions,
): { readonly index: number; readonly offset: number } | null {
  if (!state.data || state.data.length === 0) {
    return null;
  }

  const lastMessageIndex = findLastTimelineMessageIndex(state.data);
  const lastTarget = resolveTargetOffsetForIndex(state, lastMessageIndex, options);
  const scroller = options?.scroller;
  const currentScroll =
    scroller && typeof scroller.scrollTop === "number" && Number.isFinite(scroller.scrollTop)
      ? scroller.scrollTop
      : typeof state.scroll === "number" && Number.isFinite(state.scroll)
        ? state.scroll
        : null;
  if (
    lastTarget &&
    currentScroll !== null &&
    lastTarget.offset >= currentScroll - TIMELINE_CURRENT_MESSAGE_TOP_TOLERANCE_PX
  ) {
    const turnAnchorIndex = findCurrentTimelineMessageIndex(state.data);
    if (turnAnchorIndex >= 0 && turnAnchorIndex !== lastMessageIndex) {
      const turnTarget = resolveTargetOffsetForIndex(state, turnAnchorIndex, options);
      if (
        turnTarget &&
        turnTarget.offset < currentScroll - TIMELINE_CURRENT_MESSAGE_TOP_TOLERANCE_PX
      ) {
        return turnTarget;
      }
    }
  }

  return lastTarget;
}

export function resolveTimelineScrollControlMode(input: {
  readonly showScrollToBottom: boolean;
  readonly currentMessageTopOffscreenAbove: boolean;
  readonly hasMessages?: boolean;
}): TimelineScrollControlMode | null {
  if (input.hasMessages === false) return null;
  if (input.currentMessageTopOffscreenAbove) return "current-message-top";
  if (input.showScrollToBottom) return "bottom";
  return "current-message-top";
}

function isTruncatedOpenPath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.includes("…") || trimmed.includes("[truncated]") || trimmed.includes("...");
}

type ParsedOpenPath =
  | { readonly kind: "posix"; readonly segments: ReadonlyArray<string> }
  | {
      readonly kind: "windows-drive";
      readonly drive: string;
      readonly segments: ReadonlyArray<string>;
    }
  | {
      readonly kind: "windows-unc";
      readonly server: string;
      readonly share: string;
      readonly segments: ReadonlyArray<string>;
    }
  | { readonly kind: "relative"; readonly segments: ReadonlyArray<string> };

const WINDOWS_DRIVE_OPEN_PATH_PATTERN = /^([A-Za-z]):[\\/](.*)$/u;
const WINDOWS_UNC_OPEN_PATH_PATTERN = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/u;
const URL_SCHEME_OPEN_PATH_PATTERN = /^[a-z][a-z0-9+.-]*:/iu;
const INVALID_UNC_HOST_NAMES = new Set([".", "..", "?"]);
const INVALID_UNC_SHARE_NAMES = new Set([".", ".."]);

function normalizeOpenPathSegments(
  rawRest: string,
  options: { readonly rejectColon: boolean },
): ReadonlyArray<string> | null {
  const output: string[] = [];
  for (const part of rawRest.split(/[\\/]+/u)) {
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
    if (options.rejectColon && part.includes(":")) {
      return null;
    }
    output.push(part);
  }
  return output;
}

function parseOpenPath(path: string): ParsedOpenPath | null {
  if (path.length === 0 || path.includes("\0") || isTruncatedOpenPath(path)) {
    return null;
  }

  const driveMatch = WINDOWS_DRIVE_OPEN_PATH_PATTERN.exec(path);
  if (driveMatch) {
    const drive = driveMatch[1]?.toUpperCase();
    const rest = driveMatch[2] ?? "";
    if (!drive) {
      return null;
    }
    const segments = normalizeOpenPathSegments(rest, { rejectColon: true });
    return segments ? { kind: "windows-drive", drive, segments } : null;
  }

  if (URL_SCHEME_OPEN_PATH_PATTERN.test(path)) {
    return null;
  }

  if (path.startsWith("\\\\") || (path.startsWith("//") && !path.startsWith("///"))) {
    const uncMatch = WINDOWS_UNC_OPEN_PATH_PATTERN.exec(path);
    if (!uncMatch) {
      return null;
    }
    const server = uncMatch[1];
    const share = uncMatch[2];
    const rest = uncMatch[3] ?? "";
    if (
      !server ||
      !share ||
      INVALID_UNC_HOST_NAMES.has(server) ||
      INVALID_UNC_SHARE_NAMES.has(share) ||
      server.includes(":") ||
      share.includes(":")
    ) {
      return null;
    }
    const segments = normalizeOpenPathSegments(rest, { rejectColon: true });
    return segments ? { kind: "windows-unc", server, share, segments } : null;
  }

  // A single leading backslash on Windows is a drive-relative rooted path, not
  // a POSIX root or an unambiguous absolute file path.
  if (path.startsWith("\\")) {
    return null;
  }

  if (path.startsWith("/")) {
    const segments = normalizeOpenPathSegments(path, { rejectColon: false });
    return segments ? { kind: "posix", segments } : null;
  }

  const segments = normalizeOpenPathSegments(path, { rejectColon: false });
  return segments ? { kind: "relative", segments } : null;
}

function formatParsedOpenPath(
  parsed: Exclude<ParsedOpenPath, { readonly kind: "relative" }>,
): string {
  switch (parsed.kind) {
    case "posix":
      return `/${parsed.segments.join("/")}`;
    case "windows-drive":
      return parsed.segments.length === 0
        ? `${parsed.drive}:\\`
        : `${parsed.drive}:\\${parsed.segments.join("\\")}`;
    case "windows-unc":
      return parsed.segments.length === 0
        ? `\\\\${parsed.server}\\${parsed.share}`
        : `\\\\${parsed.server}\\${parsed.share}\\${parsed.segments.join("\\")}`;
  }
}

function isSegmentPrefix(
  prefix: ReadonlyArray<string>,
  target: ReadonlyArray<string>,
  caseInsensitive: boolean,
): boolean {
  if (target.length < prefix.length) {
    return false;
  }
  for (let index = 0; index < prefix.length; index += 1) {
    const prefixPart = prefix[index]!;
    const targetPart = target[index]!;
    if (
      caseInsensitive
        ? prefixPart.toLowerCase() !== targetPart.toLowerCase()
        : prefixPart !== targetPart
    ) {
      return false;
    }
  }
  return true;
}

function isWithinWorkspaceRoot(
  target: Exclude<ParsedOpenPath, { readonly kind: "relative" }>,
  workspaceRoot: Exclude<ParsedOpenPath, { readonly kind: "relative" }>,
): boolean {
  if (target.kind !== workspaceRoot.kind) {
    return false;
  }
  switch (workspaceRoot.kind) {
    case "posix":
      return isSegmentPrefix(workspaceRoot.segments, target.segments, false);
    case "windows-drive":
      return (
        target.kind === "windows-drive" &&
        target.drive === workspaceRoot.drive &&
        isSegmentPrefix(workspaceRoot.segments, target.segments, true)
      );
    case "windows-unc":
      return (
        target.kind === "windows-unc" &&
        target.server.toLowerCase() === workspaceRoot.server.toLowerCase() &&
        target.share.toLowerCase() === workspaceRoot.share.toLowerCase() &&
        isSegmentPrefix(workspaceRoot.segments, target.segments, true)
      );
  }
}

export function resolveWorkspaceFilePath(
  filePath: string,
  workspaceRoot: string | undefined,
): string | null {
  const parsedFilePath = parseOpenPath(filePath);
  if (!parsedFilePath) {
    return null;
  }
  if (parsedFilePath.kind === "relative" && parsedFilePath.segments.length === 0) {
    return null;
  }

  if (workspaceRoot === undefined || workspaceRoot.length === 0) {
    return parsedFilePath.kind === "relative" ? null : formatParsedOpenPath(parsedFilePath);
  }

  const parsedWorkspaceRoot = parseOpenPath(workspaceRoot);
  if (!parsedWorkspaceRoot || parsedWorkspaceRoot.kind === "relative") {
    return null;
  }

  if (parsedFilePath.kind === "relative") {
    if (
      parsedWorkspaceRoot.kind !== "posix" &&
      parsedFilePath.segments.some((segment) => segment.includes(":"))
    ) {
      return null;
    }
    const combinedSegments = [...parsedWorkspaceRoot.segments, ...parsedFilePath.segments];
    switch (parsedWorkspaceRoot.kind) {
      case "posix":
        return formatParsedOpenPath({ kind: "posix", segments: combinedSegments });
      case "windows-drive":
        return formatParsedOpenPath({
          kind: "windows-drive",
          drive: parsedWorkspaceRoot.drive,
          segments: combinedSegments,
        });
      case "windows-unc":
        return formatParsedOpenPath({
          kind: "windows-unc",
          server: parsedWorkspaceRoot.server,
          share: parsedWorkspaceRoot.share,
          segments: combinedSegments,
        });
    }
  }

  if (!isWithinWorkspaceRoot(parsedFilePath, parsedWorkspaceRoot)) {
    return null;
  }
  return formatParsedOpenPath(parsedFilePath);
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

const COMMAND_PATH_TOKEN_REJECT_PATTERN = /[{}<>|*?"]/u;
const OUTER_WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["(", ")"],
  ["[", "]"],
  ["<", ">"],
];

interface TokenChar {
  readonly ch: string;
  readonly quoted: boolean;
  readonly unresolvedExpansion?: boolean | undefined;
}

interface CommandSourceText {
  readonly text: string;
  /**
   * Character-aligned flags recording characters that came from an unresolved
   * expansion in an enclosing shell quoting layer (for example, `$project`
   * inside an outer double-quoted `pwsh -c "Get-Content 'src\$project\file.ts'"`).
   * Inner single quotes must never erase outer expansion provenance.
   */
  readonly outerExpanded?: ReadonlyArray<boolean> | undefined;
}

function makeCommandSourceText(
  text: string,
  outerExpanded?: ReadonlyArray<boolean>,
): CommandSourceText {
  return outerExpanded && outerExpanded.some(Boolean) ? { text, outerExpanded } : { text };
}

function sliceCommandSourceText(
  source: CommandSourceText,
  start: number,
  end = source.text.length,
): CommandSourceText {
  const text = source.text.slice(start, end);
  if (!source.outerExpanded) {
    return { text };
  }
  return makeCommandSourceText(text, source.outerExpanded.slice(start, end));
}

function trimCommandSourceText(source: CommandSourceText): CommandSourceText {
  let start = 0;
  let end = source.text.length;
  while (start < end && /\s/u.test(source.text[start]!)) {
    start += 1;
  }
  while (end > start && /\s/u.test(source.text[end - 1]!)) {
    end -= 1;
  }
  return start === 0 && end === source.text.length
    ? source
    : sliceCommandSourceText(source, start, end);
}

function trimStartCommandSourceText(source: CommandSourceText): CommandSourceText {
  let start = 0;
  while (start < source.text.length && /\s/u.test(source.text[start]!)) {
    start += 1;
  }
  return start === 0 ? source : sliceCommandSourceText(source, start);
}

function concatCommandSourceTexts(parts: ReadonlyArray<CommandSourceText>): CommandSourceText {
  if (parts.length === 0) {
    return { text: "" };
  }
  if (parts.length === 1) {
    return parts[0]!;
  }
  const hasAnyOuter = parts.some((part) => part.outerExpanded !== undefined);
  let text = "";
  const outerExpanded: boolean[] | undefined = hasAnyOuter ? [] : undefined;
  for (const part of parts) {
    text += part.text;
    if (outerExpanded) {
      if (part.outerExpanded) {
        for (let i = 0; i < part.text.length; i += 1) {
          outerExpanded.push(Boolean(part.outerExpanded[i]));
        }
      } else {
        for (let i = 0; i < part.text.length; i += 1) {
          outerExpanded.push(false);
        }
      }
    }
  }
  return makeCommandSourceText(text, outerExpanded);
}

function markWindowsEnvPercentMatches(text: string, mask: boolean[]): boolean {
  let found = false;
  WINDOWS_ENV_PERCENT_EXPANSION_GLOBAL_PATTERN.lastIndex = 0;
  let match = WINDOWS_ENV_PERCENT_EXPANSION_GLOBAL_PATTERN.exec(text);
  while (match !== null) {
    found = true;
    const matchEnd = match.index + match[0].length;
    for (let index = match.index; index < matchEnd; index += 1) {
      mask[index] = true;
    }
    match = WINDOWS_ENV_PERCENT_EXPANSION_GLOBAL_PATTERN.exec(text);
  }
  return found;
}

function tokenizeOpenablePathCandidates(
  source: CommandSourceText,
  isPowerShellCmdlet: boolean,
  rejectUnresolvedExpansions = false,
): ReadonlyArray<ReadonlyArray<TokenChar>> {
  const { text, outerExpanded } = source;
  const candidates: Array<ReadonlyArray<TokenChar>> = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/u.test(text[index]!)) {
      index += 1;
    }
    if (index >= text.length) break;

    const tokenStart = index;
    const chars: TokenChar[] = [];
    let unquotedRun = "";
    const unquotedRunCharIndices: number[] = [];
    let invalid = false;
    let groupParenDepth = 0;
    const flushUnquotedRun = () => {
      if (rejectUnresolvedExpansions && unquotedRun.length > 0) {
        WINDOWS_ENV_PERCENT_EXPANSION_GLOBAL_PATTERN.lastIndex = 0;
        let match = WINDOWS_ENV_PERCENT_EXPANSION_GLOBAL_PATTERN.exec(unquotedRun);
        while (match !== null) {
          const matchEnd = match.index + match[0].length;
          for (let offset = match.index; offset < matchEnd; offset += 1) {
            const charIndex = unquotedRunCharIndices[offset];
            if (charIndex !== undefined) {
              const existing = chars[charIndex]!;
              chars[charIndex] = { ...existing, unresolvedExpansion: true };
            }
          }
          match = WINDOWS_ENV_PERCENT_EXPANSION_GLOBAL_PATTERN.exec(unquotedRun);
        }
      }
      unquotedRun = "";
      unquotedRunCharIndices.length = 0;
    };

    while (index < text.length && (groupParenDepth > 0 || !/\s/u.test(text[index]!))) {
      const ch = text[index]!;
      const canOpenSingleQuote = canOpenSingleQuoteAt(text, index, tokenStart);

      if (ch === '"' || canOpenSingleQuote) {
        flushUnquotedRun();
        const span = scanQuotedSpan(text, index, outerExpanded);
        if (span.unterminated) {
          // Unterminated quote invalidates the entire accumulated argument and
          // stops scanning rather than fabricating destinations from fragments.
          invalid = true;
          index = text.length;
          break;
        }
        for (let decodedIndex = 0; decodedIndex < span.decoded.length; decodedIndex += 1) {
          const decodedCh = span.decoded[decodedIndex]!;
          const fromOuter = Boolean(span.decodedOuterExpanded[decodedIndex]);
          const fromCurrent =
            rejectUnresolvedExpansions && Boolean(span.decodedExpanded[decodedIndex]);
          chars.push({
            ch: decodedCh,
            quoted: true,
            ...(fromOuter || fromCurrent ? { unresolvedExpansion: true } : {}),
          });
        }
        index = span.end;
        continue;
      }

      if (ch === "`") {
        flushUnquotedRun();
        const bt = scanUnquotedBacktick(text, index, outerExpanded);
        for (let decodedIndex = 0; decodedIndex < bt.decoded.length; decodedIndex += 1) {
          const decodedCh = bt.decoded[decodedIndex]!;
          const fromOuter = Boolean(bt.decodedOuterExpanded?.[decodedIndex]);
          chars.push({
            ch: decodedCh,
            quoted: true,
            ...(fromOuter ? { unresolvedExpansion: true } : {}),
          });
        }
        index = bt.end;
        continue;
      }

      const isCurrentDollarExpansion =
        rejectUnresolvedExpansions &&
        ch === "$" &&
        index + 1 < text.length &&
        POWERSHELL_EXPANDABLE_DOLLAR_NEXT_PATTERN.test(text[index + 1]!);
      const fromOuter = Boolean(outerExpanded?.[index]);

      if (ch === "(") {
        const lastChar = chars.length > 0 ? chars[chars.length - 1] : undefined;
        const opensPowerShellArray =
          lastChar !== undefined && !lastChar.quoted && lastChar.ch === "@";
        const opensPowerShellGroup =
          isPowerShellCmdlet &&
          (chars.length === 0 ||
            (lastChar !== undefined && !lastChar.quoted && lastChar.ch === "="));
        if (groupParenDepth > 0 || opensPowerShellArray || opensPowerShellGroup) {
          groupParenDepth += 1;
        }
      } else if (ch === ")" && groupParenDepth > 0) {
        groupParenDepth -= 1;
      }

      const charIdx = chars.length;
      chars.push({
        ch,
        quoted: false,
        ...(isCurrentDollarExpansion || fromOuter ? { unresolvedExpansion: true } : {}),
      });
      unquotedRun += ch;
      unquotedRunCharIndices.push(charIdx);
      index += 1;
    }

    flushUnquotedRun();
    if (invalid || groupParenDepth !== 0 || chars.length === 0) {
      continue;
    }
    candidates.push(chars);
  }
  return candidates;
}

function trimUnquotedWhitespace(chars: ReadonlyArray<TokenChar>): ReadonlyArray<TokenChar> {
  let start = 0;
  let end = chars.length;
  while (start < end && !chars[start]!.quoted && /\s/u.test(chars[start]!.ch)) {
    start += 1;
  }
  while (end > start && !chars[end - 1]!.quoted && /\s/u.test(chars[end - 1]!.ch)) {
    end -= 1;
  }
  return start === 0 && end === chars.length ? chars : chars.slice(start, end);
}

function trimUnquotedTrailingPunctuation(
  chars: ReadonlyArray<TokenChar>,
): ReadonlyArray<TokenChar> {
  const trimmed = trimUnquotedWhitespace(chars);
  let end = trimmed.length;
  while (end > 0) {
    const last = trimmed[end - 1]!;
    if (!last.quoted && (last.ch === "," || last.ch === ";" || /\s/u.test(last.ch))) {
      end -= 1;
    } else {
      break;
    }
  }
  return end === trimmed.length ? trimmed : trimmed.slice(0, end);
}

function hasBalancedUnquotedOuterWrapper(
  chars: ReadonlyArray<TokenChar>,
  open: string,
  close: string,
): boolean {
  if (chars.length < 2) {
    return false;
  }
  const first = chars[0]!;
  const last = chars[chars.length - 1]!;
  if (first.quoted || last.quoted || first.ch !== open || last.ch !== close) {
    return false;
  }
  let depth = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const entry = chars[index]!;
    if (entry.quoted) {
      continue;
    }
    if (entry.ch === open) {
      depth += 1;
    } else if (entry.ch === close) {
      depth -= 1;
      if (depth === 0) {
        return index === chars.length - 1;
      }
      if (depth < 0) {
        return false;
      }
    }
  }
  return false;
}

function stripUnquotedOuterWrappers(chars: ReadonlyArray<TokenChar>): ReadonlyArray<TokenChar> {
  let current = trimUnquotedTrailingPunctuation(chars);
  // Remove an outer wrapper pair only when both delimiters are unquoted, the
  // matching closer is the final character, and unquoted depth never reaches
  // zero earlier. This preserves quoted literal parens (`"(src\a.ts)"`),
  // quoted inner delimiters (`("src\a)b\c.ts")`), and independently bracketed
  // path components (`[assets]\[id]`, `C:\work\[config]`).
  let stripped = true;
  while (stripped && current.length >= 2) {
    stripped = false;
    for (const [open, close] of OUTER_WRAPPER_PAIRS) {
      if (hasBalancedUnquotedOuterWrapper(current, open, close)) {
        current = trimUnquotedTrailingPunctuation(current.slice(1, -1));
        stripped = true;
        break;
      }
    }
  }
  return current;
}

const POWERSHELL_APPROVED_PASCAL_VERB_PATTERN =
  "(?:Get|Set|New|Remove|Add|Clear|Copy|Move|Rename|Select|Test|Resolve|Split|Join|Out|Write|Read|Format|Measure|Compare|Import|Export|Convert|ConvertFrom|ConvertTo|Invoke|Start|Stop|Show|Find|Search|Update|Compress|Expand|Unblock|Push|Pop)";
const POWERSHELL_KNOWN_FILE_CMDLET_PATTERN =
  "(?:get-content|set-content|add-content|clear-content|get-item|set-item|new-item|remove-item|copy-item|move-item|rename-item|get-childitem|get-itemproperty|get-filehash|get-acl|set-acl|select-string|test-path|resolve-path|split-path|join-path|convert-path|out-file|import-csv|export-csv|import-clixml|export-clixml|import-module|compress-archive|expand-archive|unblock-file|invoke-item|push-location|pop-location)";
const POWERSHELL_HOST_EXECUTABLE_PATTERN = /^(?:.*[\\/])?(?:pwsh|powershell)(?:\.exe)?$/iu;
const POWERSHELL_HOST_WORKING_DIRECTORY_FLAGS = new Set(["-workingdirectory", "-wd", "-wo"]);
const POWERSHELL_HOST_VALUE_FLAGS = new Set([
  "-executionpolicy",
  "-ep",
  "-inputformat",
  "-if",
  "-outputformat",
  "-of",
  "-windowstyle",
  "-w",
  "-workingdirectory",
  "-wd",
  "-wo",
  "-configurationname",
  "-settingsfile",
  "-custompipename",
]);
const POWERSHELL_HOST_COMMAND_FLAGS = new Set(["-command", "-c", "-cmd"]);
const REDIRECTION_OPERATOR_AT_BOUNDARY_PATTERN = /^(?:(?:\*|[1-6])?>>?(?:&[1-6])?|<(?:&[0-9])?)/u;
const REDIRECTION_OPERATOR_AFTER_CLOSE_PATTERN = /^(?:>>?(?:&[1-6])?|<(?:&[0-9])?)/u;
// Match PowerShell expandable variable/subexpression starters after `$`:
// Unicode letters (`\p{L}`), Unicode decimal digits (`\p{Nd}`), `_`, braced
// `${...}`, subexpression `$(...)`, and special automatic variables `$?`, `$$`, `$^`.
const POWERSHELL_EXPANDABLE_DOLLAR_NEXT_PATTERN = /[\p{L}\p{Nd}_{?($^]/u;
const POWERSHELL_BACKTICK_ESCAPE_NEXT_PATTERN = /[$"'`\s;|&><(){}]/u;
const WINDOWS_ENV_PERCENT_EXPANSION_PATTERN = /%[^%\s\\/]+%/u;
const WINDOWS_ENV_PERCENT_EXPANSION_GLOBAL_PATTERN = /%[^%\s\\/]+%/gu;
const POWERSHELL_PASCAL_CMDLET_PATTERN = new RegExp(
  `^\\s*${POWERSHELL_APPROVED_PASCAL_VERB_PATTERN}-[A-Z][A-Za-z0-9]*(?:\\s|$)`,
  "u",
);
const POWERSHELL_KNOWN_CMDLET_PATTERN = new RegExp(
  `^\\s*${POWERSHELL_KNOWN_FILE_CMDLET_PATTERN}(?:\\s|$)`,
  "iu",
);
const MAX_GROUP_DECODE_DEPTH = 8;
const MAX_HOST_UNWRAP_DEPTH = 4;

const POWERSHELL_HOST_BOOLEAN_FLAGS = new Set([
  "-noprofile",
  "-nop",
  "-nologo",
  "-nol",
  "-noninteractive",
  "-noni",
  "-noexit",
  "-noe",
  "-sta",
  "-mta",
  "-login",
  "-l",
]);

interface ScannedQuotedSpan {
  readonly end: number;
  readonly decoded: string;
  /** Per-char flags for expansions discovered in this quoting layer OR inherited from an outer layer. */
  readonly decodedExpanded: ReadonlyArray<boolean>;
  /** Per-char flags specifically inherited from an enclosing outer quoting layer. */
  readonly decodedOuterExpanded: ReadonlyArray<boolean>;
  readonly unterminated: boolean;
  readonly hasUnresolvedExpansion: boolean;
}

type ScannedUnquotedBacktick =
  | {
      readonly kind: "span";
      readonly end: number;
      readonly decoded: string;
      readonly decodedOuterExpanded?: ReadonlyArray<boolean> | undefined;
    }
  | {
      readonly kind: "escape";
      readonly end: number;
      readonly decoded: string;
      readonly decodedOuterExpanded?: ReadonlyArray<boolean> | undefined;
    };

function canOpenSingleQuoteAt(text: string, index: number, tokenStart = 0): boolean {
  if (text[index] !== "'") {
    return false;
  }
  if (index <= tokenStart) {
    return true;
  }
  const prev = text[index - 1];
  return prev === undefined || !/[A-Za-z0-9]/u.test(prev);
}

/**
 * Shared unquoted backtick scanner used across segment splitting, redirection
 * extraction, host argument parsing, and inner tokenization. Recognizes
 * Markdown/code inline backtick spans only when the backtick starts a token,
 * is not immediately followed by a PowerShell-escaped metacharacter, and closes
 * at a token boundary on the same line; otherwise consumes an unquoted
 * PowerShell backtick escape (`\`$project`, ``My` App``, ``a`;b``) with its
 * following character so it never swallows outer operators or redirections.
 */
function scanUnquotedBacktick(
  text: string,
  index: number,
  outerExpanded?: ReadonlyArray<boolean>,
): ScannedUnquotedBacktick {
  if (index + 1 >= text.length) {
    return {
      kind: "escape",
      end: index + 1,
      decoded: "`",
      ...(outerExpanded?.[index] ? { decodedOuterExpanded: [true] } : {}),
    };
  }
  const next = text[index + 1]!;
  const prev = index > 0 ? text[index - 1] : undefined;
  const atSpanStart = prev === undefined || /[\s=:(,[@>]/u.test(prev);
  if (atSpanStart && !POWERSHELL_BACKTICK_ESCAPE_NEXT_PATTERN.test(next)) {
    const lf = text.indexOf("\n", index + 1);
    const cr = text.indexOf("\r", index + 1);
    const lineEnd = lf < 0 ? (cr < 0 ? text.length : cr) : cr < 0 ? lf : Math.min(lf, cr);
    const closeIndex = text.indexOf("`", index + 1);
    if (
      closeIndex > index + 1 &&
      closeIndex < lineEnd &&
      (closeIndex + 1 === text.length || /[\s.,;:!?)\]}>|&]/u.test(text[closeIndex + 1]!))
    ) {
      return {
        kind: "span",
        end: closeIndex + 1,
        decoded: text.slice(index + 1, closeIndex),
        ...(outerExpanded
          ? { decodedOuterExpanded: outerExpanded.slice(index + 1, closeIndex) }
          : {}),
      };
    }
  }
  if (next === "\r" && index + 2 < text.length && text[index + 2] === "\n") {
    return { kind: "escape", end: index + 3, decoded: "" };
  }
  if (next === "\n" || next === "\r") {
    return { kind: "escape", end: index + 2, decoded: "" };
  }
  const expanded = Boolean(outerExpanded?.[index] || outerExpanded?.[index + 1]);
  return {
    kind: "escape",
    end: index + 2,
    decoded: next,
    ...(expanded ? { decodedOuterExpanded: [true] } : {}),
  };
}

function scanQuotedSpan(
  text: string,
  startIndex: number,
  outerExpanded?: ReadonlyArray<boolean>,
): ScannedQuotedSpan {
  const quote = text[startIndex]!;
  let decoded = "";
  const decodedExpanded: boolean[] = [];
  const decodedOuterExpanded: boolean[] = [];
  let hasUnresolvedExpansion = false;
  let insideEscapedInnerQuote = false;
  let index = startIndex + 1;
  const pushDecoded = (ch: string, expandedHere: boolean, inheritedOuter: boolean) => {
    decoded += ch;
    const expanded = expandedHere || inheritedOuter;
    decodedExpanded.push(expanded);
    decodedOuterExpanded.push(inheritedOuter);
    if (expanded) {
      hasUnresolvedExpansion = true;
    }
  };
  while (index < text.length) {
    const ch = text[index]!;
    if (quote === "'") {
      if (ch === "'") {
        if (index + 1 < text.length && text[index + 1] === "'") {
          pushDecoded("'", false, Boolean(outerExpanded?.[index] || outerExpanded?.[index + 1]));
          index += 2;
          continue;
        }
        return {
          end: index + 1,
          decoded,
          decodedExpanded,
          decodedOuterExpanded,
          unterminated: false,
          hasUnresolvedExpansion,
        };
      }
      pushDecoded(ch, false, Boolean(outerExpanded?.[index]));
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === "`" && index + 1 < text.length) {
        const next = text[index + 1]!;
        if (next === '"' || next === "$" || next === "`") {
          pushDecoded(next, false, Boolean(outerExpanded?.[index] || outerExpanded?.[index + 1]));
          index += 2;
          continue;
        }
      }
      // Distinguish paired CRT-escaped inner quotes (`"Get-Content \"src\my file.ts\""`)
      // from a literal trailing Windows directory separator before the closing quote
      // (`".\"`, `"C:\work\My App\"`): an opening `\"` must start an inner argument
      // with non-boundary content following, whereas a trailing `\` before a closing
      // `"` stays literal.
      if (ch === "\\" && index + 1 < text.length && text[index + 1] === '"') {
        if (insideEscapedInnerQuote) {
          pushDecoded('"', false, Boolean(outerExpanded?.[index] || outerExpanded?.[index + 1]));
          insideEscapedInnerQuote = false;
          index += 2;
          continue;
        }
        const prevInsideQuote = index > startIndex + 1 ? text[index - 1] : undefined;
        const afterEscapedQuote = index + 2 < text.length ? text[index + 2] : undefined;
        const isDriveRootColon =
          prevInsideQuote === ":" &&
          index >= startIndex + 3 &&
          /[A-Za-z]/u.test(text[index - 2]!) &&
          (index - 2 === startIndex + 1 || /[\s=:(,[@]/u.test(text[index - 3]!));
        const atEscapedArgStart =
          !isDriveRootColon &&
          (prevInsideQuote === undefined || /[\s=:(,[@]/u.test(prevInsideQuote));
        const hasInnerContentAfterQuote =
          afterEscapedQuote !== undefined && !/[\s;|&><]/u.test(afterEscapedQuote);
        if (atEscapedArgStart && hasInnerContentAfterQuote) {
          pushDecoded('"', false, Boolean(outerExpanded?.[index] || outerExpanded?.[index + 1]));
          insideEscapedInnerQuote = true;
          index += 2;
          continue;
        }
      }
      if (ch === '"') {
        if (index + 1 < text.length && text[index + 1] === '"') {
          pushDecoded('"', false, Boolean(outerExpanded?.[index] || outerExpanded?.[index + 1]));
          index += 2;
          continue;
        }
        if (markWindowsEnvPercentMatches(decoded, decodedExpanded)) {
          hasUnresolvedExpansion = true;
        }
        return {
          end: index + 1,
          decoded,
          decodedExpanded,
          decodedOuterExpanded,
          unterminated: false,
          hasUnresolvedExpansion,
        };
      }
      const isExpandableDollar =
        ch === "$" &&
        index + 1 < text.length &&
        POWERSHELL_EXPANDABLE_DOLLAR_NEXT_PATTERN.test(text[index + 1]!);
      pushDecoded(ch, isExpandableDollar, Boolean(outerExpanded?.[index]));
      index += 1;
      continue;
    }
    if (ch === quote) {
      return {
        end: index + 1,
        decoded,
        decodedExpanded,
        decodedOuterExpanded,
        unterminated: false,
        hasUnresolvedExpansion,
      };
    }
    pushDecoded(ch, false, Boolean(outerExpanded?.[index]));
    index += 1;
  }
  return {
    end: text.length,
    decoded: "",
    decodedExpanded: [],
    decodedOuterExpanded: [],
    unterminated: true,
    hasUnresolvedExpansion,
  };
}

interface QuoteAwareToken {
  readonly raw: string;
  readonly decoded: string;
  readonly start: number;
  readonly end: number;
  readonly unterminated: boolean;
  readonly hasUnresolvedExpansion: boolean;
}

function readQuoteAwareToken(
  source: CommandSourceText,
  startIndex: number,
  options?: { readonly stopAtRedirection?: boolean },
): QuoteAwareToken | null {
  const { text, outerExpanded } = source;
  let cursor = startIndex;
  while (cursor < text.length && /\s/u.test(text[cursor]!)) {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return null;
  }
  const start = cursor;
  let decoded = "";
  let unquotedRun = "";
  let unterminated = false;
  let hasUnresolvedExpansion = false;
  const flushUnquotedRun = () => {
    if (unquotedRun.length > 0 && WINDOWS_ENV_PERCENT_EXPANSION_PATTERN.test(unquotedRun)) {
      hasUnresolvedExpansion = true;
    }
    unquotedRun = "";
  };
  while (cursor < text.length && !/\s/u.test(text[cursor]!)) {
    const ch = text[cursor]!;
    if (options?.stopAtRedirection && (ch === ">" || ch === "<")) {
      break;
    }
    const canOpenSingleQuote = canOpenSingleQuoteAt(text, cursor, start);
    if (ch === '"' || canOpenSingleQuote) {
      flushUnquotedRun();
      const span = scanQuotedSpan(text, cursor, outerExpanded);
      if (span.unterminated) {
        unterminated = true;
        cursor = text.length;
        break;
      }
      if (span.hasUnresolvedExpansion) {
        hasUnresolvedExpansion = true;
      }
      decoded += span.decoded;
      cursor = span.end;
      continue;
    }
    if (ch === "`") {
      const bt = scanUnquotedBacktick(text, cursor, outerExpanded);
      if (bt.decodedOuterExpanded?.some(Boolean)) {
        hasUnresolvedExpansion = true;
      }
      if (bt.kind === "span") {
        flushUnquotedRun();
        decoded += bt.decoded;
      } else {
        decoded += bt.decoded;
        if (bt.decoded === "%") {
          flushUnquotedRun();
        } else {
          unquotedRun += bt.decoded;
        }
      }
      cursor = bt.end;
      continue;
    }
    if (
      Boolean(outerExpanded?.[cursor]) ||
      (ch === "$" &&
        cursor + 1 < text.length &&
        POWERSHELL_EXPANDABLE_DOLLAR_NEXT_PATTERN.test(text[cursor + 1]!))
    ) {
      hasUnresolvedExpansion = true;
    }
    decoded += ch;
    unquotedRun += ch;
    cursor += 1;
  }
  flushUnquotedRun();
  return {
    raw: text.slice(start, cursor),
    decoded,
    start,
    end: cursor,
    unterminated,
    hasUnresolvedExpansion,
  };
}

function splitFlagAndAttachedValue(rawFlagToken: string): {
  readonly flagName: string;
  readonly attachedValueStart?: number | undefined;
  readonly attachedValue?: string | undefined;
} {
  for (let index = 0; index < rawFlagToken.length; index += 1) {
    const ch = rawFlagToken[index]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      break;
    }
    if (ch === ":" || ch === "=") {
      return {
        flagName: rawFlagToken.slice(0, index).toLowerCase(),
        attachedValueStart: index + 1,
        attachedValue: rawFlagToken.slice(index + 1),
      };
    }
  }
  return { flagName: rawFlagToken.toLowerCase() };
}

function splitTopLevelCommandSegments(source: CommandSourceText): ReadonlyArray<CommandSourceText> {
  const { text, outerExpanded } = source;
  const segments: CommandSourceText[] = [];
  let start = 0;
  let index = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '"' || canOpenSingleQuoteAt(text, index)) {
      const span = scanQuotedSpan(text, index, outerExpanded);
      index = span.end;
      continue;
    }
    if (ch === "`") {
      index = scanUnquotedBacktick(text, index, outerExpanded).end;
      continue;
    }

    if (ch === "(") {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      index += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      index += 1;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
      index += 1;
      continue;
    }

    if (parenDepth === 0 && braceDepth === 0) {
      const twoChar = text.slice(index, index + 2);
      if (twoChar === "&&" || twoChar === "||") {
        const piece = trimCommandSourceText(sliceCommandSourceText(source, start, index));
        if (piece.text.length > 0) segments.push(piece);
        index += 2;
        start = index;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
        const piece = trimCommandSourceText(sliceCommandSourceText(source, start, index));
        if (piece.text.length > 0) segments.push(piece);
        index += 1;
        start = index;
        continue;
      }
    }

    index += 1;
  }

  const tail = trimCommandSourceText(sliceCommandSourceText(source, start));
  if (tail.text.length > 0) {
    segments.push(tail);
  }
  return segments;
}

type WorkingDirectoryContext =
  | { readonly kind: "literal"; readonly path: string }
  | { readonly kind: "unresolvable" };

interface UnwrappedPowerShellSegment {
  readonly segment: CommandSourceText;
  readonly workingDirectory?: WorkingDirectoryContext | undefined;
  readonly directRedirectionTargets?: ReadonlyArray<string> | undefined;
  readonly fromPowerShellHost?: boolean | undefined;
}

function splitOuterRedirections(source: CommandSourceText): {
  readonly commandPart: CommandSourceText;
  readonly redirectionTargets: ReadonlyArray<string>;
} {
  const { text: segment, outerExpanded } = source;
  const commandChunks: CommandSourceText[] = [];
  const redirectionTargets: string[] = [];
  let chunkStart = 0;
  let index = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  while (index < segment.length) {
    const ch = segment[index]!;
    const prev = index > 0 ? segment[index - 1] : undefined;
    if (ch === '"' || canOpenSingleQuoteAt(segment, index)) {
      const span = scanQuotedSpan(segment, index, outerExpanded);
      index = span.end;
      continue;
    }
    if (ch === "`") {
      index = scanUnquotedBacktick(segment, index, outerExpanded).end;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      index += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      index += 1;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
      index += 1;
      continue;
    }

    if (parenDepth === 0 && braceDepth === 0) {
      const atBoundary = prev === undefined || /\s/u.test(prev);
      const afterCloseDelimiter = prev === '"' || prev === "'" || prev === ")";
      const rest =
        atBoundary || (afterCloseDelimiter && (ch === ">" || ch === "<"))
          ? segment.slice(index)
          : null;
      const match =
        rest === null
          ? null
          : (atBoundary
              ? REDIRECTION_OPERATOR_AT_BOUNDARY_PATTERN
              : REDIRECTION_OPERATOR_AFTER_CLOSE_PATTERN
            ).exec(rest);
      if (match && rest !== null) {
        const op = match[0];
        // Preserve balanced `<path>` wrappers (e.g. `type <C:\work\file.ts>`)
        // while parsing real stream redirections (`>logs\out.txt`, `2>>logs\err.txt`, `2>&1`).
        const isBalancedAngleWrapper = op === "<" && /^<[^<>\s]+>(?=$|\s|[,;])/u.test(rest);
        if (!isBalancedAngleWrapper) {
          commandChunks.push(sliceCommandSourceText(source, chunkStart, index));
          let afterOp = index + op.length;
          if (!/&[0-9]$/u.test(op)) {
            while (afterOp < segment.length && /[ \t]/u.test(segment[afterOp]!)) {
              afterOp += 1;
            }
            const targetToken = readQuoteAwareToken(source, afterOp, { stopAtRedirection: true });
            if (targetToken !== null) {
              afterOp = targetToken.end;
              if (
                !targetToken.unterminated &&
                !targetToken.hasUnresolvedExpansion &&
                !/^&[0-9]+$/u.test(targetToken.raw) &&
                targetToken.decoded.length > 0
              ) {
                redirectionTargets.push(targetToken.decoded);
              }
            }
          }
          commandChunks.push({ text: " " });
          index = afterOp;
          chunkStart = index;
          continue;
        }
      }
    }
    index += 1;
  }

  commandChunks.push(sliceCommandSourceText(source, chunkStart));
  return {
    commandPart: trimCommandSourceText(concatCommandSourceTexts(commandChunks)),
    redirectionTargets,
  };
}

function decodeHostFlagValue(rawValue: CommandSourceText): {
  readonly value: string;
  readonly hasUnresolvedExpansion: boolean;
  readonly invalid: boolean;
} {
  const token = readQuoteAwareToken(rawValue, 0);
  if (token === null || token.unterminated) {
    return { value: "", hasUnresolvedExpansion: false, invalid: true };
  }
  const trailing = rawValue.text.slice(token.end).trim();
  if (trailing.length > 0) {
    return { value: "", hasUnresolvedExpansion: false, invalid: true };
  }
  return {
    value: token.decoded,
    hasUnresolvedExpansion: token.hasUnresolvedExpansion,
    invalid: false,
  };
}

function toWorkingDirectoryContext(
  decodedValue: string,
  hasUnresolvedExpansion: boolean,
): WorkingDirectoryContext {
  if (
    hasUnresolvedExpansion ||
    decodedValue.trim().length === 0 ||
    /^~(?:$|[\\/])/u.test(decodedValue)
  ) {
    return { kind: "unresolvable" };
  }
  return { kind: "literal", path: decodedValue };
}

function composeWorkingDirectoryContext(
  inherited: WorkingDirectoryContext | undefined,
  next: WorkingDirectoryContext,
): WorkingDirectoryContext {
  if (inherited === undefined) {
    return next;
  }
  if (next.kind === "unresolvable") {
    return next;
  }
  const parsedNext = parseOpenPath(next.path);
  if (parsedNext !== null && parsedNext.kind !== "relative") {
    return next;
  }
  if (inherited.kind === "unresolvable") {
    return inherited;
  }
  const trimmedBase = inherited.path.replace(/[\\/]+$/u, "");
  return {
    kind: "literal",
    path: trimmedBase.length > 0 ? `${trimmedBase}\\${next.path}` : next.path,
  };
}

function unwrapPowerShellHostSegment(
  rawOuterSegment: CommandSourceText,
  inheritedWorkingDirectory?: WorkingDirectoryContext,
  depth = 0,
):
  | { readonly kind: "invalid" }
  | { readonly kind: "segments"; readonly segments: ReadonlyArray<UnwrappedPowerShellSegment> } {
  const { commandPart: segment, redirectionTargets: outerRedirectionTargets } =
    splitOuterRedirections(rawOuterSegment);
  const outerRedirectionEntries: ReadonlyArray<UnwrappedPowerShellSegment> =
    outerRedirectionTargets.length > 0
      ? [
          {
            segment: { text: "" },
            ...(inheritedWorkingDirectory !== undefined
              ? { workingDirectory: inheritedWorkingDirectory }
              : {}),
            ...(depth > 0 ? { fromPowerShellHost: true } : {}),
            directRedirectionTargets: outerRedirectionTargets,
          },
        ]
      : [];

  const firstToken = readQuoteAwareToken(segment, 0);
  if (firstToken === null) {
    return { kind: "segments", segments: outerRedirectionEntries };
  }
  if (firstToken.unterminated) {
    return { kind: "invalid" };
  }

  let hostToken: QuoteAwareToken = firstToken;
  let invokedWithCallOperator = false;
  if (firstToken.raw === "&") {
    invokedWithCallOperator = true;
    const nextToken = readQuoteAwareToken(segment, firstToken.end);
    if (nextToken === null) {
      return { kind: "segments", segments: outerRedirectionEntries };
    }
    if (nextToken.unterminated) {
      return { kind: "invalid" };
    }
    hostToken = nextToken;
  } else if (
    firstToken.raw.startsWith("&") &&
    firstToken.raw.length > 1 &&
    !firstToken.raw.startsWith("&&")
  ) {
    invokedWithCallOperator = true;
    const nextToken = readQuoteAwareToken(segment, firstToken.start + 1);
    if (nextToken === null || nextToken.unterminated) {
      return { kind: "invalid" };
    }
    hostToken = nextToken;
  }

  if (!POWERSHELL_HOST_EXECUTABLE_PATTERN.test(hostToken.decoded)) {
    const passthrough = invokedWithCallOperator
      ? trimCommandSourceText(sliceCommandSourceText(segment, hostToken.start))
      : segment;
    return {
      kind: "segments",
      segments: [
        ...(passthrough.text.length > 0
          ? [
              {
                segment: passthrough,
                ...(inheritedWorkingDirectory !== undefined
                  ? { workingDirectory: inheritedWorkingDirectory }
                  : {}),
                ...(depth > 0 ? { fromPowerShellHost: true } : {}),
              },
            ]
          : []),
        ...outerRedirectionEntries,
      ],
    };
  }

  let cursor = hostToken.end;
  let workingDirectory: WorkingDirectoryContext | undefined = inheritedWorkingDirectory;
  const wrapInner = (
    rawSegments: ReadonlyArray<CommandSourceText>,
  ): ReadonlyArray<UnwrappedPowerShellSegment> => {
    const wrapped: Array<UnwrappedPowerShellSegment> = [];
    for (const rawInner of rawSegments) {
      if (depth < MAX_HOST_UNWRAP_DEPTH) {
        const nested = unwrapPowerShellHostSegment(rawInner, workingDirectory, depth + 1);
        if (nested.kind === "segments") {
          wrapped.push(...nested.segments);
        }
        continue;
      }
      const innerSplit = splitOuterRedirections(rawInner);
      if (innerSplit.commandPart.text.length > 0 || innerSplit.redirectionTargets.length > 0) {
        wrapped.push({
          segment: innerSplit.commandPart,
          fromPowerShellHost: true,
          ...(workingDirectory !== undefined ? { workingDirectory } : {}),
          ...(innerSplit.redirectionTargets.length > 0
            ? { directRedirectionTargets: innerSplit.redirectionTargets }
            : {}),
        });
      }
    }
    return wrapped;
  };

  while (cursor < segment.text.length) {
    const token = readQuoteAwareToken(segment, cursor);
    if (token === null) {
      return { kind: "segments", segments: outerRedirectionEntries };
    }
    if (token.unterminated) {
      return { kind: "invalid" };
    }
    if (!token.raw.startsWith("-")) {
      break;
    }
    const { flagName, attachedValue, attachedValueStart } = splitFlagAndAttachedValue(token.raw);
    if (POWERSHELL_HOST_COMMAND_FLAGS.has(flagName)) {
      const remainder =
        attachedValueStart !== undefined
          ? trimStartCommandSourceText(
              sliceCommandSourceText(segment, token.start + attachedValueStart),
            )
          : trimStartCommandSourceText(sliceCommandSourceText(segment, token.end));
      if (remainder.text.length === 0) {
        return { kind: "segments", segments: outerRedirectionEntries };
      }
      const firstQuote = remainder.text[0];
      if (firstQuote === '"' || firstQuote === "'") {
        const span = scanQuotedSpan(remainder.text, 0, remainder.outerExpanded);
        if (span.unterminated) {
          return { kind: "invalid" };
        }
        const decodedSource = makeCommandSourceText(span.decoded, span.decodedExpanded);
        const afterQuote = sliceCommandSourceText(remainder, span.end);
        const trailing = trimCommandSourceText(afterQuote);
        if (trailing.text.length === 0) {
          return {
            kind: "segments",
            segments: [
              ...wrapInner(splitTopLevelCommandSegments(decodedSource)),
              ...outerRedirectionEntries,
            ],
          };
        }
        if (!/^\s/u.test(afterQuote.text)) {
          return { kind: "invalid" };
        }
        return {
          kind: "segments",
          segments: [
            ...wrapInner(
              splitTopLevelCommandSegments(
                concatCommandSourceTexts([decodedSource, { text: " " }, trailing]),
              ),
            ),
            ...outerRedirectionEntries,
          ],
        };
      }
      return {
        kind: "segments",
        segments: [
          ...wrapInner(splitTopLevelCommandSegments(remainder)),
          ...outerRedirectionEntries,
        ],
      };
    }
    if (POWERSHELL_HOST_VALUE_FLAGS.has(flagName)) {
      cursor = token.end;
      let decodedValue: string;
      let valueHasExpansion: boolean;
      if (attachedValue !== undefined && attachedValueStart !== undefined) {
        const parsedAttached = decodeHostFlagValue(
          sliceCommandSourceText(segment, token.start + attachedValueStart, token.end),
        );
        if (parsedAttached.invalid) {
          return { kind: "invalid" };
        }
        decodedValue = parsedAttached.value;
        valueHasExpansion = parsedAttached.hasUnresolvedExpansion;
      } else {
        const valueToken = readQuoteAwareToken(segment, cursor);
        if (valueToken === null || valueToken.unterminated) {
          return { kind: "invalid" };
        }
        decodedValue = valueToken.decoded;
        valueHasExpansion = valueToken.hasUnresolvedExpansion;
        cursor = valueToken.end;
      }
      if (POWERSHELL_HOST_WORKING_DIRECTORY_FLAGS.has(flagName)) {
        workingDirectory = composeWorkingDirectoryContext(
          inheritedWorkingDirectory,
          toWorkingDirectoryContext(decodedValue, valueHasExpansion),
        );
      }
      continue;
    }
    if (POWERSHELL_HOST_BOOLEAN_FLAGS.has(flagName)) {
      cursor = token.end;
      continue;
    }
    break;
  }

  const remainder = trimCommandSourceText(sliceCommandSourceText(segment, cursor));
  return {
    kind: "segments",
    segments: [
      ...(remainder.text.length > 0 ? wrapInner([remainder]) : []),
      ...outerRedirectionEntries,
    ],
  };
}

function isPowerShellCmdletCommand(text: string): boolean {
  return POWERSHELL_PASCAL_CMDLET_PATTERN.test(text) || POWERSHELL_KNOWN_CMDLET_PATTERN.test(text);
}

function splitUnquotedCommaListItems(
  chars: ReadonlyArray<TokenChar>,
  isPowerShellCmdlet: boolean,
  inPowerShellArray: boolean,
): ReadonlyArray<ReadonlyArray<TokenChar>> {
  const items: Array<ReadonlyArray<TokenChar>> = [];
  let segmentStart = 0;
  let parenDepth = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const entry = chars[index]!;
    if (!entry.quoted) {
      if (entry.ch === "(") {
        parenDepth += 1;
        continue;
      }
      if (entry.ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        continue;
      }
    }
    if (parenDepth > 0 || entry.quoted) {
      continue;
    }
    const isStatementSeparator =
      inPowerShellArray && (entry.ch === ";" || entry.ch === "\n" || entry.ch === "\r");
    const isCommaSeparator = entry.ch === ",";
    if (!isStatementSeparator && !isCommaSeparator) {
      continue;
    }
    const segment = trimUnquotedWhitespace(chars.slice(segmentStart, index));
    if (isStatementSeparator) {
      if (segment.length > 0) {
        items.push(segment);
      }
      segmentStart = index + 1;
      continue;
    }
    const afterSeparator = trimUnquotedWhitespace(chars.slice(index + 1));
    const prev = segment.length > 0 ? segment[segment.length - 1] : undefined;
    const next = afterSeparator.length > 0 ? afterSeparator[0] : undefined;
    // Always split unquoted commas in PowerShell cmdlet argument lists
    // (`Get-Content -LiteralPath src\a.ts,src\b.ts`, `@('a.ts', 'b.ts')`). Outside
    // PowerShell cmdlets, preserve literal unquoted commas in filenames
    // (`type C:\work\a,b.ts`, `clang-format -i C:\work\a,b.ts`), while splitting
    // unquoted commas at explicit quote boundaries (`'a.ts','b.ts'`).
    const segmentWasWhollyQuoted =
      prev !== undefined && prev.quoted && segment.every((item) => item.quoted);
    const nextOpensQuoted = next !== undefined && next.quoted;
    const isQuotedBoundaryList =
      (prev !== undefined && prev.quoted && nextOpensQuoted) || segmentWasWhollyQuoted;
    if (isPowerShellCmdlet || inPowerShellArray || isQuotedBoundaryList) {
      if (segment.length > 0) {
        items.push(segment);
      }
      segmentStart = index + 1;
    }
  }
  if (segmentStart < chars.length) {
    const tail = trimUnquotedWhitespace(chars.slice(segmentStart));
    if (tail.length > 0) {
      items.push(tail);
    }
  }
  return items;
}

function decodePathCandidateTokens(
  rawChars: ReadonlyArray<TokenChar>,
  isPowerShellCmdlet: boolean,
  depth = 0,
): ReadonlyArray<string> {
  if (depth > MAX_GROUP_DECODE_DEPTH) {
    return [];
  }
  let chars = stripUnquotedOuterWrappers(rawChars);
  if (chars.length === 0) {
    return [];
  }
  if (!chars[0]!.quoted && chars[0]!.ch === "-") {
    const equalsIndex = chars.findIndex((entry) => !entry.quoted && entry.ch === "=");
    if (equalsIndex <= 0 || equalsIndex + 1 >= chars.length) {
      return [];
    }
    chars = stripUnquotedOuterWrappers(chars.slice(equalsIndex + 1));
  }
  let unwrappedPowerShellArray = false;
  if (
    chars.length >= 3 &&
    !chars[0]!.quoted &&
    chars[0]!.ch === "@" &&
    hasBalancedUnquotedOuterWrapper(chars.slice(1), "(", ")")
  ) {
    chars = trimUnquotedTrailingPunctuation(chars.slice(2, -1));
    unwrappedPowerShellArray = true;
  }
  const items = splitUnquotedCommaListItems(chars, isPowerShellCmdlet, unwrappedPowerShellArray);
  const results: string[] = [];
  for (const item of items) {
    if (unwrappedPowerShellArray || items.length > 1) {
      results.push(...decodePathCandidateTokens(item, isPowerShellCmdlet, depth + 1));
      continue;
    }
    const unwrapped = stripUnquotedOuterWrappers(item);
    if (
      unwrapped.some(
        (entry) =>
          entry.unresolvedExpansion === true ||
          (!entry.quoted && (entry.ch === "\n" || entry.ch === "\r")),
      )
    ) {
      continue;
    }
    const value = unwrapped
      .map((entry) => entry.ch)
      .join("")
      .trim();
    if (value.length > 0) {
      results.push(value);
    }
  }
  return results;
}

function isOpenableCommandPathToken(token: string): boolean {
  if (COMMAND_PATH_TOKEN_REJECT_PATTERN.test(token) || isTruncatedOpenPath(token)) {
    return false;
  }
  const colonSearchStart = WINDOWS_DRIVE_OPEN_PATH_PATTERN.test(token) ? 2 : 0;
  if (token.indexOf(":", colonSearchStart) >= 0) {
    return false;
  }
  return true;
}

function resolveWorkingDirectoryBase(
  workingDirectoryPath: string,
  workspaceRoot: string | undefined,
): Exclude<ParsedOpenPath, { readonly kind: "relative" }> | null {
  if (
    workingDirectoryPath.trim().length === 0 ||
    workingDirectoryPath.includes("\0") ||
    isTruncatedOpenPath(workingDirectoryPath)
  ) {
    return null;
  }
  const parsedDirect = parseOpenPath(workingDirectoryPath);
  if (parsedDirect !== null && parsedDirect.kind !== "relative") {
    return parsedDirect;
  }
  if (
    URL_SCHEME_OPEN_PATH_PATTERN.test(workingDirectoryPath) ||
    workingDirectoryPath.startsWith("\\") ||
    workingDirectoryPath.startsWith("/") ||
    /^[A-Za-z]:/u.test(workingDirectoryPath)
  ) {
    return null;
  }
  if (workspaceRoot === undefined || workspaceRoot.length === 0) {
    return null;
  }
  const parsedWorkspaceRoot = parseOpenPath(workspaceRoot);
  if (parsedWorkspaceRoot === null || parsedWorkspaceRoot.kind === "relative") {
    return null;
  }
  // Resolve relative directory targets (including `.`, `.\`, `App\..`, and `..`)
  // from the workspace directory itself; an empty normalized relative sequence
  // legitimately selects `workspaceRoot`.
  const combinedSegments = [...parsedWorkspaceRoot.segments];
  const rejectColon = parsedWorkspaceRoot.kind !== "posix";
  for (const part of workingDirectoryPath.split(/[\\/]+/u)) {
    if (part.length === 0 || part === ".") {
      continue;
    }
    if (part === "..") {
      if (combinedSegments.length === 0) {
        return null;
      }
      combinedSegments.pop();
      continue;
    }
    if (rejectColon && part.includes(":")) {
      return null;
    }
    combinedSegments.push(part);
  }
  return { ...parsedWorkspaceRoot, segments: combinedSegments };
}

function resolveOpenableTokenForSegment(
  token: string,
  workingDirectory: WorkingDirectoryContext | undefined,
  workspaceRoot: string | undefined,
): string | null {
  if (workingDirectory === undefined) {
    return resolveWorkspaceFilePath(token, workspaceRoot) !== null ? token : null;
  }
  const parsedToken = parseOpenPath(token);
  if (parsedToken !== null && parsedToken.kind !== "relative") {
    return resolveWorkspaceFilePath(token, workspaceRoot) !== null ? token : null;
  }
  if (
    workingDirectory.kind === "unresolvable" ||
    token.length === 0 ||
    token.includes("\0") ||
    isTruncatedOpenPath(token) ||
    token.startsWith("\\") ||
    token.startsWith("/") ||
    URL_SCHEME_OPEN_PATH_PATTERN.test(token) ||
    /^[A-Za-z]:/u.test(token)
  ) {
    return null;
  }

  const baseDir = resolveWorkingDirectoryBase(workingDirectory.path, workspaceRoot);
  if (baseDir === null) {
    return null;
  }

  const combinedSegments = [...baseDir.segments];
  const rejectColon = baseDir.kind !== "posix";
  let sawRelativeSegment = false;
  for (const part of token.split(/[\\/]+/u)) {
    if (part.length === 0 || part === ".") {
      continue;
    }
    sawRelativeSegment = true;
    if (part === "..") {
      if (combinedSegments.length === 0) {
        return null;
      }
      combinedSegments.pop();
      continue;
    }
    if (rejectColon && part.includes(":")) {
      return null;
    }
    combinedSegments.push(part);
  }
  if (!sawRelativeSegment) {
    return null;
  }

  const resolvedAgainstWorkingDir = formatParsedOpenPath({
    ...baseDir,
    segments: combinedSegments,
  });
  return resolveWorkspaceFilePath(resolvedAgainstWorkingDir, workspaceRoot);
}

export function extractOpenablePathTokens(
  text: string,
  workspaceRoot: string | undefined,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const paths: string[] = [];
  const admitToken = (token: string, workingDirectory: WorkingDirectoryContext | undefined) => {
    if (!token || token.startsWith("-") || !isOpenableCommandPathToken(token)) {
      return;
    }
    if (!token.includes("/") && !token.includes("\\") && !token.startsWith(".")) {
      return;
    }
    const openableToken = resolveOpenableTokenForSegment(token, workingDirectory, workspaceRoot);
    if (openableToken === null || seen.has(openableToken)) {
      return;
    }
    seen.add(openableToken);
    paths.push(openableToken);
  };

  for (const outerSegment of splitTopLevelCommandSegments({ text })) {
    const unwrapped = unwrapPowerShellHostSegment(outerSegment);
    if (unwrapped.kind === "invalid") {
      continue;
    }
    for (const {
      segment,
      workingDirectory,
      directRedirectionTargets,
      fromPowerShellHost,
    } of unwrapped.segments) {
      if (segment.text.length > 0) {
        const isPowerShellCmdlet = isPowerShellCmdletCommand(segment.text);
        const rejectUnresolvedExpansions = isPowerShellCmdlet || fromPowerShellHost === true;
        for (const candidate of tokenizeOpenablePathCandidates(
          segment,
          isPowerShellCmdlet,
          rejectUnresolvedExpansions,
        )) {
          for (const token of decodePathCandidateTokens(candidate, isPowerShellCmdlet)) {
            admitToken(token, workingDirectory);
          }
        }
      }
      if (directRedirectionTargets) {
        for (const target of directRedirectionTargets) {
          admitToken(target, workingDirectory);
        }
      }
    }
  }
  return paths.slice(0, 4);
}

export function extractOpenablePathTokensFromFields(
  fields: ReadonlyArray<string | null | undefined>,
  workspaceRoot: string | undefined,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const field of fields) {
    if (!field) {
      continue;
    }
    for (const token of extractOpenablePathTokens(field, workspaceRoot)) {
      if (seen.has(token)) {
        continue;
      }
      seen.add(token);
      paths.push(token);
      if (paths.length >= 4) {
        return paths;
      }
    }
  }
  return paths;
}
