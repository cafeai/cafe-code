import type {
  EnvironmentId,
  ScopedThreadRef,
  SubagentTabBehavior,
  ThreadId,
  WorkspaceDeskGroup,
  WorkspaceDeskLayout,
  WorkspaceDeskState,
} from "@cafecode/contracts";

import type { DraftId } from "./composerDraftStore";
import type { ThreadRouteTarget } from "./threadRoutes";

/** Desk state contains view identities only. Chat content, provider work, drafts,
 * attachments, and delivery queues remain owned by their existing stores. */
export interface DeskGroup {
  readonly id: string;
  readonly name: string;
  readonly tabs: readonly string[];
  readonly activeTabKey: string | null;
  /** The selected tab stays underneath this local, replaceable chat. In
   * particular, sending in this chat cannot accidentally keep a tab open. */
  readonly sidebarView?: Extract<ThreadRouteTarget, { kind: "server" }>;
  /** One temporary chat per pane. Excluded from saved navigation and history. */
  readonly previewTabKey?: string;
  /** Null inherits the pre-Desk global preference until this group is pinned
   * or unpinned explicitly. Never copy one pane's new preference to a sibling. */
  readonly sessionRailDocked: boolean | null;
  /** Local disclosure only. Absent on older layouts and on every new pane.
   * Never use this to change tab selection, focus or provider ownership. */
  readonly sidebarCollapsed?: true;
}

export type DeskLayout =
  | { readonly kind: "leaf"; readonly groupId: string }
  | {
      readonly kind: "split";
      readonly id: string;
      readonly axis: "x" | "y";
      readonly ratio: number;
      readonly children: readonly [DeskLayout, DeskLayout];
    };

export interface ClosedDeskTab {
  readonly tabKey: string;
  readonly groupId: string;
  readonly index: number;
}

export interface DeskState {
  readonly environmentId: EnvironmentId | null;
  readonly groups: Readonly<Record<string, DeskGroup>>;
  readonly targets: Readonly<Record<string, ThreadRouteTarget>>;
  readonly layout: DeskLayout;
  readonly activeGroupId: string;
  readonly focusedGroupId: string | null;
  readonly sidebarMode: "desk" | "projects";
  readonly closed: readonly ClosedDeskTab[];
  /** Kept server tabs explicitly pinned by the user, separate from favorites. */
  readonly pinnedSubagentKeys?: readonly string[];
  readonly nextId: number;
}

export type DeskEdge = "left" | "right" | "top" | "bottom";
export type DeskAction =
  | {
      readonly type: "open";
      readonly target: ThreadRouteTarget;
      readonly groupId?: string;
      /** Background first-send promotion must not select another editor. */
      readonly activate?: boolean;
      readonly preview?: boolean;
      readonly subagent?: SubagentTabBehavior | "pin";
    }
  | { readonly type: "unpinSubagent"; readonly key: string }
  | { readonly type: "syncSubagents"; readonly keys: ReadonlySet<string> }
  | { readonly type: "keepOpen"; readonly tabKey: string }
  | { readonly type: "dismissPreview"; readonly groupId: string }
  | { readonly type: "select"; readonly tabKey: string }
  | { readonly type: "activateGroup"; readonly groupId: string }
  | { readonly type: "close"; readonly tabKey: string }
  | { readonly type: "closeOthers"; readonly tabKey: string }
  | { readonly type: "closeRight"; readonly tabKey: string }
  | { readonly type: "moveRightToNewGroup"; readonly tabKey: string }
  | { readonly type: "closeGroup"; readonly groupId: string }
  | { readonly type: "closeAll" }
  | {
      readonly type: "clearIdle";
      readonly tabKeys: readonly string[];
      readonly dismissActiveDraft: boolean;
    }
  | { readonly type: "reopen" }
  | {
      readonly type: "move";
      readonly tabKey: string;
      readonly groupId: string;
      readonly index: number;
    }
  | {
      readonly type: "split";
      readonly tabKey: string;
      readonly targetGroupId: string;
      readonly edge: DeskEdge;
    }
  | { readonly type: "swapGroups"; readonly firstGroupId: string; readonly secondGroupId: string }
  | { readonly type: "merge"; readonly sourceGroupId: string; readonly targetGroupId: string }
  | { readonly type: "renameGroup"; readonly groupId: string; readonly name: string }
  | { readonly type: "resize"; readonly splitId: string; readonly ratio: number }
  | { readonly type: "focus"; readonly groupId: string | null }
  | { readonly type: "sidebarMode"; readonly mode: "desk" | "projects" }
  | { readonly type: "toggleSidebarGroup"; readonly groupId: string }
  | { readonly type: "sessionRail"; readonly groupId: string; readonly docked: boolean }
  | {
      readonly type: "promoteDraft";
      readonly draftId: DraftId;
      readonly threadRef: ScopedThreadRef;
    }
  /** Before the first turn starts, the server shell is only an alias of the
   * still-owned draft. The caller must verify its exact promotedTo binding. */
  | {
      readonly type: "retainDraft";
      readonly draftId: DraftId;
      readonly threadRef: ScopedThreadRef;
    }
  /** Call only after a complete authoritative shell/draft inventory is ready.
   * A failed connection or an unhydrated shell is NOT an empty inventory. */
  | { readonly type: "reconcile"; readonly targets: readonly ThreadRouteTarget[] };

export const DESK_LIMITS = {
  panes: 4,
  tabs: 256,
  closed: 20,
  idLength: 256,
  nameLength: 80,
  minRatio: 0.2,
  maxRatio: 0.8,
  persistedBytes: 256 * 1024,
} as const;

export function createDeskState(environmentId: EnvironmentId | null = null): DeskState {
  return {
    environmentId,
    groups: {
      g1: { id: "g1", name: "Main", tabs: [], activeTabKey: null, sessionRailDocked: null },
    },
    targets: {},
    layout: { kind: "leaf", groupId: "g1" },
    activeGroupId: "g1",
    focusedGroupId: null,
    // Upgrading does not replace the familiar project catalog before the user
    // has chosen Desk. Both modes share the same tab layout after that choice.
    sidebarMode: "projects",
    closed: [],
    nextId: 2,
  };
}

/** JSON tuples are collision-free even when an opaque id contains a colon.
 * These are local identity keys, never paths, provider ids, or authorization. */
export function deskTabKey(target: ThreadRouteTarget): string {
  return target.kind === "draft"
    ? `draft:${JSON.stringify(target.draftId)}`
    : `server:${JSON.stringify([target.threadRef.environmentId, target.threadRef.threadId])}`;
}

export function deskGroupIds(layout: DeskLayout): string[] {
  return layout.kind === "leaf" ? [layout.groupId] : layout.children.flatMap(deskGroupIds);
}

export function deskGroupForTab(state: DeskState, tabKey: string): DeskGroup | undefined {
  return Object.values(state.groups).find((group) => group.tabs.includes(tabKey));
}

/** Navigation, Focus and presence follow the chat on screen. Structural
 * operations such as drag, close and undo continue to use only real tabs. */
export function deskVisibleTarget(state: DeskState, group: DeskGroup | undefined) {
  return (
    group?.sidebarView ?? (group?.activeTabKey ? ownTarget(state, group.activeTabKey) : undefined)
  );
}

export function deskGroupForView(state: DeskState, key: string): DeskGroup | undefined {
  return (
    deskGroupForTab(state, key) ??
    Object.values(state.groups).find(
      (group) => group.sidebarView && deskTabKey(group.sidebarView) === key,
    )
  );
}

