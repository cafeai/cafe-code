import * as NodeCrypto from "node:crypto";
import { uiText } from "@cafecode/shared/i18n";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import {
  NativeMobilePushTransport,
  type NativeMobilePushTransportShape,
  type StoredNativePushSubscription,
} from "./NativePushRegistry.ts";

const DEFAULT_GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_REFRESH_MARGIN_MS = 120_000;
const MAX_SERVICE_ACCOUNT_BYTES = 64 * 1024;
const MAX_FCM_TITLE_CHARS = 180;
const MAX_FCM_BODY_CHARS = 300;
const MAX_FCM_DISMISS_TAGS = 32;

export const FcmServiceAccountSchema = Schema.Struct({
  type: Schema.Literal("service_account"),
  project_id: Schema.String.check(Schema.isMinLength(1)),
  client_email: Schema.String.check(Schema.isMinLength(1)),
  private_key: Schema.String.check(Schema.isMinLength(1)),
  token_uri: Schema.optionalKey(Schema.String),
});
export type FcmServiceAccount = typeof FcmServiceAccountSchema.Type;

const JwtHeaderSchema = Schema.Struct({
  alg: Schema.Literal("RS256"),
  typ: Schema.Literal("JWT"),
});

const JwtClaimSetSchema = Schema.Struct({
  iss: Schema.String,
  scope: Schema.String,
  aud: Schema.String,
  iat: Schema.Number,
  exp: Schema.Number,
});

const OAuthTokenResponseSchema = Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1)),
  expires_in: Schema.optionalKey(Schema.Number),
});

const FcmMessageBodySchema = Schema.Struct({
  message: Schema.Struct({
    token: Schema.String,
    android: Schema.Struct({
      priority: Schema.Literal("HIGH"),
      ttl: Schema.String,
    }),
    data: Schema.Record(Schema.String, Schema.String),
  }),
});

const FcmErrorResponseSchema = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.String),
      details: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            errorCode: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    }),
  ),
});

const decodeServiceAccountJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(FcmServiceAccountSchema),
);
const encodeJwtHeaderJson = Schema.encodeSync(Schema.fromJsonString(JwtHeaderSchema));
const encodeJwtClaimSetJson = Schema.encodeSync(Schema.fromJsonString(JwtClaimSetSchema));
const decodeOAuthTokenResponseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(OAuthTokenResponseSchema),
);
const encodeFcmMessageBodyJson = Schema.encodeSync(Schema.fromJsonString(FcmMessageBodySchema));
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeFcmErrorResponseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(FcmErrorResponseSchema),
);

interface CachedAccessToken {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

class FcmInternalError extends Data.TaggedError("FcmInternalError")<{
  readonly cause: unknown;
}> {}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function resolveValidatedTokenUri(rawUri: string | undefined): string {
  const candidate = rawUri?.trim();
  if (!candidate) return DEFAULT_GOOGLE_TOKEN_URI;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(".googleapis.com")) {
      return parsed.toString();
    }
  } catch {
    // Fall back to canonical Google OAuth2 token endpoint.
  }
  return DEFAULT_GOOGLE_TOKEN_URI;
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function localizedFcmBody(
  kind: "completion" | "user-input" | "approval",
  locale: StoredNativePushSubscription["uiLocale"],
): string {
  switch (kind) {
    case "user-input":
      return uiText("Waiting for your input", undefined, undefined, locale);
    case "approval":
      return uiText("Waiting for your approval", undefined, undefined, locale);
    case "completion":
      return uiText("Finished running", undefined, undefined, locale);
  }
}

