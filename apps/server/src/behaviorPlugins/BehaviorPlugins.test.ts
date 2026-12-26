import { createHash } from "node:crypto";
import {
  BehaviorCommand,
  MAX_BEHAVIOR_PLUGINS,
  MAX_BEHAVIOR_REGISTRY_BYTES,
  type BehaviorRequest,
} from "@cafecode/contracts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it } from "vitest";

import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { makeBehaviorPlugins, type BehaviorPluginsShape } from "./BehaviorPlugins.ts";

const owner = Effect.succeed(true);
const encodeCommands = Schema.encodeSync(Schema.fromJsonString(Schema.Array(BehaviorCommand)));
const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      Effect.provide(SqlitePersistenceTest),
    ),
  );

function fixture(id = "menu", title = "Focus", padding = 0, level: 0 | 6 = 6) {
  const archive = pluginZip(
    {
      "manifest.json": {
        format: 3,
        hostApi: 1,
        id,
        name: "Menu",
        version: "1.0.0",
        capabilities: ["commands.register"],
        contributes: { commands: { api: 1, file: "commands.json" } },
      },
      "commands.json":
        " ".repeat(padding) +
        encodeCommands([{ id: "focus", title, action: { kind: "toggleSidebar" } }]),
    },
    level,
  );
  const digest = createHash("sha256").update(archive).digest("hex");
  const archiveBase64 = Buffer.from(archive).toString("base64");
  return {
    archive,
    digest,
    review: { kind: "review", archiveBase64 } satisfies BehaviorRequest,
    install: (generation: number) =>
      ({ kind: "install", generation, digest, archiveBase64 }) satisfies BehaviorRequest,
    replace: (previousDigest: string, generation: number) =>
      ({
        kind: "replaceActive",
        generation,
        previousDigest,
        digest,
        archiveBase64,
      }) satisfies BehaviorRequest,
    change: (kind: "enable" | "disable" | "remove", generation: number) =>
      ({ kind, generation, digest, id }) satisfies BehaviorRequest,
  };
}

const original = fixture();
const replacement = fixture("menu", "Navigate");
const changed = { kind: "error", reason: "changed" };

function save(service: BehaviorPluginsShape, request: BehaviorRequest) {
  return service.manage(request, owner).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        expect(result).toEqual({ kind: "saved", catalog: service.current() });
      }),
    ),
  );
}

it("publishes the initial and committed catalogs, persists exact grants and never grants during review", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      expect(service.current()).toEqual({ generation: 0, entries: [] });
      expect(yield* Stream.runHead(service.stream)).toEqual(Option.some(service.current()));
      const preview = yield* service.manage(original.review, owner);
      expect(preview).toMatchObject({
        kind: "review",
        generation: 0,
        revision: { digest: original.digest },
      });
      expect(service.current().entries).toHaveLength(0);

      yield* save(service, original.install(0));
      expect(service.current().entries[0]).toMatchObject({
        enabled: false,
        digest: original.digest,
      });
      yield* save(service, original.change("enable", 1));
      const active = service.current();
      expect(active.entries[0]?.enabled).toBe(true);
      expect(Object.isFrozen(active.entries[0]?.plugin.commands[0]?.action)).toBe(true);
      expect(yield* Stream.runHead(service.stream)).toEqual(Option.some(active));
      const firstId = active.entries[0]?.activationId;
      expect(firstId).toBeDefined();
      const restored = (yield* makeBehaviorPlugins).current();
      expect(restored.entries[0]).toMatchObject({ enabled: true, digest: original.digest });
      expect(restored.entries[0]?.activationId).not.toBe(firstId);

      const review = yield* service.manage(replacement.review, owner);
      expect(review).toMatchObject({
        kind: "review",
        generation: 2,
        revision: { digest: replacement.digest },
      });
      expect(service.current()).toBe(active);
      expect(
        yield* service.manage({ ...replacement.install(2), digest: original.digest }, owner),
      ).toEqual(changed);
      expect(service.current()).toBe(active);
      expect(yield* service.manage(replacement.install(2), owner)).toEqual(changed);
      const swap = replacement.replace(original.digest, 2);
      yield* save(service, swap);
      const replaced = service.current();
      expect(replaced.entries[0]).toMatchObject({ enabled: true, digest: replacement.digest });
      expect(replaced.entries[0]?.activationId).not.toBe(firstId);
      expect(yield* Stream.runHead(service.stream)).toEqual(Option.some(replaced));
      expect(yield* service.manage(swap, owner)).toEqual(changed);
      expect((yield* makeBehaviorPlugins).current().entries[0]).toMatchObject({
        enabled: true,
        digest: replacement.digest,
      });
      expect(yield* service.manage(original.change("enable", 3), owner)).toEqual(changed);
      yield* save(service, replacement.change("disable", 3));
      expect(yield* service.manage(original.replace(replacement.digest, 4), owner)).toEqual(
        changed,
      );
      yield* save(service, original.install(4));
      const restart = yield* makeBehaviorPlugins;
      expect(restart.current()).toEqual(service.current());
      expect(restart.current().entries[0]?.enabled).toBe(false);
      yield* save(restart, original.change("remove", 5));
      expect((yield* makeBehaviorPlugins).current()).toEqual({ generation: 6, entries: [] });
    }),
  ));