function withoutSidebarView(group: DeskGroup): DeskGroup {
  if (!group.sidebarView) return group;
  const { sidebarView: _view, ...rest } = group;
  return rest;
}

function withoutSidebarViews(state: DeskState, groupId?: string): DeskState {
  for (const group of Object.values(state.groups)) {
    if (group.sidebarView && (groupId === undefined || group.id === groupId)) {
      state = { ...state, groups: { ...state.groups, [group.id]: withoutSidebarView(group) } };
    }
  }
  return state;
}

function ownGroup(state: DeskState, id: string): DeskGroup | undefined {
  return Object.hasOwn(state.groups, id) ? state.groups[id] : undefined;
}

function ownTarget(state: DeskState, key: string): ThreadRouteTarget | undefined {
  return Object.hasOwn(state.targets, key) ? state.targets[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function containsControl(value: string, allowWhitespace: boolean): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code === 127 || (code < 32 && !(allowWhitespace && [9, 10, 13].includes(code))))
      return true;
  }
  return false;
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= DESK_LIMITS.idLength &&
    !containsControl(value, false)
  );
}

function cleanName(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length > DESK_LIMITS.nameLength * 2 ||
    containsControl(value, true)
  )
    return null;
  const name = value.replace(/\s+/gu, " ").trim();
  return name.length > 0 && name.length <= DESK_LIMITS.nameLength ? name : null;
}

/** Rebuild targets from known fields. localStorage is untrusted and must not
 * smuggle credentials, arbitrary properties, or another environment's ids. */
function decodeTarget(
  value: unknown,
  environmentId: EnvironmentId | null,
): ThreadRouteTarget | null {
  if (!isRecord(value) || environmentId === null) return null;
  if (value.kind === "draft" && validId(value.draftId)) {
    return { kind: "draft", draftId: value.draftId as DraftId };
  }
  if (
    value.kind !== "server" ||
    !isRecord(value.threadRef) ||
    value.threadRef.environmentId !== environmentId ||
    !validId(value.threadRef.threadId)
  )
    return null;
  return {
    kind: "server",
    threadRef: { environmentId, threadId: value.threadRef.threadId as ScopedThreadRef["threadId"] },
  };
}

function mapLayout(layout: DeskLayout, visit: (node: DeskLayout) => DeskLayout): DeskLayout {
  if (layout.kind === "leaf") return visit(layout);
  const first = mapLayout(layout.children[0], visit);
  const second = mapLayout(layout.children[1], visit);
  return visit(
    first === layout.children[0] && second === layout.children[1]
      ? layout
      : { ...layout, children: [first, second] },
  );
}

function withoutTab(group: DeskGroup, tabKey: string): DeskGroup {
  const index = group.tabs.indexOf(tabKey);
  const tabs = group.tabs.filter((key) => key !== tabKey);
  return {
    ...(group.previewTabKey === tabKey ? withoutPreviewMarker(group) : group),
    tabs,
    activeTabKey:
      group.activeTabKey === tabKey
        ? (tabs[Math.min(index, tabs.length - 1)] ?? null)
        : group.activeTabKey,
  };
}

function withoutPreviewMarker(group: DeskGroup): DeskGroup {
  const { previewTabKey: _preview, ...kept } = group;
  return kept;
}

function keepTab(state: DeskState, tabKey: string): DeskState {
  const group = deskGroupForTab(state, tabKey);
  return group?.previewTabKey === tabKey
    ? { ...state, groups: { ...state.groups, [group.id]: withoutPreviewMarker(group) } }
    : state;
}

/** Replacement keeps the destination pane, even when its only tab was a preview. */
function dismissPreview(state: DeskState, groupId: string): DeskState {
  const group = ownGroup(state, groupId);
  return group?.previewTabKey
    ? pruneTargets({
        ...state,
        groups: { ...state.groups, [group.id]: withoutTab(group, group.previewTabKey) },
      })
    : state;
}

function withTab(group: DeskGroup, tabKey: string, index: number): DeskGroup {
  return {
    ...withoutSidebarView(group),
    tabs: [...group.tabs.slice(0, index), tabKey, ...group.tabs.slice(index)],
    activeTabKey: tabKey,
  };
}

/** Empty groups collapse; the final empty Main-like group remains an opening
 * surface. Focus follows the actual surviving group, never a detached leaf. */
function collapseEmpty(state: DeskState, groupId: string): DeskState {
  const group = ownGroup(state, groupId);
  if (
    !group ||
    group.sidebarView ||
    group.tabs.length > 0 ||
    Object.keys(state.groups).length === 1
  )
    return state;
  let replacement: string | null = null;
  const layout = mapLayout(state.layout, (node) => {
    if (node.kind !== "split") return node;
    const [first, second] = node.children;
    if (first.kind === "leaf" && first.groupId === groupId) {
      replacement = deskGroupIds(second)[0] ?? null;
      return second;
    }
    if (second.kind === "leaf" && second.groupId === groupId) {
      replacement = deskGroupIds(first)[0] ?? null;
      return first;
    }
    return node;
  });
  const groups = { ...state.groups };
  delete groups[groupId];
  const fallback = replacement ?? deskGroupIds(layout)[0]!;
  return {
    ...state,
    groups,
    layout,
    activeGroupId: state.activeGroupId === groupId ? fallback : state.activeGroupId,
    focusedGroupId: state.focusedGroupId === groupId ? fallback : state.focusedGroupId,
  };
}

/** Keep target metadata only while open or in the bounded reopen history. */
function pruneTargets(state: DeskState): DeskState {
  const retained = new Set(Object.values(state.groups).flatMap((group) => group.tabs));
  // A closed chat can remain in undo history. Its old pin cannot survive
  // closure or be inherited by an alias during a draft identity change.
  if (state.pinnedSubagentKeys) {
    const pins = state.pinnedSubagentKeys.filter((key) => retained.has(key));
    if (!pins.length || pins.length !== state.pinnedSubagentKeys.length) {
      const { pinnedSubagentKeys: _pins, ...rest } = state;
      state = pins.length ? { ...rest, pinnedSubagentKeys: pins } : rest;
    }
  }
  for (const entry of state.closed) retained.add(entry.tabKey);
  const entries = Object.entries(state.targets).filter(([key]) => retained.has(key));
  return entries.length === Object.keys(state.targets).length
    ? state
    : { ...state, targets: Object.fromEntries(entries) };
}

function selectTab(state: DeskState, tabKey: string): DeskState {
  let group = deskGroupForTab(state, tabKey);
  if (!group) return state;
  if (group.sidebarView) {
    state = withoutSidebarViews(state, group.id);
    group = ownGroup(state, group.id)!;
  }
  if (group.previewTabKey && group.previewTabKey !== tabKey) {
    state = dismissPreview(state, group.id);
    group = ownGroup(state, group.id)!;
  }
  const focusedGroupId = state.focusedGroupId === null ? null : group.id;
  if (
    group.activeTabKey === tabKey &&
    state.activeGroupId === group.id &&
    state.focusedGroupId === focusedGroupId
  )
    return state;
  return {
    ...state,
    activeGroupId: group.id,
    focusedGroupId,
    groups:
      group.activeTabKey === tabKey
        ? state.groups
        : { ...state.groups, [group.id]: { ...group, activeTabKey: tabKey } },
  };
}

