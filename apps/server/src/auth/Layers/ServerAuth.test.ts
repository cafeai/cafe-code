import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Headers from "effect/unstable/http/Headers";
import { AuthSessionId } from "@cafecode/contracts/auth";
import { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import { httpsProxyAuthority } from "../../httpTransport.ts";
import { TwoFactorService } from "../Services/TwoFactorService.ts";
import { totpAtStep } from "../totp.ts";

import type { ServerConfigShape } from "../../config.ts";
import { ServerConfig } from "../../config.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import {
  AdminPasswordError,
  AdminPasswordService,
  type AdminPasswordServiceShape,
} from "../Services/AdminPasswordService.ts";
import { BootstrapCredentialError } from "../Services/BootstrapCredentialService.ts";
import { AuthError, ServerAuth, type ServerAuthShape } from "../Services/ServerAuth.ts";
import { AuthControlPlaneLive } from "./AuthControlPlane.ts";
import { BootstrapCredentialServiceLive } from "./BootstrapCredentialService.ts";
import { makeServerAuth, ServerAuthLive, toBootstrapExchangeAuthError } from "./ServerAuth.ts";
import { ServerAuthPolicyLive } from "./ServerAuthPolicy.ts";
import { ServerSecretStoreLive } from "./ServerSecretStore.ts";
import { SessionCredentialServiceLive } from "./SessionCredentialService.ts";
import { TwoFactorServiceLive } from "./TwoFactorService.ts";
import { readProviderMcpCredentialIssuer } from "../ProviderMcpCredentialBroker.ts";

const makeServerConfigLayer = (overrides?: Partial<ServerConfigShape>) =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfigShape;
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-server-test-" })));

const makeServerAuthLayer = (overrides?: Partial<ServerConfigShape>) =>
  ServerAuthLive.pipe(
    Layer.provide(SqlitePersistenceTest),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(makeServerConfigLayer(overrides)),
  );

const makeServerAuthLayerWithAdminPassword = (
  adminPassword: AdminPasswordServiceShape,
  overrides?: Partial<ServerConfigShape>,
) =>
  Layer.effect(ServerAuth, makeServerAuth).pipe(
    Layer.provideMerge(AuthControlPlaneLive),
    Layer.provideMerge(
      Layer.mergeAll(
        BootstrapCredentialServiceLive,
        SessionCredentialServiceLive,
        Layer.succeed(AdminPasswordService, adminPassword),
        TwoFactorServiceLive,
      ),
    ),
    Layer.provideMerge(ServerAuthPolicyLive),
    Layer.provide(SqlitePersistenceTest),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(makeServerConfigLayer(overrides)),
  );

const makeCookieRequest = (
  sessionToken: string,
  cookieName = "t3_session",
  options?: {
    readonly httpsProxy?: boolean;
    readonly headers?: Readonly<Record<string, string>>;
    readonly method?: string;
    readonly url?: string;
  },
): Parameters<ServerAuthShape["authenticateHttpRequest"]>[0] => {
  const baseHeaders = options?.headers ?? {};
  const headers = options?.httpsProxy
    ? httpsProxyAuthority.headers(baseHeaders, "127.0.0.1")
    : baseHeaders;
  return {
    method: options?.method ?? "GET",
    url: options?.url ?? "/",
    cookies: {
      [cookieName]: sessionToken,
    },
    headers: Headers.fromInput(headers as Record<string, string>),
    remoteAddress: options?.httpsProxy ? Option.some("127.0.0.1") : Option.none(),
  } as unknown as Parameters<ServerAuthShape["authenticateHttpRequest"]>[0];
};

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

