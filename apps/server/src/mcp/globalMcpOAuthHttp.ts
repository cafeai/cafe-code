import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { GLOBAL_MCP_OAUTH_CALLBACK_PATH } from "./globalMcpOAuth.ts";
import { GlobalMcpService } from "./GlobalMcpService.ts";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderCallbackPage(input: {
  readonly ok: boolean;
  readonly title: string;
  readonly message: string;
}): string {
  const accent = input.ok ? "#16a34a" : "#dc2626";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(input.title)} — Cafe Code</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; }
    main { max-width: 440px; width: 100%; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 10px; font-size: 18px; color: ${accent}; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: #cbd5e1; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(input.title)}</h1>
    <p>${escapeHtml(input.message)}</p>
  </main>
</body>
</html>`;
}

export const globalMcpOAuthCallbackRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* GlobalMcpService;
    return HttpRouter.add(
      "GET",
      GLOBAL_MCP_OAUTH_CALLBACK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const queryIndex = request.url.indexOf("?");
        const params = new URLSearchParams(
          queryIndex >= 0 ? request.url.slice(queryIndex + 1) : "",
        );
        const state = params.get("state")?.trim() ?? "";
        const code = params.get("code") ?? undefined;
        const iss = params.get("iss") ?? undefined;
        const oauthError = params.get("error") ?? undefined;

        const headers = {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        };

        if (!state) {
          return HttpServerResponse.text(
            renderCallbackPage({
              ok: false,
              title: "Sign-in could not be completed",
              message:
                "Missing OAuth state parameter. Return to Cafe Code and start sign-in again.",
            }),
            { status: 400, headers },
          );
        }

        return yield* service
          .handleHttpOAuthCallback({
            state,
            ...(code !== undefined ? { code } : {}),
            ...(iss !== undefined ? { iss } : {}),
            ...(oauthError !== undefined ? { error: oauthError } : {}),
          })
          .pipe(
            Effect.map(({ serverName }) =>
              HttpServerResponse.text(
                renderCallbackPage({
                  ok: true,
                  title: `Connected to ${serverName}`,
                  message:
                    "Authorization succeeded. You can close this browser tab and return to Cafe Code.",
                }),
                { status: 200, headers },
              ),
            ),
            Effect.catch((error) =>
              Effect.succeed(
                HttpServerResponse.text(
                  renderCallbackPage({
                    ok: false,
                    title: "Sign-in did not complete",
                    message: error.message,
                  }),
                  { status: 400, headers },
                ),
              ),
            ),
          );
      }),
    );
  }),
);
