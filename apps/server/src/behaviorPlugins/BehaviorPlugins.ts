import { randomUUID } from "node:crypto";
import {
  type BehaviorCatalog,
  type BehaviorEntry,
  hasNativeBehavior,
  needsBehaviorRuntime,
  BehaviorRequest,
  type BehaviorResult,
  SuspendedBehaviorPlugin,
  MAX_BEHAVIOR_PLUGIN_BYTES,
  MAX_BEHAVIOR_PLUGINS,
  MAX_BEHAVIOR_REGISTRY_BYTES,
} from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as SqlError from "effect/unstable/sql/SqlError";

import { withWriteTransaction } from "../persistence/sqliteTransaction.ts";
import { behaviorDigest, readBehaviorPackage } from "./package.ts";
import { makeBehaviorRuntime, type Installed } from "./runtime.ts";
import { observesTurns } from "./runtimeStore.ts";

export interface BehaviorPluginsShape extends Pick<
  Effect.Success<ReturnType<typeof makeBehaviorRuntime>>,
  "read" | "watch" | "invoke" | "wake" | "pump"
> {
  readonly current: () => BehaviorCatalog;
  readonly stream: Stream.Stream<BehaviorCatalog>;
  readonly manage: (
    request: BehaviorRequest,
    checkOwner: Effect.Effect<boolean>,
  ) => Effect.Effect<BehaviorResult>;
}

export class BehaviorPlugins extends Context.Service<BehaviorPlugins, BehaviorPluginsShape>()(
  "cafecode/server/BehaviorPlugins",
) {}

// An older client must still be able to decode unrelated policies. Driver
// executable configuration is part of the local owner's review only.
export function behaviorCatalogFor(
  catalog: BehaviorCatalog,
  owner: boolean,
  runtime?: 1,
): BehaviorCatalog {
  if (owner && runtime === 1) return catalog;
  const entries: BehaviorEntry[] = [];
  for (const entry of catalog.entries) {
    if (!owner && !entry.enabled) continue;
    if (!runtime && needsBehaviorRuntime(entry.plugin)) continue;
    if (!owner && entry.plugin.drivers) {
      const { drivers: _drivers, ...plugin } = entry.plugin;
      const capabilities = plugin.capabilities.filter((c) => c !== "providers.register");
      if (capabilities.length) entries.push({ ...entry, plugin: { ...plugin, capabilities } });
    } else entries.push(entry);
  }
  return owner
    ? { ...catalog, entries }
    : { generation: catalog.generation, entries, ...(catalog.recovery ? { recovery: true } : {}) };
}
type Suspended = {
  readonly info: SuspendedBehaviorPlugin;
  readonly archive: Uint8Array;
};
type Registry = {
  readonly installed: ReadonlyMap<string, Installed>;
  readonly suspended: ReadonlyMap<string, Suspended>;
  readonly catalog: BehaviorCatalog;
};

type Failure = Extract<BehaviorResult, { kind: "error" }>;
const failure = (reason: Failure["reason"]): Failure => ({ kind: "error", reason });
const decodeRequest = Schema.decodeUnknownOption(BehaviorRequest);
const validId = Schema.is(SuspendedBehaviorPlugin.fields.id);
const validDigest = Schema.is(SuspendedBehaviorPlugin.fields.digest);

function freeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freeze(child);
}

function snapshot(
  generation: number,
  installed: ReadonlyMap<string, Installed>,
  suspended: ReadonlyMap<string, Suspended> = new Map(),
  recovery = false,
): Registry {
  const catalog: BehaviorCatalog = {
    generation,
    entries: [...installed.keys()].toSorted().map((id) => {
      const {
        revision: { plugin, digest },
        activationId,
      } = installed.get(id)!;
      return activationId === null
        ? { plugin, digest, enabled: false }
        : { plugin, digest, enabled: true, activationId };
    }),
    ...(suspended.size ? { suspended: [...suspended.values()].map((item) => item.info) } : {}),
    ...(recovery ? { recovery: true } : {}),
  };
  // A caller retaining a public snapshot must never be able to mutate the
  // policy read by the orchestration engine or the next owner's review.
  freeze(catalog);
  return { catalog, installed, suspended };
}

