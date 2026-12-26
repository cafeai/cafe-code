// Native fixture exercises actual file identity, namespace and cleanup behavior.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdtemp, writeFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
// Native fixture paths retain host drive, separator and namespace semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { ServerConfig } from "../config.ts";
import { AuthError, ServerAuth } from "../auth/Services/ServerAuth.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { makeChatImages, ChatImages } from "./service.ts";
import { handleChatImageRequest } from "./http.ts";
import * as imageSource from "./source.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=",
  "base64",
);
const time = "2026-10-11T00:00:00.000Z";

it("persists immutable provider images for authenticated viewers and fork ownership", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cafe-chat-image-db-"));
  const imagePath = join(directory, "chart with spaces.png");
  // Markdown URI identifiers encode native Windows separators as well as
  // spaces. Keep the filesystem path and the exact published identifier distinct.
  const source = imagePath.replaceAll("\\", "%5C").replaceAll(" ", "%20");
  const layer = NodeSqliteClient.layer({ filename: join(directory, "test.sqlite") });
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(
      Effect.scoped(effect).pipe(
        Effect.provide(layer.pipe(Layer.provideMerge(NodeServices.layer))),
        Effect.provideService(ServerConfig, { stateDir: directory, baseDir: directory } as never),
      ) as Effect.Effect<A, E>,
    );
  try {
    await writeFile(imagePath, png);
    await run(
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES ('p', 'Project', ${directory}, '[]', ${time}, ${time})`;
        for (const [threadId, threadProvider] of [
          ["chat", "codex"],
          ["fork", "codex"],
          ["claude-chat", "claudeAgent"],
          ["gemini-chat", "gemini"],
          ["grok", "grok"],
          ["protected", "codex"],
        ] as const) {
          yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
          VALUES (${threadId}, 'p', 'Chat', ${time}, ${time})`;
          yield* sql`INSERT INTO projection_thread_sessions (thread_id, status, provider_name, updated_at)
          VALUES (${threadId}, 'ready', ${threadProvider}, ${time})`;
        }
        const addMessage = (
          threadId: string,
          id: string,
          text: string,
          streaming = 0,
          role = "assistant",
        ) => sql`
        INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
        VALUES (${id}, ${threadId}, ${role}, ${text}, ${streaming}, ${time}, ${time})`;
        yield* addMessage("chat", "a", `![Chart](<${imagePath}>)`);
        yield* addMessage("claude-chat", "claude-a", `![Chart](<${imagePath}>)`);
        yield* addMessage("gemini-chat", "gemini-a", `![Chart](<${imagePath}>)`);
        yield* addMessage(
          "chat",
          "file-uri",
          `![Chart](file://${imagePath.startsWith("/") ? "" : "/"}${imagePath.replaceAll("\\", "/").replaceAll(" ", "%20")})`,
        );
        const imageMarkdown = `![Chart](<${imagePath}>)`;
        yield* addMessage("chat", "streaming", imageMarkdown.slice(0, -1), 1);
        yield* addMessage("chat", "user", `![Chart](<${imagePath}>)`, 0, "user");
        yield* addMessage("grok", "grok-a", imageMarkdown);
        yield* addMessage("grok", "grok-stream", imageMarkdown, 1);
        const images = yield* makeChatImages;
        // An outdated session row during migration cannot enable Cafe's
        // workspace scanner for an encrypted thread, even with legacy text.
        yield* sql`UPDATE projection_threads SET model_selection_json='{"instanceId":"axiom"}' WHERE thread_id='protected'`;
        yield* sql`INSERT INTO astrea_content_owners(thread_id,instance_id,account_key,profile_id)
          VALUES('protected','axiom',${"a".repeat(64)},${"b".repeat(64)})`;
        yield* addMessage("protected", "private", imageMarkdown);
        yield* images.publish("protected", "private");
        expect(
          yield* sql`SELECT * FROM chat_message_images WHERE thread_id='protected'`,
        ).toHaveLength(0);
        yield* images.publish("chat", "a");
        expect(yield* images.manifest("chat", "a")).toMatchObject([
          { source, width: 1, height: 1 },
        ]);
        for (const [allowedThread, allowedMsg] of [
          ["claude-chat", "claude-a"],
          ["gemini-chat", "gemini-a"],
        ] as const) {
          yield* images.publish(allowedThread, allowedMsg);
          expect(yield* images.manifest(allowedThread, allowedMsg)).toMatchObject([
            { source, width: 1, height: 1 },
          ]);
          yield* sql`DELETE FROM projection_thread_messages WHERE message_id = ${allowedMsg}`;
        }
        yield* images.publish("chat", "file-uri");
        expect(yield* images.manifest("chat", "file-uri")).toMatchObject([
          {
            source: imagePath.replaceAll("\\", "/").replaceAll(" ", "%20"),
            width: 1,
            height: 1,
          },
        ]);
        yield* sql`DELETE FROM projection_thread_messages WHERE message_id = 'file-uri'`;
        for (const [thread, message] of [
          ["chat", "streaming"],
          ["chat", "user"],
          ["grok", "grok-a"],
          ["grok", "grok-stream"],
        ]) {
          yield* images.publish(thread!, message!);
          expect(yield* images.manifest(thread!, message!)).toEqual([]);
        }
        // Append a delta after a real file read but before publication. A
        // closing backtick turns the previous image into an inline example.
        const read = imageSource.readWorkspaceImage;
        const runSql = Effect.runPromiseWith(yield* Effect.context<SqlClient.SqlClient>());
        const appendDuringRead = (delta: string) =>
          Effect.acquireUseRelease(
            Effect.sync(() =>
              vi
                .spyOn(imageSource, "readWorkspaceImage")
                .mockImplementationOnce(async (...args) => {
                  const result = await read(...args);
                  await runSql(sql`UPDATE projection_thread_messages
                    SET text = text || ${delta} WHERE message_id = 'streaming'`);
                  return result;
                }),
            ),
            () => images.publish("chat", "streaming"),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
        yield* sql`UPDATE projection_thread_messages SET text = ${"`" + imageMarkdown} WHERE message_id = 'streaming'`;
        yield* appendDuringRead("`");
        expect(yield* images.manifest("chat", "streaming")).toEqual([]);
        expect(
          yield* sql`SELECT text FROM projection_thread_messages WHERE message_id = 'streaming'`,
        ).toEqual([{ text: "`" + imageMarkdown + "`" }]);
        // Ordinary appends retain the node and must not starve publication.
        yield* sql`UPDATE projection_thread_messages SET text = ${imageMarkdown} WHERE message_id = 'streaming'`;
        yield* appendDuringRead(" continued");
        expect(yield* images.manifest("chat", "streaming")).toMatchObject([{ source }]);
        expect((yield* images.read("chat", "streaming", source))?.bytes).toEqual(
          new Uint8Array(png),
        );
        expect(yield* images.read("fork", "a", source)).toBeNull();
        expect(yield* images.read("chat", "a", join(directory, "unmentioned.png"))).toBeNull();
        const changed = Buffer.concat([png, Buffer.from([1])]);
        yield* Effect.promise(() => writeFile(imagePath, changed));
        yield* sql`UPDATE projection_thread_messages SET text = text || ' More text', is_streaming = 0 WHERE message_id = 'streaming'`;
        yield* images.publish("chat", "streaming");
        expect((yield* images.read("chat", "streaming", source))?.bytes).toEqual(
          new Uint8Array(png),
        );
        yield* sql`DELETE FROM projection_thread_messages WHERE message_id = 'streaming'`;
        yield* addMessage("chat", "b", `![Chart](<${imagePath}>)`);
        yield* images.publish("chat", "b");
        expect((yield* images.read("chat", "a", source))?.bytes).toEqual(new Uint8Array(png));
        expect((yield* images.read("chat", "b", source))?.bytes).toEqual(new Uint8Array(changed));
        yield* addMessage("fork", "copy:fork:a", `![Chart](<${imagePath}>)`);
        yield* sql`INSERT INTO chat_message_images (thread_id, message_id, source, digest)
        SELECT 'fork', 'copy:fork:a', source, digest FROM chat_message_images WHERE message_id = 'a'`;
        yield* sql`DELETE FROM projection_thread_messages WHERE message_id = 'a'`;
        expect(yield* images.read("chat", "a", source)).toBeNull();
        expect((yield* images.read("fork", "copy:fork:a", source))?.bytes).toEqual(
          new Uint8Array(png),
        );
        yield* Effect.promise(() => unlink(imagePath));
      }),
    );
    // Close/reopen a real isolated database and remove the original image.
    // Another client must still receive the same saved bytes after restart.
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        const images = yield* makeChatImages;
        // A provider change retires publication authority, not exact image
        // ownership already committed for this copied assistant message. The
        // original source is gone and the database was reopened above, so
        // both manifest and byte reads must use only the persisted binding.
        yield* sql`UPDATE projection_thread_sessions SET provider_name = 'grok'
            WHERE thread_id = 'fork'`;
        const request = (
          role: "owner" | "guest" | "anonymous",
          threadId = "fork",
          messageId = "copy:fork:a",
          imageSource: string | null = source,
        ) =>
          handleChatImageRequest.pipe(
            Effect.provideService(ChatImages, images),
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request(
                  `http://localhost/api/chat-images?${new URLSearchParams({
                    threadId,
                    messageId,
                    ...(imageSource === null ? {} : { source: imageSource }),
                  })}`,
                ),
              ),
            ),
            Effect.provideService(ServerAuth, {
              authenticateHttpRequest: () =>
                role === "anonymous"
                  ? Effect.fail(new AuthError({ message: "Authentication required.", status: 401 }))
                  : Effect.succeed({ role }),
            } as never),
          );
        expect((yield* request("anonymous")).status).toBe(401);
        expect((yield* request("anonymous", "fork", "copy:fork:a", null)).status).toBe(401);
        expect((yield* request("owner", "chat")).status).toBe(404);
        for (const role of ["owner", "guest"] as const) {
          const manifestResponse = yield* request(role, "fork", "copy:fork:a", null);
          expect(manifestResponse.status).toBe(200);
          expect(
            yield* Effect.promise(() => HttpServerResponse.toWeb(manifestResponse).json()),
          ).toEqual([
            { source, mimeType: "image/png", width: 1, height: 1, sizeBytes: png.length },
          ]);
          const response = yield* request(role);
          expect(response.status).toBe(200);
          expect(response.headers["content-type"]).toBe("image/png");
          expect(
            new Uint8Array(
              yield* Effect.promise(() => HttpServerResponse.toWeb(response).arrayBuffer()),
            ),
          ).toEqual(new Uint8Array(png));
        }
        yield* sql`UPDATE projection_threads SET deleted_at = ${time} WHERE thread_id = 'fork'`;
        expect(yield* images.manifest("fork", "copy:fork:a")).toEqual([]);
        expect((yield* request("guest")).status).toBe(404);
        yield* sql`UPDATE projection_threads SET deleted_at = NULL WHERE thread_id = 'fork'`;
        expect((yield* request("guest")).status).toBe(200);
        yield* sql`INSERT INTO hard_deleted_threads (thread_id, deleted_at) VALUES ('fork', ${time})`;
        expect((yield* request("guest")).status).toBe(404);
        yield* sql`DELETE FROM projection_thread_messages WHERE message_id = 'b'`;
        expect(yield* sql`SELECT digest FROM chat_image_assets`).toEqual([]);
      }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
