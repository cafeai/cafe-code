import { assert } from "@effect/vitest";
import type { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as AcpErrors from "effect-acp/errors";
import { runMigrations } from "../../persistence/Migrations.ts";
import { registerAstreaContent, type AstreaRecord } from "../astreaContent.ts";

const encodeSelection = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ instanceId: Schema.String })),
);
const profileId = "a".repeat(64);
const now = "2026-12-25T10:00:00Z";
const requestSchema = Schema.decodeUnknownSync(
  Schema.Struct({
    accountId: Schema.String,
    profileId: Schema.String,
    namespace: Schema.optional(Schema.String),
    threadId: Schema.optional(Schema.String),
    creationId: Schema.optional(Schema.String),
    resource: Schema.optional(
      Schema.Struct({ kind: Schema.String, id: Schema.String, sha256: Schema.String }),
    ),
    action: Schema.Struct({
      kind: Schema.String,
      threadId: Schema.optional(Schema.String),
      ids: Schema.optional(Schema.Array(Schema.String)),
      offset: Schema.optional(Schema.Number),
      length: Schema.optional(Schema.Number),
      records: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            expectedRevision: Schema.Number,
            value: Schema.optional(
              Schema.Struct({
                kind: Schema.Literals(["json", "text", "binary"]),
                data: Schema.String,
              }),
            ),
          }),
        ),
      ),
    }),
  }),
);
const conflict = () =>
  new AcpErrors.AcpRequestError({ code: -32018, errorMessage: "sensitive wire failure" });
export const makeAstreaContentFixture = (threadId: ThreadId, instanceId: ProviderInstanceId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const state = {
      opens: 0,
      closes: 0,
      statusCalls: 0,
      requests: 0,
      account: "test-account",
      nativeId: "21a75744-4a45-4b88-9a83-c24c527eef12",
      creationId: "00000000-0000-4000-8000-000000000001",
      wrongNamespace: false,
      wrongOffset: false,
      records: new Map<string, AstreaRecord>(),
      media: new Map<string, Buffer>(),
    };
    const request = (method: string, params: unknown) =>
      Effect.gen(function* () {
        if (method === "_axiom/account/status") {
          state.statusCalls++;
          return { status: { revision: 1, state: "valid", account: { id: state.account } } };
        }
        state.requests++;
        const {
          accountId,
          profileId: profile,
          namespace,
          action,
          resource,
          threadId: thread,
          creationId,
        } = requestSchema(params);
        if (accountId !== state.account)
          return yield* AcpErrors.AcpRequestError.invalidParams("secret");
        assert.equal(profile, profileId);
        if (method === "_axiom/thread/binding") {
          assert.equal(action.kind, "verify");
          assert.equal(action.threadId, state.nativeId);
          assert.equal(creationId, state.creationId);
          return { accountId, profileId, creationId, threadId: action.threadId };
        }
        if (method === "_axiom/thread/media" && resource) {
          assert.equal(thread, state.nativeId);
          assert.equal(creationId, state.creationId);
          const bytes = state.media.get(resource.id)!;
          const data =
            action.kind === "read"
              ? {
                  data: bytes
                    .subarray(action.offset!, action.offset! + action.length!)
                    .toString("base64"),
                  offset: state.wrongOffset ? -1 : action.offset,
                }
              : {};
          return {
            threadId: thread,
            resource,
            sha256: resource.sha256,
            byteLength: bytes.length,
            mimeType: resource.kind === "image" ? "image/png" : "video/mp4",
            ...data,
          };
        }
        assert.equal(method, "_axiom/desktop/cafe-content");
        assert.match(namespace!, /^[a-f0-9]{64}$/u);
        const key = (id: string) => namespace + "." + id;
        const records: AstreaRecord[] = [];
        for (const id of action.ids ?? [])
          records.push(state.records.get(key(id)) ?? { id, revision: 0 });
        for (const write of action.records ?? []) {
          const { id, expectedRevision, value } = write;
          const old = state.records.get(key(id));
          const revision = expectedRevision + 1;
          if (
            (old?.revision ?? 0) !== expectedRevision &&
            !(old?.revision === 1 && expectedRevision === 0 && old.value?.data === value?.data)
          )
            return yield* conflict();
          state.records.set(key(id), { id, revision, ...(value ? { value } : {}) });
          records.push({ id, revision });
        }
        if (action.kind === "search") records.push({ id: "a", revision: 1, snippet: "matched" });
        if (action.kind === "clear") state.records.clear();
        return {
          accountId,
          profileId: profile,
          namespace: state.wrongNamespace ? "bad" : namespace,
          records,
        };
      });
    const register = (version = 1) =>
      registerAstreaContent({
        sql,
        instanceId,
        profileId,
        enabled: true,
        open: Effect.gen(function* () {
          state.opens++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              state.closes++;
            }),
          );
          return { request, features: { threadBinding: 1, cafeContent: version, mediaRanges: 1 } };
        }),
      });
    const project = sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at,model_selection_json)
    VALUES(${threadId},NULL,'Locked',${now},${now},${encodeSelection({ instanceId })})`;
    return { sql, state, register, project };
  });
