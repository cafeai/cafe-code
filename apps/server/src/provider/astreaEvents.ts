import {
  OrchestrationEvent,
  MessageId,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type OrchestrationQueuedFollowUp,
  type OrchestrationThreadActivity,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { AstreaContentError, type AstreaContent, type AstreaRecord } from "./astreaContent.ts";
import {
  isAstreaSelection,
  openAstreaOwner,
  openAstreaView,
  ownAstreaThread,
  readAstreaOwner,
} from "./astreaPrivacy.ts";
import { historyDigest } from "./nativeHistory.ts";

type Sql = SqlClient.SqlClient;
type Planned = Omit<OrchestrationEvent, "sequence">;
type Result<T> = Effect.Effect<T, AstreaContentError>;
const unavailable = () => new AstreaContentError();
const eventSchema = Schema.fromJsonString(OrchestrationEvent);
const encode = Schema.encodeEffect(eventSchema);
const decode = Schema.decodeUnknownEffect(eventSchema);
const validate = Schema.decodeUnknownEffect(Schema.toType(OrchestrationEvent));
const label = "AstreaAI";
const isMessageId = Schema.is(MessageId);
// Retain only the join keys needed by pending approvals and the writer's
// one-shot steer retry fence. Questions, detail and tool input stay native.
function activityRouting(activity: OrchestrationThreadActivity, requestId: string | undefined) {
  if (requestId && /^(?:approval|user-input)\.(?:requested|resolved|snoozed)$/u.test(activity.kind))
    return { requestId };
  const body = activity.payload;
  if (
    activity.kind.startsWith("provider.turn.steer.") &&
    body &&
    typeof body === "object" &&
    "messageId" in body &&
    isMessageId(body.messageId)
  )
    return {
      messageId: body.messageId,
      ...(activity.kind === "provider.turn.steer.failed" &&
      "retryableFollowUp" in body &&
      body.retryableFollowUp === true
        ? { retryableFollowUp: true }
        : {}),
    };
  return {};
}
const reference = (kind: string, itemId: string, event: OrchestrationEvent) => ({
  kind,
  itemId,
  event,
});

// Return schema-valid structural events so replay/rebuild can only ever
// reconstruct a content-free projection. The original is encrypted on the
// native side before the durable event and reference commit together.
export function astreaProjection(event: OrchestrationEvent) {
  switch (event.type) {
    case "thread.created": {
      const { description: _, ...fields } = event.payload;
      return reference("title", "", { ...event, payload: { ...fields, title: label } });
    }
    case "thread.meta-updated":
      return event.payload.title === undefined
        ? undefined
        : reference("title", "", { ...event, payload: { ...event.payload, title: label } });
    case "thread.metadata-updated":
      return event.payload.description === undefined
        ? undefined
        : reference("description", "", {
            ...event,
            payload: { ...event.payload, description: null },
          });
    case "thread.message-sent": {
      const { attachments: _, ...fields } = event.payload;
      return reference("message", fields.messageId, { ...event, payload: { ...fields, text: "" } });
    }
    case "thread.message.assistant-repair-applied":
      return reference("message", event.payload.messageId, {
        ...event,
        payload: { ...event.payload, suffix: "", appendedLength: 0, oldLength: 0, newLength: 0 },
      });
    case "thread.turn-start-requested": {
      const { titleSeed, codexReview, ...fields } = event.payload;
      return titleSeed === undefined && codexReview === undefined
        ? undefined
        : reference("intent", fields.messageId, { ...event, payload: fields });
    }
    case "thread.activity-appended": {
      const activity = event.payload.activity;
      return reference("activity", activity.id, {
        ...event,
        payload: {
          ...event.payload,
          activity: {
            ...activity,
            summary: label,
            payload: activityRouting(activity, event.metadata.requestId),
          },
        },
      });
    }
    case "thread.proposed-plan-upserted": {
      const plan = event.payload.proposedPlan;
      return reference("plan", plan.id, {
        ...event,
        payload: { ...event.payload, proposedPlan: { ...plan, planMarkdown: label } },
      });
    }
    case "thread.turn-diff-completed":
      return reference("checkpoint", event.payload.turnId, {
        ...event,
        payload: { ...event.payload, files: [] },
      });
    case "thread.user-input-response-requested": {
      const { mcpResponse: _, unanswered: __, ...fields } = event.payload;
      return reference("answer", fields.requestId, {
        ...event,
        payload: { ...fields, answers: {} },
      });
    }
    case "thread.session-set":
      return !event.payload.session.lastError
        ? undefined
        : reference("error", "", {
            ...event,
            payload: { ...event.payload, session: { ...event.payload.session, lastError: label } },
          });
    case "thread.follow-up-enqueued":
    case "thread.follow-up-updated": {
      const item = event.payload.item;
      return reference("queue", item.id, {
        ...event,
        payload: {
          ...event.payload,
          item: { ...item, promptText: "", attachments: [], blockedReason: null },
        },
      });
    }
    case "thread.follow-up-blocked":
      return reference("blocked", event.payload.itemId, {
        ...event,
        payload: { ...event.payload, blockedReason: label },
      });
    case "thread.goal-set-requested":
      return reference("goal-intent", "", {
        ...event,
        payload: { ...event.payload, objective: null },
      });
    case "thread.goal-synced":
      return reference("goal", "", { ...event, payload: { ...event.payload, goal: null } });
    case "thread.turn-steer-requested":
    case "thread.turn-interrupt-requested":
    case "thread.approval-response-requested":
    case "thread.user-input-snooze-requested":
    case "thread.session-stop-requested":
    case "thread.goal-clear-requested":
    case "thread.compaction-requested":
    case "thread.follow-up-removed":
    case "thread.follow-up-cleared":
    case "thread.follow-up-dispatched":
    case "thread.follow-up-resumed":
    case "thread.checkpoint-revert-requested":
    case "thread.reverted":
    case "thread.runtime-mode-set":
    case "thread.interaction-mode-set":
    case "thread.deleted":
    case "thread.archived":
    case "thread.restored":
    case "thread.unarchived":
    case "thread.duplicated":
    case "thread.forked":
    case "thread.group-created":
    case "thread.group-deleted":
    case "thread.group-restored":
    case "thread.group-purged":
    case "thread.group-meta-updated":
    case "project.created":
    case "project.meta-updated":
    case "project.deleted":
      return undefined;
    default:
      return event satisfies never;
  }
}

interface Ref {
  readonly threadId: ThreadId;
  readonly kind: string;
  readonly itemId: string;
  readonly recordId: string;
}
interface SavedRef extends Ref {
  readonly sequence: number;
}
const eventKey = (event: OrchestrationEvent) =>
  "e." + historyDigest(["astrea-event-v1", event.aggregateId, event.eventId]);

export const saveAstreaEvent = (
  content: AstreaContent,
  threadId: ThreadId,
  event: OrchestrationEvent,
  verify = false,
) =>
  Effect.gen(function* () {
    const masked = astreaProjection(event);
    if (!masked) return undefined;
    const recordId = eventKey(event);
    // The local sequence is assigned after storage. On uncertain commit, the
    // same event ID may be retried only with byte-for-byte identical contents.
    const data = yield* encode({ ...event, sequence: 0 }).pipe(Effect.mapError(unavailable));
    const searchText =
      event.type === "thread.message-sent"
        ? event.payload.text
        : event.type === "thread.created" || event.type === "thread.meta-updated"
          ? event.payload.title
          : undefined;
    yield* content
      .put(threadId, [
        {
          id: recordId,
          expectedRevision: 0,
          value: { kind: "json", data },
          ...(searchText ? { searchText } : {}),
        },
      ])
      .pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error.code !== "conflict") return yield* error;
            const [prior] = yield* content.get(threadId, [recordId]);
            if (prior?.revision !== 1 || prior.value?.kind !== "json" || prior.value.data !== data)
              return yield* error;
          }),
        ),
      );
    if (verify) {
      const [copy] = yield* content.get(threadId, [recordId]);
      if (copy?.revision !== 1 || copy.value?.kind !== "json" || copy.value.data !== data)
        return yield* unavailable();
    }
    return {
      redacted: masked.event,
      original: event,
      ref: { recordId, threadId, kind: masked.kind, itemId: masked.itemId },
    };
  });
