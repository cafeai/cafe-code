import type {
  OrchestrationLiveWork,
  OrchestrationSessionStatus,
  OrchestrationThreadActivity,
  TurnId,
} from "@cafecode/contracts";
import { ProviderTaskControlCapability, RuntimeSubagentPresentation } from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { uiText } from "@cafecode/shared/i18n";
import { readLiveWorkObservation } from "@cafecode/shared/liveWork";
import { compareActivityWindowOrder } from "./activityOrder";

const isTaskControlCapability = Schema.is(ProviderTaskControlCapability);
const isRuntimeSubagentPresentation = Schema.is(RuntimeSubagentPresentation);

export type SubagentRunStatus = NonNullable<RuntimeSubagentPresentation["status"]>;

export function isTerminalSubagentStatus(status: SubagentRunStatus | undefined): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

export function hasSubagentElapsedTime(
  subagent: Pick<DerivedSubagentActivity, "status" | "source">,
): boolean {
  return (
    subagent.source !== "gemini-subagent-record" &&
    subagent.status !== "idle" &&
    subagent.status !== "unknown"
  );
}

export function subagentStatusLabel(status: SubagentRunStatus): string {
  switch (status) {
    case "waiting":
      return uiText("Waiting");
    case "active":
      return uiText("Working");
    case "idle":
      return uiText("Idle");
    case "unknown":
      return uiText("Status unavailable");
    case "failed":
      return uiText("Failed");
    case "stopped":
      return uiText("Stopped");
    case "completed":
      return uiText("Done");
  }
}

/** Provider-process evidence, independent of the renderer's WebSocket connection. */
export interface SubagentRuntimeContext {
  readonly subagentRuntimeId?: string | null | undefined;
  readonly orchestrationStatus: OrchestrationSessionStatus;
}

/** Only exact native-generation evidence establishes current child liveness. */
export function isSubagentRuntimeCurrent(
  runtimeId: string | undefined,
  session: SubagentRuntimeContext | null,
): boolean {
  return (
    session !== null &&
    session.orchestrationStatus !== "stopped" &&
    session.orchestrationStatus !== "error" &&
    typeof session.subagentRuntimeId === "string" &&
    runtimeId === session.subagentRuntimeId
  );
}

export interface DerivedSubagentActivity {
  /** Provider child-thread/task identity; also the deterministic avatar seed. */
  id: string;
  /** Stable renderer row identity from the first durable lifecycle activity. */
  rowId: string;
  turnId: TurnId | null;
  label: string;
  /** Display-only fallback; received child names remain opaque. */
  displayLabel?: string;
  objective?: string;
  description?: string;
  /** Only Cafe-minted legacy progress, resolved after canonical folding. */
  displayDescription?: string;
  status: SubagentRunStatus;
  startedAt: string;
  source?: NonNullable<RuntimeSubagentPresentation["source"]>;
  /** Only an explicit provider start can reopen a terminal child across separately loaded pages. */
  observedStart?: Pick<OrchestrationThreadActivity, "createdAt" | "sequence">;
  updatedAt: string;
  /**
   * Durable provider-neutral invalidation token for the latest lifecycle edge.
   * Timestamps are display metadata and can collide; the activity sequence/id
   * pair is the authoritative revision used by an open detail view.
   */
  lifecycleRevision: string;
  completedAt?: string;
  /**
   * Opaque provider history binding used only when requesting this child's
   * transcript. It is deliberately never presented as text or used as a DOM
   * identity: Claude task ids and transcript ids are separate namespaces.
   */
  historyId?: string;
  /** Opaque native runtime generation; never display it or use it for history routing. */
  runtimeId?: string;
  taskControl?: ProviderTaskControlCapability;
}

interface CanonicalSubagentActivity extends DerivedSubagentActivity {
  /** Private provenance, removed only after canonical lifecycle reconciliation. */
  labelIsFallback?: true;
  descriptionIsFallback?: "working" | "interrupted";
}

export function subagentDisplayLabel(subagent: DerivedSubagentActivity): string {
  return subagent.displayLabel ?? subagent.label;
}

export function subagentDisplayDescription(subagent: DerivedSubagentActivity): string | undefined {
  return subagent.displayDescription ?? subagent.description;
}

/** Older activities can carry the same provider text in every field. Filter
 * only for display, leaving lifecycle evidence and detail routing intact. */
