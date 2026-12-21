import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  webAppIconUrl,
  webAppManifestHref,
  webAppManifestIcons,
  type WebAppBranding,
} from "@cafecode/shared/webAppBranding";

import { ServerConfig } from "../config.ts";
import { BrandingImageStore, BrandingImageStoreLive } from "./BrandingImageStore.ts";
import { brandWebAppHtml, brandWebAppManifest } from "./webAppBranding.ts";

const tinyPngBytes = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64",
  ),
);

const makeLayer = () =>
  BrandingImageStoreLive.pipe(
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-branding-image-store-" })),
    ),
  );

it.layer(NodeServices.layer)("branding image store", (it) => {
  it.effect("stores valid sidebar images by content hash and deduplicates repeats", () =>
    Effect.gen(function* () {
      const store = yield* BrandingImageStore;
      const first = yield* store.storeUploadedImage({
        bytes: tinyPngBytes,
        declaredMimeType: "image/png",
      });
      const second = yield* store.storeUploadedImage({
        bytes: tinyPngBytes,
        declaredMimeType: "image/png",
      });
      const stored = yield* store.resolveStoredImage(first.id);
      const fs = yield* FileSystem.FileSystem;

      assert.equal(first.id, second.id);
      assert.equal(first.url, `/api/branding/sidebar-image/${first.id}`);
      assert.equal(first.mimeType, "image/png");
      assert.equal(first.width, 1);
      assert.equal(first.height, 1);
      assert.equal(first.sizeBytes, tinyPngBytes.byteLength);
      assert.equal(stored.mimeType, "image/png");
      assert.isTrue(yield* fs.exists(stored.filePath));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("rejects unsupported, mismatched, and invalid sidebar image data", () =>
    Effect.gen(function* () {
      const store = yield* BrandingImageStore;
      const unsupported = yield* Effect.exit(
        store.storeUploadedImage({
          bytes: tinyPngBytes,
          declaredMimeType: "image/svg+xml",
        }),
      );
      const mismatched = yield* Effect.exit(
        store.storeUploadedImage({
          bytes: tinyPngBytes,
          declaredMimeType: "image/jpeg",
        }),
      );
      const invalid = yield* Effect.exit(
        store.storeUploadedImage({
          bytes: new Uint8Array([1, 2, 3, 4]),
          declaredMimeType: "image/png",
        }),
      );

      assert.equal(unsupported._tag, "Failure");
      assert.equal(mismatched._tag, "Failure");
      assert.equal(invalid._tag, "Failure");
      assert.isFalse(String(unsupported).includes("data:image"));
      assert.isFalse(String(mismatched).includes("data:image"));
      assert.isFalse(String(invalid).includes("data:image"));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("stores valid legacy data URLs without preserving data URL bytes", () =>
    Effect.gen(function* () {
      const store = yield* BrandingImageStore;
      const stored = yield* store.storeLegacyDataUrl(
        `data:image/png;base64,${Buffer.from(tinyPngBytes).toString("base64")}`,
      );

      assert.match(stored.id, /^sha256-[a-f0-9]{64}\.png$/);
      assert.isFalse(Object.values(stored).some((value) => String(value).includes("data:image")));
    }).pipe(Effect.provide(makeLayer())),
  );
});

describe("server-owned web branding documents", () => {
  const custom = `custom:sha256-${"a".repeat(64)}.png` as const;
  const shell = `<html><head>
  <meta name="cafe-code-web-branding" content="neutral" />
  <link rel="icon" href="/app-branding/neutral-v1/favicon-32.png" data-cafe-web-icon="favicon" />
  <link rel="apple-touch-icon" href="/app-branding/neutral-v1/touch-180.png" data-cafe-web-icon="touch" />
  <link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />
  <link rel="icon" href="https://foreign.invalid/opaque.png" />
  </head><body><img id="boot-shell-logo" src="/app-branding/neutral-v1/touch-180.png" />
  <script type="module" src="/assets/main.js"></script></body></html>`;
  const manifest = {
    name: "Cafe Code",
    short_name: "Cafe Code",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    lang: "ja",
    description: "日本語",
    icons: [],
  };
  const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
  const decodeJson = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
  );

  it("puts the saved choice into the first HTML bytes and only rewrites owned slots", () => {
    const output = brandWebAppHtml(shell, custom)!;
    expect(output).toContain(`content="${custom}"`);
    expect(output).toContain(`href="${webAppIconUrl(custom, "favicon-32")}"`);
    expect(output).toContain(`src="${webAppIconUrl(custom, "touch-180")}"`);
    expect(output).toContain(
      `href="${webAppManifestHref("en", custom)}" crossorigin="use-credentials"`,
    );
    expect(output).toContain('<link rel="icon" href="https://foreign.invalid/opaque.png" />');
    expect(output).toContain('<script type="module" src="/assets/main.js"></script>');
    expect(brandWebAppHtml("<html>unrecognized</html>", custom)).toBeNull();
    expect(brandWebAppHtml(shell, "custom:<script>" as WebAppBranding)).toBeNull();
  });

  it("keeps anonymous/hidden artwork neutral and uses the normal bundled image only for an explicit default", () => {
    expect(brandWebAppHtml(shell, "neutral")).not.toContain("apple-touch-icon.png");
    expect(brandWebAppHtml(shell, "default")).toContain('src="/apple-touch-icon.png"');
  });

  it("preserves manifest identity and localization while installing supplied derived PNGs", () => {
    const icons = webAppManifestIcons(custom).map((icon) => ({
      ...icon,
      src: "data:image/png;base64,derived",
    }));
    const output = decodeJson(brandWebAppManifest(encodeJson(manifest), custom, icons)!);
    expect(output).toEqual({ ...manifest, icons });
    expect(brandWebAppManifest('{"name":"Other app"}', custom)).toBeNull();
    expect(brandWebAppManifest("malformed", custom)).toBeNull();
    expect(brandWebAppManifest(encodeJson({ ...manifest, id: "/another-app" }), custom)).toBeNull();
  });
});
