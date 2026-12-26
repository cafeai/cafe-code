// @effect-diagnostics nodeBuiltinImport:off
import { mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, it } from "@effect/vitest";
import { CHAT_VIDEO_PART_BYTES, ProviderInstanceId, ThreadId, TurnId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { createAttachmentId } from "../attachmentStore.ts";
import {
  computeAttachmentContentSha256,
  insertAttachmentContentCommitment,
} from "../attachmentContentCommitment.ts";
import { storeFileAttachment } from "../fileAttachmentStore.ts";
import { makeAstreaContentFixture } from "./testUtils/astreaContentFixture.ts";
import * as TestSqliteClient from "../persistence/TestSqliteClient.ts";
import { astreaContent, astreaContentScope, isAstreaInstance } from "./astreaContent.ts";
import {
  generatedAstreaMedia,
  publishAstreaMedia,
  readGeneratedAstreaMedia,
} from "./astreaGeneratedMedia.ts";
import { stageLegacyAttachments } from "./astreaLegacyAttachments.ts";
import { makeAstreaMigration } from "./astreaMigration.ts";
import {
  cleanupAstreaAttachments,
  discardAstreaAttachment,
  normalizeAstreaAttachments,
  readAstreaAttachment,
  retainAstreaAttachment,
  storeAstreaAttachment,
} from "./astreaMedia.ts";
import { ownAstreaThread } from "./astreaPrivacy.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const threadId = ThreadId.make("cafe-private");
const nativeId = "21a75744-4a45-4b88-9a83-c24c527eef12";
const instanceId = ProviderInstanceId.make("axiom");
const profileId = "a".repeat(64);
const now = "2026-12-25T10:00:00Z";
const attachmentBytes = Buffer.from("private attachment marker");
const fixture = makeAstreaContentFixture(threadId, instanceId);
const database = TestSqliteClient.layerMemory();

it.effect(
  "reuses an authenticated process and pins account, profile, generation and request namespaces",
  () =>
    Effect.gen(function* () {
      const { sql, state, register } = yield* fixture;
      const lifetime = yield* Scope.make();
      yield* register().pipe(Effect.provideService(Scope.Scope, lifetime));
      const store = yield* ownAstreaThread(sql, threadId, instanceId);
      yield* store.putBytes(threadId, "attachment", attachmentBytes);
      const pinned = yield* ownAstreaThread(sql, threadId, instanceId, astreaContentScope(store));
      assert.deepEqual(
        Buffer.from(yield* pinned.getBytes(threadId, "attachment")),
        attachmentBytes,
      );
      assert.strictEqual(
        (yield* pinned.get(ThreadId.make("other"), ["attachment"]))[0]?.revision,
        0,
      );
      assert.strictEqual((yield* pinned.search(threadId, "mat"))[0]?.snippet, "matched");
      assert.strictEqual(state.opens, 1);
      assert.strictEqual(state.statusCalls, 1);
      assert.isTrue(
        yield* Effect.isFailure(astreaContent(sql, instanceId, store.accountKey, "different")),
      );
      assert.isTrue(yield* Effect.isFailure(ownAstreaThread(sql, threadId, instanceId, "stale")));
      state.wrongNamespace = true;
      assert.isTrue(yield* Effect.isFailure(store.get(threadId, ["attachment"])));
      assert.equal(state.closes, 1);
      state.wrongNamespace = false;
      state.account = "other-account";
      assert.isTrue(yield* Effect.isFailure(ownAstreaThread(sql, threadId, instanceId)));
      state.account = "test-account";
      const overlapping = yield* Scope.make();
      yield* register().pipe(Effect.provideService(Scope.Scope, overlapping));
      assert.isTrue(yield* Effect.isFailure(astreaContent(sql, instanceId)));
      yield* Scope.close(overlapping, Exit.void);
      assert.isTrue(isAstreaInstance(sql, instanceId));
      yield* Scope.close(lifetime, Exit.void);
      assert.isFalse(isAstreaInstance(sql, instanceId));
      assert.isTrue(yield* Effect.isFailure(store.get(threadId, ["attachment"])));
      assert.strictEqual(state.opens, state.closes);
    }).pipe(Effect.provide(database)),
);

it.effect("refuses old peers before private RPC and redacts conflict or malformed requests", () =>
  Effect.gen(function* () {
    const { sql, state, register } = yield* fixture;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* register(0);
        assert.isTrue(yield* Effect.isFailure(astreaContent(sql, instanceId)));
        assert.strictEqual(state.requests, 0);
        assert.strictEqual(state.statusCalls, 0);
      }),
    );
    yield* register();
    const store = yield* ownAstreaThread(sql, threadId, instanceId);
    assert.isTrue(yield* Effect.isFailure(store.get(threadId, ["unsafe/path"])));
    assert.isTrue(yield* Effect.isFailure(store.get(threadId, ["a", "a"])));
    assert.isTrue(yield* Effect.isFailure(store.search(threadId, "x".repeat(513))));
    assert.equal(state.requests, 0);
    const record = {
      id: "test",
      expectedRevision: 0,
      value: { kind: "text" as const, data: "secret" },
    };
    yield* store.put(threadId, [record]);
    const error = yield* Effect.flip(
      store.put(threadId, [{ ...record, value: { kind: "text", data: "replacement" } }]),
    );
    assert.strictEqual(error.code, "conflict");
    assert.notInclude(String(error), "sensitive");
    assert.notInclude(encodeJson(error), "replacement");
    yield* store.remove(threadId, [{ id: "test", expectedRevision: 1 }]);
    assert.deepEqual(yield* store.get(threadId, ["test"]), [{ id: "test", revision: 2 }]);
    yield* store.clear(threadId);
    assert.equal(state.records.size, 0);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "stores and serves only native handles, verifies bytes and reclaims only provisional uploads",
  () =>
    Effect.gen(function* () {
      const { sql, state, register } = yield* fixture;
      yield* register();
      const store = yield* ownAstreaThread(sql, threadId, instanceId);
      const upload = storeAstreaAttachment(sql, threadId, store, {
        name: "../private.txt",
        mimeType: "text/plain",
        bytes: attachmentBytes,
        type: "file",
        provisional: true,
      });
      const file = yield* upload;
      assert.equal(file.name, "private.txt");
      assert.isTrue(
        yield* Effect.isFailure(readAstreaAttachment(sql, file.id, ThreadId.make("other"))),
      );
      assert.isTrue(
        yield* Effect.isFailure(
          readAstreaAttachment(sql, file.id, threadId, { ...file, name: "forged" }),
        ),
      );
      yield* retainAstreaAttachment(sql, threadId, file.id);
      yield* discardAstreaAttachment(sql, threadId, file.id);
      const abandoned = yield* upload;
      yield* cleanupAstreaAttachments(sql, Number.MAX_SAFE_INTEGER);
      assert.isTrue(yield* Effect.isFailure(readAstreaAttachment(sql, abandoned.id)));
      assert.deepEqual((yield* readAstreaAttachment(sql, file.id)).bytes, attachmentBytes);
      const image = {
        type: "image" as const,
        name: "private.png",
        mimeType: "image/png",
        sizeBytes: attachmentBytes.length,
        dataUrl: "data:image/png;base64," + attachmentBytes.toString("base64"),
      };
      const normalized = yield* normalizeAstreaAttachments(
        sql,
        threadId,
        instanceId,
        [file, image],
        false,
      );
      const stored = normalized[1]!;
      assert.equal(stored.type, "image");
      assert.deepEqual((yield* readAstreaAttachment(sql, stored.id)).bytes, attachmentBytes);
      assert.isTrue(
        yield* Effect.isFailure(
          normalizeAstreaAttachments(
            sql,
            threadId,
            instanceId,
            [{ ...image, sizeBytes: 1 }],
            false,
          ),
        ),
      );
      assert.isTrue(
        yield* Effect.isFailure(
          normalizeAstreaAttachments(
            sql,
            threadId,
            instanceId,
            [
              {
                ...image,
                mimeType: "image/svg+xml",
                dataUrl: image.dataUrl.replace("png", "svg+xml"),
              },
            ],
            false,
          ),
        ),
      );
      assert.lengthOf(yield* sql`SELECT * FROM attachment_content_commitments`, 0);
      const rows = yield* sql`SELECT * FROM astrea_media_handles`;
      assert.lengthOf(rows, 2);
      assert.notInclude(encodeJson(rows), "private.");
      for (const [key, record] of state.records) {
        if (record.id === "bytes." + file.id)
          state.records.set(key, { ...record, value: { kind: "binary", data: "YQ==" } });
      }
      assert.isTrue(yield* Effect.isFailure(readAstreaAttachment(sql, file.id)));
    }).pipe(Effect.provide(database)),
);