it("preserves an activation on peer edits, and retires it even across coalesced same-byte reapproval", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      yield* save(service, original.install(0));
      yield* save(service, original.change("enable", 1));
      const activation = service.current().entries[0]?.activationId;
      yield* save(service, fixture("peer").install(2));
      expect(service.current().entries[0]?.activationId).toBe(activation);
      yield* save(service, original.change("disable", 3));
      expect(service.current().entries[0]?.activationId).toBeUndefined();
      yield* save(service, original.change("enable", 4));
      expect(service.current().entries[0]?.activationId).toBeDefined();
      expect(service.current().entries[0]?.activationId).not.toBe(activation);
    }),
  ));

it("requires exact new and previous bytes, generation, active grant and continuing owner authority", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* makeBehaviorPlugins;
      yield* save(service, original.install(0));
      yield* save(service, original.change("enable", 1));
      const active = service.current();
      const swap = replacement.replace(original.digest, 2);
      for (const bad of [
        { ...swap, generation: 1 },
        { ...swap, digest: original.digest },
        { ...swap, previousDigest: replacement.digest },
        fixture("peer").replace(original.digest, 2),
        original.replace(original.digest, 2),
      ]) {
        expect(yield* service.manage(bad, owner)).toEqual(changed);
      }
      expect(yield* service.manage({ ...swap, archiveBase64: "YmFk" }, owner)).toEqual({
        kind: "error",
        reason: "invalid",
      });
      let checks = 0;
      expect(
        yield* service.manage(
          swap,
          Effect.sync(() => ++checks === 1),
        ),
      ).toEqual({ kind: "error", reason: "forbidden" });
      expect(checks).toBe(2);
      yield* sql`UPDATE behavior_plugin_revisions SET grant_digest = NULL`;
      expect(yield* service.manage(swap, owner)).toEqual(changed);
      yield* sql`UPDATE behavior_plugin_revisions SET grant_digest = digest, archive = ${replacement.archive}`;
      expect(yield* service.manage(swap, owner)).toEqual(changed);
      expect(service.current()).toBe(active);
      expect(yield* sql`SELECT generation FROM behavior_plugin_registry`).toEqual([
        { generation: 2 },
      ]);
    }),
  ));

it("rejects a non-owner or a session lost while waiting for review or commit", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      for (const request of [original.review, original.install(0)]) {
        const forbidden = { kind: "error", reason: "forbidden" };
        expect(yield* service.manage(request, Effect.succeed(false))).toEqual(forbidden);
        let checks = 0;
        expect(
          yield* service.manage(
            request,
            Effect.sync(() => ++checks === 1),
          ),
        ).toEqual(forbidden);
        expect(checks).toBe(2);
      }
      expect(
        yield* service.manage(
          { ...original.review, archiveBase64: original.review.archiveBase64 + " " },
          owner,
        ),
      ).toEqual({ kind: "error", reason: "invalid" });
      expect(yield* service.manage({ ...original.review, archiveBase64: "YmFk" }, owner)).toEqual({
        kind: "error",
        reason: "invalid",
      });
      expect((yield* makeBehaviorPlugins).current()).toEqual({ generation: 0, entries: [] });
    }),
  ));

it("serializes concurrent approvals and rejects stale generations even across independent registries", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const other = yield* makeBehaviorPlugins;
      const competing = yield* Effect.all(
        [service.manage(original.install(0), owner), service.manage(replacement.install(0), owner)],
        { concurrency: "unbounded" },
      );
      expect(competing.filter((item) => item.kind === "saved")).toHaveLength(1);
      expect(competing).toContainEqual(changed);
      expect(yield* other.manage(replacement.install(0), owner)).toEqual(changed);
      expect((yield* makeBehaviorPlugins).current()).toEqual(service.current());
      expect(service.current().generation).toBe(1);
    }),
  ));