function closeTabs(state: DeskState, keys: readonly string[], remember = true): DeskState {
  let next = state;
  for (const tabKey of keys) {
    const group = deskGroupForTab(next, tabKey);
    if (!group) continue;
    const closed = next.closed.filter((entry) => entry.tabKey !== tabKey);
    if (remember && group.previewTabKey !== tabKey)
      closed.push({ tabKey, groupId: group.id, index: group.tabs.indexOf(tabKey) });
    next = collapseEmpty(
      {
        ...next,
        groups: { ...next.groups, [group.id]: withoutTab(group, tabKey) },
        closed: closed.slice(-DESK_LIMITS.closed),
      },
      group.id,
    );
  }
  return pruneTargets(next);
}

/** The menu and reducer share the pane budget. Moving a sole tab to another
 * pane's edge replaces its old pane and is still legal at the limit. Splitting
 * within one pane always needs both a surviving tab and a free pane slot. */
export function canSplitDeskGroup(
  state: DeskState,
  source: DeskGroup,
  target: DeskGroup = source,
): boolean {
  return (
    source.tabs.length > 0 &&
    (source.tabs.length === 1
      ? source.id !== target.id &&
        (!source.sidebarView || Object.keys(state.groups).length < DESK_LIMITS.panes)
      : Object.keys(state.groups).length < DESK_LIMITS.panes) &&
    Number.isSafeInteger(state.nextId) &&
    state.nextId > 0 &&
    // The incremented counter must still be accepted on the next restore.
    state.nextId + 1 < 1_000_000_000 &&
    !Object.hasOwn(state.groups, `g${state.nextId}`)
  );
}

function replaceTargetIdentity(
  state: DeskState,
  source: ThreadRouteTarget,
  destination: ThreadRouteTarget,
): DeskState {
  const previousTarget = decodeTarget(source, state.environmentId);
  const target = decodeTarget(destination, state.environmentId);
  if (!previousTarget || !target) return state;
  const oldKey = deskTabKey(previousTarget);
  if (!ownTarget(state, oldKey)) return state;
  const newKey = deskTabKey(target);
  const existing = deskGroupForTab(state, newKey);
  const oldGroup = deskGroupForTab(state, oldKey);
  let next = state;
  if (existing && oldGroup) {
    // A deep link or restored layout can expose both names of a draft/server
    // transition. Keep the destination's existing location, whether the draft
    // still owns initialization or the server has accepted its first turn.
    // Rewriting both open tabs and reopen history prevents a second owner.
    next = closeTabs(keepTab(state, newKey), [oldKey], false);
    if (oldGroup.activeTabKey === oldKey && state.activeGroupId === oldGroup.id)
      next = selectTab(next, newKey);
  } else if (oldGroup) {
    next = {
      ...state,
      groups: {
        ...state.groups,
        [oldGroup.id]: {
          ...withoutPreviewMarker(oldGroup),
          tabs: oldGroup.tabs.map((key) => (key === oldKey ? newKey : key)),
          activeTabKey: oldGroup.activeTabKey === oldKey ? newKey : oldGroup.activeTabKey,
        },
      },
    };
  }
  const open = new Set(Object.values(next.groups).flatMap((group) => group.tabs));
  const closed: ClosedDeskTab[] = [];
  for (const entry of next.closed) {
    const tabKey = entry.tabKey === oldKey ? newKey : entry.tabKey;
    if (open.has(tabKey)) continue;
    const previous = closed.findIndex((item) => item.tabKey === tabKey);
    if (previous >= 0) closed.splice(previous, 1);
    closed.push({ ...entry, tabKey });
  }
  return pruneTargets({ ...next, targets: { ...next.targets, [newKey]: target }, closed });
}

/** Retire a tab without archiving its thread, affecting provider activity or
 * populating undo history. Preserve what each pane is currently displaying. */
function returnToSidebar(state: DeskState, key: string): DeskState {
  const group = deskGroupForTab(state, key);
  const target = ownTarget(state, key);
  if (!group || target?.kind !== "server") return state;
  if (!group.sidebarView && group.activeTabKey === key) {
    state = {
      ...state,
      groups: { ...state.groups, [group.id]: { ...group, sidebarView: target } },
    };
  }
  return closeTabs(state, [key], false);
}

/** Pure transitions never stop/archive/delete a thread, submit input, or clear
 * its composer. Opening an already-open identity selects its existing pane. */