function fits(
  installed: ReadonlyMap<string, Installed>,
  suspended: ReadonlyMap<string, Suspended>,
) {
  if (installed.size + suspended.size > MAX_BEHAVIOR_PLUGINS) return false;
  // Keep the API 1 admission budget stable across upgrades. The compact
  // owner-only suspension envelope fits inside the per-row reservation.
  let bytes = 64 + installed.size + suspended.size;
  for (const item of installed.values()) bytes += item.size;
  // A suspended package still occupies storage. Its old expanded size is
  // unknown on downgrade, so reserve the maximum before admitting more ZIPs.
  for (const item of suspended.values()) {
    bytes +=
      item.info.reason === "unsupported"
        ? MAX_BEHAVIOR_PLUGIN_BYTES
        : Math.max(256, item.archive.byteLength);
  }
  return bytes <= MAX_BEHAVIOR_REGISTRY_BYTES;
}

const decode = (archive: Uint8Array) =>
  Effect.tryPromise({
    try: () => readBehaviorPackage(archive),
    catch: () => failure("invalid"),
  });

function recovery(generation: number) {
  return snapshot(generation, new Map(), new Map(), true);
}

function recover(sql: SqlClient.SqlClient) {
  return withWriteTransaction(
    sql,
    Effect.gen(function* () {
      yield* sql`UPDATE behavior_plugin_revisions SET grant_digest = NULL, native_grant_id = NULL
        WHERE grant_digest IS NOT NULL OR native_grant_id IS NOT NULL`;
      yield* sql`UPDATE behavior_plugin_state SET observing=0 WHERE observing<>0`;
      yield* sql`DELETE FROM behavior_plugin_feed`;
      // A damaged profile may be missing the counter itself. Starting at 1
      // would let a delayed approval from the first installation match again.
      const freshGeneration = yield* Clock.currentTimeMillis;
      const [row] = yield* sql<{ generation: number }>`
        INSERT INTO behavior_plugin_registry (singleton, generation) VALUES (1, ${freshGeneration})
        ON CONFLICT (singleton) DO UPDATE SET generation = generation + 1
        RETURNING generation
      `;
      return recovery(row?.generation ?? 0);
    }),
  );
}

interface StoredRevision {
  readonly plugin_id: string;
  readonly digest: string;
  readonly archive: Uint8Array;
  readonly grant_digest: string | null;
  readonly quarantined: number;
}

// Keep an older host's inability to decode a future contribution separate
// from actual damage. Quarantine only the mismatched rows we inspected.
function quarantine(sql: SqlClient.SqlClient, generation: number, rows: readonly StoredRevision[]) {
  return withWriteTransaction(
    sql,
    Effect.gen(function* () {
      const updated = yield* sql`
        UPDATE behavior_plugin_registry SET generation = generation + 1
        WHERE singleton = 1 AND generation = ${generation} RETURNING generation
      `;
      if (updated.length !== 1) return yield* Effect.fail(failure("changed"));
      for (const row of rows) {
        const quarantined = yield* sql`
          UPDATE behavior_plugin_revisions SET quarantined = 1, grant_digest = NULL
          WHERE plugin_id = ${row.plugin_id} AND digest = ${row.digest} AND archive = ${row.archive}
            AND quarantined = 0 AND grant_digest IS ${row.grant_digest}
          RETURNING plugin_id
        `;
        if (quarantined.length !== 1) return yield* Effect.fail(failure("changed"));
      }
      return generation + 1;
    }),
  );
}