export function createSignedGoogleJwt(
  account: FcmServiceAccount,
  nowMs: number,
  tokenUri: string,
): string {
  const iat = Math.floor(nowMs / 1_000);
  const exp = iat + 3_600;
  const headerSegment = base64UrlEncode(encodeJwtHeaderJson({ alg: "RS256", typ: "JWT" }));
  const payloadSegment = base64UrlEncode(
    encodeJwtClaimSetJson({
      iss: account.client_email,
      scope: FCM_SCOPE,
      aud: tokenUri,
      iat,
      exp,
    }),
  );
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signer = NodeCrypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(account.private_key);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function isUnregisteredFcmResponse(status: number, responseText: string): boolean {
  if (status === 404) return true;
  const decoded = decodeFcmErrorResponseJson(responseText);
  if (Option.isNone(decoded)) return false;
  const err = decoded.value.error;
  if (!err) return false;
  if (err.status === "NOT_FOUND") return true;
  if (err.details?.some((detail) => detail.errorCode === "UNREGISTERED")) {
    return true;
  }
  return false;
}

export interface FcmPushTransportOptions {
  readonly serviceAccountOverride?: FcmServiceAccount | null;
  readonly fetchImpl?: typeof fetch;
}

export const makeFcmPushTransport = (options: FcmPushTransportOptions = {}) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const fetchFn = options.fetchImpl ?? globalThis.fetch;

    const loadCredentials = (): Effect.Effect<FcmServiceAccount | null> => {
      if (options.serviceAccountOverride !== undefined) {
        return Effect.succeed(options.serviceAccountOverride);
      }
      const envPath = process.env.CAFE_FCM_SERVICE_ACCOUNT_PATH?.trim();
      const candidatePath =
        envPath && envPath.length > 0
          ? envPath
          : path.join(config.baseDir, "fcm-service-account.json");
      return Effect.gen(function* () {
        const exists = yield* fileSystem
          .exists(candidatePath)
          .pipe(Effect.catch(() => Effect.succeed(false)));
        if (!exists) return null;
        const raw = yield* fileSystem
          .readFileString(candidatePath)
          .pipe(Effect.catch(() => Effect.succeed("")));
        if (raw.length === 0 || Buffer.byteLength(raw, "utf8") > MAX_SERVICE_ACCOUNT_BYTES) {
          yield* Effect.logWarning(
            "FCM service account file was empty or exceeded size limit; native FCM push remains disabled.",
          );
          return null;
        }
        const decoded = decodeServiceAccountJson(raw);
        if (Option.isNone(decoded)) {
          yield* Effect.logWarning(
            "FCM service account file failed schema validation; native FCM push remains disabled.",
          );
          return null;
        }
        return decoded.value;
      });
    };

    const credentials = yield* loadCredentials();
    if (credentials === null) {
      return NativeMobilePushTransport.of({
        isConfigured: false,
        sendNotification: () => Effect.void,
        sendDismiss: () => Effect.void,
      });
    }

    const tokenUri = resolveValidatedTokenUri(credentials.token_uri);
    const fcmSendUrl = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
      credentials.project_id,
    )}/messages:send`;
    const tokenRef = yield* Ref.make<CachedAccessToken | null>(null);
    const tokenLock = yield* Semaphore.make(1);

    const getAccessToken = (): Effect.Effect<string | null> =>
      tokenLock.withPermits(1)(
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const cached = yield* Ref.get(tokenRef);
          if (cached !== null && cached.expiresAtMs - nowMs > TOKEN_REFRESH_MARGIN_MS) {
            return cached.accessToken;
          }
          const assertion = yield* Effect.try({
            try: () => createSignedGoogleJwt(credentials, nowMs, tokenUri),
            catch: (cause) => new FcmInternalError({ cause }),
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (assertion === null) {
            return null;
          }
          const form = new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion,
          });
          const tokenResult = yield* Effect.tryPromise({
            try: async () => {
              const response = await fetchFn(tokenUri, {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                body: form.toString(),
                signal: AbortSignal.timeout(FCM_REQUEST_TIMEOUT_MS),
              });
              if (!response.ok) return null;
              return await response.text();
            },
            catch: (cause) => new FcmInternalError({ cause }),
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (tokenResult === null) return null;
          const parsed = decodeOAuthTokenResponseJson(tokenResult);
          if (Option.isNone(parsed)) return null;
          const expiresInSeconds = Math.max(
            60,
            Math.min(3_600, Math.trunc(parsed.value.expires_in ?? 3_600)),
          );
          const nextToken: CachedAccessToken = {
            accessToken: parsed.value.access_token,
            expiresAtMs: nowMs + expiresInSeconds * 1_000,
          };
          yield* Ref.set(tokenRef, nextToken);
          return nextToken.accessToken;
        }),
      );

    const pruneDeadFcmToken = (token: string) =>
      sql`
        DELETE FROM native_push_subscriptions
        WHERE platform = 'fcm' AND token = ${token}
      `.pipe(
        Effect.asVoid,
        Effect.catch(() => Effect.void),
      );

    const postFcmDataMessage = (input: {
      readonly token: string;
      readonly ttl: string;
      readonly data: Record<string, string>;
      readonly accessToken: string;
    }) =>
      Effect.gen(function* () {
        const body = encodeFcmMessageBodyJson({
          message: {
            token: input.token,
            android: {
              priority: "HIGH",
              ttl: input.ttl,
            },
            data: input.data,
          },
        });
        const outcome = yield* Effect.tryPromise({
          try: async () => {
            const response = await fetchFn(fcmSendUrl, {
              method: "POST",
              headers: {
                authorization: `Bearer ${input.accessToken}`,
                "content-type": "application/json; charset=utf-8",
              },
              body,
              signal: AbortSignal.timeout(FCM_REQUEST_TIMEOUT_MS),
            });
            if (response.ok) {
              return { ok: true as const, status: response.status, text: "" };
            }
            const text = await response.text().catch(() => "");
            return { ok: false as const, status: response.status, text };
          },
          catch: (cause) => new FcmInternalError({ cause }),
        }).pipe(Effect.catch(() => Effect.succeed({ ok: false as const, status: 0, text: "" })));

        if (!outcome.ok && outcome.status === 401) {
          // Force token refresh on next attempt if Google revoked or rotated early.
          yield* Ref.set(tokenRef, null);
        }
        if (!outcome.ok && isUnregisteredFcmResponse(outcome.status, outcome.text)) {
          yield* pruneDeadFcmToken(input.token);
        }
      });

    const sendNotification: NativeMobilePushTransportShape["sendNotification"] = ({
      subscriptions,
      notification,
    }) =>
      Effect.gen(function* () {
        const targets = subscriptions.filter(
          (sub) =>
            sub.platform === "fcm" &&
            (notification.kind === "completion" ? sub.notifyOnCompletion : sub.notifyOnUserInput),
        );
        if (targets.length === 0) return;

        const accessToken = yield* getAccessToken();
        if (accessToken === null) return;

        yield* Effect.forEach(
          targets,
          (sub) =>
            postFcmDataMessage({
              token: sub.token,
              ttl: "86400s",
              accessToken,
              data: {
                type: "notify",
                id: notification.id,
                threadId: String(notification.threadId),
                kind: notification.kind,
                tag: notification.tag,
                title: truncateText(notification.title, MAX_FCM_TITLE_CHARS),
                body: truncateText(
                  localizedFcmBody(notification.kind, sub.uiLocale),
                  MAX_FCM_BODY_CHARS,
                ),
                isCatchUp: notification.isCatchUp ? "true" : "false",
              },
            }),
          { concurrency: 4 },
        );
      });

    const sendDismiss: NativeMobilePushTransportShape["sendDismiss"] = ({
      subscriptions,
      tags,
      reason,
    }) =>
      Effect.gen(function* () {
        const targets = subscriptions.filter((sub) => sub.platform === "fcm");
        if (targets.length === 0 || tags.length === 0) return;

        const accessToken = yield* getAccessToken();
        if (accessToken === null) return;

        const boundedTags = tags.slice(0, MAX_FCM_DISMISS_TAGS);
        const tagsJson = encodeStringArrayJson(boundedTags);

        yield* Effect.forEach(
          targets,
          (sub) =>
            postFcmDataMessage({
              token: sub.token,
              ttl: "3600s",
              accessToken,
              data: {
                type: "dismiss",
                tags: tagsJson,
                reason,
              },
            }),
          { concurrency: 4 },
        );
      });

    return NativeMobilePushTransport.of({
      isConfigured: true,
      sendNotification,
      sendDismiss,
    });
  });

export const FcmPushTransportLive = Layer.effect(NativeMobilePushTransport, makeFcmPushTransport());