export function reduceDesk(state: DeskState, action: DeskAction): DeskState {
  switch (action.type) {
    case "syncSubagents": {
      // The caller supplies only members of resolved, live groups. Avoid
      // guessing from names, provider types or orphaned parent IDs on upgrade.
      const pinned = new Set(state.pinnedSubagentKeys);
      for (const group of Object.values(state.groups)) {
        for (const key of group.tabs) {
          if (action.keys.has(key) && !pinned.has(key)) state = returnToSidebar(state, key);
        }
      }
      return state;
    }
    case "unpinSubagent":
      return state.pinnedSubagentKeys?.includes(action.key)
        ? returnToSidebar(state, action.key)
        : state;
    case "open": {
      const target = decodeTarget(action.target, state.environmentId);
      let group = ownGroup(state, action.groupId ?? state.activeGroupId);
      if (!target || !group) return state;
      const tabKey = deskTabKey(target);
      const owner = deskGroupForView(state, tabKey);
      const pinned = state.pinnedSubagentKeys?.includes(tabKey);
      if (
        owner?.sidebarView &&
        deskTabKey(owner.sidebarView) === tabKey &&
        action.activate === false
      )
        return state;
      if (target.kind === "server" && action.activate !== false) {
        // Never mount the same child in two panes. A repeated click activates
        // its current pane, even if the request came from a different group.
        if (owner) group = owner;
        if (action.subagent === "sidebar" && !pinned) {
          if (group.tabs.includes(tabKey)) {
            state = returnToSidebar(state, tabKey);
            group = ownGroup(state, group.id)!;
          }
          if (
            group.sidebarView &&
            deskTabKey(group.sidebarView) === tabKey &&
            state.activeGroupId === group.id
          )
            return state;
          return {
            ...state,
            groups: { ...state.groups, [group.id]: { ...group, sidebarView: target } },
            activeGroupId: group.id,
            focusedGroupId: state.focusedGroupId === null ? null : group.id,
          };
        }
        if (action.subagent === "pin" && !pinned) {
          // Let ordinary tab admission enforce the size budget first. A
          // rejected pin must leave the temporary conversation intact.
          const next = reduceDesk(state, { type: "open", target, groupId: group.id });
          if (!deskGroupForTab(next, tabKey)) return state;
          return { ...next, pinnedSubagentKeys: [...(next.pinnedSubagentKeys ?? []), tabKey] };
        }
      }
      const preview =
        (action.subagent ? action.subagent === "preview" : action.preview === true) &&
        target.kind === "server" &&
        action.activate !== false;
      if (deskGroupForTab(state, tabKey)) {
        const next = preview ? state : keepTab(state, tabKey);
        return action.activate === false ? next : selectTab(next, tabKey);
      }
      if (
        Object.values(state.groups).reduce((count, item) => count + item.tabs.length, 0) -
          (action.activate !== false && group.previewTabKey ? 1 : 0) >=
        DESK_LIMITS.tabs
      )
        return state;
      const index = group.previewTabKey
        ? group.tabs.indexOf(group.previewTabKey)
        : group.tabs.length;
      if (action.activate !== false) {
        state = dismissPreview(state, group.id);
        group = ownGroup(state, group.id)!;
      }
      return {
        ...state,
        groups: {
          ...state.groups,
          [group.id]: {
            ...withTab(group, tabKey, preview ? index : group.tabs.length),
            ...(preview ? { previewTabKey: tabKey } : {}),
            ...(action.activate === false
              ? {
                  activeTabKey: group.activeTabKey ?? tabKey,
                  ...(group.sidebarView ? { sidebarView: group.sidebarView } : {}),
                }
              : {}),
          },
        },
        targets: { ...state.targets, [tabKey]: target },
        activeGroupId: action.activate === false ? state.activeGroupId : group.id,
        focusedGroupId:
          action.activate === false || state.focusedGroupId === null
            ? state.focusedGroupId
            : group.id,
        closed: state.closed.filter((entry) => entry.tabKey !== tabKey),
      };
    }
    case "keepOpen":
      return keepTab(state, action.tabKey);
    case "dismissPreview":
      return dismissPreview(withoutSidebarViews(state, action.groupId), action.groupId);
    case "select":
      return selectTab(state, action.tabKey);
    case "activateGroup": {
      if (!ownGroup(state, action.groupId) || state.activeGroupId === action.groupId) return state;
      return {
        ...state,
        activeGroupId: action.groupId,
        focusedGroupId: state.focusedGroupId === null ? null : action.groupId,
      };
    }
    case "close":
      return closeTabs(state, [action.tabKey]);
    case "clearIdle":
      return closeTabs(state, action.tabKeys);
    case "closeOthers":
    case "closeRight": {
      const group = deskGroupForTab(state, action.tabKey);
      if (!group) return state;
      const keys =
        action.type === "closeOthers"
          ? group.tabs.filter((key) => key !== action.tabKey)
          : group.tabs.slice(group.tabs.indexOf(action.tabKey) + 1);
      return closeTabs(state, keys);
    }
    case "closeGroup":
      return collapseEmpty(
        closeTabs(
          withoutSidebarViews(state, action.groupId),
          ownGroup(state, action.groupId)?.tabs ?? [],
        ),
        action.groupId,
      );
    case "closeAll":
      state = closeTabs(
        withoutSidebarViews(state),
        deskGroupIds(state.layout).flatMap((id) => ownGroup(state, id)?.tabs ?? []),
      );
      for (const id of deskGroupIds(state.layout)) state = collapseEmpty(state, id);
      return state;
    case "reopen": {
      const entry = state.closed.at(-1);
      const target = entry ? ownTarget(state, entry.tabKey) : undefined;
      if (!entry || !target) return state;
      const group = ownGroup(state, entry.groupId) ?? ownGroup(state, state.activeGroupId)!;
      const next = reduceDesk(state, { type: "open", target, groupId: group.id });
      return reduceDesk(next, {
        type: "move",
        tabKey: entry.tabKey,
        groupId: group.id,
        index: Math.min(entry.index, ownGroup(next, group.id)!.tabs.length - 1),
      });
    }
    case "move": {
      let source = deskGroupForTab(state, action.tabKey);
      let target = ownGroup(state, action.groupId);
      if (
        !source ||
        !target ||
        !Number.isInteger(action.index) ||
        action.index < 0 ||
        action.index > target.tabs.length - (source.id === target.id ? 1 : 0)
      )
        return state;
      if (source.id === target.id && source.tabs.indexOf(action.tabKey) === action.index)
        return selectTab(keepTab(state, action.tabKey), action.tabKey);
      let index = action.index;
      if (target.previewTabKey && target.previewTabKey !== action.tabKey) {
        // The dragged chat becomes selected. Dismiss the destination's old
        // preview and translate the insertion slot without reordering kept tabs.
        const previewIndex = target.tabs
          .filter((key) => key !== action.tabKey)
          .indexOf(target.previewTabKey);
        if (previewIndex < index) index -= 1;
        state = dismissPreview(state, target.id);
        source = deskGroupForTab(state, action.tabKey)!;
        target = ownGroup(state, target.id)!;
      }
      const remaining = withoutTab(source, action.tabKey);
      const next = collapseEmpty(
        {
          ...state,
          groups: {
            ...state.groups,
            [source.id]: remaining,
            [target.id]: withTab(
              source.id === target.id ? remaining : target,
              action.tabKey,
              index,
            ),
          },
          activeGroupId: target.id,
          focusedGroupId: state.focusedGroupId === null ? null : target.id,
        },
        source.id,
      );
      return next;
    }
    case "moveRightToNewGroup":
    case "split": {
      const source = deskGroupForTab(state, action.tabKey);
      const moveRight = action.type === "moveRightToNewGroup";
      const target = moveRight ? source : ownGroup(state, action.targetGroupId);
      const edge = moveRight ? "right" : action.edge;
      if (
        !source ||
        !target ||
        !["left", "right", "top", "bottom"].includes(edge) ||
        !canSplitDeskGroup(state, source, target)
      )
        return state;

      // Partition the captured strip once. Dispatching one move per tab would
      // publish partial layouts, change the selection and risk losing previews.
      const boundary = source.tabs.indexOf(action.tabKey) + 1;
      const tabs = moveRight ? source.tabs.slice(boundary) : [action.tabKey];
      if (!tabs.length) return state;
      const movedActive =
        source.activeTabKey !== null && tabs.includes(source.activeTabKey)
          ? source.activeTabKey
          : null;
      // An explicitly moved preview becomes a kept tab, just like Split right.
      // A preview that stayed on the left remains temporary in its own pane.
      const remaining = moveRight
        ? {
            ...(source.previewTabKey && tabs.includes(source.previewTabKey)
              ? withoutPreviewMarker(source)
              : source),
            tabs: source.tabs.slice(0, boundary),
            activeTabKey: movedActive === null ? source.activeTabKey : action.tabKey,
          }
        : withoutTab(source, action.tabKey);
      const id = `g${state.nextId}`;
      const usedNames = new Set(Object.values(state.groups).map((group) => group.name));
      let suffix = 2;
      while (usedNames.has(`Group ${suffix}`)) suffix += 1;
      const group: DeskGroup = {
        id,
        name: `Group ${suffix}`,
        tabs,
        activeTabKey: movedActive ?? tabs[0]!,
        sessionRailDocked: source.sessionRailDocked,
      };
      const layout = mapLayout(state.layout, (node) => {
        if (node.kind !== "leaf" || node.groupId !== target.id) return node;
        const newLeaf: DeskLayout = { kind: "leaf", groupId: id };
        return {
          kind: "split",
          id: `s${state.nextId}`,
          axis: edge === "left" || edge === "right" ? "x" : "y",
          ratio: 0.5,
          children: edge === "left" || edge === "top" ? [newLeaf, node] : [node, newLeaf],
        };
      });
      return collapseEmpty(
        {
          ...state,
          layout,
          groups: { ...state.groups, [source.id]: remaining, [id]: group },
          activeGroupId: id,
          focusedGroupId: state.focusedGroupId === null ? null : id,
          nextId: state.nextId + 1,
        },
        source.id,
      );
    }
    case "swapGroups": {
      if (
        action.firstGroupId === action.secondGroupId ||
        !ownGroup(state, action.firstGroupId) ||
        !ownGroup(state, action.secondGroupId)
      )
        return state;
      return {
        ...state,
        layout: mapLayout(state.layout, (node) =>
          node.kind !== "leaf"
            ? node
            : node.groupId === action.firstGroupId
              ? { ...node, groupId: action.secondGroupId }
              : node.groupId === action.secondGroupId
                ? { ...node, groupId: action.firstGroupId }
                : node,
        ),
      };
    }
    case "merge": {
      const source = ownGroup(state, action.sourceGroupId);
      const target = ownGroup(state, action.targetGroupId);
      if (!source || !target || source.id === target.id) return state;
      return collapseEmpty(
        {
          ...state,
          groups: {
            ...state.groups,
            [source.id]: { ...withoutSidebarView(source), tabs: [], activeTabKey: null },
            [target.id]: {
              ...withoutPreviewMarker(target),
              tabs: [...target.tabs, ...source.tabs],
              activeTabKey: target.activeTabKey ?? source.activeTabKey,
            },
          },
          activeGroupId: state.activeGroupId === source.id ? target.id : state.activeGroupId,
          focusedGroupId: state.focusedGroupId === source.id ? target.id : state.focusedGroupId,
        },
        source.id,
      );
    }
    case "renameGroup": {
      const group = ownGroup(state, action.groupId);
      const name = cleanName(action.name);
      return !group || name === null || name === group.name
        ? state
        : { ...state, groups: { ...state.groups, [group.id]: { ...group, name } } };
    }
    case "resize": {
      if (!Number.isFinite(action.ratio)) return state;
      const ratio = Math.max(DESK_LIMITS.minRatio, Math.min(DESK_LIMITS.maxRatio, action.ratio));
      const layout = mapLayout(state.layout, (node) =>
        node.kind === "split" && node.id === action.splitId && node.ratio !== ratio
          ? { ...node, ratio }
          : node,
      );
      return layout === state.layout ? state : { ...state, layout };
    }
    case "focus":
      return action.groupId === state.focusedGroupId ||
        (action.groupId !== null && !ownGroup(state, action.groupId))
        ? state
        : {
            ...state,
            focusedGroupId: action.groupId,
            activeGroupId: action.groupId ?? state.activeGroupId,
          };
    case "sidebarMode":
      return action.mode === state.sidebarMode || !["desk", "projects"].includes(action.mode)
        ? state
        : { ...state, sidebarMode: action.mode };
    case "toggleSidebarGroup": {
      const group = ownGroup(state, action.groupId);
      if (!group) return state;
      // Keep the canonical expanded form identical to existing version 1
      // records. Removing a group also discards its preference automatically.
      const next = { ...group };
      if (next.sidebarCollapsed) delete next.sidebarCollapsed;
      else next.sidebarCollapsed = true;
      return { ...state, groups: { ...state.groups, [group.id]: next } };
    }
    case "sessionRail": {
      const group = ownGroup(state, action.groupId);
      return !group ||
        typeof action.docked !== "boolean" ||
        group.sessionRailDocked === action.docked
        ? state
        : {
            ...state,
            groups: { ...state.groups, [group.id]: { ...group, sessionRailDocked: action.docked } },
          };
    }
    case "promoteDraft":
      return replaceTargetIdentity(
        state,
        { kind: "draft", draftId: action.draftId },
        { kind: "server", threadRef: action.threadRef },
      );
    case "retainDraft":
      return replaceTargetIdentity(
        state,
        { kind: "server", threadRef: action.threadRef },
        { kind: "draft", draftId: action.draftId },
      );
    case "reconcile": {
      const known = new Set(
        action.targets.flatMap((value) => {
          const target = decodeTarget(value, state.environmentId);
          return target ? [deskTabKey(target)] : [];
        }),
      );
      for (const group of Object.values(state.groups)) {
        if (group.sidebarView && !known.has(deskTabKey(group.sidebarView))) {
          state = collapseEmpty(withoutSidebarViews(state, group.id), group.id);
        }
      }
      const stale = Object.values(state.groups)
        .flatMap((group) => group.tabs)
        .filter((key) => !known.has(key));
      const next = closeTabs(state, stale, false);
      const closed = next.closed.filter((entry) => known.has(entry.tabKey));
      return closed.length === next.closed.length ? next : pruneTargets({ ...next, closed });
    }
    default:
      return state;
  }
}

