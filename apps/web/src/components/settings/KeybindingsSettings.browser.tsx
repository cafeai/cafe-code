import "../../index.css";

import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";

import { selectWorkspaceEnvironment } from "../../environments/workspace";
import {
  __resetDeviceKeybindingsForTests,
  DEVICE_KEYBINDINGS_STORAGE_KEY,
  upsertDeviceKeybinding,
} from "../../hooks/deviceKeybindingsState";
import { resetServerStateForTests } from "../../rpc/serverState";
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";

describe("KeybindingsSettingsPanel", () => {
  const originalLocale = getUiLocale();
  const originalDesktopBridge = window.desktopBridge;
  let closeFixture: (() => Promise<void>) | null = null;

  function keybindingsFixture(context: Pick<TestContext, "signal" | "onTestFinished">) {
    const fixture = createScopedBrowserRender(context);
    closeFixture = fixture.cleanup;
    return fixture;
  }

  beforeEach(() => {
    setUiLocale("en");
    selectWorkspaceEnvironment(null);
    resetServerStateForTests();
    window.localStorage.removeItem(DEVICE_KEYBINDINGS_STORAGE_KEY);
    __resetDeviceKeybindingsForTests();
    Reflect.deleteProperty(window, "desktopBridge");
  });

  afterEach(async () => {
    await closeFixture?.();
    closeFixture = null;
    selectWorkspaceEnvironment(null);
    resetServerStateForTests();
    window.localStorage.removeItem(DEVICE_KEYBINDINGS_STORAGE_KEY);
    __resetDeviceKeybindingsForTests();
    document.body.innerHTML = "";
    if (originalDesktopBridge) window.desktopBridge = originalDesktopBridge;
    else Reflect.deleteProperty(window, "desktopBridge");
    setUiLocale(originalLocale);
  });

  it("resets customized commands by removing custom rules, restoring all defaults and preserving unrelated overrides", async (context) => {
    const fixture = keybindingsFixture(context);
    await fixture.run(() => upsertDeviceKeybinding({ command: "chat.new", key: "mod+alt+n" }));
    await fixture.run(() => upsertDeviceKeybinding({ command: "chat.new", key: "Alt+Mod+P" }));
    await fixture.run(() =>
      upsertDeviceKeybinding({
        command: "composer.submit",
        key: "mod+alt+enter",
        when: "commandPaletteOpen",
      }),
    );
    await fixture.run(() =>
      upsertDeviceKeybinding({ command: "commandPalette.toggle", key: "mod+j" }),
    );

    await fixture.render(<KeybindingsSettingsPanel />);

    const chatNewActions = page.getByRole("button", { name: "Actions for Chat: New" }).first();
    await expect.element(chatNewActions).toBeVisible();
    await fixture.run(() => chatNewActions.click());
    await fixture.run(() =>
      page.getByRole("menuitem", { name: "Reset to default", exact: true }).click(),
    );

    await vi.waitFor(() => {
      const persisted = JSON.parse(
        window.localStorage.getItem(DEVICE_KEYBINDINGS_STORAGE_KEY) ?? "[]",
      ) as Array<{ command: string; key: string; when?: string }>;
      expect(persisted.filter((rule) => rule.command === "chat.new")).toEqual([]);
      expect(persisted).toContainEqual({ command: "commandPalette.toggle", key: "mod+j" });
    });

    expect(
      document.querySelectorAll('button[aria-label="Edit shortcut for Chat: New"]'),
    ).toHaveLength(2);
    expect(document.querySelectorAll('button[aria-label="Actions for Chat: New"]')).toHaveLength(0);

    await fixture.run(() =>
      page.getByRole("button", { name: "Actions for Composer: Submit / Queue Follow-Up" }).click(),
    );
    await fixture.run(() =>
      page.getByRole("menuitem", { name: "Reset to default", exact: true }).click(),
    );

    await vi.waitFor(() => {
      const persisted = JSON.parse(
        window.localStorage.getItem(DEVICE_KEYBINDINGS_STORAGE_KEY) ?? "[]",
      ) as Array<{ command: string; key: string; when?: string }>;
      expect(persisted).toEqual([{ command: "commandPalette.toggle", key: "mod+j" }]);
    });
    await expect
      .element(
        page.getByRole("button", {
          name: "Edit when clause for Composer: Submit / Queue Follow-Up",
        }),
      )
      .toHaveTextContent("composerFocused");
  });

  it("keeps conflict detection active against commands hidden by the search filter", async (context) => {
    const fixture = keybindingsFixture(context);
    await fixture.render(<KeybindingsSettingsPanel />);

    await fixture.run(() =>
      page.getByRole("button", { name: "Search keybindings", exact: true }).click(),
    );
    await fixture.run(() =>
      page.getByRole("textbox", { name: "Search keybindings", exact: true }).fill("Palette"),
    );

    await expect
      .element(page.getByRole("button", { name: "Edit shortcut for Command Palette: Toggle" }))
      .toBeVisible();
    expect(document.querySelector('button[aria-label="Edit shortcut for Chat: New"]')).toBeNull();

    await fixture.run(() =>
      page.getByRole("button", { name: "Edit shortcut for Command Palette: Toggle" }).click(),
    );
    const editInput = page.getByRole("textbox", {
      name: "Keybinding for Command Palette: Toggle",
    });
    await expect.element(editInput).toBeVisible();
    const modKeyChord = navigator.platform.toLowerCase().includes("mac")
      ? "{Meta>}n{/Meta}"
      : "{Control>}n{/Control}";
    await fixture.run(() => userEvent.keyboard(modKeyChord));

    await expect.element(page.getByLabelText("Conflicts with Chat: New.")).toBeVisible();

    await fixture.run(() =>
      page.getByRole("button", { name: "Add keybinding", exact: true }).click(),
    );
    const newInput = page.getByRole("textbox", { name: "Keybinding for new keybinding" });
    await fixture.run(() => newInput.click());
    await fixture.run(() => userEvent.keyboard(modKeyChord));
    expect(document.querySelectorAll('[aria-label="Conflicts with Chat: New."]')).toHaveLength(2);
  });

  it("re-enables Save after closing the When popover with a discarded invalid expression without allowing invalid saves while open", async (context) => {
    const fixture = keybindingsFixture(context);
    await fixture.render(<KeybindingsSettingsPanel />);

    await fixture.run(() =>
      page.getByRole("button", { name: "Edit shortcut for Command Palette: Toggle" }).click(),
    );
    const keyInput = page.getByRole("textbox", {
      name: "Keybinding for Command Palette: Toggle",
    });
    await expect.element(keyInput).toBeVisible();
    const modJChord = navigator.platform.toLowerCase().includes("mac")
      ? "{Meta>}j{/Meta}"
      : "{Control>}j{/Control}";
    await fixture.run(() => userEvent.keyboard(modJChord));

    const saveButton = page.getByRole("button", { name: "Save", exact: true });
    await expect.element(saveButton).toBeEnabled();

    const whenTrigger = page.getByRole("button", {
      name: "Edit when clause for Command Palette: Toggle",
    });
    await fixture.run(() => whenTrigger.click());
    const whenInput = page.getByRole("textbox", { name: "When expression", exact: true });
    await expect.element(whenInput).toBeVisible();
    await fixture.run(() => whenInput.fill("composerFocused &&"));

    await expect
      .element(page.getByText("Use variables with !, &&, ||, and parentheses."))
      .toBeVisible();
    await expect.element(saveButton).toBeDisabled();

    await fixture.run(() => userEvent.keyboard("{Escape}"));
    await expect.element(whenInput).not.toBeInTheDocument();
    await expect.element(whenTrigger).toHaveTextContent("Always");

    await expect.element(saveButton).toBeEnabled();
    await fixture.run(() => saveButton.click());

    await vi.waitFor(() => {
      const persisted = JSON.parse(
        window.localStorage.getItem(DEVICE_KEYBINDINGS_STORAGE_KEY) ?? "[]",
      ) as Array<{ command: string; key: string; when?: string }>;
      expect(persisted).toEqual([{ command: "commandPalette.toggle", key: "mod+j" }]);
    });
  });
});
