import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import {
  webAppIconUrl,
  webAppManifestHref,
  type WebAppBranding,
} from "@cafecode/shared/webAppBranding";
import { afterEach, describe, expect, it } from "vitest";
import { initializeUiLocale } from "../i18n";
import { applyWebAppBranding, initializeWebAppBranding } from "../webAppBranding";

const originalLocale = getUiLocale();
const custom = `custom:sha256-${"a".repeat(64)}.png` as const;

type StubSlot = {
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
};

function makeSlot(initial: Record<string, string>): StubSlot {
  const attrs = new Map(Object.entries(initial));
  return {
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => {
      attrs.set(name, value);
    },
  };
}

function createBrandingDocument(branding: WebAppBranding = "neutral") {
  const meta = makeSlot({ name: "cafe-code-web-branding", content: branding });
  const favicon = makeSlot({
    rel: "icon",
    href: webAppIconUrl(branding, "favicon-32"),
    "data-cafe-web-icon": "favicon",
  });
  const touch = makeSlot({
    rel: "apple-touch-icon",
    href: webAppIconUrl(branding, "touch-180"),
    "data-cafe-web-icon": "touch",
  });
  const manifest = makeSlot({
    rel: "manifest",
    href: webAppManifestHref("en", branding),
    crossorigin: "use-credentials",
  });
  const unrelated = makeSlot({
    rel: "icon",
    href: "https://foreign.invalid/image.png",
    "data-unrelated": "true",
  });
  const bootLogo = makeSlot({
    id: "boot-shell-logo",
    src: webAppIconUrl(branding, "touch-180"),
  });

  const selectors = new Map<string, StubSlot>([
    ['head > meta[name="cafe-code-web-branding"]', meta],
    ['head > link[data-cafe-web-icon="favicon"]', favicon],
    ['head > link[data-cafe-web-icon="touch"]', touch],
    ['head > link[rel="manifest"]', manifest],
    ['link[rel="manifest"]', manifest],
    ["body > #root > #boot-shell > #boot-shell-card > #boot-shell-logo", bootLogo],
  ]);

  const doc = {
    documentElement: { lang: "en", dir: "ltr" },
    querySelector: (selector: string) => selectors.get(selector) ?? null,
  } as unknown as Document;

  return { doc, meta, favicon, touch, manifest, unrelated, bootLogo };
}

afterEach(() => {
  setUiLocale(originalLocale);
  applyWebAppBranding(createBrandingDocument().doc, "neutral");
});

describe("web branding startup and live metadata", () => {
  it("adopts the server's saved token before settings hydrate and updates every owned slot together", () => {
    setUiLocale("en");
    const { doc, meta, favicon, touch, manifest, unrelated, bootLogo } =
      createBrandingDocument(custom);

    initializeWebAppBranding(doc);
    expect(favicon.getAttribute("href")).toBe(webAppIconUrl(custom, "favicon-32"));
    expect(bootLogo.getAttribute("src")).toBe(webAppIconUrl(custom, "touch-180"));

    const replacement = `custom:sha256-${"b".repeat(64)}.jpg` as const;
    applyWebAppBranding(doc, replacement);
    expect(meta.getAttribute("content")).toBe(replacement);
    expect(favicon.getAttribute("href")).toBe(webAppIconUrl(replacement, "favicon-32"));
    expect(touch.getAttribute("href")).toBe(webAppIconUrl(replacement, "touch-180"));
    expect(bootLogo.getAttribute("src")).toBe(webAppIconUrl(replacement, "touch-180"));
    expect(unrelated.getAttribute("href")).toBe("https://foreign.invalid/image.png");

    for (const locale of ["ja", "ko", "en"] as const) {
      setUiLocale(locale);
      initializeUiLocale(doc);
      expect(manifest.getAttribute("href")).toBe(webAppManifestHref(locale, replacement));
      expect(manifest.getAttribute("crossorigin")).toBe("use-credentials");
    }

    applyWebAppBranding(doc, "neutral");
    expect(bootLogo.getAttribute("src")).toBe(webAppIconUrl("neutral", "touch-180"));
  });

  it("leaves external manifests and unknown documents alone", () => {
    const { doc, manifest } = createBrandingDocument();
    manifest.setAttribute("href", "https://foreign.invalid/manifest.webmanifest");
    applyWebAppBranding(doc, custom);
    expect(manifest.getAttribute("href")).toBe("https://foreign.invalid/manifest.webmanifest");

    const unknown = {
      documentElement: { lang: "", dir: "" },
      querySelector: () => null,
    } as unknown as Document;
    initializeWebAppBranding(unknown);
    expect(unknown.documentElement).toEqual({ lang: "", dir: "" });
  });
});
