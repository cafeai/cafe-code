import "../../index.css";

import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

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
    let retired = context.signal.aborted;
    let pending: ReturnType<typeof render> | null = null;
    const inputs = new Set<Promise<unknown>>();
    let closing: Promise<void> | null = null;
    const close = () => {
      retired = true;
      return (closing ??= (async () => {
        await Promise.allSettled(inputs);
        const view = pending ? await pending.catch(() => null) : null;
        if (view) await view.unmount();
      })());
    };
    context.signal.addEventListener(
      "abort",
      () => {
        retired = true;
        void close();
      },
      { once: true },
    );
    context.onTestFinished(close);
    closeFixture = close;

    return {
      async mount() {
        if (retired) throw new Error("Keybindings fixture retired");
        pending = render(<KeybindingsSettingsPanel />);
        const view = await pending;
        if (retired) {
          await close();
          throw new Error("Keybindings fixture retired");
        }
        return view;
      },
      async input<T>(start: () => Promise<T>): Promise<T> {
        if (retired) throw new Error("Keybindings fixture retired");
        const operation = start();
        inputs.add(operation);
        try {
          const result = await operation;
          if (retired) throw new Error("Keybindings fixture retired");
          return result;
        } finally {
          inputs.delete(operation);
        }
      },
    };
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
    await upsertDeviceKeybinding({ command: "chat.new", key: "mod+alt+n" });
    await upsertDeviceKeybinding({ command: "chat.new", key: "mod+alt+p" });
    await upsertDeviceKeybinding({
      command: "composer.submit",
      key: "mod+alt+enter",
      when: "commandPaletteOpen",
    });
    await upsertDeviceKeybinding({ command: "commandPalette.toggle", key: "mod+j" });

    await fixture.mount();

    const chatNewActions = page.getByRole("button", { name: "Actions for Chat: New" }).first();
    await expect.element(chatNewActions).toBeVisible();
    await fixture.input(() => chatNewActions.click());
    await fixture.input(() =>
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

    await fixture.input(() =>
      page.getByRole("button", { name: "Actions for Composer: Submit / Queue Follow-Up" }).click(),
    );
    await fixture.input(() =>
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
    await fixture.mount();

    await fixture.input(() =>
      page.getByRole("button", { name: "Search keybindings", exact: true }).click(),
    );
    await fixture.input(() =>
      page.getByRole("textbox", { name: "Search keybindings", exact: true }).fill("Palette"),
    );

    await expect
      .element(page.getByRole("button", { name: "Edit shortcut for Command Palette: Toggle" }))
      .toBeVisible();
    expect(document.querySelector('button[aria-label="Edit shortcut for Chat: New"]')).toBeNull();

    await fixture.input(() =>
      page.getByRole("button", { name: "Edit shortcut for Command Palette: Toggle" }).click(),
    );
    const editInput = page.getByRole("textbox", {
      name: "Keybinding for Command Palette: Toggle",
    });
    await expect.element(editInput).toBeVisible();
    const modKeyChord = navigator.platform.toLowerCase().includes("mac")
      ? "{Meta>}n{/Meta}"
      : "{Control>}n{/Control}";
    await fixture.input(() => userEvent.keyboard(modKeyChord));

    await expect.element(page.getByLabelText("Conflicts with Chat: New.")).toBeVisible();

    await fixture.input(() =>
      page.getByRole("button", { name: "Add keybinding", exact: true }).click(),
    );
    const newInput = page.getByRole("textbox", { name: "Keybinding for new keybinding" });
    await fixture.input(() => newInput.click());
    await fixture.input(() => userEvent.keyboard(modKeyChord));
    expect(document.querySelectorAll('[aria-label="Conflicts with Chat: New."]')).toHaveLength(2);
  });

  it("re-enables Save after closing the When popover with a discarded invalid expression without allowing invalid saves while open", async (context) => {
    const fixture = keybindingsFixture(context);
    await fixture.mount();

    await fixture.input(() =>
      page.getByRole("button", { name: "Edit shortcut for Command Palette: Toggle" }).click(),
    );
    const keyInput = page.getByRole("textbox", {
      name: "Keybinding for Command Palette: Toggle",
    });
    await expect.element(keyInput).toBeVisible();
    const modJChord = navigator.platform.toLowerCase().includes("mac")
      ? "{Meta>}j{/Meta}"
      : "{Control>}j{/Control}";
    await fixture.input(() => userEvent.keyboard(modJChord));

    const saveButton = page.getByRole("button", { name: "Save", exact: true });
    await expect.element(saveButton).toBeEnabled();

    const whenTrigger = page.getByRole("button", {
      name: "Edit when clause for Command Palette: Toggle",
    });
    await fixture.input(() => whenTrigger.click());
    const whenInput = page.getByRole("textbox", { name: "When expression", exact: true });
    await expect.element(whenInput).toBeVisible();
    await fixture.input(() => whenInput.fill("composerFocused &&"));

    await expect
      .element(page.getByText("Use variables with !, &&, ||, and parentheses."))
      .toBeVisible();
    await expect.element(saveButton).toBeDisabled();

    await fixture.input(() => userEvent.keyboard("{Escape}"));
    await expect.element(whenInput).not.toBeInTheDocument();
    await expect.element(whenTrigger).toHaveTextContent("Always");

    await expect.element(saveButton).toBeEnabled();
    await fixture.input(() => saveButton.click());

    await vi.waitFor(() => {
      const persisted = JSON.parse(
        window.localStorage.getItem(DEVICE_KEYBINDINGS_STORAGE_KEY) ?? "[]",
      ) as Array<{ command: string; key: string; when?: string }>;
      expect(persisted).toEqual([{ command: "commandPalette.toggle", key: "mod+j" }]);
    });
  });
});
