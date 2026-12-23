// Native fixture exercises actual file identity, namespace and cleanup behavior.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdir, mkdtemp, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
// Native fixture paths retain host drive, separator and namespace semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CHAT_VIDEO_MAX_BYTES, CHAT_VIDEO_PART_BYTES } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, expect, it } from "vitest";
import { AuthError, ServerAuth } from "../auth/Services/ServerAuth.ts";
import { ServerConfig } from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { handleChatImageRequest, handleChatVideoRequest } from "./http.ts";
import { ChatImages, makeChatImages } from "./service.ts";
import { ROTATED_MP4, WEBM } from "./videoClips.fixture.ts";
import { importWorkspaceVideo } from "./videoFiles.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=",
  "base64",
);
const time = "2026-12-23T00:00:00.000Z";
/** A valid clip padded with one free box, so it spans several parts. */
const large = (() => {
  const padding = Buffer.alloc(CHAT_VIDEO_PART_BYTES + 1000, 7);
  padding.writeUInt32BE(padding.length);
  padding.write("free", 4, "latin1");
  return Buffer.concat([ROTATED_MP4, padding]);
})();

const temporary: string[] = [];
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "cafe-chat-video-"));
  temporary.push(directory);
  const workspace = join(directory, "workspace");
  const state = join(directory, "state");
  await mkdir(workspace);
  await mkdir(state);
  return { directory, workspace, state, videos: join(state, "chat-videos") };
}
afterEach(async () => {
  for (const directory of temporary.splice(0))
    await rm(directory, { recursive: true, force: true });
});
const uri = (path: string) => path.replaceAll("\\", "%5C").replaceAll(" ", "%20");

const request = (
  media: typeof ChatImages.Service,
  params: Record<string, string>,
  role: "guest" | "anonymous" = "guest",
  handler: typeof handleChatVideoRequest | typeof handleChatImageRequest = handleChatVideoRequest,
) =>
  handler.pipe(
    Effect.provideService(ChatImages, media),
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(
        new Request(`http://localhost/api/chat-videos?${new URLSearchParams(params)}`),
      ),
    ),
    Effect.provideService(ServerAuth, {
      authenticateHttpRequest: () =>
        role === "anonymous"
          ? Effect.fail(new AuthError({ message: "Authentication required.", status: 401 }))
          : Effect.succeed({ role }),
    } as never),
  );
const jsonOf = (response: HttpServerResponse.HttpServerResponse) =>
  Effect.promise((): Promise<unknown> => HttpServerResponse.toWeb(response).json());
const bytesOf = (response: HttpServerResponse.HttpServerResponse) =>
  Effect.promise(async () => Buffer.from(await HttpServerResponse.toWeb(response).arrayBuffer()));

