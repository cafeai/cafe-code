import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  ChatFileAttachment,
  ProviderInstanceId,
  ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { AuthError, ServerAuth } from "../auth/Services/ServerAuth.ts";
import { ServerConfig } from "../config.ts";
import { fileAttachmentRouteLayer } from "../fileAttachmentHttp.ts";
import { attachmentsRouteLayer } from "../http.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import {
  computeAttachmentContentSha256,
  insertAttachmentContentCommitment,
} from "../attachmentContentCommitment.ts";
import { storeFileAttachment } from "../fileAttachmentStore.ts";
import * as TestSqliteClient from "../persistence/TestSqliteClient.ts";
import { astreaContent, astreaContentScope } from "./astreaContent.ts";
import { storeAstreaAttachment } from "./astreaMedia.ts";
import { makeAstreaContentFixture } from "./testUtils/astreaContentFixture.ts";

const decodeFile = Schema.decodeUnknownSync(ChatFileAttachment);
const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cafe-astrea-http-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.merge(TestSqliteClient.layerMemory()),
);
const auth = Layer.mock(ServerAuth)({
  authenticateHttpRequest: (request) => {
    const role = request.headers["x-fixture-role"];
    if (role !== "owner" && role !== "client")
      return Effect.fail(new AuthError({ message: "Authentication required.", status: 401 }));
    return Effect.succeed({
      role,
      method: "browser-session-cookie",
      subject: "fixture",
      sessionId: AuthSessionId.make("fixture"),
    });
  },
});

it.effect(
  "keeps upload bytes off disk, enforces draft ownership, and never falls back to the legacy route",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("future-thread");
      const instanceId = ProviderInstanceId.make("axiom");
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const { sql, register, project } = yield* makeAstreaContentFixture(threadId, instanceId);
      yield* register();
      const store = yield* astreaContent(sql, instanceId);
      const services = Layer.mergeAll(
        Layer.succeed(ServerConfig, config),
        Layer.succeed(SqlClient.SqlClient, sql),
        auth,
        NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer)),
      );
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            Layer.mergeAll(fileAttachmentRouteLayer, attachmentsRouteLayer).pipe(
              Layer.provideMerge(services),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const send = (path: string, role: string, init: RequestInit = {}) =>
        Effect.promise(() =>
          app.handler(
            new Request("http://localhost" + path, {
              ...init,
              headers: { "x-fixture-role": role, ...init.headers },
            }),
          ),
        );
      const headers = {
        "x-cafe-thread-id": threadId,
        "x-cafe-attachment-name": "private.pdf",
        "content-type": "application/pdf",
        "x-cafe-attachment-lifecycle": "provisional-v1",
      };
      const body = "confidential file body";
      const native = (role: string, scope: string) =>
        send("/api/astrea-attachments", role, {
          method: "POST",
          body,
          headers: {
            ...headers,
            "x-cafe-provider-instance": instanceId,
            "x-cafe-content-scope": scope,
          },
        });
      const scope = astreaContentScope(store);
      assert.equal((yield* native("anonymous", scope)).status, 401);
      assert.equal((yield* native("client", scope)).status, 403);
      assert.equal((yield* native("owner", "stale-account")).status, 404);
      const tooLarge = yield* send("/api/astrea-attachments", "owner", {
        method: "POST",
        body,
        headers: {
          ...headers,
          "x-cafe-provider-instance": instanceId,
          "x-cafe-content-scope": scope,
          "content-length": String(10 * 1024 * 1024 + 1),
        },
      });
      assert.equal(tooLarge.status, 413);
      assert.include(yield* Effect.promise(() => tooLarge.text()), "10 MiB");
      assert.lengthOf(yield* sql`SELECT * FROM astrea_content_owners`, 0);
      const uploaded = yield* native("owner", scope);
      assert.equal(uploaded.status, 201);
      assert.equal(uploaded.headers.get("x-cafe-attachment-lifecycle"), "provisional-v1");
      const file = decodeFile(yield* Effect.promise(() => uploaded.json()));
      assert.equal(
        (yield* send("/api/attachments", "owner", { method: "POST", body, headers })).status,
        404,
      );
      const route = "/api/attachments/" + file.id;
      assert.equal(
        (yield* send(route + "/retain", "owner", { method: "POST", headers })).status,
        204,
      );
      assert.equal((yield* send(route, "client")).status, 403);
      const result = yield* send(route, "owner");
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.equal(result.headers.get("content-type"), "application/octet-stream");
      assert.equal(yield* Effect.promise(() => result.text()), body);
      assert.equal((yield* send("/attachments/" + file.id, "owner")).status, 404);
      const image = yield* storeAstreaAttachment(sql, threadId, store, {
        type: "image",
        name: "private.png",
        mimeType: "image/png",
        bytes: Buffer.from("opaque image bytes"),
        provisional: false,
      });
      const preview = "/attachments/" + image.id;
      assert.equal((yield* send(preview, "client")).status, 404);
      assert.equal((yield* send("/api/attachments/" + image.id, "owner")).status, 404);
      yield* project;
      const allowed = yield* send(preview, "client");
      assert.equal(allowed.headers.get("cache-control"), "no-store");
      assert.equal(allowed.headers.get("content-type"), "image/png");
      assert.equal(yield* Effect.promise(() => allowed.text()), "opaque image bytes");
      assert.lengthOf(yield* fs.readDirectory(config.attachmentsDir), 0);
      const bytes = Buffer.from("unmigrated");
      const original = yield* Effect.promise(() =>
        storeFileAttachment({
          attachmentsDir: config.attachmentsDir,
          threadId,
          name: "legacy.pdf",
          mimeType: "application/pdf",
          bytes,
        }),
      );
      const oldImage = createAttachmentId(threadId)!;
      yield* fs.writeFile(config.attachmentsDir + "/" + oldImage + ".png", bytes, { mode: 0o600 });
      for (const attachmentId of [original.id, oldImage])
        yield* insertAttachmentContentCommitment({
          sql,
          threadId,
          attachmentId,
          sizeBytes: bytes.length,
          contentSha256: computeAttachmentContentSha256(bytes),
        });
      assert.equal((yield* send("/api/attachments/" + original.id, "owner")).status, 404);
      assert.equal((yield* send("/attachments/" + oldImage, "owner")).status, 404);
      assert.equal((yield* send("/attachments/" + oldImage + ".png", "client")).status, 404);
    }).pipe(Effect.provide(layer)),
);