it("coalesces a slow live subscriber to the latest committed catalog", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      const pull = yield* Stream.toPull(service.stream);
      expect(yield* pull).toEqual([service.current()]);
      yield* save(service, original.install(0));
      yield* save(service, original.change("enable", 1));
      yield* save(service, { kind: "disableAll", generation: 2 });
      expect(yield* pull).toEqual([service.current()]);
      expect(service.current().entries[0]?.enabled).toBe(false);
      expect(yield* service.manage(original.change("enable", 1), owner)).toEqual(changed);
    }).pipe(Effect.scoped, Effect.timeout("2 seconds")),
  ));

it("rolls back generation and keeps the last active revision when a replacement cannot commit", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* makeBehaviorPlugins;
      yield* save(service, original.install(0));
      yield* save(service, original.change("enable", 1));
      const active = service.current();
      yield* sql`CREATE TRIGGER fail_replacement BEFORE UPDATE OF archive ON behavior_plugin_revisions
      BEGIN SELECT RAISE(ABORT, 'private SQL failure'); END`;
      expect(yield* service.manage(replacement.replace(original.digest, 2), owner)).toEqual({
        kind: "error",
        reason: "unavailable",
      });
      expect(service.current()).toBe(active);
      expect((yield* makeBehaviorPlugins).current()).toMatchObject({
        generation: 2,
        entries: [{ enabled: true, digest: original.digest }],
      });
      yield* save(service, { kind: "disableAll", generation: 2 });
      expect((yield* makeBehaviorPlugins).current().entries[0]?.enabled).toBe(false);
    }),
  ));

it("checks bytes at grant time and quarantines only damaged revisions, preserving other grants", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* makeBehaviorPlugins;
      const retained = fixture("other");
      yield* save(service, retained.install(0));
      yield* save(service, retained.change("enable", 1));
      yield* save(service, original.install(2));
      yield* sql`UPDATE behavior_plugin_revisions SET archive = ${replacement.archive} WHERE plugin_id = 'menu'`;
      expect(yield* service.manage(original.change("enable", 3), owner)).toEqual(changed);
      expect((yield* makeBehaviorPlugins).current()).toMatchObject({
        generation: 4,
        entries: [{ enabled: true, digest: retained.digest }],
        suspended: [{ id: "menu", reason: "corrupt", granted: false, digest: original.digest }],
      });
      const repaired = yield* makeBehaviorPlugins;
      expect(yield* repaired.manage(original.install(4), owner)).toEqual(changed);
      yield* save(repaired, original.change("remove", 4));
      yield* save(repaired, original.install(5));
      const restart = yield* makeBehaviorPlugins;
      expect(restart.current().suspended).toBeUndefined();
      expect(restart.current().entries).toMatchObject([
        { enabled: false, digest: original.digest },
        { enabled: true, digest: retained.digest },
      ]);
    }),
  ));

it("suspends intact unknown revisions without forgetting approvals, reserves capacity, and revokes dormant grants", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* makeBehaviorPlugins;
      yield* save(service, original.install(0));
      yield* save(service, original.change("enable", 1));
      const archive = pluginZip({ "manifest.json": { id: "future", format: 3, hostApi: 2 } });
      const digest = createHash("sha256").update(archive).digest("hex");
      yield* sql`INSERT INTO behavior_plugin_revisions (plugin_id, digest, archive, grant_digest)
      VALUES ('future', ${digest}, ${archive}, ${digest})`;
      const older = yield* makeBehaviorPlugins;
      expect(older.current()).toMatchObject({
        generation: 2,
        entries: [{ enabled: true, digest: original.digest }],
        suspended: [{ id: "future", reason: "unsupported", granted: true, digest }],
      });
      expect(yield* older.manage(fixture("future").install(2), owner)).toEqual(changed);
      expect(yield* older.manage(fixture("future").replace(digest, 2), owner)).toEqual(changed);
      expect(
        yield* sql`SELECT grant_digest, quarantined FROM behavior_plugin_revisions WHERE plugin_id = 'future'`,
      ).toEqual([{ grant_digest: digest, quarantined: 0 }]);
      for (let i = 0; i < 3; i++)
        yield* save(older, fixture("large" + i, "Title", 240_000).install(2 + i));
      expect(yield* older.manage(fixture("large4", "Title", 240_000).install(5), owner)).toEqual({
        kind: "error",
        reason: "full",
      });
      yield* save(older, { kind: "disableAll", generation: 5 });
      expect(older.current().suspended?.[0]?.granted).toBe(false);
      const restart = yield* makeBehaviorPlugins;
      expect(restart.current()).toEqual(older.current());
      yield* save(restart, { kind: "remove", id: "future", digest, generation: 6 });
      expect(restart.current().suspended).toBeUndefined();
    }),
  ));