export const linkAstreaEvent = (sql: Sql, ref: Ref, sequence: number) =>
  sql`INSERT INTO astrea_content_references(sequence,thread_id,kind,item_id,record_id)
  VALUES(${sequence},${ref.threadId},${ref.kind},${ref.itemId},${ref.recordId})`.pipe(
    Effect.mapError(unavailable),
  );

export const checkAstreaCopy = (
  sql: Sql,
  model: OrchestrationReadModel,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
) =>
  Effect.gen(function* () {
    for (const id of [sourceThreadId, targetThreadId]) {
      if (
        isAstreaSelection(
          sql,
          model.threads.find((thread) => thread.id === id)?.modelSelection.instanceId,
        ) ||
        (yield* readAstreaOwner(sql, id))
      )
        return yield* unavailable();
    }
  });

export const prepareAstreaEvent = (sql: Sql, model: OrchestrationReadModel, input: Planned) =>
  Effect.gen(function* () {
    if (input.aggregateKind !== "thread") return undefined;
    if ("sourceThreadId" in input.payload && "targetThreadId" in input.payload) {
      const { sourceThreadId, targetThreadId } = input.payload;
      yield* checkAstreaCopy(sql, model, sourceThreadId, targetThreadId);
      return undefined;
    }
    if (!("threadId" in input.payload)) return undefined;
    const { threadId } = input.payload;
    const current = model.threads.find((thread) => thread.id === threadId)?.modelSelection
      .instanceId;
    const selected =
      "modelSelection" in input.payload
        ? input.payload.modelSelection?.instanceId
        : "item" in input.payload
          ? input.payload.item.modelSelection.instanceId
          : undefined;
    const owner = yield* readAstreaOwner(sql, threadId);
    const instanceId = owner?.instanceId ?? current ?? selected;
    if (!owner && !isAstreaSelection(sql, current) && !isAstreaSelection(sql, selected))
      return undefined;
    if (!instanceId || (current && current !== instanceId) || (selected && selected !== instanceId))
      return yield* unavailable();
    const event = yield* validate({ ...input, sequence: 0 }).pipe(Effect.mapError(unavailable));
    if (!astreaProjection(event)) return undefined;
    const content = yield* ownAstreaThread(sql, threadId, instanceId);
    return yield* saveAstreaEvent(content, threadId, event);
  });

