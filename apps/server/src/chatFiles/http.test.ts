// Native fixtures exercise real file identity, link boundaries and replacement.
// @effect-diagnostics nodeBuiltinImport:off
import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CHAT_FILE_PART_BYTES, CHAT_FILES_PATH, ChatFileInfo, ThreadId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { vi } from "vitest";
import { ServerAuth } from "../auth/Services/ServerAuth.ts";
import { ServerConfig } from "../config.ts";
import { makeStandaloneWorkspaceStore } from "../orchestration/standaloneWorkspace.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { handleChatFileRequest } from "./http.ts";

// Leave native identity lookup to its dedicated host tests. The directory
// registrations, file descriptors, projections and HTTP bodies here are real.
vi.mock("../orchestration/standaloneFilesystemIdentity.ts", async (original) => ({
  ...(await original<typeof import("../orchestration/standaloneFilesystemIdentity.ts")>()),
  readStandaloneDeviceIdentity: async (_dir: string, device: bigint) =>
    process.platform === "darwin"
      ? "darwin-volume:11111111-2222-4333-8444-555555555555"
      : String(device),
}));

const config = ServerConfig.layerTest(process.cwd(), { prefix: "chat-files-test-" }).pipe(
  Layer.provide(NodeServices.layer),
);
const time = "2026-01-30T00:00:00.000Z";
// Use URL slashes even for Windows drives, as in rendered Markdown.
const href = (file: string) => pathToFileURL(file).pathname.replace(/^\/([a-z]:\/)/iu, "$1");
// Validate the actual wire response, including the revision required for the next read.
const decodeInfo = Schema.decodeUnknownSync(ChatFileInfo);
const readInfo = (response: Response) =>
  Effect.promise(async () => decodeInfo(await response.json()));
