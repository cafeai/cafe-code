import {
  ProviderDriverKind,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@cafecode/contracts";
import { createContext, createElement, useContext, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const radioGroupState = vi.hoisted(() => ({
  captured: [] as Array<{
    value: string;
    onValueChange: (value: string) => void;
  }>,
}));

const RadioValueContext = createContext<string | undefined>(undefined);

vi.mock("../ui/menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  MenuDivider: () => createElement("hr"),
  MenuGroup: ({ children }: { children?: ReactNode }) =>
    createElement("div", { role: "group" }, children),
  MenuItem: ({ children, title }: { children?: ReactNode; title?: string }) =>
    createElement("div", { role: "menuitem", title }, children),
  MenuPopup: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  MenuSeparator: () => createElement("hr"),
  MenuRadioGroup: ({
    children,
    value,
    onValueChange,
  }: {
    children?: ReactNode;
    value?: string;
    onValueChange?: (value: string) => void;
  }) => {
    if (onValueChange) {
      radioGroupState.captured.push({ value: value ?? "", onValueChange });
    }
    return createElement(
      RadioValueContext.Provider,
      { value },
      createElement("div", { role: "radiogroup", "data-value": value }, children),
    );
  },
  MenuRadioItem: ({
    children,
    value,
    title,
  }: {
    children?: ReactNode;
    value: string;
    title?: string;
  }) => {
    const selected = useContext(RadioValueContext);
    return createElement(
      "div",
      {
        role: "menuitemradio",
        "data-value": value,
        "aria-checked": String(selected === value),
        title,
      },
      children,
    );
  },
  MenuTrigger: ({ children }: { children?: ReactNode }) =>
    createElement("button", { type: "button" }, children),
}));

import { TraitsPicker } from "./TraitsPicker";

const codexServiceTierDescriptor = {
  id: "serviceTier",
  label: "Service tier",
  type: "select" as const,
  options: [
    { id: "default", label: "Standard" },
    { id: "priority", label: "Fast" },
    { id: "ultrafast", label: "Ultra fast" },
  ],
};

const codexModels: ServerProviderModel[] = [
  {
    slug: "sol",
    name: "Sol",
    isCustom: false,
    capabilities: {
      optionDescriptors: [codexServiceTierDescriptor],
    },
  },
];

const claudeModels: ServerProviderModel[] = [
  {
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          currentValue: "max",
          options: [{ id: "max", label: "Max", isDefault: true }],
        },
        {
          id: "ultracode",
          label: "Ultracode",
          type: "boolean",
          description:
            "Native workflow orchestration. May use substantially more tokens and agents; native eligibility and tool approvals apply.",
        },
      ],
    },
  },
];

function renderCodex(
  options?: readonly ProviderOptionSelection[],
  catalogue: readonly ServerProviderModel[] = codexModels,
) {
  radioGroupState.captured = [];
  const onModelOptionsChange = vi.fn();
  const onPromptChange = vi.fn();
  const html = renderToStaticMarkup(
    createElement(TraitsPicker, {
      provider: ProviderDriverKind.make("codex"),
      models: catalogue,
      model: "sol",
      prompt: "",
      onPromptChange,
      modelOptions: options,
      onModelOptionsChange,
    }),
  );
  return {
    html,
    onModelOptionsChange,
    onPromptChange,
    groups: radioGroupState.captured,
  };
}

function renderClaude(options?: readonly ProviderOptionSelection[]) {
  radioGroupState.captured = [];
  const onModelOptionsChange = vi.fn();
  const onPromptChange = vi.fn();
  const html = renderToStaticMarkup(
    createElement(TraitsPicker, {
      provider: ProviderDriverKind.make("claudeAgent"),
      models: claudeModels,
      model: "claude-opus-5-5",
      prompt: "",
      onPromptChange,
      modelOptions: options,
      onModelOptionsChange,
    }),
  );
  return {
    html,
    onModelOptionsChange,
    onPromptChange,
    groups: radioGroupState.captured,
  };
}