it("publishes private videos in parts, shares fork ownership and removes released files", async () => {
  const { workspace, state, videos } = await fixture();
  const layer = NodeSqliteClient.layer({ filename: join(state, "test.sqlite") });
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(
      Effect.scoped(effect).pipe(
        Effect.provide(layer.pipe(Layer.provideMerge(NodeServices.layer))),
        Effect.provideService(ServerConfig, { stateDir: state, baseDir: state } as never),
      ) as Effect.Effect<A, E>,
    );
  const clip = join(workspace, "demo run.mp4");
  const second = join(workspace, "loop.webm");
  const image = join(workspace, "still.png");
  await writeFile(clip, large);
  await writeFile(second, WEBM);
  await writeFile(image, png);

  const owner = { threadId: "chat", messageId: "a" };

  await run(
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES ('p', 'Project', ${workspace}, '[]', ${time}, ${time})`;
      for (const threadId of ["chat", "fork"]) {
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
          VALUES (${threadId}, 'p', 'Chat', ${time}, ${time})`;
        yield* sql`INSERT INTO projection_thread_sessions (thread_id, status, provider_name, updated_at)
          VALUES (${threadId}, 'ready', 'claudeAgent', ${time})`;
      }
      const text = `![Demo](<${clip}>)\n\n![Loop](<${second}>)\n\n![Still](<${image}>)`;
      for (const [threadId, messageId] of [
        ["chat", "a"],
        ["fork", "copy"],
      ])
        yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
          VALUES (${messageId}, ${threadId}, 'assistant', ${text}, 0, ${time}, ${time})`;
      const media = yield* makeChatImages;

      // Each endpoint publishes and lists only its own kind.
      const stills = yield* request(media, owner, "guest", handleChatImageRequest);
      expect(yield* jsonOf(stills)).toMatchObject([{ source: uri(image), mimeType: "image/png" }]);
      expect(yield* media.videoManifest("chat", "a")).toEqual([]);
      const manifest = yield* request(media, owner);
      expect(yield* jsonOf(manifest)).toEqual([
        {
          source: uri(clip),
          mimeType: "video/mp4",
          width: 36,
          height: 64,
          sizeBytes: large.length,
        },
        { source: uri(second), mimeType: "video/webm", width: 64, height: 36, sizeBytes: 1922 },
      ]);
      expect(yield* media.manifest("chat", "a")).toHaveLength(1);
      expect(yield* media.read("chat", "a", uri(clip))).toBeNull();

      // The bytes stay out of SQLite and are private to this user.
      expect(
        yield* sql`SELECT COUNT(*) AS count, SUM(length(bytes)) AS size FROM chat_image_assets`,
      ).toEqual([{ count: 3, size: png.length }]);
      const files = yield* Effect.promise(() => readdir(videos));
      expect(files).toHaveLength(2);
      if (process.platform !== "win32")
        for (const name of files)
          expect((yield* Effect.promise(() => stat(join(videos, name)))).mode & 0o077).toBe(0);

      // Later edits and deletion of the workspace file leave the reply intact.
      yield* Effect.promise(() => rm(clip));
      const source = uri(clip);
      const parts: Buffer[] = [];
      for (const offset of [0, CHAT_VIDEO_PART_BYTES]) {
        const response = yield* request(media, { ...owner, source, offset: String(offset) });
        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toBe("video/mp4");
        expect(response.headers["cache-control"]).toBe("no-store");
        parts.push(yield* bytesOf(response));
      }
      expect(parts[0]).toHaveLength(CHAT_VIDEO_PART_BYTES);
      expect(Buffer.concat(parts).equals(large)).toBe(true);

      for (const [params, status] of [
        [{ ...owner, source, offset: String(large.length) }, 404],
        [{ ...owner, source, offset: "-1" }, 400],
        [{ ...owner, source, offset: "1e3" }, 400],
        [{ ...owner, source }, 400],
        [{ ...owner, source: uri(image), offset: "0" }, 404],
        [{ ...owner, source: uri(join(workspace, "other.mp4")), offset: "0" }, 404],
        [{ threadId: "fork", messageId: "copy", source, offset: "0" }, 404],
      ] as const)
        expect((yield* request(media, params)).status).toBe(status);
      expect((yield* request(media, owner, "anonymous")).status).toBe(401);
      expect((yield* request(media, { ...owner, source, offset: "0" }, "anonymous")).status).toBe(
        401,
      );

      // A fork shares the file. It survives until the last owner goes away.
      yield* sql`INSERT INTO chat_message_images (thread_id, message_id, source, digest)
        SELECT 'fork', 'copy', source, digest FROM chat_message_images WHERE message_id = 'a' AND source = ${source}`;
      yield* sql`DELETE FROM projection_thread_messages WHERE message_id = 'a'`;
      yield* Effect.promise(() =>
        writeFile(join(videos, ".00000000-0000-4000-8000-000000000000.partial"), "unfinished"),
      );
      yield* Effect.promise(() => writeFile(join(videos, "unrelated.txt"), "keep"));
      yield* media.sweepVideos;
      const remaining = yield* Effect.promise(() => readdir(videos));
      expect(remaining.filter((name) => name !== "unrelated.txt")).toHaveLength(1);
      expect(remaining).toContain("unrelated.txt");
      const forked = { threadId: "fork", messageId: "copy", source, offset: "0" };
      expect((yield* request(media, owner)).status).toBe(200);
      expect((yield* request(media, { ...owner, source, offset: "0" })).status).toBe(404);
      expect((yield* request(media, forked)).status).toBe(200);

      yield* sql`UPDATE projection_threads SET deleted_at = ${time} WHERE thread_id = 'fork'`;
      expect((yield* request(media, forked)).status).toBe(404);
      yield* media.sweepVideos;
      yield* sql`UPDATE projection_threads SET deleted_at = NULL WHERE thread_id = 'fork'`;
      expect((yield* request(media, forked)).status).toBe(200);
      // Damage beyond the requested part still refuses the whole video.
      const name = remaining.find((entry) => entry !== "unrelated.txt");
      yield* Effect.promise(() => truncate(join(videos, name!), CHAT_VIDEO_PART_BYTES + 10));
      expect((yield* request(media, forked)).status).toBe(503);
      yield* sql`INSERT INTO hard_deleted_threads (thread_id, deleted_at) VALUES ('fork', ${time})`;
      yield* media.sweepVideos;
      expect(yield* Effect.promise(() => readdir(videos))).toEqual(["unrelated.txt"]);
    }),
  );
});

it("refuses outside, linked, oversized and disguised files without leaving copies", async (context) => {
  const { directory, workspace, videos } = await fixture();
  const outside = join(directory, "outside.mp4");
  await writeFile(outside, ROTATED_MP4);
  const disguised = join(workspace, "page.mp4");
  await writeFile(disguised, "<script>alert(1)</script>");
  const oversized = join(workspace, "big.mp4");
  await writeFile(oversized, ROTATED_MP4);
  await truncate(oversized, CHAT_VIDEO_MAX_BYTES + 1);
  for (const path of [outside, disguised, oversized, workspace, join(workspace, "missing.mp4")])
    await expect(importWorkspaceVideo(videos, path, [workspace])).rejects.toThrow();
  await expect(readdir(videos)).rejects.toThrow("ENOENT");

  const clip = join(workspace, "clip.mp4");
  await writeFile(clip, ROTATED_MP4);
  const first = await importWorkspaceVideo(videos, clip, [workspace]);
  expect(await importWorkspaceVideo(videos, clip, [workspace])).toEqual(first);
  expect(await readdir(videos)).toEqual([first.digest]);
  // A copy that cannot take its final name is removed, not left behind.
  await rm(join(videos, first.digest));
  await mkdir(join(videos, first.digest));
  await expect(importWorkspaceVideo(videos, clip, [workspace])).rejects.toThrow();
  expect(await readdir(videos)).toEqual([first.digest]);

  try {
    await symlink(outside, join(workspace, "link.mp4"));
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      context.skip();
      return;
    }
    throw error;
  }
  await expect(
    importWorkspaceVideo(videos, join(workspace, "link.mp4"), [workspace]),
  ).rejects.toThrow("unavailable");
  // Cafe's own storage folder must not be redirected either.
  await rm(videos, { recursive: true });
  await symlink(workspace, videos, "junction");
  await expect(importWorkspaceVideo(videos, clip, [workspace])).rejects.toThrow("unavailable");
  expect((await readdir(workspace)).toSorted()).toEqual([
    "big.mp4",
    "clip.mp4",
    "link.mp4",
    "page.mp4",
  ]);
});
