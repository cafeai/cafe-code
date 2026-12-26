// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import path from "node:path";
import {
  CHAT_FILES_PATH,
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_PART_BYTES,
  ChatFileInfo,
  type ChatFileInspection,
  ChatFileRequest,
  ThreadId,
} from "@cafecode/contracts";
import { replaceCodexFileCitations, encodeCitationPath } from "@cafecode/shared/codexFileCitations";
import { allowedChatFileParts, readFully, withWorkspaceFile } from "@cafecode/shared/workspaceFile";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { fromMarkdown } from "mdast-util-from-markdown";
import { normalizeUri } from "micromark-util-sanitize-uri";
import { ServerAuth } from "../auth/Services/ServerAuth.ts";
import { respondToAuthError } from "../auth/http.ts";
import { readControlJson } from "../httpBody.ts";
import { browserApiCorsHeaders } from "../httpCors.ts";
import { makeStandaloneWorkspaceStore } from "../orchestration/standaloneWorkspace.ts";

const headers = {
  ...browserApiCorsHeaders,
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; sandbox",
  "x-content-type-options": "nosniff",
};
const refuse = (status: number) => HttpServerResponse.empty({ status, headers });
const decodeRoots = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeInfo = Schema.decodeUnknownSync(ChatFileInfo);

// Match the destination ReactMarkdown actually presents, including the local
// file:/// rewrite. Plain mentions, code samples, images and unused reference
// definitions are deliberately insufficient evidence to open anything.
function hasLink(text: string, source: string) {
  const tree = fromMarkdown(text);
  if (text.includes(":codex-file-citation{")) {
    let found = false;
    replaceCodexFileCitations(text, tree, (path) => {
      const encoded = normalizeUri(encodeCitationPath(path));
      if (encoded === source || (source === "./" + encoded && !path.startsWith("/"))) found = true;
      // No rewriting or storing the derived Markdown in the projection.
      return "";
    });
    if (found) return true;
  }
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  const matches = (url: string) => {
    if (/^file:/iu.test(url)) {
      if (!/^file:\/\/\/[^/]/iu.test(url)) return false;
      const parsed = new URL(url);
      if (parsed.host || parsed.search) return false;
      return (
        normalizeUri(parsed.pathname.replace(/^\/([a-z]:\/)/iu, "$1") + parsed.hash) === source
      );
    }
    return normalizeUri(url) === source;
  };
  const pending: Array<typeof tree | (typeof tree.children)[number]> = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "link" && matches(node.url)) return true;
    if (node.type === "linkReference") references.add(node.identifier);
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if ("children" in node) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
    }
  }
  for (const id of references) {
    const url = definitions.get(id);
    if (url && matches(url)) return true;
  }
  return false;
}

function resolveFile(source: string, roots: readonly string[], fullAccess: boolean) {
  const [url, anchor] = source.split("#", 2);
  const decoded = decodeURIComponent(url!.split("?", 1)[0]!);
  const position = /:(\d{1,9})(?::(\d{1,9}))?$/u.exec(decoded);
  const fragment = position ?? /^L(\d{1,9})(?:C(\d{1,9}))?$/iu.exec(anchor ?? "");
  const file = position ? decoded.slice(0, position.index) : decoded;
  // Check before resolving: normalizing '..' could silently replace the
  // intended target when the preceding component was a symlink. Don't
  // interpret network paths, drive-relative names, ADS or URI schemes.
  const windows = process.platform === "win32";
  if (
    !file ||
    /[\p{Cc}\p{Cf}]/u.test(file) ||
    /^[\\/]{2}/u.test(file) ||
    file.split(/[\\/]/u).includes("..") ||
    file.startsWith("~/") ||
    (windows
      ? file.replace(/^[a-z]:[\\/]/iu, "").includes(":") || /^[\\/]/u.test(file)
      : file.includes(":") || file.includes("\\"))
  )
    throw new Error("invalid path");
  const target = path.isAbsolute(file) ? path.normalize(file) : path.resolve(roots[0]!, file);
  let contained = false;
  const root = roots.find((candidate) => {
    if (!path.isAbsolute(candidate) || /^[\\/]{2}/u.test(candidate)) return false;
    const relative = path.relative(candidate, target);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep))
      return false;
    contained = true;
    return allowedChatFileParts(relative, fullAccess ? "full-access-workspace" : "standard");
  });
  // A protected or missing workspace file must never be reclassified as an
  // external link. Only an explicit absolute destination outside every root
  // qualifies, with the same exclusions and no stat, realpath or open.
  if (
    !root &&
    (contained ||
      !path.isAbsolute(file) ||
      !allowedChatFileParts(target.slice(path.parse(target).root.length)))
  )
    throw new Error("invalid path");
  return {
    target,
    root,
    line: Number(fragment?.[1]) || null,
    column: Number(fragment?.[2]) || null,
  };
}