export function subagentWorkText(
  {
    label,
    description,
    objective,
  }: {
    readonly label: string;
    readonly description?: string | undefined;
    readonly objective?: string | undefined;
  },
  status: string,
) {
  const distinct = (text: string | undefined) =>
    text && text !== label && text !== status && !isGenericWorkingDescription(text)
      ? text
      : undefined;
  const progress = distinct(description);
  const assignment = distinct(objective);
  return {
    primaryDescription: progress ?? assignment,
    objectiveDescription:
      progress && progress.toLowerCase() !== assignment?.toLowerCase() ? assignment : undefined,
  };
}

const DISPLAY_TEXT_LIMIT = 240;
const ID_TEXT_LIMIT = 512;

export interface DeriveSubagentActivityOptions {
  /** Legacy prose-only rows on these known-terminal turns cannot receive a new structured edge. */
  readonly terminalTurnIds?: ReadonlySet<TurnId> | undefined;
  /**
   * null means no current native runtime has been established. Omission is
   * reserved for raw lifecycle consumers/tests; user-facing surfaces always
   * supply the session evidence, including when it is unavailable.
   */
  readonly runtimeSession?: SubagentRuntimeContext | null | undefined;
  /** Exact-runtime read-model omission evidence; never native task authority. */
  readonly liveWork?: OrchestrationLiveWork | undefined;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function safeLine(value: unknown, limit = DISPLAY_TEXT_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  return normalized.length > limit ? `${normalized.slice(0, limit - 3)}...` : normalized;
}

/**
 * Provider progress can use this generic copy while a child is live. It is a
 * state placeholder rather than a durable description, so a terminal edge
 * must not keep presenting it as though the child were still running.
 */
function isGenericWorkingDescription(value: string | undefined): boolean {
  return value !== undefined && /^working(?:\.{3})?$/iu.test(value);
}

function exactOpaqueIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Provider identities are authorization material, not display text. Never
  // normalize an accepted identity: even collapsing two spaces would turn the
  // persisted exact binding into a different provider key. Control characters
  // fail closed, but ordinary leading/trailing whitespace remains byte-exact:
  // this value is never rendered, used as a DOM id, or written to a log.
  return value.length > 0 &&
    value.length <= ID_TEXT_LIMIT &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
    ? value
    : undefined;
}

function lifecycleRevision(activity: OrchestrationThreadActivity): string {
  // A length prefix keeps the fallback unambiguous even when an imported
  // activity id contains punctuation. Sequence is preferred because it is the
  // durable provider/orchestration order; id disambiguates defensive fixtures
  // that reuse a sequence.
  const id = String(activity.id);
  return activity.sequence === undefined
    ? `id:${id.length}:${id}`
    : `sequence:${activity.sequence}:${id.length}:${id}`;
}

function pathLabel(path: string | undefined): string | undefined {
  const leaf = path
    ?.split("/")
    .map((part) => part.trim())
    .findLast((part) => part.length > 0 && part !== "root");
  const normalized = safeLine(
    leaf?.replace(/^@+/u, "").replace(/[_-]+/gu, " "),
  )?.toLocaleLowerCase();
  return normalized
    ? `${normalized.charAt(0).toLocaleUpperCase()}${normalized.slice(1)}`
    : undefined;
}

function compareActivityOrder(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): number {
  // Use the persisted nullable-sequence/BINARY order. A future legacy clock
  // cannot replay an old start after a known current-owner terminal edge.
  return compareActivityWindowOrder(left, right);
}

function structuredStatus(
  value: unknown,
  activityKind: OrchestrationThreadActivity["kind"],
): SubagentRunStatus {
  // The canonical activity edge is authoritative. Presentation metadata is
  // repeated from provider state and can lag by one notification; allowing a
  // stale `active` descriptor to override task.completed would leave a worker
  // spinning forever even though payload.status is terminal.
  if (activityKind === "task.completed") return "completed";
  if (
    value === "waiting" ||
    value === "active" ||
    value === "idle" ||
    value === "unknown" ||
    value === "completed" ||
    value === "failed" ||
    value === "stopped"
  ) {
    return value;
  }
  if (activityKind === "task.started" || activityKind === "task.progress") return "active";
  return "active";
}

function terminalStatusFromPayload(
  payload: Record<string, unknown>,
  fallback: SubagentRunStatus,
): SubagentRunStatus {
  return payload.status === "failed"
    ? "failed"
    : payload.status === "stopped"
      ? "stopped"
      : fallback;
}

