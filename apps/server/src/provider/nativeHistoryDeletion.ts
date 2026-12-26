import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readAstreaOwner, openAstreaOwner } from "./astreaPrivacy.ts";
import {
  ASTREAAI_DISPLAY_NAME,
  type ProviderInstanceId,
  type ThreadDeletionPreview,
  type ThreadDeletionPreviewInput,
  type ThreadHistoryOutcome,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { withWriteTransaction } from "../persistence/sqliteTransaction.ts";
import type { ProviderInstance } from "./ProviderDriver.ts";
import { historyDigest, type NativeHistory, type NativeHistoryTarget } from "./nativeHistory.ts";

interface Receipt {
  readonly instance_id: ProviderInstanceId;
  readonly native_id: string;
  readonly driver: string;
  readonly scope: string;
  readonly account: string;
  readonly cwd: string;
  readonly owned: number;
  readonly claimed: number;
  readonly shared: number;
}
interface Candidate {
  readonly row: Receipt;
  readonly history: NativeHistory;
  readonly target: NativeHistoryTarget;
  readonly name: string;
}
type Detail = ThreadHistoryOutcome["details"][number];
const stale = () => Effect.fail("history-review-stale" as const);
const names: Record<string, string> = {
  codex: "Codex",
  claudeAgent: "Claude",
  gemini: "Gemini",
  grok: "Grok",
  axiom: ASTREAAI_DISPLAY_NAME,
  opencode: "OpenCode",
};

// One signing key per authenticated connection. Stateless tickets keep Empty
// Trash bounded server-side. They carry no paths, provider IDs or credentials.
// A reconnect, restore/re-trash, changed scope or changed setting requires a
// fresh preview. Legacy clients cannot request native deletion by omission.
export function makeNativeHistoryDeletion<OwnerError, SettingsError>(options: {
  readonly sql: SqlClient.SqlClient;
  readonly registry: {
    readonly getInstance: (
      id: ProviderInstanceId,
    ) => Effect.Effect<
      Pick<ProviderInstance, "driverKind" | "nativeHistory" | "enabled" | "displayName"> | undefined
    >;
  };
  readonly enabled: Effect.Effect<boolean, SettingsError>;
  readonly owner: Effect.Effect<void, OwnerError>;
}) {
  const key = randomBytes(32);
  const sql = options.sql;
  const sign = (time: string, body: unknown) =>
    time +
    "." +
    createHmac("sha256", key)
      .update("history/v1\0" + time + "\0" + JSON.stringify(body))
      .digest("hex");
  const receipts = (
    id: ThreadId,
  ) => sql<Receipt>`SELECT instance_id,native_id,driver,scope,account,cwd,owned,claimed,
   EXISTS(SELECT 1 FROM provider_native_history other WHERE other.driver=h.driver AND other.native_id=h.native_id AND other.thread_id<>h.thread_id) AS shared
   FROM provider_native_history h WHERE thread_id=${id} ORDER BY driver,native_id,scope LIMIT 65`;
  const read = ({ threadId, trashCommandId }: ThreadDeletionPreviewInput) =>
    Effect.gen(function* () {
      yield* options.owner;
      const enabled = yield* options.enabled;
      const [chat] = yield* sql<{
        deleted_at: string | null;
        deletion_id: string | null;
        legacy: number;
      }>`
    SELECT t.deleted_at,m.deletion_id,
    EXISTS(SELECT 1 FROM provider_session_runtime p WHERE p.thread_id=t.thread_id AND p.resume_cursor_json IS NOT NULL) AS legacy
    FROM projection_threads t LEFT JOIN projection_thread_metadata m ON m.thread_id=t.thread_id
    WHERE t.thread_id=${threadId}`;
      if (
        !chat ||
        (trashCommandId !== undefined ? chat.deleted_at !== null : chat.deleted_at === null)
      )
        return yield* stale();
      const deletionId = trashCommandId ?? chat.deletion_id ?? chat.deleted_at;
      const rows = yield* receipts(threadId);
      const contentOwner = yield* readAstreaOwner(sql, threadId).pipe(
        Effect.mapError(() => "history-review-stale" as const),
      );
      const targets: Candidate[] = [];
      const kept: Detail[] = [];
      const groups = new Map<string, ThreadDeletionPreview["providers"][number]>();
      if (!rows.length && chat.legacy) kept.push({ name: "Provider", reason: "unverified" });
      // A saved title or draft can precede the first provider turn. Its
      // private namespace is eligible for explicit review even though no
      // provider session (and hence no native history receipt) exists yet.
      let draftName: string | undefined;
      if (!rows.length && !chat.legacy && contentOwner) {
        const instance = yield* options.registry.getInstance(contentOwner.instanceId);
        const name = (instance?.displayName?.trim() || ASTREAAI_DISPLAY_NAME).slice(0, 128);
        const [pending] =
          yield* sql`SELECT 1 FROM astrea_thread_bindings WHERE thread_id=${threadId}
          UNION ALL SELECT 1 FROM astrea_content_claims WHERE thread_id=${threadId} LIMIT 1`;
        if (instance?.enabled && instance.driverKind === "axiom" && !pending) {
          draftName = name;
          groups.set(contentOwner.instanceId, {
            name,
            count: 1,
            remote: false,
            descendants: false,
          });
        } else kept.push({ name, reason: "unverified" });
      }
      // Bound work per chat. Overflow is conservative, never silently authorizes
      // an unreviewed tail of native operations.
      for (const row of rows) {
        const instance = yield* options.registry.getInstance(row.instance_id);
        const history =
          instance?.enabled && instance.driverKind === row.driver
            ? instance.nativeHistory
            : undefined;
        const name = (instance?.displayName?.trim() || names[row.driver] || "Provider").slice(
          0,
          128,
        );
        const target = {
          nativeId: row.native_id,
          scope: row.scope,
          cwd: row.cwd,
          account: row.account,
        };
        if (
          !row.owned ||
          row.claimed ||
          rows.length > 64 ||
          row.shared ||
          !history ||
          !(yield* history.matches(target))
        ) {
          kept.push({
            name,
            reason: row.shared
              ? "shared"
              : !row.owned
                ? "unverified"
                : !history
                  ? "unavailable"
                  : "changed",
          });
          continue;
        }
        const group = groups.get(row.instance_id);
        groups.set(row.instance_id, {
          name,
          count: (group?.count ?? 0) + 1,
          remote: history.remote,
          descendants: history.descendants,
        });
        targets.push({ row, history, name, target });
      }
      const providers = Array.from(groups.values());
      // Bind the selection as well as the full inventory. Two scopes can
      // have identical labels, counts, and retention reasons after a switch.
      const body = [
        threadId,
        deletionId,
        enabled,
        rows,
        contentOwner,
        targets.map(({ row }) => rows.indexOf(row)),
        providers,
        kept,
      ];
      return { providers, enabled, kept, body, targets, rows, deletionId, contentOwner, draftName };
    });
  const preview = (input: ThreadDeletionPreviewInput) =>
    Effect.gen(function* () {
      const plan = yield* read(input);
      const time = String(yield* Clock.currentTimeMillis);
      return {
        ticket: sign(time, plan.body),
        enabled: plan.enabled,
        unverified: plan.kept.length,
        providers: plan.providers,
      } satisfies ThreadDeletionPreview;
    });
  const claim = (threadId: ThreadId, ticket: string) =>
    Effect.gen(function* () {
      const time = ticket.split(".")[0] ?? "";
      const now = yield* Clock.currentTimeMillis;
      if (
        !/^\d{1,15}\.[a-f0-9]{64}$/.test(ticket) ||
        now < Number(time) ||
        now - Number(time) > 15 * 60_000
      )
        return yield* stale();
      const plan = yield* read({ threadId });
      if (!timingSafeEqual(Buffer.from(sign(time, plan.body)), Buffer.from(ticket)))
        return yield* stale();
      // Do no provider I/O under SQLite's writer lock. Compare the exact set,
      // including cross-chat references, and reserve each row once. A failed
      // or uncertain purge never grants a second destructive attempt.
      yield* withWriteTransaction(
        sql,
        Effect.gen(function* () {
          const [chat] = yield* sql<{
            id: string;
          }>`SELECT COALESCE(m.deletion_id,t.deleted_at) AS id FROM projection_threads t
       LEFT JOIN projection_thread_metadata m ON m.thread_id=t.thread_id
       WHERE t.thread_id=${threadId} AND t.deleted_at IS NOT NULL`;
          if (
            chat?.id !== plan.deletionId ||
            historyDigest([
              yield* readAstreaOwner(sql, threadId).pipe(
                Effect.mapError(() => "history-review-stale" as const),
              ),
            ]) !== historyDigest([plan.contentOwner]) ||
            historyDigest(yield* receipts(threadId)) !== historyDigest(plan.rows)
          )
            return yield* stale();
          if (plan.draftName) {
            const claimed = yield* sql`INSERT INTO astrea_content_claims(thread_id)
              SELECT thread_id FROM astrea_content_owners WHERE thread_id=${threadId}
                AND NOT EXISTS(SELECT 1 FROM astrea_thread_bindings WHERE thread_id=${threadId})
                ON CONFLICT DO NOTHING RETURNING 1`;
            if (claimed.length !== 1) return yield* stale();
          }
          for (const { row } of plan.targets) {
            const claimed = yield* sql`UPDATE provider_native_history SET claimed=1
         WHERE thread_id=${threadId} AND driver=${row.driver} AND native_id=${row.native_id}
         AND scope=${row.scope} AND owned=1 AND claimed=0 RETURNING 1`;
            if (claimed.length !== 1) return yield* stale();
          }
        }),
      );
      // This closure belongs only to the current hard-delete request. The
      // replayable daemon purge carries no authority to invoke a native delete.
      let used = false;
      return Effect.gen(function* () {
        if (used)
          return {
            removed: 0,
            retained: plan.targets.length + (plan.draftName ? 1 : 0),
            unconfirmed: 0,
            details: plan.kept,
          };
        used = true;
        const details = [...plan.kept];
        let removed = 0,
          unconfirmed = 0;
        const until = (yield* Clock.currentTimeMillis) + 20000;
        const draftOwner = plan.contentOwner;
        if (plan.draftName && draftOwner) {
          const cleared = yield* Effect.gen(function* () {
            yield* options.owner;
            const instance = yield* options.registry.getInstance(draftOwner.instanceId);
            const [retired] =
              yield* sql`SELECT 1 FROM hard_deleted_threads WHERE thread_id=${threadId}`;
            if (
              !retired ||
              !instance?.enabled ||
              instance.driverKind !== "axiom" ||
              (yield* options.enabled) !== plan.enabled
            )
              return false;
            const content = yield* openAstreaOwner(sql, draftOwner);
            yield* content.clear(threadId);
            return true;
          }).pipe(Effect.catchCause(() => Effect.succeed(false)));
          if (cleared) removed++;
          else {
            unconfirmed++;
            details.push({ name: plan.draftName, reason: "unconfirmed" });
          }
        }
        for (const { row, history, name, target } of plan.targets) {
          const result = yield* Effect.gen(function* () {
            yield* options.owner;
            if (
              (yield* Clock.currentTimeMillis) >= until ||
              (yield* options.enabled) !== plan.enabled
            )
              return "changed" as const;
            const instance = yield* options.registry.getInstance(row.instance_id);
            if (!instance?.enabled || instance.nativeHistory !== history) return "changed" as const;
            const shared =
              yield* sql`SELECT 1 FROM provider_native_history WHERE driver=${row.driver} AND native_id=${row.native_id} AND thread_id<>${threadId} LIMIT 1`;
            if (shared.length) return "shared" as const;
            const privateOwner = row.driver === "axiom" ? plan.contentOwner : undefined;
            if (
              privateOwner &&
              (privateOwner.accountKey !== row.account ||
                privateOwner.instanceId !== row.instance_id)
            )
              return "changed" as const;
            const storage = privateOwner ? yield* openAstreaOwner(sql, privateOwner) : undefined;
            const removal = yield* history.remove(target);
            if (storage && removal === "removed") yield* storage.clear(threadId);
            return removal;
          }).pipe(Effect.catchCause(() => Effect.succeed("unconfirmed" as const)));
          if (result === "removed") {
            removed++;
            continue;
          }
          if (result === "unconfirmed") unconfirmed++;
          details.push({ name, reason: result });
        }
        return {
          removed,
          retained: details.length - unconfirmed,
          unconfirmed,
          details,
        } satisfies ThreadHistoryOutcome;
      });
    });
  return { preview, claim };
}