// An intact grant survives a downgrade, but an unsupported decoder cannot
// be a subscriber. Resume at the new head with a durable gap, even if we
// crash before the first worker can run. Normal boots perform one small read.
function reconcileObservers(
  sql: SqlClient.SqlClient,
  generation: number,
  installed: ReadonlyMap<string, Installed>,
) {
  return Effect.gen(function* () {
    const rows = yield* sql<{
      plugin_id: string;
      digest: string;
      observing: number;
    }>`SELECT plugin_id,digest,observing FROM behavior_plugin_state`;
    const changes = rows.flatMap((row) => {
      const item = installed.get(row.plugin_id);
      const active = Boolean(
        item?.activationId &&
        item.revision.digest === row.digest &&
        observesTurns(item.revision.plugin),
      );
      return active === Boolean(row.observing) ? [] : [{ id: row.plugin_id, active }];
    });
    if (!changes.length) return;
    yield* withWriteTransaction(
      sql,
      Effect.gen(function* () {
        const fresh =
          yield* sql`SELECT 1 FROM behavior_plugin_registry WHERE singleton=1 AND generation=${generation}`;
        if (!fresh.length) return yield* Effect.fail(failure("changed"));
        for (const { id, active } of changes) {
          if (active) {
            yield* sql`UPDATE behavior_plugin_state SET observing=1,pending_gap=1,version=version+1,
            cursor=coalesce((SELECT seq FROM sqlite_sequence WHERE name='behavior_plugin_feed'),0)
            WHERE plugin_id=${id} AND observing=0`;
          } else {
            yield* sql`UPDATE behavior_plugin_state SET observing=0,version=version+1 WHERE plugin_id=${id} AND observing=1`;
          }
        }
        yield* sql`DELETE FROM behavior_plugin_feed WHERE NOT EXISTS (SELECT 1 FROM behavior_plugin_state WHERE observing=1)`;
      }),
    );
  });
}

function load(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    const mode = yield* Config.string("CAFE_CODE_DISABLE_BEHAVIOR_PLUGINS").pipe(
      Config.withDefault("0"),
    );
    // This path deliberately never selects a single archive. It must survive
    // a bad package reader as well as a broken set of active contributions.
    if (mode === "1") return yield* recover(sql);
    const { generation, rows } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<{ generation: number }>`
          SELECT generation FROM behavior_plugin_registry WHERE singleton = 1
        `;
        const rows = yield* sql<StoredRevision>`
          SELECT plugin_id, digest, archive, grant_digest, quarantined
          FROM behavior_plugin_revisions ORDER BY plugin_id
          LIMIT ${MAX_BEHAVIOR_PLUGINS + 1}
        `;
        return { generation: row?.generation, rows };
      }),
    );
    if (generation === undefined) return yield* recover(sql);
    // A separate provider daemon reads durable grants. An in-memory recovery
    // snapshot alone would leave the daemon free to launch a native driver.
    if (rows.length > MAX_BEHAVIOR_PLUGINS) return yield* recover(sql);
    const installed = new Map<string, Installed>();
    const suspended = new Map<string, Suspended>();
    const damaged: StoredRevision[] = [];
    // No inflation or JSON work under the database lock. Never revive a grant
    // based only on a stored ID or on old, already-resolved contribution data.
    for (const row of rows) {
      const { plugin_id: id, digest, archive, grant_digest: grant } = row;
      if (!validId(id) || !validDigest(digest)) return yield* recover(sql);
      const intact =
        !row.quarantined &&
        (grant === null || grant === digest) &&
        behaviorDigest(archive) === digest;
      const item = intact ? yield* decode(archive).pipe(Effect.orElseSucceed(() => null)) : null;
      if (item && item.revision.plugin.id === id) {
        installed.set(id, { ...item, activationId: grant === null ? null : randomUUID() });
        continue;
      }
      const unsupported = intact && !item;
      if (!unsupported && !row.quarantined) damaged.push(row);
      suspended.set(id, {
        archive,
        info: {
          id,
          digest,
          reason: unsupported ? "unsupported" : "corrupt",
          granted: unsupported && grant !== null,
        },
      });
    }
    // Do not evict a valid neighbor on downgrade. Reserve the unknown
    // expansion cost of suspended archives only when adding new bytes.
    if (!fits(installed, new Map())) return yield* recover(sql);
    const next = damaged.length ? yield* quarantine(sql, generation, damaged) : generation;
    yield* reconcileObservers(sql, next, installed);
    return snapshot(next, installed, suspended);
  }).pipe(
    Effect.retry({
      times: 1,
      while: (error) => "kind" in error && error.kind === "error" && error.reason === "changed",
    }),
    Effect.catch(() =>
      Effect.logWarning("Behavior plugin storage unavailable. Entering recovery.").pipe(
        Effect.as(recovery(0)),
      ),
    ),
  );
}

