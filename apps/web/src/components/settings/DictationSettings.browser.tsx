vi.mock("~/environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => PRIMARY_ENVIRONMENT_ID,
  useIsSavedRemoteEnvironment: () => false,
}));
vi.mock("~/environments/workspaceApi", () => ({ patchWorkspaceServerConfig: vi.fn() }));
import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DesktopBridge, GlobalDictationSettingsState } from "@cafecode/contracts";
import { getUiLocale, setUiLocale, uiText } from "@cafecode/shared/i18n";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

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
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;
  let queryClient: QueryClient | null = null;

  beforeEach(() => {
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
    const teardown = mounted?.cleanup ?? mounted?.unmount;
    await teardown?.call(mounted).catch(() => {});
    mounted = null;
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
    if (!queryClient) {
      throw new Error("Test query client is unavailable.");
    }
    mounted = await render(
      <QueryClientProvider client={queryClient}>
        <DictationSettings />
      </QueryClientProvider>,
    );
  }

  it("explains the opt-in behavior and renders only an empty new-key password field", async () => {
    await renderSettings();

    await expect.element(page.getByRole("heading", { name: "Voice", exact: true })).toBeVisible();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Stored only on the server; never shown again.", { exact: true }))
      .toBeVisible();
    // The security detail moved from its own section into the key's info tip.
    await page.getByRole("button", { name: "About the OpenAI API key" }).hover();
    await expect
      .element(page.getByText(/Only an owner can add, replace or remove the key/))
      .toBeVisible();
    await expect
      .element(page.getByText(/Audio is sent to OpenAI only while you dictate/))
      .toBeVisible();
    await expect
      .element(page.getByText(/Needs a paid API project with Realtime access/))
      .toBeVisible();

    const inputLocator = page.getByLabelText("New OpenAI API key");
    await expect.element(inputLocator).toHaveValue("");
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-describedby="dictation-api-key-help"]',
    );
    expect(input?.type).toBe("password");
    expect(input?.autocomplete).toBe("new-password");
    await expect.element(page.getByRole("button", { name: "Save key" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Remove key" })).not.toBeInTheDocument();
    expect(dictationHarness.getStatus).toHaveBeenCalledTimes(1);
  });

  it("saves a newly entered key, immediately clears it, and caches only status", async () => {
    const apiKey = "sk-test-value-that-must-not-remain";
    await renderSettings();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();

    const input = page.getByLabelText("New OpenAI API key");
    await input.fill(apiKey);
    await page.getByRole("button", { name: "Save key" }).click();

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
    await renderSettings();
    await expect.element(page.getByText("Configured", { exact: true })).toBeVisible();

    const replace = page.getByRole("button", { name: "Replace key" });
    await expect.element(replace).toHaveAttribute("aria-expanded", "false");
    await replace.click();
    await expect.element(replace).toHaveAttribute("aria-expanded", "true");
    await page.getByLabelText("New OpenAI API key").fill(abandoned);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    // Closing the form never keeps the typed key, even in the hidden field.
    await expect.element(replace).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    expect(document.body.innerHTML).not.toContain(abandoned);

    await replace.click();
    await page.getByLabelText("New OpenAI API key").fill(replacement);
    await page.getByRole("button", { name: "Save key" }).click();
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
    await renderSettings();
    await expect.element(page.getByText("Configured", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Remove key" }).click();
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
    await renderSettings();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();

    await page.getByLabelText("New OpenAI API key").fill(apiKey);
    await page.getByRole("button", { name: "Save key" }).click();

    await expect
      .element(page.getByText("Cafe Code could not update its private credential store."))
      .toBeVisible();
    await expect.element(page.getByLabelText("New OpenAI API key")).toHaveValue("");
    expect(document.body.textContent).not.toContain(apiKey);
    expect(document.body.textContent).not.toContain("unsafe provider detail");
  });

  it("retranslates retained credential feedback without retaining the rejected key or repeating RPC", async () => {
    const apiKey = "sk-isolated-language-rejection";
    dictationHarness.setApiKey.mockRejectedValueOnce({
      code: "secret_store_failed",
      message: `unsafe fixture detail ${apiKey}`,
    });
    await renderSettings();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();
    await page.getByLabelText("New OpenAI API key").fill(apiKey);
    await page.getByRole("button", { name: "Save key" }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Cafe Code could not update its private credential store.");
    setUiLocale("ko");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Cafe Code가 비공개 인증 정보 저장소를 업데이트하지 못했습니다.");
    expect(dictationHarness.setApiKey).toHaveBeenCalledTimes(1);
    expect(dictationHarness.getStatus).toHaveBeenCalledTimes(1);
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    expect(document.body.textContent).not.toContain(apiKey);
    expect(document.body.textContent).not.toContain("unsafe fixture detail");
  });

  it("retranslates a retained removal error without resubmitting or changing the owner status", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    dictationHarness.clearApiKey.mockRejectedValueOnce({ code: "secret_store_failed" });
    await renderSettings();
    await expect.element(page.getByText("Configured", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Remove key" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    getAlertDialogButton("Remove key").click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Cafe Code could not update its private credential store.");
    setUiLocale("ko");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Cafe Code가 비공개 인증 정보 저장소를 업데이트하지 못했습니다.");
    expect(dictationHarness.clearApiKey).toHaveBeenCalledTimes(1);
    expect(queryClient?.getQueryData(["dictation", "status", PRIMARY_ENVIRONMENT_ID])).toEqual({
      configured: true,
      canManage: true,
    });
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
  });

  it("retranslates saved-key confirmation without another credential write", async () => {
    await renderSettings();
    await expect.element(page.getByText("Not configured", { exact: true })).toBeVisible();
    await page.getByLabelText("New OpenAI API key").fill("sk-isolated-language-save");
    await page.getByRole("button", { name: "Save key" }).click();
    await expect
      .element(page.getByText("Key saved. Access is checked when dictation starts."))
      .toBeVisible();
    setUiLocale("ko");
    await expect
      .element(page.getByText("키를 저장했습니다. 받아쓰기를 시작할 때 접근 권한을 확인합니다."))
      .toBeVisible();
    expect(dictationHarness.setApiKey).toHaveBeenCalledTimes(1);
    expect(dictationHarness.getStatus).toHaveBeenCalledTimes(1);
  });

  it("retranslates shortcut hints without replaying desktop settings operations", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    const settings: GlobalDictationSettingsState = {
      enabled: true,
      shortcut: "CommandOrControl+Shift+,",
      registered: true,
      error: null,
    };
    const getSettings = vi.fn(async () => settings);
    const setEnabled = vi.fn(async () => settings);
    const setShortcut = vi.fn(async () => settings);
    window.desktopBridge = {
      getGlobalDictationSettings: getSettings,
      setGlobalDictationEnabled: setEnabled,
      setGlobalDictationShortcut: setShortcut,
    } as unknown as DesktopBridge;
    await renderSettings();
    const change = page.getByRole("button", { name: "Change", exact: true });
    await expect.element(change).toBeEnabled();
    await change.click();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyD",
        key: "d",
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Press ⌘ ⇧ with a letter, number, or punctuation key.");
    setUiLocale("ko");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("⌘ ⇧와 함께 영문자, 숫자 또는 문장부호 키를 누르세요.");
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(setEnabled).not.toHaveBeenCalled();
    expect(setShortcut).not.toHaveBeenCalled();
    // Capture remains active across the display update; only this explicit
    // physical-key event may request the shortcut operation.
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
    await expect.poll(() => setShortcut.mock.calls.length).toBe(1);
  });

  it("keeps received global dictation errors opaque after a language change", async () => {
    dictationHarness.reset({ configured: true, canManage: true });
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    const receivedError = "Could not update global dictation. Try again.";
    const getSettings = vi.fn(async () => ({
      enabled: false,
      shortcut: "CommandOrControl+Shift+,",
      registered: false,
      error: receivedError,
    }));
    window.desktopBridge = { getGlobalDictationSettings: getSettings } as unknown as DesktopBridge;
    await renderSettings();
    await expect.element(page.getByRole("alert")).toHaveTextContent(receivedError);
    setUiLocale("ko");
    await expect
      .element(
        page.getByRole("heading", {
          name: uiText("Global dictation", undefined, undefined, "ko"),
          exact: true,
        }),
      )
      .toBeVisible();
    await expect.element(page.getByRole("alert")).toHaveTextContent(receivedError);
    expect(getSettings).toHaveBeenCalledTimes(1);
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

    await renderSettings();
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
    await page.getByRole("switch", { name: "Enable Mac global dictation" }).click();
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
    await expect
      .element(page.getByText("Press the shortcut to start, and again to stop."))
      .toBeVisible();
    expect(document.querySelector('[data-slot="settings-nested"]')?.closest("[inert]")).toBe(null);

    await expect.element(page.getByText("⌘⇧ + one key", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Change", exact: true }).click();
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
});