it.effect(
  "publishes bound ACP tool resources as opaque markdown and serves exact image and video ranges",
  () =>
    Effect.gen(function* () {
      const { sql, state, register, project } = yield* fixture;
      yield* register();
      yield* project;
      const store = yield* ownAstreaThread(sql, threadId, instanceId);
      yield* sql`INSERT INTO astrea_thread_bindings(thread_id,instance_id,profile_id,account_key,creation_id)
      VALUES(${threadId},${instanceId},${profileId},${store.accountKey},'00000000-0000-4000-8000-000000000001')`;
      yield* sql`UPDATE astrea_thread_bindings SET native_id=${nativeId} WHERE thread_id=${threadId}`;
      yield* sql`INSERT INTO provider_native_history(thread_id,driver,instance_id,native_id,scope,cwd,account,owned)
      VALUES(${threadId},'axiom',${instanceId},${nativeId},'scope','/project',${store.accountKey},1)`;
      const resource = (kind: "image" | "video") => {
        const bytes = Buffer.alloc(CHAT_VIDEO_PART_BYTES + 5, kind === "image" ? 65 : 66);
        const callId = "private-" + kind;
        state.media.set(callId, bytes);
        const data = {
          callId,
          sha256: computeAttachmentContentSha256(bytes),
          width: 200,
          height: 500,
          mimeType: kind === "image" ? "image/png" : "video/mp4",
        };
        const payload = {
          sessionId: nativeId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            rawOutput: { [kind + "Resource"]: data },
          },
        };
        assert.isUndefined(generatedAstreaMedia("foreign", payload));
        assert.isUndefined(
          generatedAstreaMedia(nativeId, {
            ...payload,
            update: { ...payload.update, toolCallId: "other" },
          }),
        );
        return generatedAstreaMedia(nativeId, payload)!;
      };
      const published = yield* publishAstreaMedia(sql, threadId, nativeId, TurnId.make("turn"), [
        resource("image"),
        resource("video"),
      ]);
      assert.notInclude(published.text, "private-");
      assert.include(published.text, "![Generated image](/astrea-media/");
      assert.include(published.text, ".mp4)");
      const messageId = "assistant:" + published.itemId;
      const input = { threadId, messageId, source: null, offset: 0, kind: "image" as const };
      assert.isTrue(yield* Effect.isFailure(readGeneratedAstreaMedia(sql, input)));
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
      VALUES(${messageId},${threadId},'assistant','',0,${now},${now})`;
      for (const kind of ["image", "video"] as const) {
        const list = yield* readGeneratedAstreaMedia(sql, { ...input, kind });
        if (list?.kind !== "manifest") throw new Error("missing manifest");
        assert.lengthOf(list.metadata, 1);
        const source = list.metadata[0]!.source;
        assert.include(published.text, source);
        const offset = kind === "video" ? CHAT_VIDEO_PART_BYTES : 0;
        const request = { ...input, kind, source, offset };
        const result = yield* readGeneratedAstreaMedia(sql, request);
        if (result?.kind !== "bytes") throw new Error("missing bytes");
        assert.deepEqual(result.bytes, state.media.get("private-" + kind)!.subarray(offset));
        assert.isTrue(
          yield* Effect.isFailure(
            readGeneratedAstreaMedia(sql, { ...request, source: "/etc/passwd" }),
          ),
        );
        state.wrongOffset = true;
        assert.isTrue(yield* Effect.isFailure(readGeneratedAstreaMedia(sql, request)));
        state.wrongOffset = false;
      }
      assert.equal(state.statusCalls, 1);
      yield* sql`DELETE FROM provider_native_history WHERE thread_id=${threadId}`;
      assert.isTrue(yield* Effect.isFailure(readGeneratedAstreaMedia(sql, input)));
    }).pipe(Effect.provide(database)),
);

it.effect(
  "stages verified originals idempotently and deletes only unshared, unchanged files after commit",
  () =>
    Effect.gen(function* () {
      const { sql, register, project } = yield* fixture;
      yield* register();
      yield* project;
      const store = yield* ownAstreaThread(sql, threadId, instanceId);
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "cafe-astrea-stage-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const file = yield* Effect.promise(() =>
        storeFileAttachment({
          attachmentsDir: dir,
          threadId,
          name: "file.txt",
          mimeType: "text/plain",
          bytes: attachmentBytes,
        }),
      );
      const image = {
        id: createAttachmentId(threadId)!,
        type: "image" as const,
        name: "test.png",
        mimeType: "image/png",
        sizeBytes: attachmentBytes.length,
      };
      const imagePath = join(dir, image.id + ".png");
      if (process.platform !== "win32")
        yield* Effect.promise(() => symlink(join(dir, file.id + ".bin"), imagePath));
      const attachments = [image, file];
      for (const attachment of attachments) {
        yield* insertAttachmentContentCommitment({
          sql,
          attachmentId: attachment.id,
          threadId,
          contentSha256: computeAttachmentContentSha256(attachmentBytes),
          sizeBytes: attachment.sizeBytes,
        });
      }
      const stage = stageLegacyAttachments(sql, threadId, store, dir, attachments);
      assert.isTrue(yield* Effect.isFailure(stage));
      yield* Effect.promise(async () => {
        if (process.platform !== "win32") await unlink(imagePath);
        await writeFile(imagePath, attachmentBytes, { mode: 0o600 });
      });
      const initial = yield* stage;
      const retried = yield* stage;
      assert.deepEqual(initial.mapped, retried.mapped);
      assert.isTrue(yield* Effect.isFailure(initial.cleanup));
      yield* initial.checkpoint;
      assert.deepEqual(yield* Effect.promise(() => readFile(imagePath)), attachmentBytes);
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,attachments_json)
      VALUES('shared','other','user','',0,${now},${now},${encodeJson(attachments)})`;
      assert.isTrue(yield* Effect.isFailure(stage));
      assert.isTrue(yield* Effect.isFailure(retried.cleanup));
      assert.lengthOf(yield* Effect.promise(() => readdir(dir)), 3);
      yield* sql`DELETE FROM projection_thread_messages WHERE message_id='shared'`;
      yield* Effect.promise(() => writeFile(imagePath, Buffer.from("changed"), { mode: 0o600 }));
      assert.isTrue(yield* Effect.isFailure(retried.cleanup));
      assert.isTrue(yield* Effect.isFailure(stage));
      yield* Effect.promise(() => writeFile(imagePath, attachmentBytes, { mode: 0o600 }));
      // Simulate rolling back the original import before checkpointing an
      // independently verified snapshot of the replacement.
      yield* sql`DELETE FROM astrea_migration_cleanup`;
      const final = yield* stage;
      yield* final.checkpoint;
      yield* final.cleanup;
      assert.lengthOf(yield* Effect.promise(() => readdir(dir)), 0);
      assert.lengthOf(yield* sql`SELECT * FROM attachment_content_commitments`, 0);
      assert.lengthOf(yield* sql`SELECT * FROM astrea_media_handles`, 2);
      for (const attachment of final.mapped.values())
        assert.deepEqual((yield* readAstreaAttachment(sql, attachment.id)).bytes, attachmentBytes);
    }).pipe(Effect.provide(database)),
);

