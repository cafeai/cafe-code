import type { DesktopBridge } from "@cafecode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@cafecode/contracts/settings";
import { getUiLocale, setUiLocale, type UiLocale } from "@cafecode/shared/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLIENT_SETTINGS_STORAGE_KEY,
  readBrowserClientSettings,
  writeBrowserClientSettings,
} from "../clientPersistenceStorage";
import {
  __resetClientSettingsPersistenceForTests,
  getClientSettingsHydratedSnapshot,
  getClientSettingsSnapshot,
} from "../hooks/clientSettingsState";
import { __resetDevicePreferencesForTests } from "../hooks/devicePreferencesState";
import { initializeUiLocale } from "../i18n";
import { initializeApplicationLanguage } from "../uiLocaleStartup";

const originalLocale = getUiLocale();
const disposers = new Set<() => void>();

type StubElement = {
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
};

function makeElement(initial: Record<string, string> = {}): StubElement {
  const attrs = new Map(Object.entries(initial));
  return {
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => {
      attrs.set(name, value);
    },
  };
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function syntheticDocument() {
  return {
    documentElement: { lang: "ar", dir: "rtl" },
    querySelector: () => null,
  } as unknown as Document;
}

function syntheticBootstrapDocument(manifestHref?: string) {
  const card = makeElement({
    "aria-label": "Original source-owned label",
    "data-owned-fixture": "unchanged",
  });
  const unrelated = makeElement({
    "aria-label": "Unrelated opaque label",
  });
  const manifest =
    manifestHref === undefined
      ? undefined
      : makeElement({
          rel: "manifest",
          href: manifestHref,
          crossorigin: "use-credentials",
          "data-owned-fixture": "unchanged",
        });

  const selectors = new Map<string, StubElement>([
    ["body > #root > #boot-shell > #boot-shell-card", card],
  ]);
  if (manifest) {
    selectors.set('link[rel="manifest"]', manifest);
  }

  const isolated = {
    documentElement: { lang: "ar", dir: "rtl" },
    querySelector: (selector: string) => selectors.get(selector) ?? null,
  } as unknown as Document;

  return { isolated, card, unrelated, manifest };
}

let memoryStorage: Storage;

function setBridge(bridge?: Partial<DesktopBridge>) {
  vi.stubGlobal("window", {
    desktopBridge: bridge,
    localStorage: memoryStorage,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

function setSystemLanguages(languages: readonly string[]) {
  vi.stubGlobal("navigator", {
    languages,
    language: languages[0] ?? "en",
  });
}

async function initialize(isolated: Document, restricted = false) {
  const dispose = await initializeApplicationLanguage(isolated, restricted);
  disposers.add(dispose);
  return () => {
    disposers.delete(dispose);
    dispose();
  };
}

beforeEach(() => {
  memoryStorage = createMemoryStorage();
  vi.stubGlobal("localStorage", memoryStorage);
  setBridge();
  setSystemLanguages(["en-US"]);
  __resetDevicePreferencesForTests();
  __resetClientSettingsPersistenceForTests();
  setUiLocale("en");
});

afterEach(() => {
  for (const dispose of disposers) dispose();
  disposers.clear();
  __resetDevicePreferencesForTests();
  __resetClientSettingsPersistenceForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setUiLocale(originalLocale);
});

describe("isolated application language startup", () => {
  it("amends only the exact inert bootstrap aria target across locale changes", () => {
    const { isolated, card, unrelated } = syntheticBootstrapDocument();
    for (const [locale, label] of [
      ["en", "Cafe Code splash screen"],
      ["ja", "Cafe Codeのスプラッシュ画面"],
      ["ko", "Cafe Code 시작 화면"],
      ["en", "Cafe Code splash screen"],
    ] as const) {
      setUiLocale(locale);
      initializeUiLocale(isolated);
      expect(isolated.documentElement.lang).toBe(locale);
      expect(isolated.documentElement.dir).toBe("ltr");
      expect(card.getAttribute("aria-label")).toBe(label);
      expect(card.getAttribute("data-owned-fixture")).toBe("unchanged");
      expect(unrelated.getAttribute("aria-label")).toBe("Unrelated opaque label");
      expect(isolated.querySelector('link[rel="manifest"]')).toBeNull();
    }
  });

  it.each(["/manifest.webmanifest", "/manifest.ja.webmanifest", "/manifest.ko.webmanifest"])(
    "selects finite local manifests from admitted original %s without changing identity attributes",
    (originalHref) => {
      const { isolated, manifest } = syntheticBootstrapDocument(originalHref);
      expect(manifest).toBeDefined();
      for (const [locale, href] of [
        ["ja", "/manifest.ja.webmanifest"],
        ["ko", "/manifest.ko.webmanifest"],
        ["en", "/manifest.webmanifest"],
      ] as const) {
        setUiLocale(locale);
        initializeUiLocale(isolated);
        expect(isolated.querySelector('link[rel="manifest"]')).toBe(manifest);
        expect(manifest?.getAttribute("href")).toBe(href);
        expect(manifest?.getAttribute("crossorigin")).toBe("use-credentials");
        expect(manifest?.getAttribute("data-owned-fixture")).toBe("unchanged");
      }
    },
  );

  it.each([
    "https://example.invalid/manifest.webmanifest",
    "//example.invalid/manifest.webmanifest",
    "manifest.webmanifest",
    "/manifest.fr.webmanifest",
    "/manifest.webmanifest?opaque=1",
    "/manifest.webmanifest#opaque",
  ])("does not rewrite external or unrecognized manifest spelling %s", (originalHref) => {
    const { isolated, manifest } = syntheticBootstrapDocument(originalHref);
    for (const locale of ["ja", "ko", "en"] as const) {
      setUiLocale(locale);
      initializeUiLocale(isolated);
      expect(manifest?.getAttribute("href")).toBe(originalHref);
      expect(manifest?.getAttribute("crossorigin")).toBe("use-credentials");
      expect(manifest?.getAttribute("data-owned-fixture")).toBe("unchanged");
    }
  });

  it.each(["ja-JP", "ko-KR"])(
    "keeps explicit English persisted after restart on %s",
    async (systemLanguage) => {
      setSystemLanguages([systemLanguage]);
      writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, languagePreference: "en" });
      const savedBytes = memoryStorage.getItem(CLIENT_SETTINGS_STORAGE_KEY);
      for (let restart = 0; restart < 2; restart++) {
        __resetClientSettingsPersistenceForTests();
        setUiLocale(systemLanguage === "ja-JP" ? "ja" : "ko");
        const isolated = syntheticDocument();
        const dispose = await initialize(isolated);
        expect(getUiLocale()).toBe("en");
        expect(isolated.documentElement.lang).toBe("en");
        expect(isolated.documentElement.dir).toBe("ltr");
        expect(getClientSettingsSnapshot().languagePreference).toBe("en");
        expect(readBrowserClientSettings()?.languagePreference).toBe("en");
        expect(memoryStorage.getItem(CLIENT_SETTINGS_STORAGE_KEY)).toBe(savedBytes);
        dispose();
      }
    },
  );

  it.each([
    { preference: "ja", system: "ko-KR" },
    { preference: "ko", system: "en-US" },
  ] as const)(
    "gives explicit $preference precedence over $system",
    async ({ preference, system }) => {
      setSystemLanguages([system]);
      writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, languagePreference: preference });
      const isolated = syntheticDocument();
      await initialize(isolated);
      expect(isolated.documentElement.lang).toBe(preference);
      expect(isolated.documentElement.dir).toBe("ltr");
      expect(getClientSettingsSnapshot().languagePreference).toBe(preference);
      expect(getClientSettingsHydratedSnapshot()).toBe(true);
    },
  );

  it.each(["en", "ja", "ko"] as const)(
    "uses main-owned initial %s without a settings IPC/read wait",
    async (initialUiLocale) => {
      setSystemLanguages(["fr-FR"]);
      const getClientSettings = vi.fn(async () => {
        throw new Error("Must not read ordinary settings");
      });
      const storageRead = vi.spyOn(memoryStorage, "getItem");
      setBridge({ initialUiLocale, systemUiLocale: "ja", getClientSettings });
      const isolated = syntheticDocument();
      await initialize(isolated);
      expect(getUiLocale()).toBe(initialUiLocale);
      expect(isolated.documentElement.lang).toBe(initialUiLocale);
      expect(isolated.documentElement.dir).toBe("ltr");
      expect(getClientSettings).not.toHaveBeenCalled();
      expect(storageRead).not.toHaveBeenCalled();
      // Fast first paint must not falsely claim ordinary settings hydration.
      expect(getClientSettingsHydratedSnapshot()).toBe(false);
    },
  );

  it("keeps the restricted recording renderer off ordinary settings and storage", async () => {
    setSystemLanguages(["en-US"]);
    const getClientSettings = vi.fn(async () => {
      throw new Error("Ordinary bridge is prohibited");
    });
    const storageRead = vi.spyOn(memoryStorage, "getItem");
    setBridge({ systemUiLocale: "ko", getClientSettings });
    const isolated = syntheticDocument();
    await initialize(isolated, true);
    expect(getUiLocale()).toBe("ko");
    expect(isolated.documentElement.lang).toBe("ko");
    expect(isolated.documentElement.dir).toBe("ltr");
    expect(getClientSettings).not.toHaveBeenCalled();
    expect(storageRead).not.toHaveBeenCalled();
    expect(getClientSettingsHydratedSnapshot()).toBe(false);
  });

  it("updates document metadata from the finite native event and removes both observers on disposal", async () => {
    let listener: ((locale: UiLocale) => void) | undefined;
    const unsubscribe = vi.fn(() => {
      listener = undefined;
    });
    setBridge({
      initialUiLocale: "ja",
      onUiLocaleChanged: (next) => {
        listener = next;
        return unsubscribe;
      },
    });
    const isolated = syntheticDocument();
    const dispose = await initialize(isolated);
    expect(isolated.documentElement.lang).toBe("ja");
    listener?.("ko");
    expect(getUiLocale()).toBe("ko");
    expect(isolated.documentElement.lang).toBe("ko");
    expect(isolated.documentElement.dir).toBe("ltr");
    dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(listener).toBeUndefined();
    setUiLocale("en");
    expect(isolated.documentElement.lang).toBe("ko");
  });

  it.each(["__proto__", "constructor", "ar", "<script>inert</script>"])(
    "refuses malformed initial/native metadata %s",
    async (malformed) => {
      let listener: ((locale: UiLocale) => void) | undefined;
      const getClientSettings = vi.fn(async () => DEFAULT_CLIENT_SETTINGS);
      setBridge({
        initialUiLocale: malformed as UiLocale,
        systemUiLocale: "ja",
        getClientSettings,
        onUiLocaleChanged: (next) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
      });
      const isolated = syntheticDocument();
      await initialize(isolated);
      expect(getUiLocale()).toBe("ja");
      expect(isolated.documentElement.lang).toBe("ja");
      setUiLocale("ko");
      listener?.(malformed as UiLocale);
      expect(getUiLocale()).toBe("en");
      expect(isolated.documentElement.lang).toBe("en");
      expect(isolated.documentElement.dir).toBe("ltr");
      expect(getClientSettings).not.toHaveBeenCalled();
    },
  );

  it("retains the safe system language and cleanup when legacy settings IPC rejects", async () => {
    const getClientSettings = vi.fn(async () => {
      throw new Error("Synthetic private storage failure");
    });
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    setBridge({ systemUiLocale: "ja", getClientSettings });
    const isolated = syntheticDocument();
    const dispose = await initialize(isolated);
    expect(getClientSettings).toHaveBeenCalledTimes(1);
    expect(getUiLocale()).toBe("ja");
    expect(isolated.documentElement.lang).toBe("ja");
    expect(isolated.documentElement.dir).toBe("ltr");
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(dispose).toBeTypeOf("function");
  });

  it("refuses malformed stored language without selecting an unsupported catalog", async () => {
    setSystemLanguages(["ko-KR", "ja-JP"]);
    memoryStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_CLIENT_SETTINGS, languagePreference: "__proto__" }),
    );
    const isolated = syntheticDocument();
    await initialize(isolated);
    expect(getUiLocale()).toBe("ko");
    expect(isolated.documentElement.lang).toBe("ko");
    expect(isolated.documentElement.dir).toBe("ltr");
    expect(getClientSettingsSnapshot().languagePreference).toBe("system");
  });
});