it("recovery revokes every grant without examining even a malformed archive", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* makeBehaviorPlugins;
      yield* save(service, original.install(0));
      yield* save(service, original.change("enable", 1));
      yield* sql`UPDATE behavior_plugin_revisions SET archive = X'0000'`;
      const recovery = yield* makeBehaviorPlugins.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { CAFE_CODE_DISABLE_BEHAVIOR_PLUGINS: "1" } }),
          ),
        ),
      );
      expect(recovery.current()).toEqual({ generation: 3, recovery: true, entries: [] });
      expect(yield* recovery.manage(original.install(3), owner)).toEqual({
        kind: "error",
        reason: "unavailable",
      });
      expect(yield* sql`SELECT grant_digest, quarantined FROM behavior_plugin_revisions`).toEqual([
        { grant_digest: null, quarantined: 0 },
      ]);
      yield* sql`UPDATE behavior_plugin_revisions SET archive = ${original.archive}`;
      expect((yield* makeBehaviorPlugins).current().entries[0]?.enabled).toBe(false);
    }),
  ));

it("recovers a missing generation record with all grants revoked", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      yield* save(service, original.install(0));
      yield* save(service, original.change("enable", 1));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM behavior_plugin_registry`;
      expect((yield* makeBehaviorPlugins).current().recovery).toBe(true);
      const repaired = yield* makeBehaviorPlugins;
      expect(repaired.current().recovery).toBeUndefined();
      expect(repaired.current().entries).toMatchObject([
        { digest: original.digest, enabled: false },
      ]);
      expect(yield* repaired.manage(original.change("enable", 1), owner)).toEqual(changed);
    }),
  ));

it("keeps previously approved plugins active when an API 1 registry filled its original budget", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The first API 1 host allowed a 64-byte envelope and one separator per
      // entry. Large uncompressed ZIPs are charged by their exact byte length.
      let remaining = MAX_BEHAVIOR_REGISTRY_BYTES - 64 - 5;
      for (let i = 0; i < 5; i++) {
        const id = "slot-" + i;
        const padding = i === 4 ? remaining - fixture(id, "Focus", 0, 0).archive.length : 240_000;
        const { archive, digest } = fixture(id, "Focus", padding, 0);
        remaining -= archive.length;
        yield* sql`INSERT INTO behavior_plugin_revisions (plugin_id,digest,archive,grant_digest)
        VALUES (${id},${digest},${archive},${digest})`;
      }
      expect(remaining).toBe(0);
      const loaded = yield* makeBehaviorPlugins;
      expect(loaded.current().entries.filter((entry) => entry.enabled)).toHaveLength(5);
      expect(yield* loaded.manage(original.install(0), owner)).toEqual({
        kind: "error",
        reason: "full",
      });
    }),
  ));

it("bounds registry entries and expanded bytes independently and accounts for replacements", () =>
  run(
    Effect.gen(function* () {
      const service = yield* makeBehaviorPlugins;
      for (let i = 0; i < MAX_BEHAVIOR_PLUGINS; i++) {
        yield* save(service, fixture("p" + i).install(i));
      }
      const full = { kind: "error", reason: "full" };
      expect(yield* service.manage(original.install(MAX_BEHAVIOR_PLUGINS), owner)).toEqual(full);
      for (let i = 0; i < 4; i++) {
        yield* save(service, fixture("p" + i, "New", 240_000).install(MAX_BEHAVIOR_PLUGINS + i));
      }
      const next = fixture("p4", "New", 240_000);
      expect(yield* service.manage(next.install(MAX_BEHAVIOR_PLUGINS + 4), owner)).toEqual(full);
      expect((yield* makeBehaviorPlugins).current()).toEqual(service.current());
    }),
  ));