const getRecords = (
  content: AstreaContent,
  threadId: ThreadId,
  ids: readonly string[],
): Result<readonly AstreaRecord[]> =>
  content.get(threadId, ids).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (ids.length <= 1) return yield* error;
        const half = Math.floor(ids.length / 2);
        const left = yield* getRecords(content, threadId, ids.slice(0, half));
        return [...left, ...(yield* getRecords(content, threadId, ids.slice(half)))];
      }),
    ),
  );

const readRefs = (
  content: AstreaContent,
  threadId: ThreadId,
  refs: readonly SavedRef[],
  apply: (event: OrchestrationEvent) => void,
) =>
  Effect.gen(function* () {
    for (let offset = 0; offset < refs.length; offset += 64) {
      const batch = refs.slice(offset, offset + 64);
      const rows = yield* getRecords(
        content,
        threadId,
        batch.map((ref) => ref.recordId),
      );
      for (const [i, ref] of batch.entries()) {
        const row = rows[i];
        if (row?.revision !== 1 || row.value?.kind !== "json" || row.id !== ref.recordId)
          return yield* unavailable();
        const event = yield* decode(row.value.data).pipe(Effect.mapError(unavailable));
        const shape = astreaProjection(event);
        if (
          event.aggregateId !== threadId ||
          !("threadId" in event.payload) ||
          event.payload.threadId !== threadId ||
          shape?.kind !== ref.kind ||
          shape.itemId !== ref.itemId ||
          eventKey(event) !== ref.recordId
        )
          return yield* unavailable();
        apply({ ...event, sequence: ref.sequence });
      }
    }
  });

const encodePrivatePayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const astreaRetryBody = (
  sql: Sql,
  threadId: ThreadId,
  messageId: MessageId,
  sequence: number,
) =>
  Effect.gen(function* () {
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner) return undefined;
    const [ref] =
      yield* sql<SavedRef>`SELECT sequence,thread_id AS threadId,kind,item_id AS itemId,record_id AS recordId
      FROM astrea_content_references WHERE sequence=${sequence} AND thread_id=${threadId}
        AND kind='message' AND item_id=${messageId}`.pipe(Effect.mapError(unavailable));
    if (!ref) return yield* unavailable();
    let payload: string | undefined;
    yield* readRefs(yield* openAstreaView(sql, owner), threadId, [ref], (event) => {
      if (event.type === "thread.message-sent" && event.payload.role === "user")
        payload = encodePrivatePayload(event.payload);
    });
    if (!payload) return yield* unavailable();
    return payload;
  });