function subagentMapKey(
  activity: OrchestrationThreadActivity,
  id: string,
  runtimeId?: string,
): string {
  // An inter-root native task has no canonical turn namespace. Its exact
  // runtime must therefore participate in the display identity: a terminal
  // edge from a replaced runtime cannot coalesce with the current worker.
  // Turn-bound history retains its established identity and capabilities.
  return JSON.stringify(
    activity.turnId === null ? [null, runtimeId ?? null, id] : [activity.turnId, id],
  );
}

function upsertStructuredSubagent(
  byId: Map<string, CanonicalSubagentActivity>,
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown>,
  options: DeriveSubagentActivityOptions,
): boolean {
  const presentation = record(payload.subagent);
  const presentationId = exactOpaqueIdentity(presentation?.threadId);
  const taskId = exactOpaqueIdentity(payload.taskId);
  // Every native observation owns its own generation. An unstamped legacy
  // update cannot borrow an earlier generation and assert current liveness.
  const runtimeId = exactOpaqueIdentity(presentation?.runtimeId);
  const currentRuntimeId = options.runtimeSession?.subagentRuntimeId;
  const superseded = (id: string): boolean => {
    const previous = byId.get(subagentMapKey(activity, id, runtimeId));
    return (
      typeof currentRuntimeId === "string" &&
      previous?.runtimeId === currentRuntimeId &&
      runtimeId !== currentRuntimeId
    );
  };

  // Restored history can interleave delayed observations from replaced native
  // processes. Once this exact child has current-generation evidence, foreign
  // or unstamped progress/terminal/visibility rows cannot overwrite it. Runtime
  // identity remains observation evidence, not a new transcript routing key.
  if ((presentationId && superseded(presentationId)) || (taskId && superseded(taskId))) return true;

  if (payload.visibility === "ambient") {
    // Visibility is an authoritative lifecycle dimension, not a synthetic
    // completion. A provider can retract a task that Cafe already displayed
    // while the worker continues in the background. Delete every exact
    // identity carried by the latest edge so stale visible rows cannot remain
    // in the chat task pill or Atrium; a later visible edge recreates the row.
    if (presentationId) byId.delete(subagentMapKey(activity, presentationId, runtimeId));
    if (taskId && taskId !== presentationId)
      byId.delete(subagentMapKey(activity, taskId, runtimeId));
    return presentation !== null || taskId !== undefined;
  }

  if (!presentation) return false;
  const normalizedPath = safeLine(presentation.path, 256)?.replace(/\/+$/u, "");
  // Cafe versions before the reverse-root Codex fix persisted child-to-parent
  // interactions as a synthetic subagent at the reserved exact `/root` path.
  // Such a row identifies the primary provider conversation, has no child
  // history binding, and can never receive a child terminal edge. Consume it
  // here so existing event ledgers heal immediately without destructive SQL.
  // Exact matching preserves real children such as `/root/audit` and leaves
  // Codex/Claude background-lifecycle behavior otherwise unchanged.
  if (normalizedPath === "/root") return true;
  const id = presentationId ?? taskId;
  if (!id) return true;

  const key = subagentMapKey(activity, id, runtimeId);
  const previous = byId.get(key);
  const explicitStartedAt = safeLine(presentation.startedAt, 80);
  const previousTerminal = previous !== undefined && isTerminalSubagentStatus(previous.status);
  const freshCurrentRuntime =
    typeof currentRuntimeId === "string" &&
    runtimeId === currentRuntimeId &&
    previous !== undefined &&
    previous.runtimeId !== currentRuntimeId;
  const currentRuntimeReconfirmation =
    freshCurrentRuntime &&
    (activity.kind === "task.progress" || activity.kind === "task.started") &&
    (presentation.status === "active" ||
      presentation.status === "waiting" ||
      presentation.status === "idle" ||
      presentation.status === "unknown");
  const isRestart =
    (previousTerminal && activity.kind === "task.started") || currentRuntimeReconfirmation;
  // Durable provider order is authoritative. A delayed/replayed progress edge
  // after completion must not resurrect a child or restart its clock. Only an
  // explicit new task.started edge can reopen the same native generation.
  // Exact active metadata from a replacement runtime is distinct fresh
  // provider evidence, not delayed progress from the terminal old process.
  if (previousTerminal && !isRestart) {
    // A native thread rename can arrive after completion. Keep presentation
    // metadata fresh without reopening work, moving its terminal clock, or
    // rebinding the historical transcript to a different opaque history id.
    const receivedLabel =
      safeLine(presentation.label, 96) ?? pathLabel(safeLine(presentation.path, 256));
    const label = receivedLabel ?? previous.label;
    if (label !== previous.label || (receivedLabel !== undefined && previous.labelIsFallback)) {
      const { labelIsFallback, ...retained } = previous;
      byId.set(key, {
        ...retained,
        label,
        ...(!receivedLabel && labelIsFallback ? { labelIsFallback } : {}),
        lifecycleRevision: lifecycleRevision(activity),
      });
    }
    return true;
  }
  const status = terminalStatusFromPayload(
    payload,
    structuredStatus(presentation.status, activity.kind),
  );
  const objective = safeLine(presentation.objective) ?? previous?.objective;
  const isGeminiRecord =
    presentation.source === "gemini-subagent-record" ||
    (!isRestart &&
      previous?.runtimeId === runtimeId &&
      previous?.source === "gemini-subagent-record");
  // NULL-turn native activity supplies current roster evidence only. The
  // history/control transports require an exact canonical turn; neither a
  // native history id nor a received capability may manufacture that owner.
  const historyId =
    activity.turnId !== null && !isGeminiRecord
      ? (exactOpaqueIdentity(presentation.historyId) ?? previous?.historyId)
      : undefined;
  const detail = safeLine(payload.detail);
  const meaningfulDetail = detail && !isGenericWorkingDescription(detail) ? detail : undefined;
  const nextDescription = isRestart
    ? meaningfulDetail
    : activity.kind === "task.progress"
      ? (meaningfulDetail ?? previous?.description)
      : activity.kind === "task.completed"
        ? (meaningfulDetail ?? previous?.description)
        : (previous?.description ?? meaningfulDetail);
  const receivedLabel =
    safeLine(presentation.label, 96) ?? pathLabel(safeLine(presentation.path, 256));
  const label = receivedLabel ?? previous?.label ?? "Subagent";
  const startedAt =
    isRestart || !previous
      ? (explicitStartedAt ?? activity.createdAt)
      : activity.kind === "task.started" && explicitStartedAt
        ? explicitStartedAt
        : previous.startedAt;
  const terminal = isTerminalSubagentStatus(status);
  const observedStart =
    activity.kind === "task.started"
      ? {
          createdAt: activity.createdAt,
          ...(activity.sequence === undefined ? {} : { sequence: activity.sequence }),
        }
      : isRestart
        ? undefined
        : previous?.observedStart;

  byId.set(key, {
    id,
    rowId: previous?.rowId ?? activity.id,
    turnId: activity.turnId,
    label,
    ...(!receivedLabel && (!previous || previous.labelIsFallback)
      ? { labelIsFallback: true as const }
      : {}),
    ...(objective ? { objective } : {}),
    ...(nextDescription ? { description: nextDescription } : {}),
    status,
    startedAt,
    ...(isGeminiRecord ? { source: "gemini-subagent-record" } : {}),
    ...(observedStart ? { observedStart } : {}),
    updatedAt: activity.createdAt,
    lifecycleRevision: lifecycleRevision(activity),
    ...(historyId ? { historyId } : {}),
    ...(runtimeId ? { runtimeId } : {}),
    ...(!isGeminiRecord &&
    (status === "active" || status === "waiting") &&
    activity.turnId !== null &&
    isTaskControlCapability(presentation.taskControl)
      ? { taskControl: presentation.taskControl }
      : {}),
    ...(terminal
      ? { completedAt: activity.createdAt }
      : previous?.completedAt && !isRestart
        ? { completedAt: previous.completedAt }
        : {}),
  });
  return true;
}