/**
 * How opened chats join the Desk.
 *
 * - `tabs`: the normal model described above.
 * - `single`: Desk and chat tabs are both off. With no visible tab strip or
 *   open-chat list there is nowhere to see or close accumulated tabs, so a chat
 *   is never made permanent: ordinary opens reuse the group's temporary preview
 *   slot (excluded from saved layouts and reopen history), Keep open is a
 *   no-op, and a selected first-send result becomes that slot once promotion
 *   has moved it to its server identity.
 *
 * Only permanence changes. Draft ownership, draft editors, draft tabs and tabs
 * the user already kept are untouched, and nothing here stops, archives,
 * deletes or submits anything.
 */
export type DeskOpenPolicy = "tabs" | "single";

export function resolveDeskOpenPolicy(settings: {
  readonly deskEnabled: boolean;
  readonly showDeskTabs: boolean;
}): DeskOpenPolicy {
  return settings.deskEnabled || settings.showDeskTabs ? "tabs" : "single";
}

export function reduceDeskWithPolicy(
  state: DeskState,
  action: DeskAction,
  policy: DeskOpenPolicy,
): DeskState {
  if (policy === "tabs") return reduceDesk(state, action);
  switch (action.type) {
    case "keepOpen":
      return state;
    case "open":
      // Background (activate: false) opens cannot be previews; they keep the
      // ordinary rule so an off-screen first send still has a pane to land in.
      return reduceDesk(
        state,
        action.target.kind === "server" && action.activate !== false
          ? {
              ...action,
              preview: true,
              ...(action.subagent && action.subagent !== "sidebar"
                ? { subagent: "preview" as const }
                : {}),
            }
          : action,
      );
    case "promoteDraft": {
      const serverKey = deskTabKey({ kind: "server", threadRef: action.threadRef });
      // An identity that was already open (a deep link exposing both names)
      // keeps whatever permanence the user gave it.
      if (deskGroupForTab(state, serverKey)) return reduceDesk(state, action);
      const next = reduceDesk(state, action);
      const group = deskGroupForTab(next, serverKey);
      if (
        !group ||
        group.previewTabKey ||
        group.activeTabKey !== serverKey ||
        next.activeGroupId !== group.id
      )
        return next;
      return {
        ...next,
        groups: { ...next.groups, [group.id]: { ...group, previewTabKey: serverKey } },
      };
    }
    default:
      return reduceDesk(state, action);
  }
}

/** Versioned, bounded parser. A malformed layout is rejected as a whole: partial
 * graph repair can move a chat into the wrong pane or accidentally duplicate its
 * mounted runtime. A cold/invalid profile safely starts with an empty Desk. */
