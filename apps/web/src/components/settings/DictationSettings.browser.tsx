vi.mock("~/environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => PRIMARY_ENVIRONMENT_ID,
  useIsSavedRemoteEnvironment: () => false,
}));
vi.mock("~/environments/workspaceApi", () => ({ patchWorkspaceServerConfig: vi.fn() }));
import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DesktopBridge, GlobalDictationSettingsState } from "@cafecode/contracts";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";

import { DictationSettings } from "./DictationSettings";

const PRIMARY_ENVIRONMENT_ID = "environment-primary";

const dictationHarness = vi.hoisted(() => {
  let status = { configured: false, canManage: true };
  const getStatus = vi.fn(async () => ({ ...status }));
  const setApiKey = vi.fn(async (_input: { readonly apiKey: string }) => {
    status = { configured: true, canManage: true };
    return { ...status };
  });
  const clearApiKey = vi.fn(async () => {
    status = { configured: false, canManage: true };
    return { ...status };
  });

  return {
    getStatus,
    setApiKey,
    clearApiKey,
    reset(nextStatus = { configured: false, canManage: true }) {
      status = { ...nextStatus };
      getStatus.mockReset().mockImplementation(async () => ({ ...status }));
      setApiKey.mockReset().mockImplementation(async () => {
        status = { configured: true, canManage: nextStatus.canManage };
        return { ...status };
      });
      clearApiKey.mockReset().mockImplementation(async () => {
        status = { configured: false, canManage: nextStatus.canManage };
        return { ...status };
      });
    },
  };
});

vi.mock("~/environments/primary", () => ({
  usePrimaryEnvironmentId: () => PRIMARY_ENVIRONMENT_ID,
}));

vi.mock("~/environments/runtime", () => ({
  requireEnvironmentConnection: () => ({
    client: {
      dictation: {
        getStatus: dictationHarness.getStatus,
        setApiKey: dictationHarness.setApiKey,
        clearApiKey: dictationHarness.clearApiKey,
      },
    },
  }),
}));

vi.mock("~/lib/dictationReactQuery", () => ({
  dictationQueryKeys: {
    status: (environmentId: string | null) => ["dictation", "status", environmentId] as const,
  },
  dictationStatusQueryOptions: (environmentId: string | null) => ({
    queryKey: ["dictation", "status", environmentId] as const,
    queryFn: dictationHarness.getStatus,
    enabled: environmentId !== null,
    retry: false,
  }),
}));

function getAlertDialogButton(name: string): HTMLButtonElement {
  const alertDialog = document.querySelector<HTMLElement>('[role="alertdialog"]');
  const button = Array.from(alertDialog?.querySelectorAll("button") ?? []).find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!button) {
    throw new Error(`Unable to find ${name} in the dictation confirmation dialog.`);
  }
  return button;
}