describe("advertised Codex service tier selector", () => {
  it("does not choose a paid tier on mount and preserves the exact selected id", () => {
    const { html, onModelOptionsChange, groups } = renderCodex();
    expect(onModelOptionsChange).not.toHaveBeenCalled();
    expect(html).toContain("Model settings");
    expect(html).toContain('data-value="default" aria-checked="true"');
    groups[0]!.onValueChange("ultrafast");
    expect(onModelOptionsChange).toHaveBeenLastCalledWith([
      { id: "serviceTier", value: "ultrafast" },
    ]);
  });

  it("shows legacy Fast as its same tier and permits explicit Standard despite cached promptInjectedValues", () => {
    const { onModelOptionsChange, onPromptChange, groups } = renderCodex(
      [{ id: "fastMode", value: true }],
      [
        {
          ...codexModels[0]!,
          capabilities: {
            optionDescriptors: [
              {
                ...codexServiceTierDescriptor,
                promptInjectedValues: ["default"],
              },
            ],
          },
        },
      ],
    );
    expect(groups[0]!.value).toBe("priority");
    groups[0]!.onValueChange("default");
    expect(onModelOptionsChange).toHaveBeenLastCalledWith([
      { id: "serviceTier", value: "default" },
    ]);
    expect(onPromptChange).not.toHaveBeenCalled();
  });

  it("keeps a removed tier visibly unavailable until the user changes it", () => {
    const { html, onModelOptionsChange, groups } = renderCodex([
      { id: "serviceTier", value: "removed-tier" },
    ]);
    expect(html).toContain("Model settings");
    expect(html).toContain(
      '<p role="status" class="px-2 pb-1.5 text-destructive-foreground text-xs">This saved tier is unavailable. Choose an available tier before sending.</p>',
    );
    expect(onModelOptionsChange).not.toHaveBeenCalled();
    groups[0]!.onValueChange("priority");
    expect(onModelOptionsChange).toHaveBeenLastCalledWith([
      { id: "serviceTier", value: "priority" },
    ]);
  });

  it("keeps exact Fast usable with its owning legacy catalogue without rewriting the selection", () => {
    const { html, onModelOptionsChange, groups } = renderCodex(
      [{ id: "serviceTier", value: "priority" }],
      [
        {
          ...codexModels[0]!,
          capabilities: {
            optionDescriptors: [{ id: "fastMode", label: "Fast Mode", type: "boolean" }],
          },
        },
      ],
    );
    expect(onModelOptionsChange).not.toHaveBeenCalled();
    expect(html).toContain('data-value="priority" aria-checked="true"');
    groups[0]!.onValueChange("default");
    expect(onModelOptionsChange).toHaveBeenLastCalledWith([
      { id: "serviceTier", value: "default" },
    ]);
  });
});

describe("advertised native Claude Ultracode selector", () => {
  it("keeps the usage caution as the Ultracode tooltip, preserves Max, and supports On/Off/Native default", () => {
    const caution =
      "Native workflow orchestration. May use substantially more tokens and agents; native eligibility and tool approvals apply.";

    const initial = renderClaude();
    expect(initial.html).toContain("Max");
    expect(initial.html).toContain(`title="${caution}"`);
    expect(initial.html).not.toContain(`>${caution}<`);
    expect(initial.html).toContain('data-value="providerDefault" aria-checked="true"');
    expect(initial.onModelOptionsChange).not.toHaveBeenCalled();

    initial.groups[1]!.onValueChange("on");
    expect(initial.onModelOptionsChange).toHaveBeenLastCalledWith([
      { id: "effort", value: "max" },
      { id: "ultracode", value: true },
    ]);
    expect(initial.onPromptChange).not.toHaveBeenCalled();

    const active = renderClaude([{ id: "ultracode", value: true }]);
    active.groups[1]!.onValueChange("off");
    expect(active.onModelOptionsChange).toHaveBeenLastCalledWith([
      { id: "effort", value: "max" },
      { id: "ultracode", value: false },
    ]);
    expect(active.onPromptChange).not.toHaveBeenCalled();

    active.groups[1]!.onValueChange("providerDefault");
    expect(active.onModelOptionsChange).toHaveBeenLastCalledWith([{ id: "effort", value: "max" }]);
    expect(active.onPromptChange).not.toHaveBeenCalled();
  });
});