export function hydrateDesk(raw: string | null, environmentId: EnvironmentId): DeskState {
  const fallback = createDeskState(environmentId);
  if (
    !raw ||
    raw.length > DESK_LIMITS.persistedBytes ||
    new TextEncoder().encode(raw).byteLength > DESK_LIMITS.persistedBytes
  )
    return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.desk)) return fallback;
    const value = parsed.desk;
    if (
      value.environmentId !== environmentId ||
      !isRecord(value.groups) ||
      !isRecord(value.targets) ||
      !Array.isArray(value.closed) ||
      value.closed.length > DESK_LIMITS.closed ||
      !Number.isSafeInteger(value.nextId) ||
      (value.nextId as number) < 2 ||
      (value.nextId as number) >= 1_000_000_000 ||
      !["desk", "projects"].includes(value.sidebarMode as string)
    )
      return fallback;
    const targetEntries = Object.entries(value.targets);
    if (targetEntries.length > DESK_LIMITS.tabs + DESK_LIMITS.closed) return fallback;
    const targets: Record<string, ThreadRouteTarget> = {};
    for (const [key, input] of targetEntries) {
      const target = decodeTarget(input, environmentId);
      if (!target || deskTabKey(target) !== key) return fallback;
      targets[key] = target;
    }
    const groupEntries = Object.entries(value.groups);
    if (groupEntries.length < 1 || groupEntries.length > DESK_LIMITS.panes) return fallback;
    const groups: Record<string, DeskGroup> = {};
    const open = new Set<string>();
    let greatestId = 1;
    for (const [id, input] of groupEntries) {
      if (
        !/^g[1-9]\d{0,8}$/u.test(id) ||
        !isRecord(input) ||
        input.id !== id ||
        !Array.isArray(input.tabs) ||
        input.tabs.length > DESK_LIMITS.tabs ||
        (input.tabs.length === 0 && groupEntries.length > 1)
      )
        return fallback;
      const name = cleanName(input.name);
      if (name === null) return fallback;
      const tabs: string[] = [];
      for (const key of input.tabs) {
        if (typeof key !== "string" || !Object.hasOwn(targets, key) || open.has(key))
          return fallback;
        open.add(key);
        tabs.push(key);
      }
      if (
        open.size > DESK_LIMITS.tabs ||
        (tabs.length === 0
          ? input.activeTabKey !== null
          : typeof input.activeTabKey !== "string" || !tabs.includes(input.activeTabKey))
      )
        return fallback;
      if (
        input.sessionRailDocked !== undefined &&
        input.sessionRailDocked !== null &&
        typeof input.sessionRailDocked !== "boolean"
      )
        return fallback;
      groups[id] = {
        id,
        name,
        tabs,
        activeTabKey: input.activeTabKey as string | null,
        // An unknown preference must never hide a pane or discard its tabs.
        ...(input.sidebarCollapsed === true ? { sidebarCollapsed: true } : {}),
        sessionRailDocked:
          typeof input.sessionRailDocked === "boolean" ? input.sessionRailDocked : null,
      };
      greatestId = Math.max(greatestId, Number(id.slice(1)));
    }
    // Treat legacy layouts as having no explicit pins. Ignore an invalid
    // annotation as a whole without discarding unrelated tabs or panes.
    const pins = value.pinnedSubagentKeys;
    const pinnedSubagentKeys =
      Array.isArray(pins) &&
      pins.length <= open.size &&
      pins.every(
        (key): key is string =>
          typeof key === "string" && open.has(key) && targets[key]?.kind === "server",
      ) &&
      new Set(pins).size === pins.length
        ? pins
        : [];
    const leaves = new Set<string>();
    const splits = new Set<string>();
    let nodes = 0;
    const decodeLayout = (input: unknown, depth: number): DeskLayout | null => {
      nodes += 1;
      if (!isRecord(input) || nodes > DESK_LIMITS.panes * 2 - 1 || depth >= DESK_LIMITS.panes)
        return null;
      if (input.kind === "leaf") {
        if (
          typeof input.groupId !== "string" ||
          !Object.hasOwn(groups, input.groupId) ||
          leaves.has(input.groupId)
        )
          return null;
        leaves.add(input.groupId);
        return { kind: "leaf", groupId: input.groupId };
      }
      if (
        input.kind !== "split" ||
        typeof input.id !== "string" ||
        !/^s[1-9]\d{0,8}$/u.test(input.id) ||
        splits.has(input.id) ||
        (input.axis !== "x" && input.axis !== "y") ||
        typeof input.ratio !== "number" ||
        !Number.isFinite(input.ratio) ||
        input.ratio < DESK_LIMITS.minRatio ||
        input.ratio > DESK_LIMITS.maxRatio ||
        !Array.isArray(input.children) ||
        input.children.length !== 2
      )
        return null;
      splits.add(input.id);
      greatestId = Math.max(greatestId, Number(input.id.slice(1)));
      const first = decodeLayout(input.children[0], depth + 1);
      const second = decodeLayout(input.children[1], depth + 1);
      return first && second
        ? {
            kind: "split",
            id: input.id,
            axis: input.axis,
            ratio: input.ratio,
            children: [first, second],
          }
        : null;
    };
    const layout = decodeLayout(value.layout, 0);
    if (
      !layout ||
      leaves.size !== groupEntries.length ||
      (value.nextId as number) <= greatestId ||
      typeof value.activeGroupId !== "string" ||
      !Object.hasOwn(groups, value.activeGroupId) ||
      (value.focusedGroupId !== null &&
        (typeof value.focusedGroupId !== "string" || !Object.hasOwn(groups, value.focusedGroupId)))
    )
      return fallback;
    const closed: ClosedDeskTab[] = [];
    const closedKeys = new Set<string>();
    for (const entry of value.closed) {
      if (
        !isRecord(entry) ||
        typeof entry.tabKey !== "string" ||
        !Object.hasOwn(targets, entry.tabKey) ||
        open.has(entry.tabKey) ||
        closedKeys.has(entry.tabKey) ||
        typeof entry.groupId !== "string" ||
        !/^g[1-9]\d{0,8}$/u.test(entry.groupId) ||
        !Number.isInteger(entry.index) ||
        (entry.index as number) < 0 ||
        (entry.index as number) >= DESK_LIMITS.tabs
      )
        return fallback;
      closedKeys.add(entry.tabKey);
      closed.push({ tabKey: entry.tabKey, groupId: entry.groupId, index: entry.index as number });
    }
    return pruneTargets({
      environmentId,
      groups,
      targets,
      layout,
      activeGroupId: value.activeGroupId,
      focusedGroupId: value.focusedGroupId as string | null,
      sidebarMode: value.sidebarMode as DeskState["sidebarMode"],
      closed,
      ...(pinnedSubagentKeys.length ? { pinnedSubagentKeys } : {}),
      nextId: value.nextId as number,
    });
  } catch {
    return fallback;
  }
}

export function serializeDesk(desk: DeskState): string {
  const previews = Object.values(desk.groups).flatMap((group) =>
    group.previewTabKey ? [group.previewTabKey] : [],
  );
  let saved = closeTabs(withoutSidebarViews(desk), previews, false);
  // An active pending editor can keep a pane whose preview was dismissed.
  // Only persisted navigation collapses that empty pane; editor ownership stays live.
  for (const groupId of deskGroupIds(saved.layout)) saved = collapseEmpty(saved, groupId);
  return JSON.stringify({ version: 1, desk: saved });
}

function toWorkspaceDeskLayout(layout: DeskLayout): WorkspaceDeskLayout {
  if (layout.kind === "leaf") {
    return { kind: "leaf", groupId: layout.groupId };
  }
  return {
    kind: "split",
    id: layout.id,
    axis: layout.axis,
    ratio: layout.ratio,
    children: [
      toWorkspaceDeskLayout(layout.children[0]),
      toWorkspaceDeskLayout(layout.children[1]),
    ],
  };
}

function fromWorkspaceDeskLayout(layout: WorkspaceDeskLayout): DeskLayout {
  if (layout.kind === "leaf") {
    return { kind: "leaf", groupId: layout.groupId };
  }
  return {
    kind: "split",
    id: layout.id,
    axis: layout.axis,
    ratio: layout.ratio,
    children: [
      fromWorkspaceDeskLayout(layout.children[0]),
      fromWorkspaceDeskLayout(layout.children[1]),
    ],
  };
}

/**
 * Extracts the server-synced structural slice of Desk (groups, ordered server
 * thread tabs, explicit pins, split layout, nextId) while keeping device-local viewport state
 * (`activeGroupId`, `activeTabKey`, `focusedGroupId`, `previewTabKey`, `draft:`
 * tabs, `sessionRailDocked`, `sidebarCollapsed`, `sidebarMode`, `closed`) strictly local.
 */
