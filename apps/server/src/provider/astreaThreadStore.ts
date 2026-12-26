import { randomUUID } from "node:crypto";
import type { MessageId, ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as AcpErrors from "effect-acp/errors";
import {
  AxiomAccount,
  type AstreaBindingInput,
  AxiomSavedSessionId as NativeId,
  axiomAccountKey,
  decodeAxiom,
} from "./acp/AxiomAcpSupport.ts";
import { historyDigest } from "./nativeHistory.ts";

const Identifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));
const validNativeId = Schema.is(NativeId);
const BindingResponse = Schema.Struct({
  accountId: Identifier,
  profileId: Identifier,
  creationId: Identifier,
  threadId: NativeId,
  item: Schema.optional(
    Schema.Struct({
      itemId: Identifier,
      turnId: Identifier,
      status: Schema.Literals(["running", "completed", "cancelled", "failed", "interrupted"]),
    }),
  ),
});

type Request = AstreaBindingInput["request"];
export interface AstreaConnection extends Pick<AstreaBindingInput, "request" | "features"> {
  readonly loaded?: { readonly nativeId: string; readonly accountId: string };
}
interface Reservation {
  readonly creationId: string;
  readonly nativeId: string | null;
  readonly instanceId: string;
  readonly profileId: string;
  readonly accountKey: string;
  readonly available: number;
  readonly receipt: number;
}

const unavailable = () =>
  AcpErrors.AcpRequestError.invalidParams(
    "The saved AstreaAI conversation could not be verified. Check the account, profile and CLI version.",
  );

// A Cafe message ID is stable across queue claims, restarts and a lost ACP
// response. The commitment keeps arbitrary user-supplied IDs out of the wire.
export const astreaClientItemId = (threadId: ThreadId, messageId: MessageId) =>
  historyDigest(["astrea-prompt-v1", threadId, messageId]);

export type AstreaThreadStore = ReturnType<typeof makeAstreaThreadStore>;

const Count = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const Page = Schema.Struct({
  thread: Schema.Struct({ threadId: NativeId, revision: Count, lastTimelineSequence: Count }),
  items: Schema.Array(
    Schema.Struct({
      threadId: NativeId,
      id: Identifier,
      turnId: Schema.optional(Identifier),
      clientItemId: Schema.optional(Identifier),
      sequence: Count,
      kind: Schema.Literals([
        "user_message",
        "assistant_message",
        "reasoning",
        "tool_call",
        "plan",
        "notice",
      ]),
      status: Schema.Literals([
        "pending",
        "in_progress",
        "completed",
        "cancelled",
        "failed",
        "interrupted",
      ]),
      content: Schema.String.check(Schema.isMaxLength(2 * 1024 * 1024)),
    }),
  ).check(Schema.isMaxLength(100)),
  nextCursor: Schema.optional(Schema.NullOr(Count)),
});
interface AstreaTimelineCursor {
  readonly revision: number;
  readonly afterSequence: number;
}

const readPage = (request: Request, threadId: string, cursor?: AstreaTimelineCursor) =>
  Effect.gen(function* () {
    const afterSequence = cursor?.afterSequence ?? 0;
    const page = yield* request("_axiom/thread/timeline", {
      threadId,
      afterSequence,
      limit: 100,
    }).pipe(
      Effect.flatMap((value) => decodeAxiom(Page, value)),
      Effect.mapError(unavailable),
    );
    const { revision, lastTimelineSequence } = page.thread;
    if (
      page.thread.threadId !== threadId ||
      (cursor && revision !== cursor.revision) ||
      afterSequence > lastTimelineSequence
    )
      return yield* unavailable();
    let sequence = afterSequence;
    for (const item of page.items) {
      if (
        item.threadId !== threadId ||
        item.sequence <= sequence ||
        item.sequence > lastTimelineSequence
      )
        return yield* unavailable();
      sequence = item.sequence;
    }
    if (
      page.nextCursor != null &&
      (!page.items.length || page.nextCursor !== sequence || sequence >= lastTimelineSequence)
    )
      return yield* unavailable();
    return {
      items: page.items,
      next: page.nextCursor == null ? undefined : { revision, afterSequence: sequence },
    };
  });

// This first text-only reader rejects envelopes containing attachments.
type AstreaDraftAction = { kind: "get" } | { kind: "remove" } | { kind: "put"; text: string };
const Draft = Schema.Struct({
  value: Schema.optional(
    Schema.Struct({
      version: Schema.Literal(1),
      kind: Schema.Literal("prompt"),
      payload: Schema.Struct({
        text: Schema.String.check(Schema.isMaxLength(2 * 1024 * 1024)),
        attachments: Schema.Tuple([]),
      }),
    }),
  ),
});