function splitLegacyDetail(detail: string): {
  label: string;
  description: string;
  labelIsFallback?: true;
  descriptionIsFallback?: "working" | "interrupted";
} {
  const colon = detail.indexOf(":");
  if (colon > 0 && colon <= 40) {
    const label = safeLine(detail.slice(0, colon), 96);
    const description = safeLine(detail.slice(colon + 1));
    if (label && description) return { label, description };
  }
  const action = /^(?:Started|Interacted with|Interrupted)\s+(.+)$/iu.exec(detail);
  if (action?.[1]) {
    const path = safeLine(action[1], 256);
    const label = pathLabel(path);
    return {
      label: label ?? "Subagent",
      ...(!label ? { labelIsFallback: true as const } : {}),
      description: /^Interrupted\b/iu.test(detail) ? "Interrupted" : "Working",
      descriptionIsFallback: /^Interrupted\b/iu.test(detail) ? "interrupted" : "working",
    };
  }
  return { label: "Subagent", description: detail, labelIsFallback: true };
}

function legacySubagentStatus(
  activity: OrchestrationThreadActivity,
  detail: string,
  terminalTurnIds: ReadonlySet<TurnId> | undefined,
): SubagentRunStatus {
  if (/^Interrupted\b/iu.test(detail)) return "stopped";
  if (activity.turnId !== null && terminalTurnIds?.has(activity.turnId)) return "completed";
  // A Codex v2 `Started`/`Interacted` item completes immediately around the
  // control-plane interaction, not around the child task. Keep it active until
  // a structured child task terminal event arrives.
  if (/^(?:Started|Interacted with)\b/iu.test(detail)) return "active";
  return activity.kind === "tool.completed" ? "completed" : "active";
}

