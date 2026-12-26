import {
  type BehaviorDriver,
  MAX_BEHAVIOR_PLUGINS,
  MAX_BEHAVIOR_PLUGIN_BYTES,
  MAX_BEHAVIOR_REGISTRY_BYTES,
  ProviderDriverKind,
  SuspendedBehaviorPlugin,
} from "@cafecode/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { readBehaviorPackage } from "../behaviorPlugins/package.ts";
import { makePluginAcpDriver } from "./Drivers/PluginAcpDriver.ts";

export interface ApprovedDriver {
  readonly pluginId: string;
  readonly digest: string;
  readonly grantId: string;
  readonly driver: BehaviorDriver;
  /** Re-read the authoritative grant, including the reviewed bytes, before dispatch. */
  readonly admitted: Effect.Effect<boolean>;
}
export type ApprovedDriverRef = SubscriptionRef.SubscriptionRef<ApprovedDriver | null>;

interface Grant {
  readonly plugin_id: string;
  readonly native_grant_id: string | null;
  readonly grant_digest: string | null;
  readonly quarantined: number;
  readonly digest: string;
  readonly archive: Uint8Array | null;
}

const grantId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const validId = Schema.is(SuspendedBehaviorPlugin.fields.id);
const validDigest = Schema.is(SuspendedBehaviorPlugin.fields.digest);
const structural = (rows: readonly Pick<Grant, "plugin_id" | "digest">[]) =>
  rows.length <= MAX_BEHAVIOR_PLUGINS &&
  rows.every((row) => validId(row.plugin_id) && validDigest(row.digest));

function readGrants(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    // Only the server's owner workflow writes these records. A surviving
    // daemon never calls the registry's boot recovery or mints activations.
    // Check the structural budget over the whole catalog, including disabled
    // neighbors. A server in recovery cannot authorize a detached supervisor.
    const records = yield* sql<Grant>`
      SELECT plugin_id, native_grant_id, digest, grant_digest, quarantined,
        CASE WHEN length(archive) BETWEEN 1 AND ${MAX_BEHAVIOR_PLUGIN_BYTES} THEN archive END AS archive
      FROM behavior_plugin_revisions
      ORDER BY plugin_id LIMIT ${MAX_BEHAVIOR_PLUGINS + 1}
    `;
    const result = new Map<ProviderDriverKind, ApprovedDriver>();
    if (!structural(records) || !records.some((row) => grantId(row.native_grant_id))) return result;
    let expanded = 64;
    for (const row of records) {
      const { plugin_id: pluginId, digest, native_grant_id: grant } = row;
      const { archive } = row;
      if (!archive) return new Map<ProviderDriverKind, ApprovedDriver>();
      if (row.quarantined) continue;
      const item = yield* Effect.tryPromise(() => readBehaviorPackage(archive)).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (!item || item.revision.digest !== digest || item.revision.plugin.id !== pluginId)
        continue;
      expanded += 1 + item.size;
      if (expanded > MAX_BEHAVIOR_REGISTRY_BYTES)
        return new Map<ProviderDriverKind, ApprovedDriver>();
      if (!grantId(grant) || row.grant_digest !== digest) continue;
      const admitted = sql<{ plugin_id: string; digest: string; authorized: number }>`
        SELECT plugin_id, digest, CASE WHEN plugin_id = ${pluginId}
          AND native_grant_id = ${grant} AND grant_digest = ${digest} AND digest = ${digest}
          AND quarantined = 0 AND archive = ${item.archive} THEN 1 ELSE 0 END AS authorized
        FROM behavior_plugin_revisions
        WHERE EXISTS (SELECT 1 FROM behavior_plugin_registry WHERE singleton = 1)
        LIMIT ${MAX_BEHAVIOR_PLUGINS + 1}
      `.pipe(
        Effect.map(
          (rows) => structural(rows) && rows.some((candidate) => candidate.authorized === 1),
        ),
        Effect.orElseSucceed(() => false),
      );
      for (const driver of item.revision.plugin.drivers ?? []) {
        const key = ProviderDriverKind.make(driver.id);
        if (result.has(key)) return new Map<ProviderDriverKind, ApprovedDriver>();
        result.set(key, { pluginId, digest, driver, grantId: grant, admitted });
      }
    }
    return result;
  });
}

interface Registration {
  readonly current: ApprovedDriverRef;
  readonly factory: ReturnType<typeof makePluginAcpDriver>;
}

/**
 * The backend, in-process daemon and separate supervisor build this same
 * catalog from their own profile DB. Poll one integer when nothing changes.
 * A grant nonce survives replacement but never disable + re-enable, even
 * when polling coalesces both writes and the archive digest is identical.
 */
export const makeApprovedDriverCatalog = Effect.gen(function* () {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const disabled = yield* Config.string("CAFE_CODE_DISABLE_BEHAVIOR_PLUGINS").pipe(
    Config.withDefault("0"),
    Effect.orElseSucceed(() => "1"),
  );
  const registrations = new Map<ProviderDriverKind, Registration>();
  const probeSlots = yield* Semaphore.make(2);
  let generation: number | undefined;
  const apply = (next: ReadonlyMap<ProviderDriverKind, ApprovedDriver>) =>
    Effect.gen(function* () {
      for (const [key, { current }] of registrations) {
        const previous = SubscriptionRef.getUnsafe(current);
        const replacement = next.get(key);
        if (!replacement || previous?.grantId !== replacement.grantId) {
          registrations.delete(key);
          yield* SubscriptionRef.set(current, null);
        } else if (previous.digest !== replacement.digest) {
          // Keep one adapter and event subscription per account. The adapter
          // drains the previous revision's busy sessions, never its new sends.
          yield* SubscriptionRef.set(current, replacement);
        }
      }
      for (const [key, value] of next) {
        if (registrations.has(key)) continue;
        const current = yield* SubscriptionRef.make<ApprovedDriver | null>(value);
        registrations.set(key, { current, factory: makePluginAcpDriver(key, current, probeSlots) });
      }
    });
  const refresh = Effect.gen(function* () {
    if (!sql || disabled === "1") return false;
    const [row] = yield* sql<{ generation: number }>`
      SELECT generation FROM behavior_plugin_registry WHERE singleton = 1
    `;
    if (row && generation === row.generation) return false;
    const next = row ? yield* readGrants(sql) : new Map<ProviderDriverKind, ApprovedDriver>();
    yield* apply(next);
    generation = row?.generation;
    return true;
  }).pipe(
    Effect.catch(() => {
      generation = undefined;
      return registrations.size ? apply(new Map()).pipe(Effect.as(true)) : Effect.succeed(false);
    }),
  );
  return {
    refresh,
    drivers: () => [...registrations.values()].map(({ factory }) => factory),
    poll: !!sql && disabled !== "1",
  };
});
