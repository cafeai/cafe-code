import "../../index.css";

import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

const fixture = vi.hoisted(() => ({
  pathname: "/settings/general",
  /** False simulates a narrow window's sidebar sheet unmounting on close. */
  showNav: true,
  listeners: new Set<() => void>(),
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fixture.navigate,
  useCanGoBack: () => true,
}));

import { SidebarProvider } from "../ui/sidebar";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SETTINGS_SEARCH_HIGHLIGHT_ATTRIBUTE } from "./settingsSearchLanding";
import { useSettingsSearchFocusStore } from "./settingsSearchStore";
import { SettingsSidebarNav } from "./SettingsSidebarNav";

function useFixture<T>(read: () => T): T {
  return useSyncExternalStore((listener) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  }, read);
}

function notify() {
  for (const listener of fixture.listeners) listener();
}

/** Synthetic pages: only the anchors and controls matter to the search. */
function Page({ pathname }: { pathname: string }) {
  if (pathname !== "/settings/appearance") {
    return (
      <SettingsPageContainer title="General">
        <SettingsSection title="Language & time">
          <SettingsRow searchId="general.timeFormat" title="Time format" />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer title="Appearance">
      <SettingsSection title="Effects">
        <SettingsRow
          searchId="appearance.sidebarStarMotion"
          title="Sidebar stars"
          control={<button type="button">Stars picker</button>}
        />
      </SettingsSection>
      {/* Pushes the next row below the fold so opening it must scroll. */}
      <div style={{ height: 1600 }} />
      <SettingsSection title="Theme">
        <SettingsRow
          searchId="appearance.accentColor"
          title="Accent"
          control={<button type="button">Accent picker</button>}
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function Harness() {
  const pathname = useFixture(() => fixture.pathname);
  const showNav = useFixture(() => fixture.showNav);
  return (
    <SidebarProvider defaultOpen>
      <div style={{ display: "flex", width: "100vw", height: "100vh" }}>
        <nav style={{ width: 256, display: "flex", flexDirection: "column", minHeight: 0 }}>
          {showNav ? <SettingsSidebarNav pathname={pathname} /> : null}
        </nav>
        <main style={{ flex: 1, display: "flex", minHeight: 0 }}>
          <Page pathname={pathname} />
        </main>
      </div>
    </SidebarProvider>
  );
}

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const screen = await render(<Harness />, { container: host });
  return {
    async cleanup() {
      await screen.unmount();
      host.remove();
    },
  };
}

/** Exact ownership for the three asynchronous native-search journeys below.
 * Retirement cannot cancel an admitted native command, so join its original
 * promise before another fixture can provide replacement matching controls. */
function ownSettingsSearchMount(
  host: HTMLElement,
  { signal, onTestFinished }: Pick<TestContext, "signal" | "onTestFinished">,
) {
  let retired = false;
  let pendingRender: ReturnType<typeof render> | null = null;
  let ownedMount: Awaited<ReturnType<typeof render>> | null = null;
  let pendingUnmount: Promise<void> | null = null;
  const pendingNative = new Set<Promise<unknown>>();
  const assertActive = () => {
    if (retired || signal.aborted) throw new Error("Settings search fixture has retired.");
  };
  const retire = () => {
    if (retired) return;
    retired = true;
    signal.removeEventListener("abort", retire);
  };
  const native = async <T,>(operation: () => Promise<T>): Promise<T> => {
    assertActive();
    const pending = operation();
    pendingNative.add(pending);
    try {
      const result = await pending;
      assertActive();
      return result;
    } finally {
      pendingNative.delete(pending);
    }
  };
  const cleanup = () => {
    retire();
    return (pendingUnmount ??= (async () => {
      await Promise.allSettled([...pendingNative]);
      // Only cleanup consumes a rejected render here; its original mount await
      // still rejects the test rather than treating failed rendering as ready.
      const view = ownedMount ?? (pendingRender ? await pendingRender.catch(() => null) : null);
      try {
        if (view) await view.unmount();
      } finally {
        ownedMount = null;
        pendingRender = null;
        host.remove();
      }
    })());
  };
  onTestFinished(cleanup);
  signal.addEventListener("abort", retire, { once: true });
  if (signal.aborted) retire();
  return {
    assertActive,
    native,
    cleanup,
    async mount() {
      assertActive();
      document.body.append(host);
      pendingRender = render(<Harness />, { container: host });
      ownedMount = await pendingRender;
      assertActive();
    },
  };
}

type SettingsSearchNavigation = { readonly to: string; readonly replace?: boolean };

/** Observe one exact navigation effect, not the later native command ACK.
 * The mock still receives the original arguments and returns its exact result;
 * this observer neither performs navigation nor extends the highlight timer. */
function observeAppearanceNavigation({
  signal,
  onTestFinished,
}: Pick<TestContext, "signal" | "onTestFinished">) {
  const original = fixture.navigate.getMockImplementation();
  if (!original) throw new Error("The exact settings navigation implementation is unavailable.");
  let resolveNavigation!: (request: SettingsSearchNavigation) => void;
  let rejectNavigation!: (error: unknown) => void;
  let settled = false;
  let claimed = false;
  let actionBound = false;
  let retired = false;
  const completed = new Promise<SettingsSearchNavigation>((resolve, reject) => {
    resolveNavigation = resolve;
    rejectNavigation = reject;
  });
  // Native failure/retirement may precede the observation await. Retain its
  // rejection for that await without creating an unhandled detached tail.
  void completed.catch(() => undefined);
  const refuse = (error: unknown) => {
    if (settled) return;
    settled = true;
    rejectNavigation(error);
  };
  const wrapped = (...args: Parameters<typeof original>) => {
    const request = args[0];
    const observe =
      !retired && !claimed && request?.to === "/settings/appearance" && request.replace === true;
    if (observe) claimed = true;
    let result: ReturnType<typeof original>;
    try {
      result = original(...args);
    } catch (error) {
      refuse(error);
      throw error;
    }
    void Promise.resolve(result).then(() => {
      if (observe && !retired && !settled) {
        settled = true;
        resolveNavigation(request);
      }
    }, refuse);
    return result;
  };
  const retire = () => {
    if (retired) return;
    retired = true;
    signal.removeEventListener("abort", retire);
    refuse(new Error("The exact settings navigation observation was retired."));
    // An old observation may never replace a later test's mock implementation.
    if (fixture.navigate.getMockImplementation() === wrapped)
      fixture.navigate.mockImplementation(original);
  };
  fixture.navigate.mockImplementation(wrapped);
  onTestFinished(retire);
  signal.addEventListener("abort", retire, { once: true });
  if (signal.aborted) retire();
  return {
    observe(action: Promise<unknown>) {
      if (retired || actionBound)
        throw new Error("The exact settings navigation observation cannot be reused.");
      actionBound = true;
      void action.then(() => {
        if (!claimed && !settled)
          refuse(new Error("The native action did not reach its exact settings navigation."));
      }, refuse);
      return completed;
    },
  };
}

const searchInput = () => page.getByRole("combobox", { name: "Search settings" });
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const targetRow = () =>
  document.querySelector<HTMLElement>('[data-settings-search-id="appearance.accentColor"]');
const optionTitles = () =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) =>
    option.querySelector("span > span")?.textContent?.trim(),
  );