export const resolveAstreaEvent = (sql: Sql, event: OrchestrationEvent) =>
  Effect.gen(function* () {
    if (!("threadId" in event.payload)) return event;
    const threadId = event.payload.threadId;
    const [ref] =
      yield* sql<SavedRef>`SELECT sequence,thread_id AS threadId,kind,item_id AS itemId,record_id AS recordId
      FROM astrea_content_references WHERE sequence=${event.sequence} AND thread_id=${threadId}`.pipe(
        Effect.mapError(unavailable),
      );
    if (!ref) return event;
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner) return yield* unavailable();
    let result = event;
    yield* readRefs(yield* openAstreaView(sql, owner), threadId, [ref], (original) => {
      result = original;
    });
    if (result.eventId !== event.eventId || result.type !== event.type) return yield* unavailable();
    return result;
  });

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const latestRefs = (
  sql: Sql,
  threadId: ThreadId,
  kind: string,
  ids: readonly string[],
  through: number,
) =>
  ids.length === 0
    ? Effect.succeed<readonly SavedRef[]>([])
    : sql<SavedRef>`SELECT thread_id AS threadId,kind,item_id AS itemId,record_id AS recordId,sequence
    FROM astrea_content_references WHERE thread_id=${threadId} AND kind=${kind} AND sequence IN (
      SELECT MAX(sequence) FROM astrea_content_references WHERE thread_id=${threadId} AND kind=${kind}
        AND item_id IN (SELECT value FROM json_each(${encodeIds(ids)})) AND sequence<=${through}
        GROUP BY item_id)`.pipe(Effect.mapError(unavailable));

export const resolveAstreaQueue = (
  sql: Sql,
  threadId: ThreadId,
  items: readonly OrchestrationQueuedFollowUp[],
  through = Number.MAX_SAFE_INTEGER,
): Result<readonly OrchestrationQueuedFollowUp[]> =>
  Effect.gen(function* () {
    if (!items.length) return items;
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner) return items;
    const refs = yield* latestRefs(
      sql,
      threadId,
      "queue",
      items.map((item) => item.id),
      through,
    );
    const values = new Map<string, OrchestrationQueuedFollowUp>();
    const content = yield* openAstreaView(sql, owner);
    yield* readRefs(content, threadId, refs, (event) => {
      if (event.type === "thread.follow-up-enqueued" || event.type === "thread.follow-up-updated")
        values.set(event.payload.item.id, event.payload.item);
    });
    // Blocking advances the revision without replacing the prompt. Resume
    // clears the reason but retains that revision. Only the corresponding
    // native block record can explain a gap from the last content edit.
    const blocked = new Map<
      string,
      Extract<OrchestrationEvent, { type: "thread.follow-up-blocked" }>["payload"]
    >();
    const changed = items.filter((row) => row.revision !== values.get(row.id)?.revision);
    const blockedRefs = yield* latestRefs(
      sql,
      threadId,
      "blocked",
      changed.map((row) => row.id),
      through,
    );
    yield* readRefs(content, threadId, blockedRefs, (event) => {
      if (event.type === "thread.follow-up-blocked")
        blocked.set(event.payload.itemId, event.payload);
    });
    const restored: OrchestrationQueuedFollowUp[] = [];
    for (const row of items) {
      const value = values.get(row.id);
      if (!value || value.revision > row.revision) return yield* unavailable();
      const state = value.revision === row.revision ? value : blocked.get(row.id);
      if (
        state?.revision !== row.revision ||
        (row.blockedCode !== null && state.blockedCode !== row.blockedCode)
      )
        return yield* unavailable();
      restored.push({
        ...row,
        promptText: value.promptText,
        attachments: value.attachments,
        blockedReason: row.blockedCode === null ? null : state.blockedReason,
      });
    }
    return restored;
  });

export const resolveAstreaActivities = (
  sql: Sql,
  threadId: ThreadId,
  activities: readonly OrchestrationThreadActivity[],
  through = Number.MAX_SAFE_INTEGER,
) =>
  Effect.gen(function* () {
    if (!activities.length) return activities;
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner) return activities;
    const refs = yield* latestRefs(
      sql,
      threadId,
      "activity",
      activities.map((item) => item.id),
      through,
    );
    const values = new Map<string, OrchestrationThreadActivity>();
    yield* readRefs(yield* openAstreaView(sql, owner), threadId, refs, (event) => {
      if (event.type === "thread.activity-appended")
        values.set(event.payload.activity.id, event.payload.activity);
    });
    return activities.map((row) => {
      const value = values.get(row.id);
      return value ? { ...row, payload: value.payload, summary: value.summary } : row;
    });
  });

export const resolveAstreaTitle = <
  T extends {
    readonly id: ThreadId;
    readonly title: string;
    readonly description?: string | null | undefined;
  },