function upsertLegacySubagent(
  byId: Map<string, CanonicalSubagentActivity>,
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown>,
  options: DeriveSubagentActivityOptions,
): void {
  if (payload.itemType !== "collab_agent_tool_call") return;
  const detail = safeLine(payload.detail) ?? safeLine(activity.summary);
  if (!detail) return;
  const data = record(payload.data);
  const item = record(data?.item);
  const id =
    exactOpaqueIdentity(item?.agentThreadId) ??
    exactOpaqueIdentity(payload.itemId) ??
    exactOpaqueIdentity(activity.id);
  if (!id) return;
  const key = subagentMapKey(activity, id);
  const previous = byId.get(key);
  const split = splitLegacyDetail(detail);
  if (
    typeof options.runtimeSession?.subagentRuntimeId === "string" &&
    previous?.runtimeId === options.runtimeSession.subagentRuntimeId
  )
    return;
  const status = legacySubagentStatus(activity, detail, options.terminalTurnIds);
  const terminal = status === "completed" || status === "failed" || status === "stopped";
  const priorMeaningfulDescription = isGenericWorkingDescription(previous?.description)
    ? undefined
    : previous?.description;
  const description = terminal
    ? isGenericWorkingDescription(split.description)
      ? priorMeaningfulDescription
      : split.description || priorMeaningfulDescription
    : split.description || previous?.description || "Working";
  const descriptionIsFallback =
    description === split.description
      ? split.descriptionIsFallback
      : description === previous?.description
        ? previous?.descriptionIsFallback
        : undefined;
  byId.set(key, {
    id,
    rowId: previous?.rowId ?? activity.id,
    turnId: activity.turnId,
    label: split.label || previous?.label || "Subagent",
    ...(split.labelIsFallback ? { labelIsFallback: true as const } : {}),
    ...(previous?.objective ? { objective: previous.objective } : {}),
    ...(description ? { description } : {}),
    ...(descriptionIsFallback ? { descriptionIsFallback } : {}),
    status,
    startedAt: previous?.startedAt ?? activity.createdAt,
    updatedAt: activity.createdAt,
    lifecycleRevision: lifecycleRevision(activity),
    ...(terminal ? { completedAt: activity.createdAt } : {}),
  });
}

/**
 * Coalesces provider-neutral `task.*` subagent lifecycle into one row per child.
 *
 * The legacy item fallback keeps already-persisted Codex/Claude work visible
 * after upgrades. New events never depend on prose parsing: child identity,
 * status, objective, and timing are taken from the structured presentation
 * object emitted at the provider boundary.
 */