it.layer(NodeServices.layer)("ServerAuthLive", (it) => {
  it.effect("renews a remembered pairing using the exact bearer and never a cookie", () =>
    Effect.gen(function* () {
      const auth = yield* ServerAuth;
      const pairing = yield* auth.issuePairingCredential();
      const remembered = yield* auth.exchangeBootstrapCredentialForBearerSession(
        pairing.credential,
        requestMetadata,
        undefined,
        true,
      );
      const cookieRequest = makeCookieRequest(remembered.sessionToken);
      const request = {
        ...cookieRequest,
        headers: Headers.fromInput({ authorization: `Bearer ${remembered.sessionToken}` }),
      };
      expect((yield* auth.getSessionState(request)).renewable).toBe(true);
      expect(yield* auth.renewSavedSession(request)).toBeNull();
      yield* TestClock.adjust("25 days");
      expect((yield* Effect.flip(auth.renewSavedSession(cookieRequest))).status).toBe(401);
      const renewed = yield* auth.renewSavedSession(request);
      expect(renewed?.role).toBe(remembered.role);
      expect(renewed?.sessionToken).not.toBe(remembered.sessionToken);
      expect(renewed).not.toBeNull();
    }).pipe(Effect.provide(Layer.merge(makeServerAuthLayer(), TestClock.layer()))),
  );

  it.effect("authenticates the exact management bearer without substituting a browser cookie", () =>
    Effect.gen(function* () {
      const auth = yield* ServerAuth;
      const issuer = readProviderMcpCredentialIssuer();
      expect(issuer).toBeDefined();
      const cookie = yield* issuer!.issue({ subject: "browser-owner", role: "owner" });
      const launch = {
        threadId: ThreadId.make("bearer-launch-thread"),
        providerInstanceId: ProviderInstanceId.make("codex-personal"),
        launchNonce: "989be62b-0759-49c7-89a8-116a737560fe",
      };
      const bearer = yield* issuer!.issue({
        subject: "provider:cafe-management:fixture",
        role: "owner",
        method: "bearer-session-token",
        managementLaunchContext: launch,
      });
      const both = {
        ...makeCookieRequest(cookie.token),
        headers: Headers.fromInput({ authorization: `Bearer ${bearer.token}` }),
      };
      const ordinary = yield* auth.authenticateHttpRequest(both);
      expect(ordinary.sessionId).toBe(cookie.sessionId);
      expect(ordinary.managementLaunchContext).toBeUndefined();
      const management = yield* auth.authenticateHttpRequest(both, { bearerOnly: true });
      expect(management.sessionId).toBe(bearer.sessionId);
      expect(management.managementLaunchContext).toEqual(launch);
      const rejectedHeaders: ReadonlyArray<Readonly<Record<string, string>>> = [
        {},
        { authorization: "Bearer invalid-token" },
      ];
      for (const headers of rejectedHeaders) {
        const refused = yield* Effect.flip(
          auth.authenticateHttpRequest(
            { ...both, headers: Headers.fromInput(headers) },
            { bearerOnly: true },
          ),
        );
        expect(refused.status).toBe(401);
      }
      yield* issuer!.revoke(bearer.sessionId);
      expect(
        (yield* Effect.flip(auth.authenticateHttpRequest(both, { bearerOnly: true }))).status,
      ).toBe(401);
      expect((yield* auth.authenticateHttpRequest(both)).sessionId).toBe(cookie.sessionId);
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect(
    "requires second-factor proof for both cookie and bearer password and pairing logins",
    () =>
      Effect.gen(function* () {
        const auth = yield* ServerAuth;
        const factor = yield* TwoFactorService;
        yield* auth.setAdminPassword({ password: "test-admin-password" });
        const setup = yield* factor.begin(AuthSessionId.make("fixture-owner"));
        const enabled = yield* factor.enable(
          AuthSessionId.make("fixture-owner"),
          totpAtStep(setup.secret, Math.floor((yield* Clock.currentTimeMillis) / 30_000)),
        );
        expect((yield* auth.getDescriptor()).twoFactorRequired).toBe(true);
        const pairing = yield* auth.issuePairingCredential();
        for (const attempt of [
          auth.exchangePasswordCredential({ password: "test-admin-password" }, requestMetadata),
          auth.exchangePasswordCredentialForBearerSession(
            { password: "test-admin-password" },
            requestMetadata,
          ),
          auth.exchangeBootstrapCredential(pairing.credential, requestMetadata),
          auth.exchangeBootstrapCredentialForBearerSession(pairing.credential, requestMetadata),
        ].map(
          (attempt) =>
            attempt as Effect.Effect<unknown, import("../Services/ServerAuth.ts").AuthError>,
        ))
          expect(
            yield* attempt.pipe(
              Effect.match({ onFailure: (error) => error.status, onSuccess: () => null }),
            ),
          ).toBe(401);
        expect((yield* auth.listPairingLinks()).map((entry) => entry.id)).toContain(pairing.id);
        yield* TestClock.adjust("30 seconds");
        const code = totpAtStep(
          setup.secret,
          Math.floor((yield* Clock.currentTimeMillis) / 30_000),
        );
        // Wrong first-factor verification cannot spend the correct OTP.
        expect(
          (yield* auth
            .exchangePasswordCredential({ password: "wrong", secondFactor: code }, requestMetadata)
            .pipe(Effect.flip)).status,
        ).toBe(401);
        const cookie = yield* auth.exchangePasswordCredential(
          { password: "test-admin-password", secondFactor: code },
          requestMetadata,
        );
        expect(
          (yield* auth.authenticateHttpRequest(makeCookieRequest(cookie.sessionToken))).role,
        ).toBe("owner");
        expect(
          (yield* auth
            .exchangePasswordCredentialForBearerSession(
              { password: "test-admin-password", secondFactor: code },
              requestMetadata,
            )
            .pipe(Effect.flip)).status,
        ).toBe(401);
        const bearer = yield* auth.exchangePasswordCredentialForBearerSession(
          { password: "test-admin-password", secondFactor: enabled.recoveryCodes[0]! },
          requestMetadata,
        );
        expect(bearer.sessionMethod).toBe("bearer-session-token");
        const pairedCookie = yield* auth.exchangeBootstrapCredential(
          pairing.credential,
          requestMetadata,
          enabled.recoveryCodes[1],
        );
        expect(
          (yield* auth.authenticateHttpRequest(makeCookieRequest(pairedCookie.sessionToken))).role,
        ).toBe("client");
        const second = yield* auth.issuePairingCredential();
        expect(
          (yield* auth.exchangeBootstrapCredentialForBearerSession(
            second.credential,
            requestMetadata,
            enabled.recoveryCodes[2],
          )).role,
        ).toBe("client");
        // An enabled second factor never turns the exact native handoff into an
        // interactive remote login, including when a client forges its metadata.
        expect(
          (yield* auth.exchangeBootstrapCredential("native-desktop-capability", {
            ...requestMetadata,
            ipAddress: "203.0.113.7",
          })).response.role,
        ).toBe("owner");
      }).pipe(
        Effect.provide(makeServerAuthLayer({ desktopBootstrapToken: "native-desktop-capability" })),
      ),
  );

  it.effect("shares the second-factor budget across IPs, usernames, cookie and bearer paths", () =>
    Effect.gen(function* () {
      const auth = yield* ServerAuth;
      const factor = yield* TwoFactorService;
      yield* auth.setAdminPassword({ password: "test-admin-password" });
      const setup = yield* factor.begin(AuthSessionId.make("fixture-owner"));
      const enabled = yield* factor.enable(
        AuthSessionId.make("fixture-owner"),
        totpAtStep(setup.secret, Math.floor((yield* Clock.currentTimeMillis) / 30_000)),
      );
      for (let index = 0; index < 5; index++) {
        const input = {
          password: "test-admin-password",
          secondFactor: "wrong-code",
          username: `name-${index}`,
        };
        const metadata = { ...requestMetadata, ipAddress: `203.0.113.${index}` };
        const attempt: Effect.Effect<unknown, import("../Services/ServerAuth.ts").AuthError> =
          index % 2 === 0
            ? auth.exchangePasswordCredential(input, metadata)
            : auth.exchangePasswordCredentialForBearerSession(input, metadata);
        expect(
          yield* attempt.pipe(
            Effect.match({ onFailure: (error) => error.status, onSuccess: () => null }),
          ),
        ).toBe(401);
      }
      const pairing = yield* auth.issuePairingCredential();
      const blocked = yield* auth
        .exchangeBootstrapCredentialForBearerSession(
          pairing.credential,
          requestMetadata,
          enabled.recoveryCodes[0],
        )
        .pipe(Effect.flip);
      expect(blocked.status).toBe(429);
      expect(blocked.retryAfterSeconds).toBe(30);
      yield* TestClock.adjust("30 seconds");
      expect(
        (yield* auth.exchangeBootstrapCredential(
          pairing.credential,
          requestMetadata,
          enabled.recoveryCodes[0],
        )).response.authenticated,
      ).toBe(true);
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect(
    "keeps Production and Debug browser credentials independent when both cookies arrive",
    () =>
      Effect.gen(function* () {
        const production = yield* ServerAuth;
        const productionPairing = yield* production.issuePairingCredential();
        const productionSession = yield* production.exchangeBootstrapCredential(
          productionPairing.credential,
          requestMetadata,
        );

        yield* Effect.gen(function* () {
          const debug = yield* ServerAuth;
          const debugPairing = yield* debug.issuePairingCredential();
          const debugSession = yield* debug.exchangeBootstrapCredential(
            debugPairing.credential,
            requestMetadata,
          );
          expect(debugSession.sessionToken).not.toBe(productionSession.sessionToken);
          expect((yield* debug.getDescriptor()).sessionCookieName).toBe("t3_debug_session_13773");
          expect((yield* production.getDescriptor()).sessionCookieName).toBe("t3_session");

          // Browsers send same-host cookies across ports. Each profile selects
          // only its own cookie for the active transport (HTTP vs HTTPS sibling).
          for (const [productionCookie, debugCookie, httpsProxy] of [
            ["t3_session", "t3_debug_session_13773", false],
            ["t3_session_https_3774", "t3_debug_session_https_13774", true],
          ] as const) {
            const both = {
              ...makeCookieRequest(debugSession.sessionToken, debugCookie, { httpsProxy }),
              cookies: {
                [productionCookie]: productionSession.sessionToken,
                [debugCookie]: debugSession.sessionToken,
              },
            };
            const productionAccepted = yield* production.authenticateHttpRequest(both);
            const debugAccepted = yield* debug.authenticateHttpRequest(both);
            expect(productionAccepted.sessionId).not.toBe(debugAccepted.sessionId);

            // The other profile's name is not an alias, even when its value is
            // an otherwise valid token for this exact recipient.
            const debugWrongName = yield* Effect.flip(
              debug.authenticateHttpRequest(
                makeCookieRequest(debugSession.sessionToken, productionCookie, { httpsProxy }),
              ),
            );
            const productionWrongName = yield* Effect.flip(
              production.authenticateHttpRequest(
                makeCookieRequest(productionSession.sessionToken, debugCookie, { httpsProxy }),
              ),
            );
            expect(debugWrongName.status).toBe(401);
            expect(productionWrongName.status).toBe(401);

            // Correct names do not weaken signature/session ownership. A token
            // issued by the other isolated credential store remains invalid.
            const debugForeignToken = yield* Effect.flip(
              debug.authenticateHttpRequest(
                makeCookieRequest(productionSession.sessionToken, debugCookie, { httpsProxy }),
              ),
            );
            const productionForeignToken = yield* Effect.flip(
              production.authenticateHttpRequest(
                makeCookieRequest(debugSession.sessionToken, productionCookie, { httpsProxy }),
              ),
            );
            expect(debugForeignToken.status).toBe(401);
            expect(productionForeignToken.status).toBe(401);
            expect((yield* debug.authenticateHttpRequest(both)).sessionId).toBe(
              debugAccepted.sessionId,
            );
            expect((yield* production.authenticateHttpRequest(both)).sessionId).toBe(
              productionAccepted.sessionId,
            );
          }
        }).pipe(
          // Build a distinct credential store and in-memory session database;
          // neither profile may borrow the other's secrets through layer reuse.
          Effect.provide(
            Layer.fresh(
              makeServerAuthLayer({
                dataProfile: "debug",
                mode: "web",
                port: 13773,
                httpsEnabled: true,
                httpsPort: 13774,
              }),
            ),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.fresh(
            makeServerAuthLayer({
              dataProfile: "production",
              mode: "web",
              port: 3773,
              httpsEnabled: true,
              httpsPort: 3774,
            }),
          ),
        ),
      ),
  );

  it.effect("maps invalid bootstrap credential failures to 401", () =>
    Effect.sync(() => {
      const error = toBootstrapExchangeAuthError(
        new BootstrapCredentialError({
          message: "Unknown bootstrap credential.",
          status: 401,
        }),
      );

      expect(error.status).toBe(401);
      expect(error.message).toBe("Invalid bootstrap credential.");
    }),
  );

  it.effect("maps unexpected bootstrap failures to 500", () =>
    Effect.sync(() => {
      const error = toBootstrapExchangeAuthError(
        new BootstrapCredentialError({
          message: "Failed to consume bootstrap credential.",
          status: 500,
          cause: new Error("sqlite is unavailable"),
        }),
      );

      expect(error.status).toBe(500);
      expect(error.message).toBe("Failed to validate bootstrap credential.");
    }),
  );

  it.effect("issues client pairing credentials by default", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const pairingCredential = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        requestMetadata,
      );
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(exchanged.sessionToken),
      );

      expect(verified.sessionId.length).toBeGreaterThan(0);
      expect(verified.role).toBe("client");
      expect(verified.subject).toBe("one-time-token");
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect(
    "isolates HTTP and HTTPS sibling cookies by transport so neither shadows the other",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* ServerAuth;

        const ownerExchange = yield* serverAuth.exchangeBootstrapCredential(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const pairingCredential = yield* serverAuth.issuePairingCredential();
        const clientExchange = yield* serverAuth.exchangeBootstrapCredential(
          pairingCredential.credential,
          requestMetadata,
        );

        // Valid HTTPS sibling cookie succeeds over HTTPS even when plain-HTTP cookie is stale/invalid.
        const httpsVerified = yield* serverAuth.authenticateHttpRequest({
          ...makeCookieRequest(ownerExchange.sessionToken, "t3_session_https_9443", {
            httpsProxy: true,
          }),
          cookies: {
            t3_session: "stale-or-expired-http-token",
            t3_session_https_9443: ownerExchange.sessionToken,
          },
        });
        expect(httpsVerified.role).toBe("owner");

        // Plain-HTTP client cookie cannot shadow HTTPS owner cookie over HTTPS.
        const httpsWithBothRoles = yield* serverAuth.authenticateHttpRequest({
          ...makeCookieRequest(ownerExchange.sessionToken, "t3_session_https_9443", {
            httpsProxy: true,
          }),
          cookies: {
            t3_session: clientExchange.sessionToken,
            t3_session_https_9443: ownerExchange.sessionToken,
          },
        });
        expect(httpsWithBothRoles.role).toBe("owner");

        // Over HTTPS, plain-HTTP cookie alone is rejected (no fallback to HTTP cookie).
        expect(
          (yield* Effect.flip(
            serverAuth.authenticateHttpRequest(
              makeCookieRequest(ownerExchange.sessionToken, "t3_session", { httpsProxy: true }),
            ),
          )).status,
        ).toBe(401);

        // Over plain HTTP, HTTPS cookie alone is rejected and cannot shadow HTTP client cookie.
        expect(
          (yield* Effect.flip(
            serverAuth.authenticateHttpRequest(
              makeCookieRequest(ownerExchange.sessionToken, "t3_session_https_9443"),
            ),
          )).status,
        ).toBe(401);
        const plainHttpWithBoth = yield* serverAuth.authenticateHttpRequest({
          ...makeCookieRequest(clientExchange.sessionToken, "t3_session"),
          cookies: {
            t3_session: clientExchange.sessionToken,
            t3_session_https_9443: ownerExchange.sessionToken,
          },
        });
        expect(plainHttpWithBoth.role).toBe("client");
      }).pipe(
        Effect.provide(
          makeServerAuthLayer({
            desktopBootstrapToken: "desktop-bootstrap-token",
            httpsEnabled: true,
            httpsPort: 9443,
          }),
        ),
      ),
  );

  it.effect(
    "enforces Origin and Sec-Fetch-Site only on cookie-authenticated mutations and WS upgrades",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* ServerAuth;
        const cookie = yield* serverAuth.exchangeBootstrapCredential(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const bearer = yield* serverAuth.exchangeBootstrapCredentialForBearerSession(
          (yield* serverAuth.issuePairingCredential()).credential,
          requestMetadata,
        );
        const ownerSession = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(cookie.sessionToken),
        );
        const wsToken = yield* serverAuth.issueWebSocketToken(ownerSession);

        // Matching Origin (including default port normalization and IPv6 brackets) passes.
        for (const [host, origin, httpsProxy] of [
          ["localhost:80", "http://localhost", false],
          ["[::1]:443", "https://[::1]", true],
          ["127.0.0.1:5733", "HTTP://127.0.0.1:5733", false],
          ["192.168.1.50:9443", "https://192.168.1.50:9443", true],
        ] as const) {
          const httpReq = makeCookieRequest(
            cookie.sessionToken,
            httpsProxy ? "t3_session_https_9443" : "t3_session",
            {
              method: "POST",
              httpsProxy,
              headers: { host, origin },
            },
          );
          expect((yield* serverAuth.authenticateHttpRequest(httpReq)).sessionId).toBe(
            ownerSession.sessionId,
          );
          const wsReq = makeCookieRequest(
            cookie.sessionToken,
            httpsProxy ? "t3_session_https_9443" : "t3_session",
            {
              method: "GET",
              httpsProxy,
              headers: { host, origin },
            },
          );
          expect((yield* serverAuth.authenticateWebSocketUpgrade(wsReq)).sessionId).toBe(
            ownerSession.sessionId,
          );
        }

        // Cross-origin / cross-site cookie POSTs and WS upgrades fail with 403.
        for (const headers of [
          { host: "localhost:5733", origin: "http://evil.example" },
          { host: "localhost:5733", origin: "http://localhost:8888" },
          { host: "localhost:5733", origin: "null" },
          { host: "localhost:5733", "sec-fetch-site": "cross-site" },
          { origin: "http://localhost:5733" },
        ] satisfies ReadonlyArray<Record<string, string>>) {
          expect(
            (yield* Effect.flip(
              serverAuth.authenticateHttpRequest(
                makeCookieRequest(cookie.sessionToken, "t3_session", { method: "POST", headers }),
              ),
            )).status,
          ).toBe(403);
          expect(
            (yield* Effect.flip(
              serverAuth.authenticateWebSocketUpgrade(
                makeCookieRequest(cookie.sessionToken, "t3_session", { method: "GET", headers }),
              ),
            )).status,
          ).toBe(403);
        }

        // Safe GETs with mismatched Origin remain allowed, and Bearer / wsToken are exempt.
        expect(
          (yield* serverAuth.authenticateHttpRequest(
            makeCookieRequest(cookie.sessionToken, "t3_session", {
              method: "GET",
              headers: { host: "localhost:5733", origin: "https://other.example" },
            }),
          )).sessionId,
        ).toBe(ownerSession.sessionId);

        const bearerCrossOrigin = {
          method: "POST",
          url: "/",
          cookies: {},
          headers: Headers.fromInput({
            authorization: `Bearer ${bearer.sessionToken}`,
            host: "localhost:5733",
            origin: "https://remote-client.example",
            "sec-fetch-site": "cross-site",
          }),
          remoteAddress: Option.none(),
        } as unknown as Parameters<ServerAuthShape["authenticateHttpRequest"]>[0];
        expect((yield* serverAuth.authenticateHttpRequest(bearerCrossOrigin)).role).toBe("client");
        expect((yield* serverAuth.authenticateWebSocketUpgrade(bearerCrossOrigin)).role).toBe(
          "client",
        );

        const wsTokenCrossOrigin = {
          method: "GET",
          url: `/ws?wsToken=${encodeURIComponent(wsToken.token)}`,
          cookies: { t3_session: cookie.sessionToken },
          headers: Headers.fromInput({
            host: "localhost:5733",
            origin: "https://remote-client.example",
            "sec-fetch-site": "cross-site",
          }),
          remoteAddress: Option.none(),
        } as unknown as Parameters<ServerAuthShape["authenticateWebSocketUpgrade"]>[0];
        expect((yield* serverAuth.authenticateWebSocketUpgrade(wsTokenCrossOrigin)).sessionId).toBe(
          ownerSession.sessionId,
        );
      }).pipe(
        Effect.provide(
          makeServerAuthLayer({
            desktopBootstrapToken: "desktop-bootstrap-token",
            httpsEnabled: true,
            httpsPort: 9443,
          }),
        ),
      ),
  );

  it.effect("issues startup pairing URLs that bootstrap owner sessions", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const pairingUrl = yield* serverAuth.issueStartupPairingUrl("http://127.0.0.1:3773");
      const token = new URL(pairingUrl).searchParams.get("token");
      const listedPairingLinks = yield* serverAuth.listPairingLinks();
      expect(token).toBeTruthy();
      expect(
        listedPairingLinks.some((pairingLink) => pairingLink.subject === "owner-bootstrap"),
      ).toBe(false);

      const exchanged = yield* serverAuth.exchangeBootstrapCredential(token ?? "", requestMetadata);
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(exchanged.sessionToken),
      );

      expect(verified.role).toBe("owner");
      expect(verified.subject).toBe("owner-bootstrap");
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("lists pairing links and revokes other client sessions while keeping the owner", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const ownerExchange = yield* serverAuth.exchangeBootstrapCredential(
        "desktop-bootstrap-token",
        requestMetadata,
      );
      const ownerSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(ownerExchange.sessionToken),
      );
      const pairingCredential = yield* serverAuth.issuePairingCredential({
        label: "Julius iPhone",
      });
      const listedPairingLinks = yield* serverAuth.listPairingLinks();
      const clientExchange = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        {
          ...requestMetadata,
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      );
      const clientSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(clientExchange.sessionToken),
      );
      const clientsBeforeRevoke = yield* serverAuth.listClientSessions(ownerSession.sessionId);
      const revokedCount = yield* serverAuth.revokeOtherClientSessions(ownerSession.sessionId);
      const clientsAfterRevoke = yield* serverAuth.listClientSessions(ownerSession.sessionId);

      expect(listedPairingLinks.map((entry) => entry.id)).toContain(pairingCredential.id);
      expect(listedPairingLinks.find((entry) => entry.id === pairingCredential.id)?.label).toBe(
        "Julius iPhone",
      );
      expect(clientsBeforeRevoke).toHaveLength(2);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === ownerSession.sessionId)?.current,
      ).toBe(true);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.current,
      ).toBe(false);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
          .label,
      ).toBe("Julius iPhone");
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
          .deviceType,
      ).toBe("mobile");
      expect(revokedCount).toBe(1);
      expect(clientsAfterRevoke).toHaveLength(1);
      expect(clientsAfterRevoke[0]?.sessionId).toBe(ownerSession.sessionId);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          desktopBootstrapToken: "desktop-bootstrap-token",
        }),
      ),
    ),
  );

  it.effect(
    "bounds parallel wrong password verifications atomically without locking out other clients",
    () =>
      Effect.gen(function* () {
        const firstWrongStarted = yield* Deferred.make<void>();
        const releaseWrong = yield* Deferred.make<void>();
        let wrongVerifyCalls = 0;
        let activeWrongCalls = 0;
        let maxActiveWrongCalls = 0;
        let totalVerifyCalls = 0;

        const adminPassword: AdminPasswordServiceShape = {
          isConfigured: Effect.succeed(true),
          setPassword: () => Effect.void,
          clearPassword: Effect.void,
          verifyPassword: (password) =>
            Effect.gen(function* () {
              totalVerifyCalls += 1;
              if (password === "correct-admin-password") {
                return true;
              }
              wrongVerifyCalls += 1;
              activeWrongCalls += 1;
              maxActiveWrongCalls = Math.max(maxActiveWrongCalls, activeWrongCalls);
              yield* Deferred.succeed(firstWrongStarted, undefined);
              return yield* Deferred.await(releaseWrong).pipe(
                Effect.as(false),
                Effect.ensuring(
                  Effect.sync(() => {
                    activeWrongCalls -= 1;
                  }),
                ),
              );
            }),
        };

        yield* Effect.gen(function* () {
          const auth = yield* ServerAuth;
          const clientA = { ...requestMetadata, ipAddress: "192.168.1.50" };
          const clientB = { ...requestMetadata, ipAddress: "192.168.1.99" };

          const burstFiber = yield* Effect.all(
            Array.from({ length: 50 }, (_, index) => {
              const attempt: Effect.Effect<unknown, AuthError> =
                index % 2 === 0
                  ? auth.exchangePasswordCredential({ password: `wrong-${index}` }, clientA)
                  : auth.exchangePasswordCredentialForBearerSession(
                      { password: `wrong-${index}` },
                      clientA,
                    );
              return attempt.pipe(
                Effect.match({
                  onFailure: (error) => ({ ok: false as const, status: error.status }),
                  onSuccess: () => ({ ok: true as const, status: 200 }),
                }),
              );
            }),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);

          yield* Deferred.await(firstWrongStarted);

          // A parallel burst from client A must not lock out client B.
          const clientBLogin = yield* auth.exchangePasswordCredential(
            { password: "correct-admin-password" },
            clientB,
          );
          expect(clientBLogin.response.authenticated).toBe(true);

          yield* Deferred.succeed(releaseWrong, undefined);
          const burstResults = yield* Fiber.join(burstFiber);
          expect(burstResults).toHaveLength(50);
          expect(burstResults.every((result) => !result.ok && result.status === 401)).toBe(true);
          expect(wrongVerifyCalls).toBeGreaterThanOrEqual(1);
          expect(wrongVerifyCalls).toBeLessThanOrEqual(5);
          expect(maxActiveWrongCalls).toBeLessThanOrEqual(1);

          // Remaining budget (if any) behaves strictly up to the 5-attempt limit,
          // after which even a correct password is refused until the window expires.
          for (let attempt = wrongVerifyCalls; attempt < 5; attempt++) {
            const rejected = yield* Effect.flip(
              auth.exchangePasswordCredential({ password: `followup-wrong-${attempt}` }, clientA),
            );
            expect(rejected.status).toBe(401);
          }

          const callsBeforeLockoutCheck = totalVerifyCalls;
          const lockedOut = yield* Effect.flip(
            auth.exchangePasswordCredential({ password: "correct-admin-password" }, clientA),
          );
          expect(lockedOut.status).toBe(401);
          expect(lockedOut.message).toBe("Too many password attempts. Try again later.");
          expect(totalVerifyCalls).toBe(callsBeforeLockoutCheck);

          // Window expiry restores access.
          yield* TestClock.adjust("5 minutes");
          const recovered = yield* auth.exchangePasswordCredential(
            { password: "correct-admin-password" },
            clientA,
          );
          expect(recovered.response.authenticated).toBe(true);
        }).pipe(
          Effect.provide(
            Layer.merge(makeServerAuthLayerWithAdminPassword(adminPassword), TestClock.layer()),
          ),
        );
      }),
  );

  it.effect(
    "preserves sequential password attempt limits and handles interrupted and 500 verifications",
    () =>
      Effect.gen(function* () {
        let verifyCalls = 0;
        let nextStarted: Deferred.Deferred<void> | null = null;
        let failWith500 = false;
        let hangVerification = false;

        const adminPassword: AdminPasswordServiceShape = {
          isConfigured: Effect.succeed(true),
          setPassword: () => Effect.void,
          clearPassword: Effect.void,
          verifyPassword: (password) =>
            Effect.gen(function* () {
              verifyCalls += 1;
              if (nextStarted !== null) {
                yield* Deferred.succeed(nextStarted, undefined);
              }
              if (hangVerification) {
                return yield* Effect.never;
              }
              if (failWith500) {
                return yield* new AdminPasswordError({
                  message: "Stored verifier unreadable.",
                  status: 500,
                });
              }
              return password === "correct-admin-password";
            }),
        };

        yield* Effect.gen(function* () {
          const auth = yield* ServerAuth;

          // Sequential behaviour: 4 failures + 1 success clears failures, so another 4 + 1 succeeds.
          const sequentialClient = { ...requestMetadata, ipAddress: "192.168.1.61" };
          for (let round = 0; round < 2; round++) {
            for (let attempt = 0; attempt < 4; attempt++) {
              const failed = yield* Effect.flip(
                auth.exchangePasswordCredential({ password: "wrong" }, sequentialClient),
              );
              expect(failed.status).toBe(401);
              expect(failed.message).toBe("Invalid password credential.");
            }
            const ok = yield* auth.exchangePasswordCredentialForBearerSession(
              { password: "correct-admin-password" },
              sequentialClient,
            );
            expect(ok.authenticated).toBe(true);
          }

          // 5 sequential failures block the 6th attempt even with the right password.
          for (let attempt = 0; attempt < 5; attempt++) {
            expect(
              (yield* Effect.flip(
                auth.exchangePasswordCredential({ password: "wrong" }, sequentialClient),
              )).status,
            ).toBe(401);
          }
          const callsAtLimit = verifyCalls;
          const blocked = yield* Effect.flip(
            auth.exchangePasswordCredentialForBearerSession(
              { password: "correct-admin-password" },
              sequentialClient,
            ),
          );
          expect(blocked.status).toBe(401);
          expect(blocked.message).toBe("Too many password attempts. Try again later.");
          expect(verifyCalls).toBe(callsAtLimit);

          // An interrupted verification releases its concurrency reservation so the client
          // is not permanently stuck, but still counts against the attempt budget.
          const interruptedClient = { ...requestMetadata, ipAddress: "192.168.1.62" };
          hangVerification = true;
          nextStarted = yield* Deferred.make<void>();
          const singleInterrupted = yield* auth
            .exchangePasswordCredential({ password: "wrong" }, interruptedClient)
            .pipe(Effect.forkChild);
          yield* Deferred.await(nextStarted);
          yield* Fiber.interrupt(singleInterrupted);
          hangVerification = false;
          nextStarted = null;

          expect(
            (yield* auth.exchangePasswordCredential(
              { password: "correct-admin-password" },
              interruptedClient,
            )).response.authenticated,
          ).toBe(true);

          // 5 interrupted attempts cannot be used as free guesses.
          const interruptedAbuseClient = { ...requestMetadata, ipAddress: "192.168.1.63" };
          hangVerification = true;
          for (let attempt = 0; attempt < 5; attempt++) {
            nextStarted = yield* Deferred.make<void>();
            const fiber = yield* auth
              .exchangePasswordCredential({ password: `guess-${attempt}` }, interruptedAbuseClient)
              .pipe(Effect.forkChild);
            yield* Deferred.await(nextStarted);
            yield* Fiber.interrupt(fiber);
          }
          hangVerification = false;
          nextStarted = null;

          const callsBeforeInterruptedBlock = verifyCalls;
          const interruptedBlocked = yield* Effect.flip(
            auth.exchangePasswordCredential(
              { password: "correct-admin-password" },
              interruptedAbuseClient,
            ),
          );
          expect(interruptedBlocked.status).toBe(401);
          expect(interruptedBlocked.message).toBe("Too many password attempts. Try again later.");
          expect(verifyCalls).toBe(callsBeforeInterruptedBlock);

          // A 500 verifier error releases the in-flight reservation and counts against the budget.
          const errorClient = { ...requestMetadata, ipAddress: "192.168.1.64" };
          failWith500 = true;
          expect(
            (yield* Effect.flip(
              auth.exchangePasswordCredential({ password: "wrong" }, errorClient),
            )).status,
          ).toBe(500);
          failWith500 = false;
          expect(
            (yield* auth.exchangePasswordCredential(
              { password: "correct-admin-password" },
              errorClient,
            )).response.authenticated,
          ).toBe(true);

          const errorAbuseClient = { ...requestMetadata, ipAddress: "192.168.1.65" };
          failWith500 = true;
          for (let attempt = 0; attempt < 5; attempt++) {
            expect(
              (yield* Effect.flip(
                auth.exchangePasswordCredential({ password: "wrong" }, errorAbuseClient),
              )).status,
            ).toBe(500);
          }
          failWith500 = false;
          const callsBeforeErrorBlock = verifyCalls;
          const errorBlocked = yield* Effect.flip(
            auth.exchangePasswordCredential(
              { password: "correct-admin-password" },
              errorAbuseClient,
            ),
          );
          expect(errorBlocked.status).toBe(401);
          expect(errorBlocked.message).toBe("Too many password attempts. Try again later.");
          expect(verifyCalls).toBe(callsBeforeErrorBlock);
        }).pipe(
          Effect.provide(
            Layer.merge(makeServerAuthLayerWithAdminPassword(adminPassword), TestClock.layer()),
          ),
        );
      }),
  );
});