>(
  sql: Sql,
  thread: T,
  through = Number.MAX_SAFE_INTEGER,
): Result<T> =>
  Effect.gen(function* () {
    const owner = yield* readAstreaOwner(sql, thread.id);
    if (!owner) return thread;
    const content = yield* openAstreaView(sql, owner);
    const refs =
      yield* sql<SavedRef>`SELECT thread_id AS threadId,kind,item_id AS itemId,record_id AS recordId,sequence
    FROM astrea_content_references WHERE thread_id=${thread.id} AND kind IN ('title','description')
    AND sequence<=${through} AND sequence IN (
      SELECT MIN(sequence) FROM astrea_content_references WHERE thread_id=${thread.id} AND kind='title'
      UNION SELECT MAX(sequence) FROM astrea_content_references WHERE thread_id=${thread.id}
        AND kind IN ('title','description') AND sequence<=${through} GROUP BY kind)
      ORDER BY sequence`.pipe(Effect.mapError(unavailable));
    let title = thread.title;
    let description = thread.description;
    yield* readRefs(content, thread.id, refs, (event) => {
      if (event.type === "thread.created" || event.type === "thread.meta-updated")
        title = event.payload.title ?? title;
      if (event.type === "thread.created" || event.type === "thread.metadata-updated")
        description = event.payload.description;
    });
    return { ...thread, title, ...(description === undefined ? {} : { description }) };
  });

export const resolveAstreaThread = (
  sql: Sql,
  thread: OrchestrationThread,
  through = Number.MAX_SAFE_INTEGER,
): Result<OrchestrationThread> =>
  Effect.gen(function* () {
    const threadId = thread.id;
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner) return thread;
    const content = yield* openAstreaOwner(sql, owner);
    const items = new Map(thread.messages.map((item) => [item.id, item]));
    const plans = new Map(thread.proposedPlans.map((item) => [item.id, item]));
    const checkpoints = new Map(thread.checkpoints.map((item) => [item.turnId, item]));
    let session = thread.session;
    let goal = thread.goal;
    // Page by sequence, restricted to the requested message window. A long
    // streaming turn should never require loading the thread's entire journal.
    let after = 0;
    const ids = encodeIds([...items.keys()]);
    while (items.size) {
      const refs =
        yield* sql<SavedRef>`SELECT thread_id AS threadId,kind,item_id AS itemId,record_id AS recordId,sequence
        FROM astrea_content_references WHERE thread_id=${threadId} AND kind='message'
          AND item_id IN (SELECT value FROM json_each(${ids})) AND sequence>${after} AND sequence<=${through}
          ORDER BY sequence LIMIT 128`.pipe(Effect.mapError(unavailable));
      yield* readRefs(content, threadId, refs, (event) => {
        if (event.type === "thread.message-sent") {
          const p = event.payload;
          const current = items.get(p.messageId);
          if (current)
            items.set(p.messageId, {
              ...current,
              text: p.streaming ? current.text + p.text : p.text || current.text,
              ...(p.attachments ? { attachments: p.attachments } : {}),
            });
        } else if (event.type === "thread.message.assistant-repair-applied") {
          const current = items.get(event.payload.messageId);
          if (current)
            items.set(current.id, { ...current, text: current.text + event.payload.suffix });
        }
      });
      if (refs.length < 128) break;
      after = refs[refs.length - 1]!.sequence;
    }
    const metadata = [
      ...(yield* latestRefs(sql, threadId, "plan", [...plans.keys()], through)),
      ...(yield* latestRefs(sql, threadId, "checkpoint", [...checkpoints.keys()], through)),
      ...(yield* latestRefs(sql, threadId, "goal", [""], through)),
      ...(yield* latestRefs(sql, threadId, "error", session?.lastError ? [""] : [], through)),
    ];
    yield* readRefs(content, threadId, metadata, (event) => {
      if (event.type === "thread.proposed-plan-upserted")
        plans.set(event.payload.proposedPlan.id, event.payload.proposedPlan);
      if (event.type === "thread.goal-synced") goal = event.payload.goal;
      if (event.type === "thread.session-set" && session)
        session = { ...session, lastError: event.payload.session.lastError };
      if (event.type === "thread.turn-diff-completed") {
        const row = checkpoints.get(event.payload.turnId);
        if (row) checkpoints.set(row.turnId, { ...row, files: event.payload.files });
      }
    });
    return {
      ...(yield* resolveAstreaTitle(sql, thread, through)),
      session,
      ...(goal !== undefined ? { goal } : {}),
      messages: [...items.values()],
      proposedPlans: [...plans.values()],
      checkpoints: [...checkpoints.values()],
      activities: yield* resolveAstreaActivities(sql, threadId, thread.activities, through),
      ...(thread.queuedFollowUps
        ? {
            queuedFollowUps: yield* resolveAstreaQueue(
              sql,
              threadId,
              thread.queuedFollowUps,
              through,
            ),
          }
        : {}),
    };
  });