const draft = (
  connection: AstreaConnection,
  accountId: string,
  creationId: string,
  action: AstreaDraftAction,
) =>
  Effect.gen(function* () {
    if (
      connection.features.localPayload !== 2 ||
      (action.kind === "put" && action.text.length > 2 * 1024 * 1024)
    )
      return yield* unavailable();
    const result = yield* connection
      .request("_axiom/desktop/local-payload", {
        accountId,
        id: "cafe-draft-v1-" + creationId,
        action:
          action.kind === "put"
            ? {
                kind: "put",
                value: {
                  version: 1,
                  kind: "prompt",
                  payload: { text: action.text, attachments: [] },
                },
              }
            : action,
      })
      .pipe(
        Effect.flatMap((value) => decodeAxiom(Draft, value)),
        Effect.mapError(unavailable),
      );
    return result.value?.payload.text;
  });

const account = (request: Request) =>
  Effect.gen(function* () {
    const { status } = yield* request("_axiom/account/status", {}).pipe(
      Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)),
      Effect.mapError(unavailable),
    );
    if (status.state !== "valid" || !status.account) return yield* unavailable();
    return status.account.id;
  });

export function makeAstreaThreadStore(options: {
  readonly sql: SqlClient.SqlClient;
  readonly instanceId: ProviderInstanceId;
  readonly scope: string;
  readonly profileId: string;
}) {
  const { sql, instanceId, scope, profileId } = options;

  // Unlike a mutable resume cursor, a missing or claimed ownership receipt
  // can never be used to silently mint a replacement for a completed binding.
  const read = (threadId: ThreadId, accountKey: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<Reservation>`
      SELECT b.creation_id AS creationId, b.native_id AS nativeId, b.instance_id AS instanceId,
        b.profile_id AS profileId, b.account_key AS accountKey,
        EXISTS(SELECT 1 FROM projection_threads t WHERE t.thread_id=b.thread_id AND t.deleted_at IS NULL) AS available,
        EXISTS(SELECT 1 FROM provider_native_history h WHERE h.thread_id=b.thread_id
          AND h.driver='axiom' AND h.instance_id=b.instance_id AND h.native_id=b.native_id
          AND h.scope=${scope} AND h.account=b.account_key AND h.owned=1 AND h.claimed=0) AS receipt
      FROM astrea_thread_bindings b WHERE b.thread_id=${threadId}`.pipe(
        Effect.mapError(unavailable),
      );
      if (
        row &&
        (row.instanceId !== instanceId ||
          row.accountKey !== accountKey ||
          row.profileId !== profileId ||
          row.available !== 1 ||
          !validNativeId(row.creationId) ||
          (row.nativeId !== null && (!validNativeId(row.nativeId) || row.receipt !== 1)))
      )
        return yield* unavailable();
      return row;
    });

  const reserve = (threadId: ThreadId, accountKey: string) =>
    Effect.gen(function* () {
      // This single INSERT commits the nonce *before* the first RPC. Concurrent
      // processes must all re-read the winner. No SQLite transaction spans ACP.
      yield* sql`INSERT INTO astrea_thread_bindings
      (thread_id, instance_id, profile_id, account_key, creation_id)
      SELECT thread_id, ${instanceId}, ${profileId}, ${accountKey}, ${randomUUID()}
        FROM projection_threads WHERE thread_id=${threadId} AND deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM provider_native_history
            WHERE thread_id=${threadId} AND driver='axiom')
      ON CONFLICT(thread_id) DO NOTHING`.pipe(Effect.mapError(unavailable));
      const reservation = yield* read(threadId, accountKey);
      if (!reservation) return yield* unavailable();
      return reservation;
    });

  const complete = (threadId: ThreadId, row: Reservation, nativeId: string, cwd: string) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const updated = yield* sql`UPDATE astrea_thread_bindings SET native_id=${nativeId}
        WHERE thread_id=${threadId} AND creation_id=${row.creationId} AND native_id IS NULL
        RETURNING creation_id`;
          if (updated.length) {
            yield* sql`INSERT INTO provider_native_history
          (thread_id, driver, instance_id, native_id, scope, cwd, account, owned)
          VALUES (${threadId}, 'axiom', ${instanceId}, ${nativeId}, ${scope}, ${cwd}, ${row.accountKey}, 1)`;
          }
          // A concurrent completion, purge or trash operation can win the race.
          const result = yield* read(threadId, row.accountKey);
          if (result?.creationId !== row.creationId || result.nativeId !== nativeId)
            return yield* unavailable();
        }),
      )
      .pipe(Effect.mapError(unavailable));

  const exchange = (
    request: Request,
    accountId: string,
    row: Reservation,
    action:
      | { kind: "reserve"; cwd: string }
      | { kind: "verify"; threadId: string }
      | { kind: "lookup"; threadId: string; clientItemId: string },
  ) =>
    Effect.gen(function* () {
      const result = yield* request("_axiom/thread/binding", {
        accountId,
        profileId,
        creationId: row.creationId,
        action,
      }).pipe(
        Effect.flatMap((value) => decodeAxiom(BindingResponse, value)),
        Effect.mapError(unavailable),
      );
      if (
        result.accountId !== accountId ||
        result.profileId !== profileId ||
        result.creationId !== row.creationId ||
        (row.nativeId !== null && row.nativeId !== result.threadId) ||
        (action.kind !== "lookup" && result.item !== undefined)
      )
        return yield* unavailable();
      return result;
    });

  const open = (
    input: AstreaBindingInput & {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly resume?: { readonly sessionId: string; readonly bound: boolean };
    },
  ) =>
    Effect.gen(function* () {
      const { threadId, accountId, resume, request } = input;
      const accountKey = axiomAccountKey(accountId);
      const [owner] = yield* sql<{ instanceId: string; accountKey: string; profileId: string }>`
        SELECT instance_id AS instanceId,account_key AS accountKey,profile_id AS profileId
        FROM astrea_content_owners WHERE thread_id=${threadId}`.pipe(Effect.mapError(unavailable));
      if (
        owner &&
        (owner.accountKey !== accountKey ||
          owner.instanceId !== instanceId ||
          owner.profileId !== profileId ||
          input.features.cafeContent !== 1 ||
          input.features.threadBinding !== 1)
      )
        return yield* unavailable();
      const previous = yield* read(threadId, accountKey);
      // Old cursors and peers retain the existing adapter, but a saved binding
      // must never enter that path, even after a downgrade or a lost cursor.
      if (!previous && !resume?.bound && (resume || !input.features.threadBinding))
        return undefined;
      if (
        input.features.threadBinding !== 1 ||
        (resume &&
          (!resume.bound || !previous?.nativeId || previous.nativeId !== resume.sessionId)) ||
        !input.cwd ||
        input.cwd.length > 8192 ||
        input.cwd.includes("\0")
      )
        return yield* unavailable();
      const row = previous ?? (yield* reserve(threadId, accountKey));
      const result = yield* exchange(
        request,
        accountId,
        row,
        row.nativeId === null
          ? { kind: "reserve", cwd: input.chatCwd }
          : { kind: "verify", threadId: row.nativeId },
      );
      if (row.nativeId === null) {
        yield* complete(threadId, row, result.threadId, input.cwd);
      } else {
        yield* confirm(threadId, row);
      }
      return result.threadId;
    });

  const confirm = (threadId: ThreadId, row: Reservation) =>
    Effect.gen(function* () {
      const current = yield* read(threadId, row.accountKey);
      if (
        !current?.nativeId ||
        current.nativeId !== row.nativeId ||
        current.creationId !== row.creationId
      )
        return yield* unavailable();
    });

  // These operations can use a control connection before session/load. The
  // server supplies a Cafe thread ID. A renderer never selects a native ID.
  // Bound these reads independently of a potentially hours-long session/prompt.
  // A silent helper must not wedge the session's send lock.
  const access = <A>(
    connection: AstreaConnection,
    threadId: ThreadId,
    operation: { kind: "verify" | "content" } | { kind: "lookup"; messageId: MessageId },
    run: (target: {
      nativeId: string;
      accountId: string;
      creationId: string;
      item: typeof BindingResponse.Type.item;
    }) => Effect.Effect<A, AcpErrors.AcpError>,
  ) =>
    Effect.gen(function* () {
      if (connection.features.threadBinding !== 1) return yield* unavailable();
      // account/status revalidates with the login service and increments the
      // revision on every read. A loaded connection already has an identity.
      // The binding RPC checks it locally against the active store generation.
      const accountId = connection.loaded?.accountId ?? (yield* account(connection.request));
      const row = yield* read(threadId, axiomAccountKey(accountId));
      if (!row?.nativeId || (connection.loaded && connection.loaded.nativeId !== row.nativeId))
        return yield* unavailable();
      const binding = yield* exchange(
        connection.request,
        accountId,
        row,
        operation.kind !== "lookup"
          ? { kind: "verify", threadId: row.nativeId }
          : {
              kind: "lookup",
              threadId: row.nativeId,
              clientItemId: astreaClientItemId(threadId, operation.messageId),
            },
      );
      const result = yield* run({
        nativeId: row.nativeId,
        accountId,
        creationId: row.creationId,
        item: binding.item,
      });
      // A separate draft or timeline read can race a sign-out. Do not
      // publish it until the original account and binding are checked again.
      if (operation.kind === "content")
        yield* exchange(connection.request, accountId, row, {
          kind: "verify",
          threadId: row.nativeId,
        });
      yield* confirm(threadId, row);
      return result;
    }).pipe(Effect.timeout("15 seconds"), Effect.mapError(unavailable));

  return {
    open,
    verify: (connection: AstreaConnection, threadId: ThreadId) =>
      access(connection, threadId, { kind: "verify" }, () => Effect.void),
    lookup: (connection: AstreaConnection, threadId: ThreadId, messageId: MessageId) =>
      access(connection, threadId, { kind: "lookup", messageId }, ({ item }) =>
        Effect.succeed(item),
      ),
    readPage: (connection: AstreaConnection, threadId: ThreadId, cursor?: AstreaTimelineCursor) =>
      connection.features.timeline === 2
        ? access(connection, threadId, { kind: "content" }, ({ nativeId }) =>
            readPage(connection.request, nativeId, cursor),
          )
        : Effect.fail(unavailable()),
    draft: (connection: AstreaConnection, threadId: ThreadId, action: AstreaDraftAction) =>
      access(connection, threadId, { kind: "content" }, ({ accountId, creationId }) =>
        draft(connection, accountId, creationId, action),
      ),
  };
}