const request = (
  threadId: string,
  source: string,
  options: {
    part?: { revision: string; offset: number };
    role?: "owner" | "guest";
    rotated?: boolean;
    messageId?: string;
  } = {},
) => {
  let checks = 0;
  return handleChatFileRequest.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(
        new Request(`http://localhost${CHAT_FILES_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            threadId,
            messageId: options.messageId ?? threadId,
            source,
            part: options.part,
          }),
        }),
      ),
    ),
    Effect.provideService(ServerAuth, {
      authenticateHttpRequest: () =>
        Effect.succeed({
          role: options.role ?? "owner",
          subject: "test",
          sessionId: options.rotated ? String(++checks) : "same",
        }),
    } as never),
    Effect.map((response) => HttpServerResponse.toWeb(response)),
  );
};
const insert = (id: string, projectId: string | null, text: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_threads (thread_id,project_id,title,created_at,updated_at) VALUES (${id},${projectId},'Chat',${time},${time})`;
    yield* sql`INSERT INTO projection_thread_messages (message_id,thread_id,role,text,is_streaming,created_at,updated_at) VALUES (${id},${id},'assistant',${text},0,${time},${time})`;
  });

it.layer(Layer.mergeAll(SqlitePersistenceTest, config))("saved chat file links", (it) => {
  it.effect(
    "serves hidden workspace files only for a saved Full access link and binds each part to that mode",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const dir = path.join((yield* ServerConfig).baseDir, "mockups");
        const prototype = ".explorations/project-chat-history/index.html";
        const absolute = href(path.join(dir, prototype));
        const publicFile = "demo.html";
        const document = "<button>Busy day</button>";
        const allowed = [prototype, ".design/.demo.html", ".gitignore", publicFile];
        const blocked = [".env.local", ".git/config", ".ssh/config", ".design/credentials.json"];
        yield* Effect.promise(async () => {
          for (const file of [...allowed, ...blocked]) {
            const target = path.join(dir, file);
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, document);
          }
        });
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
          VALUES ('mockups','Mockups',${dir},'[]',${time},${time})`;
        yield* insert(
          "demo",
          "mockups",
          [...allowed, absolute, ...blocked]
            .map((file) => `**[Try the prototype](${file})**`)
            .join("\n\n"),
        );
        for (const file of [...allowed, absolute]) {
          const metadata = yield* readInfo(yield* request("demo", file));
          assert.isTrue(metadata.fullAccess);
          const part = { revision: metadata.revision, offset: 0 };
          const response = yield* request("demo", file, { part });
          assert.equal(yield* Effect.promise(() => response.text()), document);
        }
        for (const file of blocked) assert.equal((yield* request("demo", file)).status, 404);
        assert.equal((yield* request("demo", prototype, { role: "guest" })).status, 403);
        assert.equal((yield* request("demo", prototype, { messageId: "other" })).status, 404);

        const { revision } = yield* readInfo(yield* request("demo", publicFile));
        yield* sql`UPDATE projection_threads SET runtime_mode='approval-required' WHERE thread_id='demo'`;
        assert.equal((yield* request("demo", prototype)).status, 404);
        assert.equal((yield* request("demo", absolute)).status, 404);
        assert.equal(
          (yield* request("demo", publicFile, { part: { revision, offset: 0 } })).status,
          404,
        );
        assert.isFalse((yield* readInfo(yield* request("demo", publicFile))).fullAccess);
      }),
  );

  it.effect(
    "classifies a standalone chat’s absolute links without disclosing or reading outside files",
    () =>
      Effect.gen(function* () {
        const store = yield* makeStandaloneWorkspaceStore;
        const base = (yield* ServerConfig).baseDir;
        // An existing document and a nonexistent one must be indistinguishable.
        const external = path.join(base, "elsewhere.md");
        const saved = href(external) + "#L8C4";
        const absent = href(path.join(base, "missing.md"));
        const secret = href(path.join(base, ".env"));
        yield* Effect.promise(() => writeFile(external, "private"));
        yield* insert(
          "separate",
          null,
          [saved, absent, secret].map((url) => "[Decision](<" + url + ">)").join("\n"),
        );
        assert.equal((yield* request("separate", saved)).status, 404);
        const root = yield* store.resolve(ThreadId.make("separate"));
        for (const source of [saved, absent]) {
          const result = yield* request("separate", source);
          assert.equal(result.status, 200);
          assert.deepEqual(yield* Effect.promise(() => result.json()), {
            kind: "outside-workspace",
          });
          assert.equal(
            (yield* request("separate", source, { part: { revision: "0".repeat(64), offset: 0 } }))
              .status,
            404,
          );
        }
        assert.equal((yield* request("separate", saved, { role: "guest" })).status, 403);
        assert.equal((yield* request("separate", saved, { rotated: true })).status, 403);
        assert.equal((yield* request("separate", saved, { messageId: "other" })).status, 404);
        assert.equal((yield* request("separate", href(external))).status, 404);
        assert.equal((yield* request("separate", secret)).status, 404);

        // Standalone absolute links inside the registered workspace still
        // support previews. A failed lookup there remains a plain refusal.
        const inside = path.join(root, "file.md");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE projection_thread_messages SET text=${"[File](<" + href(inside) + ">)"} WHERE thread_id='separate'`;
        assert.equal((yield* request("separate", href(inside))).status, 404);
        yield* Effect.promise(() => writeFile(inside, "ok"));
        const info = yield* readInfo(yield* request("separate", href(inside)));
        assert.equal(info.path, inside);
      }),
  );

  it.effect(
    "opens old standalone links without a current provider and refuses stale versions",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const source = "notes%20one.md#L2C3";
        yield* insert("old", null, "[Handoff][doc]\n\n[doc]: <notes one.md#L2C3>");
        assert.equal((yield* request("old", source)).status, 404);
        const store = yield* makeStandaloneWorkspaceStore;
        assert.isNull(yield* store.readExisting(ThreadId.make("old")));
        const cwd = yield* store.resolve(ThreadId.make("old"));
        const file = path.join(cwd, "notes one.md");
        yield* Effect.promise(() => writeFile(file, "# Report\nHello"));
        assert.equal((yield* request("old", source, { role: "guest" })).status, 403);
        assert.equal((yield* request("old", source, { rotated: true })).status, 403);
        assert.equal((yield* request("old", source, { messageId: "missing" })).status, 404);
        const response = yield* request("old", source);
        assert.equal(response.status, 200);
        const info = yield* readInfo(response);
        assert.equal(info.path, file);
        assert.equal(info.line, 2);
        assert.equal(info.column, 3);
        const part = { revision: info.revision, offset: 0 };
        const data = yield* request("old", source, { part });
        assert.equal(data.headers.get("cache-control"), "no-store");
        assert.equal(data.headers.get("content-type"), "application/octet-stream");
        assert.equal(yield* Effect.promise(() => data.text()), "# Report\nHello");
        yield* Effect.promise(() => writeFile(file, "# Replacement"));
        assert.equal((yield* request("old", source, { part })).status, 404);
        assert.equal((yield* request("old", source)).status, 200);
        yield* sql`UPDATE projection_threads SET deleted_at=${time} WHERE thread_id='old'`;
        assert.equal((yield* request("old", source)).status, 404);
      }),
  );

  it.effect(
    "only serves saved assistant links inside a registered workspace, in bounded parts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const base = (yield* ServerConfig).baseDir;
        const dir = path.join(base, "project");
        const external = path.join(base, "external.md");
        const archive = path.join(dir, "archive.zip");
        yield* Effect.promise(async () => {
          await mkdir(dir);
          await writeFile(external, "outside");
          await writeFile(archive, new Uint8Array(CHAT_FILE_PART_BYTES + 1).fill(42));
          await writeFile(path.join(dir, "example.md"), "sample");
          await writeFile(path.join(dir, ".env"), "test");
          await link(external, path.join(dir, "hard.md"));
          if (process.platform !== "win32") await symlink(external, path.join(dir, "linked.md"));
        });
        const fileUrl = pathToFileURL(archive);
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES ('p','Project',${dir},'[]',${time},${time})`;
        const forbidden = [
          ".env",
          "../external.md",
          "%2E%2E/external.md",
          "hard.md",
          "linked.md",
          "https://example.org/archive.zip",
        ];
        const text =
          [...forbidden, "archive.zip", fileUrl.href]
            .map((value) => `[File](<${value}>)`)
            .join("\n") + '\n``[Sample](example.md)``\n:codex-file-citation{path="archive.zip:3"}';
        yield* insert("project", "p", text);
        for (const bad of [...forbidden, "example.md", "not-linked.md"])
          assert.equal((yield* request("project", bad)).status, 404);
        const source = href(archive);
        assert.equal((yield* request("project", source)).status, 200);
        assert.equal((yield* request("project", "archive.zip:3")).status, 200);
        const metadata = yield* request("project", "archive.zip");
        const { revision } = yield* readInfo(metadata);
        const part = { revision, offset: CHAT_FILE_PART_BYTES };
        const last = yield* request("project", "archive.zip", { part });
        assert.equal(yield* Effect.promise(() => last.text()), "*");
        assert.equal((yield* request("project", source, { part })).status, 404);
        yield* sql`UPDATE projection_threads SET model_selection_json='{"instanceId":"axiom"}' WHERE thread_id='project'`;
        yield* sql`INSERT INTO astrea_content_owners(thread_id,instance_id,account_key,profile_id)
          VALUES('project','axiom',${"a".repeat(64)},${"b".repeat(64)})`;
        assert.equal((yield* request("project", "archive.zip")).status, 404);
        yield* sql`DELETE FROM astrea_content_owners WHERE thread_id='project'`;
        yield* sql`UPDATE projection_thread_messages SET role='user' WHERE thread_id='project'`;
        assert.equal((yield* request("project", "archive.zip", { part })).status, 404);
      }),
  );
});