describe("DictationSettings", () => {
  const originalLocale = getUiLocale();
  const originalDesktopBridge = window.desktopBridge;
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");
  let activeFixture: ReturnType<typeof createScopedBrowserRender> | undefined;
  let queryClient: QueryClient | null = null;

  beforeEach((context) => {
    activeFixture = createScopedBrowserRender(context);
    setUiLocale("en");
    dictationHarness.reset();
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  });

  afterEach(async () => {
    await activeFixture?.cleanup();
    activeFixture = undefined;
    queryClient?.clear();
    queryClient = null;
    document.body.innerHTML = "";
    if (originalDesktopBridge) window.desktopBridge = originalDesktopBridge;
    else Reflect.deleteProperty(window, "desktopBridge");
    if (originalPlatformDescriptor) {
      Object.defineProperty(navigator, "platform", originalPlatformDescriptor);
    } else {
      Reflect.deleteProperty(navigator, "platform");
    }
    setUiLocale(originalLocale);
  });

  async function renderSettings() {
    const fixture = activeFixture;
    if (!queryClient || !fixture) {
      throw new Error("Test query client is unavailable.");
    }
    await fixture.render(
      <QueryClientProvider client={queryClient}>
        <DictationSettings />
      </QueryClientProvider>,
    );
    return fixture;
  }

  it("saves a newly entered key, immediately clears it, and caches only status", async () => {
    const apiKey = "sk-test-value-that-must-not-remain";
    const fixture = await renderSettings();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();

    const input = page.getByLabelText("New OpenAI API key");
    await expect.element(input).toHaveValue("");
    const inputElement = document.querySelector<HTMLInputElement>(
      'input[aria-describedby="dictation-api-key-help"]',
    );
    expect(inputElement?.type).toBe("password");
    expect(inputElement?.autocomplete).toBe("new-password");
    await expect.element(page.getByRole("button", { name: "Save key" })).toBeDisabled();

    await fixture.run(() => input.fill(apiKey));
    await fixture.run(() => page.getByRole("button", { name: "Save key" }).click());

    await vi.waitFor(() => {
      expect(dictationHarness.setApiKey).toHaveBeenCalledWith({ apiKey });
      expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    });
    await expect.element(page.getByText("Configured", { exact: true })).toBeVisible();
    await expect
      .element(
        page.getByText("Key saved. Access is checked when dictation starts.", {
          exact: true,
        }),
      )
      .toBeVisible();
    expect(document.body.textContent).not.toContain(apiKey);
    expect(document.body.innerHTML).not.toContain(apiKey);
    expect(queryClient?.getQueryData(["dictation", "status", PRIMARY_ENVIRONMENT_ID])).toEqual({
      configured: true,
      canManage: true,
    });
  });

  it("keeps management controls disabled for a non-owner session", async () => {
    dictationHarness.reset({ configured: true, canManage: false });
    await renderSettings();

    await expect.element(page.getByText("Configured", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Only an owner can add, replace or remove this key."))
      .toBeVisible();
    // The entry form cannot be opened, and its field stays disabled even in
    // the closed (inert) reveal.
    await expect.element(page.getByRole("button", { name: "Replace key" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Remove key" })).toBeDisabled();
    expect(
      document.querySelector<HTMLInputElement>('input[aria-describedby="dictation-api-key-help"]')
        ?.disabled,
    ).toBe(true);
    expect(
      document.querySelector('[data-slot="settings-reveal"]')?.getAttribute("aria-hidden"),
    ).toBe("true");
    expect(dictationHarness.setApiKey).not.toHaveBeenCalled();
    expect(dictationHarness.clearApiKey).not.toHaveBeenCalled();
  });

  it("keeps a non-owner's missing-key form visible but disabled", async () => {
    dictationHarness.reset({ configured: false, canManage: false });
    await renderSettings();

    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();
    await expect.element(page.getByLabelText("New OpenAI API key")).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Save key" })).toBeDisabled();
    expect(dictationHarness.setApiKey).not.toHaveBeenCalled();
  });

  it("replaces a stored key in place and clears an abandoned entry on cancel", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    const abandoned = "sk-abandoned-replacement";
    const replacement = "sk-replacement-value";
    const fixture = await renderSettings();
    await expect.element(page.getByText("Configured", { exact: true })).toBeVisible();

    const replace = page.getByRole("button", { name: "Replace key" });
    await expect.element(replace).toHaveAttribute("aria-expanded", "false");
    await fixture.run(() => replace.click());
    await expect.element(replace).toHaveAttribute("aria-expanded", "true");
    await fixture.run(() => page.getByLabelText("New OpenAI API key").fill(abandoned));
    await fixture.run(() => page.getByRole("button", { name: "Cancel", exact: true }).click());

    // Closing the form never keeps the typed key, even in the hidden field.
    await expect.element(replace).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    expect(document.body.innerHTML).not.toContain(abandoned);

    await fixture.run(() => replace.click());
    await fixture.run(() => page.getByLabelText("New OpenAI API key").fill(replacement));
    await fixture.run(() => page.getByRole("button", { name: "Save key" }).click());
    await vi.waitFor(() => {
      expect(dictationHarness.setApiKey).toHaveBeenCalledWith({ apiKey: replacement });
      expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    });
    expect(dictationHarness.setApiKey).toHaveBeenCalledTimes(1);
    await expect
      .element(page.getByText("Key replaced. Access is checked when dictation starts."))
      .toBeVisible();
    await expect.element(replace).toHaveAttribute("aria-expanded", "false");
    expect(document.body.innerHTML).not.toContain(replacement);
  });

  it("requires confirmation before removing the server-side key", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    const fixture = await renderSettings();
    await expect.element(page.getByText("Configured", { exact: true })).toBeVisible();

    await fixture.run(() => page.getByRole("button", { name: "Remove key" }).click());
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(dictationHarness.clearApiKey).not.toHaveBeenCalled();

    getAlertDialogButton("Remove key").click();

    await vi.waitFor(() => {
      expect(dictationHarness.clearApiKey).toHaveBeenCalledTimes(1);
    });
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Key removed.", { exact: true })).toBeVisible();
  });

  it("does not echo a rejected credential or raw RPC error details", async () => {
    const apiKey = "sk-sensitive-rejected-value";
    dictationHarness.setApiKey.mockRejectedValueOnce({
      code: "secret_store_failed",
      message: `unsafe provider detail containing ${apiKey}`,
    });
    const fixture = await renderSettings();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();

    await fixture.run(() => page.getByLabelText("New OpenAI API key").fill(apiKey));
    await fixture.run(() => page.getByRole("button", { name: "Save key" }).click());

    await expect
      .element(page.getByText("Cafe Code could not update its private credential store."))
      .toBeVisible();
    await expect.element(page.getByLabelText("New OpenAI API key")).toHaveValue("");
    expect(document.body.textContent).not.toContain(apiKey);
    expect(document.body.textContent).not.toContain("unsafe provider detail");
  });

  it("keeps Mac global capture opt-in and saves a recorded Command–Shift shortcut", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    let settings: GlobalDictationSettingsState = {
      enabled: false,
      shortcut: "CommandOrControl+Shift+,",
      registered: false,
      error: null,
    };
    const setEnabled = vi.fn(async (enabled: boolean) => {
      settings = { ...settings, enabled, registered: enabled };
      return settings;
    });
    const setShortcut = vi.fn(async (shortcut: string) => {
      settings = { ...settings, shortcut };
      return settings;
    });
    window.desktopBridge = {
      getGlobalDictationSettings: async () => settings,
      setGlobalDictationEnabled: setEnabled,
      setGlobalDictationShortcut: setShortcut,
    } as unknown as DesktopBridge;

    const fixture = await renderSettings();
    await expect
      .element(page.getByRole("heading", { name: "Global dictation", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Insert needs Accessibility permission.", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: "Enable Mac global dictation" }))
      .not.toBeChecked();
    // The shortcut is a dependent setting: folded away (and inert) while off.
    expect(document.querySelector('[data-slot="settings-nested"]')?.closest("[inert]")).not.toBe(
      null,
    );
    await fixture.run(() =>
      page.getByRole("switch", { name: "Enable Mac global dictation" }).click(),
    );
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
    await expect
      .element(page.getByText("Press the shortcut to start, and again to stop."))
      .toBeVisible();
    expect(document.querySelector('[data-slot="settings-nested"]')?.closest("[inert]")).toBe(null);

    await expect.element(page.getByText("⌘⇧ + one key", { exact: true })).toBeVisible();
    await fixture.run(() => page.getByRole("button", { name: "Change", exact: true }).click());
    await expect
      .element(page.getByText("⌘⇧ + one key · Esc cancels", { exact: true }))
      .toBeVisible();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyD",
        key: "D",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await vi.waitFor(() => expect(setShortcut).toHaveBeenCalledWith("CommandOrControl+Shift+D"));
    await expect.element(page.getByText("⌘ ⇧ D")).toBeVisible();
  });

  it("allows disabling Mac global dictation after removing the OpenAI API key, then keeps it disabled until a key is set", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    let settings: GlobalDictationSettingsState = {
      enabled: true,
      shortcut: "CommandOrControl+Shift+,",
      registered: true,
      error: null,
    };
    const setEnabled = vi.fn(async (enabled: boolean) => {
      settings = { ...settings, enabled, registered: enabled };
      return settings;
    });
    window.desktopBridge = {
      getGlobalDictationSettings: async () => settings,
      setGlobalDictationEnabled: setEnabled,
      setGlobalDictationShortcut: vi.fn(async (shortcut: string) => {
        settings = { ...settings, shortcut };
        return settings;
      }),
    } as unknown as DesktopBridge;

    const fixture = await renderSettings();
    const globalSwitch = page.getByRole("switch", { name: "Enable Mac global dictation" });
    await expect.element(globalSwitch).toBeChecked();
    await expect.element(globalSwitch).toBeEnabled();

    await fixture.run(() => page.getByRole("button", { name: "Remove key" }).click());
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    getAlertDialogButton("Remove key").click();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();

    // Still enabled while on so the user can unregister global dictation without adding a key.
    await expect.element(globalSwitch).toBeChecked();
    await expect.element(globalSwitch).toBeEnabled();

    await fixture.run(() => globalSwitch.click());
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(false));
    await expect.element(globalSwitch).not.toBeChecked();
    // Once turned off with no key configured, turning it back on stays disabled.
    await expect.element(globalSwitch).toBeDisabled();
  });

  it("cancels shortcut capture when Mac global dictation is turned off and does not resume capture on re-enable", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    let settings: GlobalDictationSettingsState = {
      enabled: true,
      shortcut: "CommandOrControl+Shift+,",
      registered: true,
      error: null,
    };
    const setEnabled = vi.fn(async (enabled: boolean) => {
      settings = { ...settings, enabled, registered: enabled };
      return settings;
    });
    const setShortcut = vi.fn(async (shortcut: string) => {
      settings = { ...settings, shortcut };
      return settings;
    });
    window.desktopBridge = {
      getGlobalDictationSettings: async () => settings,
      setGlobalDictationEnabled: setEnabled,
      setGlobalDictationShortcut: setShortcut,
    } as unknown as DesktopBridge;

    const fixture = await renderSettings();
    const globalSwitch = page.getByRole("switch", { name: "Enable Mac global dictation" });
    await expect.element(globalSwitch).toBeChecked();

    await fixture.run(() => page.getByRole("button", { name: "Change", exact: true }).click());
    await expect
      .element(page.getByText("⌘⇧ + one key · Esc cancels", { exact: true }))
      .toBeVisible();

    // While capturing, an invalid key is swallowed and sets a hint.
    const swallowedEvent = new KeyboardEvent("keydown", {
      code: "KeyA",
      key: "a",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(swallowedEvent);
    expect(swallowedEvent.defaultPrevented).toBe(true);
    await expect
      .element(page.getByText("Press ⌘ ⇧ with a letter, number, or punctuation key."))
      .toBeVisible();

    // Turn global dictation off mid-capture.
    await fixture.run(() => globalSwitch.click());
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(false));
    await expect.element(globalSwitch).not.toBeChecked();

    // Global keydown events must no longer be swallowed.
    let receivedAfterDisable = false;
    const onAfterDisable = () => {
      receivedAfterDisable = true;
    };
    window.addEventListener("keydown", onAfterDisable);
    try {
      const normalEvent = new KeyboardEvent("keydown", {
        code: "KeyA",
        key: "a",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(normalEvent);
      expect(normalEvent.defaultPrevented).toBe(false);
      expect(receivedAfterDisable).toBe(true);
    } finally {
      window.removeEventListener("keydown", onAfterDisable);
    }

    // Re-enabling global dictation must not leave a hidden capture active or stale hint.
    await fixture.run(() => globalSwitch.click());
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
    await expect.element(globalSwitch).toBeChecked();
    await expect.element(page.getByRole("button", { name: "Change", exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Press ⌘ ⇧ with a letter, number, or punctuation key."))
      .not.toBeInTheDocument();

    const postReenableEvent = new KeyboardEvent("keydown", {
      code: "KeyD",
      key: "D",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(postReenableEvent);
    expect(postReenableEvent.defaultPrevented).toBe(false);
    expect(setShortcut).not.toHaveBeenCalled();
  });
});