export function toWorkspaceDeskState(desk: DeskState, revision: number): WorkspaceDeskState {
  const previews = Object.values(desk.groups).flatMap((group) =>
    group.previewTabKey ? [group.previewTabKey] : [],
  );
  let normalized = closeTabs(withoutSidebarViews(desk), previews, false);
  for (const groupId of deskGroupIds(normalized.layout)) {
    normalized = collapseEmpty(normalized, groupId);
  }
  const groups: Record<string, WorkspaceDeskGroup> = {};
  const pinnedKeys = new Set(normalized.pinnedSubagentKeys);
  const pinnedSubagentIds: ThreadId[] = [];
  for (const groupId of deskGroupIds(normalized.layout)) {
    const group = ownGroup(normalized, groupId);
    if (!group) continue;
    const threadIds: ThreadId[] = [];
    for (const tabKey of group.tabs) {
      const target = ownTarget(normalized, tabKey);
      if (
        target?.kind === "server" &&
        (normalized.environmentId === null ||
          target.threadRef.environmentId === normalized.environmentId)
      ) {
        threadIds.push(target.threadRef.threadId);
        // Derive this set from the actual projected tabs, so a preview, a
        // draft or a closed tab can never be promoted by a stale annotation.
        if (pinnedKeys.has(tabKey)) pinnedSubagentIds.push(target.threadRef.threadId);
      }
    }
    groups[groupId] = {
      id: group.id,
      name: group.name,
      threadIds,
    };
  }
  return {
    revision,
    groups,
    ...(pinnedSubagentIds.length ? { pinnedSubagentIds } : {}),
    layout: toWorkspaceDeskLayout(normalized.layout),
    nextId: normalized.nextId,
  };
}

function areWorkspaceLayoutsEqual(a: WorkspaceDeskLayout, b: WorkspaceDeskLayout): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "leaf" && b.kind === "leaf") return a.groupId === b.groupId;
  if (a.kind === "split" && b.kind === "split") {
    return (
      a.id === b.id &&
      a.axis === b.axis &&
      Math.abs(a.ratio - b.ratio) < 1e-6 &&
      areWorkspaceLayoutsEqual(a.children[0], b.children[0]) &&
      areWorkspaceLayoutsEqual(a.children[1], b.children[1])
    );
  }
  return false;
}

export function areWorkspaceDeskStructuresEqual(
  left: WorkspaceDeskState,
  right: WorkspaceDeskState,
): boolean {
  if (left.nextId !== right.nextId) return false;
  if (!areWorkspaceLayoutsEqual(left.layout, right.layout)) return false;
  // Only membership matters. Pin order has no effect on tab order.
  const leftPins = new Set(left.pinnedSubagentIds);
  const rightPins = right.pinnedSubagentIds ?? [];
  if (leftPins.size !== rightPins.length || rightPins.some((id) => !leftPins.has(id))) return false;
  const leftIds = Object.keys(left.groups);
  const rightIds = Object.keys(right.groups);
  if (leftIds.length !== rightIds.length) return false;
  for (const id of leftIds) {
    const lg = left.groups[id];
    const rg = right.groups[id];
    if (!lg || !rg) return false;
    if (lg.name !== rg.name || lg.threadIds.length !== rg.threadIds.length) return false;
    for (let index = 0; index < lg.threadIds.length; index += 1) {
      if (lg.threadIds[index] !== rg.threadIds[index]) return false;
    }
  }
  return true;
}

export function hasNonDefaultWorkspaceDeskStructure(desk: DeskState): boolean {
  const projected = toWorkspaceDeskState(desk, 0);
  if (projected.layout.kind !== "leaf") return true;
  const groupIds = Object.keys(projected.groups);
  if (groupIds.length !== 1) return true;
  const only = projected.groups[groupIds[0]!];
  if (!only) return false;
  return only.threadIds.length > 0 || only.name !== "Main";
}

/** A sidebar-only view belongs to its original pane. Recheck after the
 * complete merge (and again after conflict resolution) so a tab in any
 * pane takes precedence, and a closed pane never displaces a sibling. */
function retainLocalSidebarViews(local: DeskState, merged: DeskState): DeskState {
  let groups: Record<string, DeskGroup> | undefined;
  for (const { id, sidebarView } of Object.values(local.groups)) {
    if (!sidebarView || sidebarView.threadRef.environmentId !== merged.environmentId) continue;
    const group = ownGroup(merged, id);
    if (!group || group.sidebarView) continue;
    // Pinning the displayed chat from another client changes its membership,
    // not the document on screen. Never mount it again in a second pane.
    const key = deskTabKey(sidebarView);
    const owner = deskGroupForTab(merged, key);
    if (owner && owner.id !== id) continue;
    groups ??= { ...merged.groups };
    groups[id] = owner ? { ...group, activeTabKey: key } : { ...group, sidebarView };
  }
  return groups ? { ...merged, groups } : merged;
}

/**
 * Merges a server-authoritative `WorkspaceDeskState` into the local `DeskState`,
 * replacing synced groups/tabs/split layout while preserving device-local
 * viewport selection, focus, sidebar mode, session-rail docking, preview tabs,
 * draft tabs, and closed-tab undo history.
 */