it.effect(
  "reauthorizes interrupted legacy cleanup without replaying import or deleting replacements",
  () =>
    Effect.gen(function* () {
      const { sql, register, project } = yield* fixture;
      yield* register();
      yield* project;
      const content = yield* ownAstreaThread(sql, threadId, instanceId);
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "cafe-astrea-recover-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const file = yield* Effect.promise(() =>
        storeFileAttachment({
          attachmentsDir: dir,
          threadId,
          name: "private-name.txt",
          mimeType: "text/plain",
          bytes: attachmentBytes,
        }),
      );
      yield* insertAttachmentContentCommitment({
        sql,
        attachmentId: file.id,
        threadId,
        contentSha256: computeAttachmentContentSha256(attachmentBytes),
        sizeBytes: attachmentBytes.length,
      });
      const staged = yield* stageLegacyAttachments(sql, threadId, content, dir, [file]);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO astrea_content_references(sequence,thread_id,kind,item_id,record_id)
        VALUES(1,${threadId},'title','','native.title')`;
          yield* staged.checkpoint;
        }),
      );
      const checkpoint = encodeJson(yield* sql`SELECT * FROM astrea_migration_cleanup`);
      assert.notInclude(checkpoint, "private-name");
      assert.notInclude(checkpoint, file.id);
      assert.notInclude(checkpoint, dir);
      const body = join(dir, file.id + ".bin");
      const metadata = join(dir, file.id + ".metadata.json");
      const metadataBytes = yield* Effect.promise(() => readFile(metadata));
      // A crash after the first unlink, followed by an unrelated replacement
      // with identical bytes. Recovery must reject that replacement by identity.
      yield* Effect.promise(async () => {
        await unlink(body);
        await unlink(metadata);
        await writeFile(metadata, metadataBytes, { mode: 0o600 });
        await writeFile(join(dir, "unrelated"), "untouched");
      });
      const migrate = makeAstreaMigration();
      const common = { threadId, instanceId, contentScope: astreaContentScope(content) };
      const preview = yield* migrate(
        sql,
        { ...common, action: "preview" },
        dir,
        undefined,
        Effect.void,
      );
      assert.strictEqual(preview.state, "ready");
      assert.strictEqual(preview.attachmentCount, 1);
      const consent = { ...common, action: "migrate" as const, confirmation: preview.confirmation };
      assert.isTrue(
        yield* Effect.isFailure(
          migrate(sql, { ...consent, confirmation: "forged" }, dir, undefined, Effect.void),
        ),
      );
      assert.isTrue(yield* Effect.isFailure(migrate(sql, consent, dir, undefined, Effect.void)));
      assert.deepEqual(yield* Effect.promise(() => readFile(metadata)), metadataBytes);
      assert.lengthOf(yield* sql`SELECT * FROM astrea_migration_cleanup`, 1);
      yield* Effect.promise(() => unlink(metadata));
      assert.isTrue(
        yield* Effect.isFailure(makeAstreaMigration()(sql, consent, dir, undefined, Effect.void)),
      );
      const completed = yield* migrate(sql, consent, dir, undefined, Effect.void);
      assert.strictEqual(completed.state, "migrated");
      assert.deepEqual(yield* Effect.promise(() => readdir(dir)), ["unrelated"]);
      assert.lengthOf(yield* sql`SELECT * FROM astrea_migration_cleanup`, 0);
      assert.lengthOf(yield* sql`SELECT * FROM attachment_content_commitments`, 0);
      assert.strictEqual(
        (yield* migrate(sql, { ...common, action: "preview" }, dir, undefined, Effect.void)).state,
        "native",
      );
      assert.deepEqual(
        (yield* readAstreaAttachment(sql, staged.mapped.get(file.id)!.id)).bytes,
        attachmentBytes,
      );
    }).pipe(Effect.provide(database)),
);