export const makeBehaviorPlugins = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let state = yield* load(sql);
  const runtime = yield* makeBehaviorRuntime(sql, () => state.catalog.generation);
  yield* runtime.reconcile(state.installed);
  const changes = yield* PubSub.sliding<BehaviorCatalog>({ capacity: 1, replay: 1 });
  yield* PubSub.publish(changes, state.catalog);
  const writer = yield* Semaphore.make(1);
  const pending = yield* Semaphore.make(8);
  // Even a full queue of expensive ZIP reviews or worker initializations
  // must leave the owner a way to revoke the currently running revision.
  const revocations = yield* Semaphore.make(4);

  const apply = (input: BehaviorRequest, checkOwner: Effect.Effect<boolean>) =>
    Effect.gen(function* () {
      if (!(yield* checkOwner)) return failure("forbidden");
      if (state.catalog.recovery) return failure("unavailable");
      const decoded = decodeRequest(input, { onExcessProperty: "error" });
      if (Option.isNone(decoded)) return failure("invalid");
      const request = decoded.value;
      const { generation } = state.catalog;
      if (request.kind !== "review" && request.generation !== generation) return failure("changed");

      const next = new Map(state.installed);
      const suspended = new Map(state.suspended);
      let write: Effect.Effect<readonly unknown[], SqlError.SqlError>;
      let activation: Installed | undefined;
      if (
        request.kind === "review" ||
        request.kind === "install" ||
        request.kind === "replaceActive"
      ) {
        const bytes = Buffer.from(request.archiveBase64, "base64");
        if (bytes.toString("base64") !== request.archiveBase64) return failure("invalid");
        const item = yield* decode(bytes);
        const { digest, plugin } = item.revision;
        if (needsBehaviorRuntime(plugin) && request.runtime !== 1) return failure("invalid");
        if (request.kind === "review") {
          if (!(yield* checkOwner)) return failure("forbidden");
          return { kind: "review", revision: item.revision, generation } satisfies BehaviorResult;
        }
        const previous = next.get(plugin.id);
        if (
          request.digest !== digest ||
          previous?.revision.digest === digest ||
          suspended.has(plugin.id)
        )
          return failure("changed");
        const activate = request.kind === "replaceActive";
        if (activate) {
          if (hasNativeBehavior(plugin) && request.nativeApproval !== digest)
            return failure("forbidden");
          if (!previous?.activationId || previous.revision.digest !== request.previousDigest)
            return failure("changed");
        } else if (previous?.activationId) {
          // Even an old client must never turn an active policy off via install.
          return failure("changed");
        }
        next.set(plugin.id, { ...item, activationId: activate ? randomUUID() : null });
        if (activate) activation = next.get(plugin.id);
        if (!fits(next, suspended)) return failure("full");
        // A single compare-and-swap binds approval to both archives. An
        // unobserved install must also fail if a row has appeared meanwhile.
        write = previous
          ? sql`
            UPDATE behavior_plugin_revisions SET digest = ${digest}, archive = ${item.archive},
              grant_digest = ${activate ? digest : null}
            WHERE plugin_id = ${plugin.id} AND digest = ${previous.revision.digest}
              AND archive = ${previous.archive} AND quarantined = 0
              AND grant_digest IS ${activate ? previous.revision.digest : null}
            RETURNING plugin_id
          `
          : sql`
            INSERT INTO behavior_plugin_revisions (plugin_id, digest, archive)
            VALUES (${plugin.id}, ${digest}, ${item.archive})
            ON CONFLICT (plugin_id) DO NOTHING RETURNING plugin_id
          `;
      } else if (request.kind === "disableAll") {
        for (const [id, item] of next) next.set(id, { ...item, activationId: null });
        for (const [id, item] of suspended) {
          suspended.set(id, { ...item, info: { ...item.info, granted: false } });
        }
        write = sql`UPDATE behavior_plugin_revisions SET grant_digest = NULL WHERE grant_digest IS NOT NULL`;
      } else {
        const { id, digest } = request;
        const item = next.get(id);
        if (request.kind === "remove") {
          const inactive = suspended.get(id);
          const stored = item ?? inactive;
          if (!stored || (item?.revision.digest ?? inactive?.info.digest) !== digest)
            return failure("changed");
          next.delete(id);
          suspended.delete(id);
          write = sql`
            DELETE FROM behavior_plugin_revisions WHERE plugin_id = ${id} AND digest = ${digest}
              AND archive = ${stored.archive}
              AND grant_digest IS ${item?.activationId || inactive?.info.granted ? digest : null}
              AND quarantined = ${inactive?.info.reason === "corrupt" ? 1 : 0}
            RETURNING plugin_id
          `;
        } else {
          if (!item || item.revision.digest !== digest) return failure("changed");
          const enabled = request.kind === "enable";
          if (enabled && needsBehaviorRuntime(item.revision.plugin) && request.runtime !== 1)
            return failure("invalid");
          if (
            enabled &&
            hasNativeBehavior(item.revision.plugin) &&
            request.nativeApproval !== digest
          )
            return failure("forbidden");
          if (enabled === (item.activationId !== null)) return failure("changed");
          next.set(id, { ...item, activationId: enabled ? randomUUID() : null });
          if (enabled) activation = next.get(id);
          // Confirm the bytes still match the reviewed revision, even if another
          // writer has modified a row without advancing the generation.
          write = sql`
            UPDATE behavior_plugin_revisions SET grant_digest = ${enabled ? digest : null}
            WHERE plugin_id = ${id} AND digest = ${digest} AND archive = ${item.archive}
              AND quarantined = 0 AND grant_digest IS ${item.activationId ? digest : null}
            RETURNING plugin_id
          `;
        }
      }

      const prepared = snapshot(generation + 1, next, suspended);
      if (state.catalog.generation !== generation) return failure("changed");
      if (activation?.module && !(yield* checkOwner)) return failure("forbidden");
      const activate = activation
        ? yield* runtime.prepare(activation, state.installed.get(activation.revision.plugin.id))
        : undefined;
      const commit = withWriteTransaction(
        sql,
        Effect.gen(function* () {
          // Revalidate the initiating session after ZIP work and after waiting for
          // SQLite's writer. Only host auth reads and bounded SQL run in here.
          if (!(yield* checkOwner)) return yield* Effect.fail(failure("forbidden"));
          const changed = yield* sql`
            UPDATE behavior_plugin_registry SET generation = generation + 1
            WHERE singleton = 1 AND generation = ${generation} RETURNING generation
          `;
          if (changed.length !== 1) return yield* Effect.fail(failure("changed"));
          const rows = yield* write;
          if (request.kind !== "disableAll" && rows.length !== 1)
            return yield* Effect.fail(failure("changed"));
          if (activate && !(yield* activate)) return yield* Effect.fail(failure("changed"));
        }),
      );
      // Never expose a tentative revision or let interruption split a successful
      // commit from publication. A slow subscriber only needs the latest state.
      yield* commit.pipe(
        Effect.andThen(() => {
          state = prepared;
          return Effect.andThen(
            runtime.reconcile(prepared.installed),
            PubSub.publish(changes, prepared.catalog),
          );
        }),
        Effect.uninterruptible,
        writer.withPermits(1),
      );
      return {
        kind: "saved",
        catalog: behaviorCatalogFor(prepared.catalog, true, request.runtime),
      } satisfies BehaviorResult;
    });

  const manage: BehaviorPluginsShape["manage"] = (request, checkOwner) =>
    apply(request, checkOwner).pipe(
      (request.kind === "disableAll" || request.kind === "disable" || request.kind === "remove"
        ? revocations
        : pending
      ).withPermitsIfAvailable(1),
      Effect.map(Option.getOrElse(() => failure("unavailable"))),
      Effect.catch((error) => Effect.succeed("kind" in error ? error : failure("unavailable"))),
    );

  return {
    current: () => state.catalog,
    ...runtime,
    stream: Stream.fromPubSub(changes),
    manage,
  } satisfies BehaviorPluginsShape;
});

export const BehaviorPluginsLive = Layer.effect(
  BehaviorPlugins,
  makeBehaviorPlugins.pipe(Effect.tap((service) => Effect.forkScoped(service.serve))),
);