// Resolve from the existing chat projection at click time. A standalone chat
// must still have its original registered directory. Never create a workspace
// for an old link, or borrow the visible project's/current provider's cwd.
const getOwner = ({ threadId, messageId }: ChatFileRequest) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      text: string;
      runtimeMode: string;
      projectId: string | null;
      root: string | null;
      additional: string | null;
    }>`
    SELECT m.text, t.runtime_mode AS "runtimeMode", t.project_id AS "projectId",
      COALESCE(t.worktree_path,p.workspace_root) AS root,
      p.additional_workspace_roots_json AS additional
    FROM projection_thread_messages m JOIN projection_threads t ON t.thread_id=m.thread_id
    LEFT JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL
    WHERE m.thread_id=${threadId} AND m.message_id=${messageId} AND m.role='assistant'
      AND NOT EXISTS (SELECT 1 FROM astrea_content_owners WHERE thread_id=${threadId})
      AND NOT EXISTS (SELECT 1 FROM projection_thread_sessions WHERE thread_id=${threadId} AND provider_name='axiom')
      AND length(CAST(m.text AS BLOB)) <= 524288 AND t.deleted_at IS NULL
      AND (t.project_id IS NULL OR p.project_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id=${threadId})`;
    if (!row) return null;
    if (row.projectId === null) {
      const store = yield* makeStandaloneWorkspaceStore;
      const root = yield* store.readExisting(ThreadId.make(threadId));
      return root ? { row, roots: [root] } : null;
    }
    if (!row.root || !path.isAbsolute(row.root)) return null;
    const additional = row.additional ? yield* Effect.try(() => decodeRoots(row.additional!)) : [];
    return { row, roots: [row.root, ...additional] };
  });

const serve = (input: ChatFileRequest) =>
  Effect.gen(function* () {
    const before = yield* getOwner(input);
    if (!before || !(yield* Effect.try(() => hasLink(before.row.text, input.source))))
      return refuse(404);
    const fullAccess = before.row.runtimeMode === "full-access";
    const { target, root, line, column } = yield* Effect.try(() =>
      resolveFile(input.source, before.roots, fullAccess),
    );
    // Preserve both ownership checks for the classification. There is no
    // outside-workspace transfer, even with a revision from a different file.
    const response = !root
      ? input.part
        ? refuse(404)
        : HttpServerResponse.jsonUnsafe(
            { kind: "outside-workspace" } satisfies ChatFileInspection,
            { headers },
          )
      : yield* Effect.tryPromise(() =>
          withWorkspaceFile(target, [root], Number.MAX_SAFE_INTEGER, async (handle, sizeBytes) => {
            const stat = await handle.stat({ bigint: true });
            if (stat.nlink !== 1n) return refuse(404);
            // Detect replacement between parts. This token binds identity, not
            // authority: every part repeats session, saved-link and root validation.
            const revision = createHash("sha256")
              .update(
                JSON.stringify([
                  input.threadId,
                  input.messageId,
                  input.source,
                  target,
                  root,
                  before.row.runtimeMode,
                  ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String),
                ]),
              )
              .digest("hex");
            if (!input.part) {
              const info = decodeInfo({
                path: target,
                name: path.basename(target),
                fullAccess,
                sizeBytes,
                revision,
                line,
                column,
              });
              return HttpServerResponse.jsonUnsafe(info, { headers });
            }
            if (sizeBytes > CHAT_FILE_MAX_BYTES) return refuse(413);
            const { offset } = input.part;
            if (
              revision !== input.part.revision ||
              offset >= sizeBytes ||
              offset % CHAT_FILE_PART_BYTES !== 0
            )
              return refuse(404);
            const bytes = new Uint8Array(Math.min(CHAT_FILE_PART_BYTES, sizeBytes - offset));
            if ((await readFully(handle, bytes, offset)) !== bytes.length) return refuse(404);
            return HttpServerResponse.uint8Array(bytes, {
              contentType: "application/octet-stream",
              headers: { ...headers, "content-disposition": "attachment" },
            });
          }),
        ).pipe(Effect.uninterruptible);
    // A deletion, workspace move or message edit during IO invalidates this read.
    const after = yield* getOwner(input);
    return after &&
      after.roots[0] === before.roots[0] &&
      after.row.text === before.row.text &&
      after.row.runtimeMode === before.row.runtimeMode &&
      after.row.projectId === before.row.projectId &&
      after.row.additional === before.row.additional
      ? response
      : refuse(404);
  });

let activeReads = 0;
export const handleChatFileRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* ServerAuth;
  const session = yield* auth.authenticateHttpRequest(request);
  if (session.role !== "owner") return refuse(403);
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return refuse(415);
  if (activeReads >= 4) return refuse(429);
  activeReads++;
  return yield* Effect.gen(function* () {
    const input = yield* readControlJson(ChatFileRequest).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (!input) return refuse(400);
    const response = yield* serve(input).pipe(Effect.catch(() => Effect.succeed(refuse(404))));
    const current = yield* auth.authenticateHttpRequest(request);
    return current.role === "owner" &&
      current.sessionId === session.sessionId &&
      current.subject === session.subject
      ? response
      : refuse(403);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        activeReads--;
      }),
    ),
  );
}).pipe(Effect.catchTag("AuthError", respondToAuthError));
export const chatFileRouteLayer = HttpRouter.add("POST", CHAT_FILES_PATH, handleChatFileRequest);