export function deriveSubagentActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  options: DeriveSubagentActivityOptions = {},
): DerivedSubagentActivity[] {
  const byId = new Map<string, CanonicalSubagentActivity>();
  // Detail snapshots and session derivation already provide monotonic activity
  // order. Avoid a second clone/sort on every Atrium clock tick; retain the
  // defensive sort only for imported or test data that is actually unordered.
  const ordered = activities.every(
    (activity, index) => index === 0 || compareActivityOrder(activities[index - 1]!, activity) <= 0,
  )
    ? activities
    : [...activities].toSorted(compareActivityOrder);
  for (const activity of ordered) {
    const payload = record(activity.payload);
    if (!payload) continue;
    if (!Object.hasOwn(payload, "subagent")) {
      const observation = readLiveWorkObservation(activity);
      if (
        observation?.lane === "task" &&
        payload.nativeWorkRuntimeId === observation.runtimeId &&
        isSubagentRuntimeCurrent(observation.runtimeId, options.runtimeSession ?? null)
      ) {
        // Native completion/retraction need not repeat the child descriptor.
        // Retire only an existing row with this exact turn/task/runtime owner,
        // including between-root NULL owners. A generic task control cannot
        // supply the runtime, create a worker or grant history/control access.
        const terminalStatus =
          activity.kind === "task.completed" &&
          (payload.status === "completed" ||
            payload.status === "failed" ||
            payload.status === "stopped")
            ? payload.status
            : undefined;
        const ambient =
          payload.visibility === "ambient" &&
          (activity.kind === "task.progress" || terminalStatus !== undefined);
        const key = subagentMapKey(activity, observation.workId, observation.runtimeId);
        const previous = byId.get(key);
        if (previous?.runtimeId === observation.runtimeId && (terminalStatus || ambient)) {
          if (ambient) {
            byId.delete(key);
          } else if (terminalStatus && !isTerminalSubagentStatus(previous.status)) {
            // The old exact history binding remains read-only history after
            // completion; its live mutation capability must not survive.
            const { taskControl: _retiredControl, ...retained } = previous;
            byId.set(key, {
              ...retained,
              status: terminalStatus,
              updatedAt: activity.createdAt,
              lifecycleRevision: lifecycleRevision(activity),
              completedAt: activity.createdAt,
            });
          }
          continue;
        }
      }
    }
    if (activity.turnId === null) {
      const observation = readLiveWorkObservation(activity);
      // Claude can start native work between root turns. Admit only the same
      // complete task/child/runtime evidence as current native work counts,
      // with explicit current-session ownership. Legacy prose, malformed or
      // unstamped rows and foreign terminal/visibility edges remain inert.
      if (
        (activity.kind !== "task.started" &&
          activity.kind !== "task.progress" &&
          activity.kind !== "task.completed") ||
        !observation ||
        observation.lane !== "task" ||
        !isSubagentRuntimeCurrent(observation.runtimeId, options.runtimeSession ?? null) ||
        !observation.agent ||
        !isRuntimeSubagentPresentation(payload.subagent) ||
        payload.subagent.threadId !== observation.workId ||
        payload.subagent.runtimeId !== observation.runtimeId
      )
        continue;
    }
    if (upsertStructuredSubagent(byId, activity, payload, options)) continue;
    upsertLegacySubagent(byId, activity, payload, options);
  }
  // Reconcile all canonical lifecycle edges before applying this presentation
  // overlay. Unknown is not provider completion and must not participate in
  // terminal-monotonic coalescing, persist a made-up end time, or hide history.
  // A matching surviving daemon keeps its clock across renderer reconnects;
  // a replacement/stopped runtime cannot inherit historical Working claims.
  const rows: DerivedSubagentActivity[] = [];
  for (const subagent of byId.values()) {
    if (
      options.runtimeSession === undefined ||
      subagent.status === "unknown" ||
      isTerminalSubagentStatus(subagent.status)
    ) {
      rows.push(subagent);
      continue;
    }
    if (isSubagentRuntimeCurrent(subagent.runtimeId, options.runtimeSession)) {
      rows.push(subagent);
      continue;
    }
    const { description, ...retained } = subagent;
    rows.push({
      ...retained,
      ...(description && !isGenericWorkingDescription(description) ? { description } : {}),
      status: "unknown",
      lifecycleRevision: `${subagent.lifecycleRevision}:unverified`,
    });
  }
  // Translation is strictly after every canonical lifecycle comparison. Drop
  // private provenance and never mark a received literal "Subagent" as ours.
  return rows
    .map((row) => {
      const { labelIsFallback, descriptionIsFallback, ...entry } = row as CanonicalSubagentActivity;
      return {
        ...entry,
        ...(labelIsFallback ? { displayLabel: uiText("Subagent") } : {}),
        ...(entry.description && descriptionIsFallback
          ? {
              displayDescription:
                descriptionIsFallback === "interrupted" ? uiText("Interrupted") : uiText("Working"),
            }
          : {}),
      };
    })
    .toSorted((left, right) => {
      const leftLive = left.status === "active" || left.status === "waiting";
      const rightLive = right.status === "active" || right.status === "waiting";
      if (leftLive !== rightLive) return Number(rightLive) - Number(leftLive);
      return left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id);
    });
}