beforeEach(async () => {
  await page.viewport(1280, 800);
  fixture.pathname = "/settings/general";
  fixture.showNav = true;
  fixture.navigate.mockReset();
  fixture.navigate.mockImplementation(async ({ to }: { to: string }) => {
    fixture.pathname = to;
    notify();
  });
  useSettingsSearchFocusStore.setState({ request: 0, pending: false });
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("Settings search", () => {
  it("filters as you type, moves with the arrow keys and opens the chosen setting", async ({
    onTestFinished,
    signal,
  }) => {
    const host = document.createElement("div");
    const {
      assertActive,
      native,
      cleanup,
      mount: mountOwned,
    } = ownSettingsSearchMount(host, { signal, onTestFinished });
    try {
      await mountOwned();
      assertActive();
      expect(page.getByRole("button", { name: "Keyboard" }).element()).toBeTruthy();
      await native(() => searchInput().fill("stars"));
      assertActive();

      await vi.waitFor(() => {
        expect(optionTitles().slice(0, 2)).toEqual(["Sidebar stars", "Accent"]);
      });
      assertActive();
      // Results replace the menu while a query is present.
      expect(
        document.querySelector('[data-slot="sidebar-content"] [data-sidebar="menu-button"]'),
      ).toBeNull();
      expect(options()[0]?.getAttribute("aria-selected")).toBe("true");

      await native(() => userEvent.keyboard("{ArrowDown}"));
      assertActive();
      const input = searchInput().element() as HTMLInputElement;
      await vi.waitFor(() => {
        expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
        expect(input.getAttribute("aria-activedescendant")).toBe(options()[1]?.id);
      });
      assertActive();

      const navigation = observeAppearanceNavigation({ signal, onTestFinished });
      const entered = native(() => userEvent.keyboard("{Enter}"));
      await navigation.observe(entered);
      assertActive();
      await vi.waitFor(() => {
        expect(fixture.navigate).toHaveBeenCalledWith({
          to: "/settings/appearance",
          replace: true,
        });
      });
      assertActive();
      await vi.waitFor(() => {
        expect(targetRow()?.hasAttribute(SETTINGS_SEARCH_HIGHLIGHT_ATTRIBUTE)).toBe(true);
        expect(document.activeElement?.textContent).toBe("Accent picker");
      });
      assertActive();
      // The row was scrolled into the visible part of the page.
      await vi.waitFor(() => {
        const rect = targetRow()!.getBoundingClientRect();
        expect(rect.top).toBeGreaterThanOrEqual(0);
        expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
      });
      assertActive();
      // The search stays open with the opened result marked.
      expect(input.value).toBe("stars");
      expect(options()[1]?.getAttribute("aria-current")).toBe("page");
      // The transient assertions observe actual navigation, not a possibly
      // delayed native ACK. That same original Enter must still succeed before
      // the next input; a native error is never converted into test success.
      await entered;
      assertActive();

      // Interacting with the page ends the highlight early.
      await native(() => page.getByRole("button", { name: "Stars picker" }).click());
      assertActive();
      await vi.waitFor(() => {
        expect(targetRow()?.hasAttribute(SETTINGS_SEARCH_HIGHLIGHT_ATTRIBUTE)).toBe(false);
      });
      assertActive();
    } finally {
      await cleanup();
    }
  });

  it("still reveals the setting when the sidebar unmounts as the result opens", async ({
    signal,
    onTestFinished,
  }) => {
    const host = document.createElement("div");
    const owner = ownSettingsSearchMount(host, { signal, onTestFinished });
    try {
      await owner.mount();
      owner.assertActive();
      await owner.native(() => searchInput().fill("accent"));
      owner.assertActive();
      fixture.navigate.mockImplementation(async ({ to }: SettingsSearchNavigation) => {
        fixture.pathname = to;
        fixture.showNav = false;
        notify();
      });
      // Arm the receipt before the one original Enter. Preserve the exact
      // navigation implementation, arguments, result and errors; only its
      // successful appearance navigation can qualify this observation.
      const navigation = observeAppearanceNavigation({ signal, onTestFinished });
      const entered = owner.native(() => userEvent.keyboard("{Enter}"));
      expect(await navigation.observe(entered)).toEqual({
        to: "/settings/appearance",
        replace: true,
      });
      owner.assertActive();
      // Native command acknowledgement can arrive after the real highlight's
      // unchanged timer expires. Observe from actual navigation completion,
      // while that same Enter is in flight, then require its original result.
      await vi.waitFor(() => {
        expect(document.querySelector("[data-settings-search-input]")).toBeNull();
        expect(targetRow()?.hasAttribute(SETTINGS_SEARCH_HIGHLIGHT_ATTRIBUTE)).toBe(true);
        expect(document.activeElement?.textContent).toBe("Accent picker");
      });
      owner.assertActive();
      await entered;
      owner.assertActive();
      expect(fixture.navigate).toHaveBeenCalledTimes(1);
    } finally {
      await owner.cleanup();
    }
  });

  it("clears with Escape, then releases the field without leaving Settings", async () => {
    const app = await mount();
    const escapes: boolean[] = [];
    const recordEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") escapes.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", recordEscape);
    try {
      await searchInput().fill("theme");
      const input = searchInput().element() as HTMLInputElement;
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(input.value).toBe("");
        expect(page.getByRole("button", { name: "Keyboard" }).element()).toBeTruthy();
      });
      expect(document.activeElement).toBe(input);

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(document.activeElement).not.toBe(input));
      // Both presses were consumed, so the layout's Escape (leave Settings) did not run.
      expect(escapes).toEqual([true, true]);
    } finally {
      window.removeEventListener("keydown", recordEscape);
      await app.cleanup();
    }
  });

  it("focuses and selects the field for a focus request, including one made before mount", async () => {
    useSettingsSearchFocusStore.getState().requestFocus();
    const app = await mount();
    try {
      const input = searchInput().element() as HTMLInputElement;
      await vi.waitFor(() => expect(document.activeElement).toBe(input));

      await searchInput().fill("tabs");
      input.blur();
      useSettingsSearchFocusStore.getState().requestFocus();
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(input);
        expect(input.selectionStart).toBe(0);
        expect(input.selectionEnd).toBe(4);
      });
    } finally {
      await app.cleanup();
    }
  });
});