export function mergeWorkspaceDeskState(local: DeskState, remote: WorkspaceDeskState): DeskState {
  const environmentId = local.environmentId;
  if (environmentId === null) return local;

  // Empty view-only panes collapse in the projected layout. An echo of
  // that projection must not close those panes while they are being read.
  // Older servers may also echo our exact layout without the pin field.
  // In that case keep the local pins until an explicit list or layout
  // change arrives. Closing a tab always removes its corresponding pin.
  if (
    (remote.pinnedSubagentIds === undefined && local.pinnedSubagentKeys?.length) ||
    Object.values(local.groups).some((group) => group.sidebarView && !group.tabs.length)
  ) {
    const projected = toWorkspaceDeskState(local, 0);
    if (
      areWorkspaceDeskStructuresEqual(
        remote.pinnedSubagentIds === undefined
          ? { ...projected, pinnedSubagentIds: [] }
          : projected,
        remote,
      )
    )
      return local;
  }

  const remoteLayout = fromWorkspaceDeskLayout(remote.layout);
  const leafIds = deskGroupIds(remoteLayout);
  if (leafIds.length === 0) return local;

  const targets: Record<string, ThreadRouteTarget> = {};
  const serverTabKeys = new Set<string>();
  const groups: Record<string, DeskGroup> = {};

  for (const groupId of leafIds) {
    const remoteGroup = Object.hasOwn(remote.groups, groupId) ? remote.groups[groupId] : undefined;
    if (!remoteGroup) return local;
    const localGroup = ownGroup(local, groupId);
    const tabs: string[] = [];
    for (const threadId of remoteGroup.threadIds) {
      const target: ThreadRouteTarget = {
        kind: "server",
        threadRef: { environmentId, threadId },
      };
      const key = deskTabKey(target);
      if (serverTabKeys.has(key)) continue;
      serverTabKeys.add(key);
      targets[key] = target;
      tabs.push(key);
    }
    groups[groupId] = {
      id: remoteGroup.id,
      name: remoteGroup.name,
      tabs,
      activeTabKey:
        localGroup?.activeTabKey && tabs.includes(localGroup.activeTabKey)
          ? localGroup.activeTabKey
          : (tabs[0] ?? null),
      sessionRailDocked: localGroup?.sessionRailDocked ?? null,
      ...(localGroup?.sidebarCollapsed ? { sidebarCollapsed: true } : {}),
    };
  }

  // Re-attach device-local draft tabs and preview tabs onto their surviving
  // group (or the first remaining leaf if that group was closed remotely).
  const fallbackGroupId = leafIds[0]!;
  for (const localGroup of Object.values(local.groups)) {
    const targetGroupId = Object.hasOwn(groups, localGroup.id) ? localGroup.id : fallbackGroupId;
    let group = groups[targetGroupId]!;
    for (const tabKey of localGroup.tabs) {
      const target = ownTarget(local, tabKey);
      if (!target) continue;
      const isDraft = target.kind === "draft";
      const isLocalPreview = localGroup.previewTabKey === tabKey && !serverTabKeys.has(tabKey);
      if (!isDraft && !isLocalPreview) continue;
      if (group.tabs.includes(tabKey)) continue;
      targets[tabKey] = target;
      const nextTabs = [...group.tabs, tabKey];
      group = {
        ...group,
        tabs: nextTabs,
        ...(isLocalPreview && !group.previewTabKey ? { previewTabKey: tabKey } : {}),
        ...(localGroup.activeTabKey === tabKey ? { activeTabKey: tabKey } : {}),
      };
    }
    groups[targetGroupId] = group;
  }

  // Retain local closed-tab targets that aren't currently open.
  const openKeys = new Set(Object.values(groups).flatMap((group) => group.tabs));
  const closed: ClosedDeskTab[] = [];
  for (const entry of local.closed) {
    if (openKeys.has(entry.tabKey)) continue;
    const target = ownTarget(local, entry.tabKey);
    if (!target) continue;
    targets[entry.tabKey] = target;
    closed.push(entry);
  }

  const activeGroupId = Object.hasOwn(groups, local.activeGroupId)
    ? local.activeGroupId
    : fallbackGroupId;
  const focusedGroupId =
    local.focusedGroupId !== null && Object.hasOwn(groups, local.focusedGroupId)
      ? local.focusedGroupId
      : null;

  const pinnedSubagentKeys = (remote.pinnedSubagentIds ?? [])
    .map((threadId) => deskTabKey({ kind: "server", threadRef: { environmentId, threadId } }))
    .filter((key) => serverTabKeys.has(key));

  const merged = pruneTargets({
    environmentId,
    groups,
    targets,
    layout: remoteLayout,
    activeGroupId,
    focusedGroupId,
    sidebarMode: local.sidebarMode,
    closed,
    ...(pinnedSubagentKeys.length ? { pinnedSubagentKeys } : {}),
    nextId: Math.max(local.nextId, remote.nextId),
  });
  return retainLocalSidebarViews(local, merged);
}

/**
 * Rebases local structural Desk mutations made since `base` onto a newer
 * server-authoritative `remote` snapshot, preserving newly opened/kept server
 * tabs, local tab closures, local previews/drafts, and the active tab/group.
 */
export function rebaseWorkspaceDeskState(
  local: DeskState,
  base: WorkspaceDeskState | null,
  remote: WorkspaceDeskState,
): DeskState {
  const environmentId = local.environmentId;
  if (environmentId === null) return local;
  if (base !== null && areWorkspaceDeskStructuresEqual(base, remote)) {
    return local;
  }

  let rebased = mergeWorkspaceDeskState(local, remote);
  if (base === null) return rebased;

  const baseServerKeys = new Set<string>();
  for (const group of Object.values(base.groups)) {
    for (const threadId of group.threadIds) {
      baseServerKeys.add(
        deskTabKey({
          kind: "server",
          threadRef: { environmentId, threadId },
        }),
      );
    }
  }

  const localProjected = toWorkspaceDeskState(local, 0);
  const localKeptGroupByKey = new Map<string, string>();
  for (const group of Object.values(localProjected.groups)) {
    for (const threadId of group.threadIds) {
      localKeptGroupByKey.set(
        deskTabKey({
          kind: "server",
          threadRef: { environmentId, threadId },
        }),
        group.id,
      );
    }
  }

  const localPreviewKeys = new Set<string>(
    Object.values(local.groups).flatMap((group) =>
      group.previewTabKey ? [group.previewTabKey] : [],
    ),
  );
  const localActiveGroup = local.groups[local.activeGroupId];
  // A tab behind the sidebar view may have moved to a different pane.
  // Don't follow that background tab away from the pane being read.
  const localActiveKey = localActiveGroup?.sidebarView ? null : localActiveGroup?.activeTabKey;

  // Re-apply locally added or kept (e.g. promoted from preview) server tabs.
  const fallbackGroupId = deskGroupIds(rebased.layout)[0] ?? rebased.activeGroupId;
  for (const [tabKey, localGroupId] of localKeptGroupByKey) {
    if (baseServerKeys.has(tabKey)) continue;
    const existingGroup = deskGroupForTab(rebased, tabKey);
    if (!existingGroup) {
      const target = ownTarget(local, tabKey);
      if (!target) continue;
      const targetGroupId = ownGroup(rebased, localGroupId) ? localGroupId : fallbackGroupId;
      rebased = reduceDesk(rebased, {
        type: "open",
        target,
        groupId: targetGroupId,
        activate: false,
        preview: false,
      });
    } else if (existingGroup.previewTabKey === tabKey) {
      rebased = keepTab(rebased, tabKey);
    }
  }

  // Re-apply locally closed server tabs without appending duplicate undo entries.
  for (const tabKey of baseServerKeys) {
    if (localKeptGroupByKey.has(tabKey) || localPreviewKeys.has(tabKey)) continue;
    if (deskGroupForTab(rebased, tabKey)) {
      rebased = closeTabs(rebased, [tabKey], false);
    }
  }

  // Restore the local active tab and pane selection without dismissing previews.
  if (localActiveKey) {
    const activeGroup = deskGroupForTab(rebased, localActiveKey);
    if (activeGroup) {
      const focusedGroupId = rebased.focusedGroupId === null ? null : activeGroup.id;
      rebased = {
        ...rebased,
        activeGroupId: activeGroup.id,
        focusedGroupId,
        groups:
          activeGroup.activeTabKey === localActiveKey
            ? rebased.groups
            : {
                ...rebased.groups,
                [activeGroup.id]: { ...activeGroup, activeTabKey: localActiveKey },
              },
      };
    }
  }

  // Reapply only pin changes made locally since the common base. Unchanged
  // pins follow the server, and a remotely closed tab stays closed even
  // when it was locally pinned in the meantime.
  const basePins = new Set(base.pinnedSubagentIds);
  const localPins = new Set(localProjected.pinnedSubagentIds);
  const remotePins = new Set(remote.pinnedSubagentIds);
  const pinnedSubagentKeys: string[] = [];
  for (const group of Object.values(rebased.groups)) {
    for (const key of group.tabs) {
      const target = ownTarget(rebased, key);
      if (key === group.previewTabKey || target?.kind !== "server") continue;
      const id = target.threadRef.threadId;
      const changed = localPins.has(id) !== basePins.has(id);
      if (changed ? localPins.has(id) : remotePins.has(id)) pinnedSubagentKeys.push(key);
    }
  }
  const { pinnedSubagentKeys: _previousPins, ...withoutPins } = rebased;
  return retainLocalSidebarViews(
    local,
    pruneTargets({
      ...withoutPins,
      ...(pinnedSubagentKeys.length ? { pinnedSubagentKeys } : {}),
    }),
  );
}
