import { ProviderInstanceId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { axiomAccountKey } from "./acp/AxiomAcpSupport.ts";
import { registerAstreaContent, astreaContentScope, type AstreaRecord } from "./astreaContent.ts";

const requestSchema = Schema.Struct({
  accountId: Schema.String,
  profileId: Schema.String,
  namespace: Schema.String,
  action: Schema.Struct({
    kind: Schema.String,
    ids: Schema.optional(Schema.Array(Schema.String)),
    records: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          expectedRevision: Schema.Number,
          value: Schema.optional(
            Schema.Struct({
              kind: Schema.Literals(["text", "json", "binary"]),
              data: Schema.String,
            }),
          ),
        }),
      ),
    ),
  }),
});

const decodeRequest = Schema.decodeUnknownSync(requestSchema);
const decodeAdoption = Schema.decodeUnknownSync(
  Schema.Struct({
    accountId: Schema.String,
    profileId: Schema.String,
    creationId: Schema.String,
    action: Schema.Struct({ kind: Schema.Literals(["adopt", "verify"]), threadId: Schema.String }),
  }),
);
// An isolated transport double. Durable paths, schemas and account routing
// are real. The opt-in ACP suite uses the native debug runner. Separate
// protected-store tests in the native project exercise SQLCipher.
export const registerPrivateFixture = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("axiom");
    const profileId = "a".repeat(64);
    const account = "fixture-account";
    const accountKey = axiomAccountKey(account);
    const values = new Map<string, AstreaRecord>();
    const control = {
      locked: false,
      corruptRead: false,
      nativeRemoved: false,
      values,
      instanceId,
      accountKey,
      profileId,
      contentScope: astreaContentScope({ profileId, accountKey }),
    };
    yield* registerAstreaContent({
      sql,
      instanceId,
      profileId,
      enabled: true,
      open: Effect.succeed({
        features: { cafeContent: 1, threadBinding: 1 },
        request: (method, input) =>
          Effect.sync(() => {
            if (control.locked) return {};
            if (method === "_axiom/account/status")
              return { status: { state: "valid", revision: 1, account: { id: account } } };
            if (method === "_axiom/thread/binding") {
              if (control.nativeRemoved) return {};
              const request = decodeAdoption(input);
              return { ...request, threadId: request.action.threadId };
            }
            const { namespace, accountId, action } = decodeRequest(input);
            if (accountId !== account || method !== "_axiom/desktop/cafe-content") return {};
            if (action.kind === "clear")
              for (const id of values.keys()) if (id.startsWith(namespace)) values.delete(id);
            const result: AstreaRecord[] = [];
            for (const id of action.ids ?? []) {
              const row = values.get(namespace + id) ?? { id, revision: 0 };
              result.push(
                control.corruptRead
                  ? { id, revision: 1, value: { kind: "json", data: "{}" } }
                  : row,
              );
            }
            for (const { id, expectedRevision, value } of action.records ?? []) {
              if ((values.get(namespace + id)?.revision ?? 0) !== expectedRevision) return {};
              const revision = expectedRevision + 1;
              values.set(namespace + id, { id, revision, ...(value ? { value } : {}) });
              result.push({ id, revision });
            }
            return { namespace, accountId, profileId, records: result };
          }),
      }),
    });
    return control;
  });
