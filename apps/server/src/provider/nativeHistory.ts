import { createHash } from "node:crypto";
import type { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export interface NativeCreation {
  readonly threadId: ThreadId;
  readonly nativeId: string;
  readonly cwd: string;
  readonly created: boolean;
  readonly account?: string;
}

export interface NativeHistoryTarget {
  readonly nativeId: string;
  readonly cwd: string;
  readonly scope: string;
  readonly account: string;
}

export type NativeRemoval =
  | "removed"
  | "busy"
  | "changed"
  | "shared"
  | "unavailable"
  | "unconfirmed";
export interface NativeHistory {
  readonly record: (creation: NativeCreation) => Effect.Effect<void>;
  readonly matches: (target: NativeHistoryTarget) => Effect.Effect<boolean>;
  readonly remove: (target: NativeHistoryTarget) => Effect.Effect<NativeRemoval>;
  readonly remote: boolean;
  readonly descendants: boolean;
}

export const nativeUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const historyDigest = (parts: ReadonlyArray<unknown>) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// A profile commitment is an equality check, never a client-selectable path.
// Drivers close over admitted settings and execution environments, including
// private Debug homes. They alone can invoke a native destructive operation.
export const makeNativeHistory = Effect.fn("makeNativeHistory")(function* <RemovalError>(options: {
  readonly driver: string;
  readonly instanceId: ProviderInstanceId;
  readonly scope: Effect.Effect<string | undefined>;
  readonly remote?: boolean;
  readonly descendants?: boolean;
  readonly validId?: (id: string) => boolean;
  readonly remove: (target: NativeHistoryTarget) => Effect.Effect<NativeRemoval, RemovalError>;
}) {
  const database = yield* Effect.serviceOption(SqlClient.SqlClient);
  const valid = (id: string) =>
    id.length <= 256 && (options.validId ? options.validId(id) : nativeUuid.test(id));
  const record: NativeHistory["record"] = (creation) =>
    Effect.gen(function* () {
      if (
        Option.isNone(database) ||
        !valid(creation.nativeId) ||
        !creation.cwd ||
        creation.cwd.length > 8192 ||
        creation.cwd.includes("\0")
      )
        return;
      const sql = database.value;
      const scope = yield* options.scope;
      // Even an unqualified resume counts as a reference. A later resume
      // cannot promote it to ownership, change the cwd, or move its account.
      yield* sql`INSERT INTO provider_native_history
        (thread_id, driver, instance_id, native_id, scope, cwd, account, owned)
        VALUES (${creation.threadId}, ${options.driver}, ${options.instanceId},
          ${creation.nativeId}, ${scope ?? ""}, ${creation.cwd}, ${creation.account ?? ""},
          ${creation.created && scope ? 1 : 0})
        ON CONFLICT DO NOTHING`;
    }).pipe(
      // A missing receipt withholds cleanup. It must never fail a send or
      // disclose provider paths, evidence or SQL bindings in a diagnostic.
      Effect.catch(() => Effect.logWarning("provider.history.record-unavailable")),
    );
  const matches = (target: NativeHistoryTarget) =>
    Effect.gen(function* () {
      return valid(target.nativeId) && !!target.scope && (yield* options.scope) === target.scope;
    });
  const remove: NativeHistory["remove"] = (target) =>
    Effect.gen(function* () {
      if (!(yield* matches(target))) return "changed" as const;
      return yield* options.remove(target);
    }).pipe(
      Effect.timeout("18 seconds"),
      Effect.catch(() => Effect.succeed("unconfirmed" as const)),
    );
  return {
    record,
    matches,
    remove,
    remote: options.remote ?? false,
    descendants: options.descendants ?? true,
  } satisfies NativeHistory;
});
