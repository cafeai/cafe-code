import * as NodeCrypto from "node:crypto";
import { AuthSessionId, IsoDateTime, ThreadId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { FcmServiceAccountSchema, makeFcmPushTransport } from "./FcmPushTransport.ts";
import {
  NativeMobilePushTransport,
  type StoredNativePushSubscription,
} from "./NativePushRegistry.ts";

const encodeServiceAccountJson = Schema.encodeSync(Schema.fromJsonString(FcmServiceAccountSchema));

const DecodedFcmRequestSchema = Schema.Struct({
  message: Schema.Struct({
    token: Schema.String,
    android: Schema.Struct({
      priority: Schema.String,
      ttl: Schema.String,
    }),
    data: Schema.Record(Schema.String, Schema.String),
  }),
});
const decodeFcmRequestJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(DecodedFcmRequestSchema),
);

const decodeTagsArrayJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

function generateTestServiceAccount() {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    publicKey,
    account: {
      type: "service_account" as const,
      project_id: "cafe-code-test",
      client_email: "fcm-sender@cafe-code-test.iam.gserviceaccount.com",
      private_key: privateKey,
      token_uri: "https://oauth2.googleapis.com/token",
    },
  };
}

describe("FcmPushTransport", () => {
  it("reports unconfigured when no service account file exists", async () => {
    const baseLayer = Layer.mergeAll(
      SqlitePersistenceMemory,
      ServerConfig.layerTest(process.cwd(), { prefix: "cafe-fcm-unconfigured-" }),
    ).pipe(Layer.provideMerge(NodeServices.layer));

    const transportLayer = Layer.effect(NativeMobilePushTransport, makeFcmPushTransport()).pipe(
      Layer.provideMerge(baseLayer),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const transport = yield* NativeMobilePushTransport;
        expect(transport.isConfigured).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(transportLayer)),
    );
  });

  it("loads fcm-service-account.json from baseDir, signs RS256 JWTs, caches OAuth tokens, dispatches notify/dismiss, and prunes UNREGISTERED tokens", async () => {
    const { publicKey, account } = generateTestServiceAccount();
    let oauthCalls = 0;
    const fcmCalls: Array<{
      readonly url: string;
      readonly auth: string | null;
      readonly body: typeof DecodedFcmRequestSchema.Type;
    }> = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth2.googleapis.com/token") {
        oauthCalls += 1;
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
        const jwt = params.get("assertion") ?? "";
        const [header, payload, sig] = jwt.split(".");
        expect(header).toBeTruthy();
        expect(payload).toBeTruthy();
        expect(sig).toBeTruthy();
        const verifier = NodeCrypto.createVerify("RSA-SHA256");
        verifier.update(`${header}.${payload}`);
        verifier.end();
        expect(verifier.verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
        return new Response('{"access_token":"ya29.test-fcm-token","expires_in":3600}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      const headers = new Headers(init?.headers);
      const parsedBody = decodeFcmRequestJson(String(init?.body ?? ""));
      fcmCalls.push({
        url,
        auth: headers.get("authorization"),
        body: parsedBody,
      });

      if (parsedBody.message.token === "dead-fcm-token") {
        return new Response(
          '{"error":{"code":404,"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}',
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }

      return new Response('{"name":"projects/cafe-code-test/messages/msg-1"}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const baseLayer = Layer.mergeAll(
      SqlitePersistenceMemory,
      ServerConfig.layerTest(process.cwd(), { prefix: "cafe-fcm-live-" }),
    ).pipe(Layer.provideMerge(NodeServices.layer));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sql = yield* SqlClient.SqlClient;

          // Write real service-account JSON into profile baseDir.
          yield* fs.makeDirectory(config.baseDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(config.baseDir, "fcm-service-account.json"),
            encodeServiceAccountJson(account),
          );

          // Seed subscriptions in SQLite so we can verify dead-token auto-pruning.
          yield* sql`
            INSERT INTO native_push_subscriptions (
              id, session_id, platform, token, notify_on_completion, notify_on_user_input, ui_locale, created_at, updated_at
            ) VALUES
              ('sub-alive', 'sess-1', 'fcm', 'alive-fcm-token', 1, 1, 'ja', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
              ('sub-dead', 'sess-2', 'fcm', 'dead-fcm-token', 1, 1, 'en', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
              ('sub-input-only', 'sess-3', 'fcm', 'input-only-token', 0, 1, 'en', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
          `;

          const transport = yield* makeFcmPushTransport({ fetchImpl: fakeFetch });
          expect(transport.isConfigured).toBe(true);

          const subscriptions: ReadonlyArray<StoredNativePushSubscription> = [
            {
              id: "sub-alive",
              sessionId: AuthSessionId.make("sess-1"),
              platform: "fcm",
              token: "alive-fcm-token",
              notifyOnCompletion: true,
              notifyOnUserInput: true,
              uiLocale: "ja",
            },
            {
              id: "sub-dead",
              sessionId: AuthSessionId.make("sess-2"),
              platform: "fcm",
              token: "dead-fcm-token",
              notifyOnCompletion: true,
              notifyOnUserInput: true,
              uiLocale: "en",
            },
            {
              id: "sub-input-only",
              sessionId: AuthSessionId.make("sess-3"),
              platform: "fcm",
              token: "input-only-token",
              notifyOnCompletion: false,
              notifyOnUserInput: true,
              uiLocale: "en",
            },
          ];

          yield* transport.sendNotification({
            subscriptions,
            notification: {
              id: "notif-1",
              threadId: ThreadId.make("thread-42"),
              kind: "completion",
              tag: "cafe-code-thread:4:env1:thread-42",
              title: "Build finished",
              body: "Finished running",
              createdAt: IsoDateTime.make("2026-01-01T00:15:00.000Z"),
              isCatchUp: true,
            },
          });

          // Only alive + dead received completion (input-only skipped).
          expect(fcmCalls).toHaveLength(2);
          expect(oauthCalls).toBe(1);
          const aliveCall = fcmCalls.find((c) => c.body.message.token === "alive-fcm-token");
          expect(aliveCall?.url).toBe(
            "https://fcm.googleapis.com/v1/projects/cafe-code-test/messages:send",
          );
          expect(aliveCall?.auth).toBe("Bearer ya29.test-fcm-token");
          expect(aliveCall?.body.message.android.priority).toBe("HIGH");
          expect(aliveCall?.body.message.data.type).toBe("notify");
          expect(aliveCall?.body.message.data.tag).toBe("cafe-code-thread:4:env1:thread-42");
          expect(aliveCall?.body.message.data.isCatchUp).toBe("true");
          expect(aliveCall?.body.message.data.body).not.toBe("Finished running"); // Localized to ja!

          // Dead UNREGISTERED token was automatically removed from SQLite!
          const remaining = yield* sql<{ readonly token: string }>`
            SELECT token FROM native_push_subscriptions ORDER BY token ASC
          `;
          expect(remaining.map((r) => r.token)).toEqual(["alive-fcm-token", "input-only-token"]);

          // Dismiss reuses cached OAuth token (oauthCalls stays 1!).
          yield* transport.sendDismiss({
            subscriptions: [subscriptions[0]!],
            tags: ["cafe-code-thread:4:env1:thread-42"],
            reason: "desktop-active",
          });
          expect(oauthCalls).toBe(1);
          const dismissCall = fcmCalls.at(-1);
          expect(dismissCall?.body.message.data.type).toBe("dismiss");
          expect(dismissCall?.body.message.data.reason).toBe("desktop-active");
          expect(decodeTagsArrayJson(dismissCall?.body.message.data.tags ?? "[]")).toEqual([
            "cafe-code-thread:4:env1:thread-42",
          ]);
        }),
      ).pipe(Effect.provide(baseLayer)),
    );
  });
});
