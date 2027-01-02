import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { InitializeResponse, SessionConfigOption } from "effect-acp/schema";
import {
  applyGeminiAcpSelection,
  buildGeminiAcpModels,
  geminiApprovalDetail,
  geminiExecuteApprovalDetail,
  matchesGeminiAcpSelection,
  readGeminiAcpTierLabel,
  supportsGeminiSystemPromptAppend,
} from "./GeminiAcpSupport.ts";

type Configs = ReadonlyArray<SessionConfigOption>;
const neon = "gemini-4-neon";
const carbon = "gemini-4-carbon";
const hydrogen = "gemini-4-hydrogen";

function modelSelector(active: string, advertised: ReadonlyArray<string>): SessionConfigOption {
  return {
    id: "provider-model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: active,
    options: [
      {
        group: "gemini-family",
        name: "Gemini",
        options: advertised.map((value) => ({ value, name: value })),
      },
    ],
  };
}

function effortSelector(id: string, currentValue: string, efforts: ReadonlyArray<string>) {
  return {
    id,
    name: "Thinking level",
    category: "thought_level",
    type: "select",
    currentValue,
    options: efforts.map((value) => ({ value, name: value === "native.extra" ? "Extra" : value })),
  } satisfies SessionConfigOption;
}

function fixture(initial: Configs, respond: (id: string, value: string | boolean) => Configs) {
  const calls: Array<readonly [string, string | boolean]> = [];
  let configOptions = initial;
  return {
    calls,
    runtime: {
      getConfigOptions: Effect.sync(() => configOptions),
      setConfigOption: (id: string, value: string | boolean) =>
        Effect.sync(() => {
          calls.push([id, value]);
          configOptions = respond(id, value);
          return { configOptions };
        }),
    },
  };
}

function asInit(agentCapabilities: unknown): InitializeResponse {
  return {
    protocolVersion: 1,
    agentCapabilities,
  } as InitializeResponse;
}

describe("Antigravity ACP permission details", () => {
  it("uses exactly one native command without losing whitespace or invisible characters", () => {
    for (const field of ["CommandLine", "command", "commandLine", "command_line"]) {
      expect(geminiExecuteApprovalDetail({ [field]: "ls", toolSummary: "Other" })).toBe("ls");
      const command = " \ufeffls\u034f\u{e0100}\n ";
      const displayed = geminiExecuteApprovalDetail({ [field]: command });
      expect(displayed).toBe('" \\ufeffls\\u034f\\udb40\\udd00\\n "');
      expect(JSON.parse(displayed ?? "null")).toBe(command);
    }
    expect(geminiExecuteApprovalDetail({ CommandLine: "  ls  " })).toBe('"  ls  "');
  });

  it("refuses ambiguous or incomplete commands and never reads accessors or proxies", () => {
    let reads = 0;
    const getter = () => {
      reads += 1;
      throw new Error("Unexpected native field read");
    };
    for (const input of [
      {},
      { CommandLine: "   " },
      { command: "ls", CommandLine: "pwd" },
      { command: ["echo", "a b"] },
      { command: "echo", args: ["a b"] },
      { executable: "echo", args: ["a b"] },
      Object.create({ command: "ls" }),
      Object.defineProperty({ command: "ls" }, "CommandLine", { get: getter }),
      new Proxy({ command: "ls" }, { getOwnPropertyDescriptor: getter }),
    ]) {
      expect(geminiExecuteApprovalDetail(input)).toBeUndefined();
    }
    // Catching a thrown accessor after executing it would still be unsafe.
    expect(reads).toBe(0);
  });

  it("withholds credential-bearing actions instead of asking for partial consent", () => {
    expect(geminiExecuteApprovalDetail({ CommandLine: "echo [sec:fixture]" })).toBeUndefined();
    expect(geminiExecuteApprovalDetail({ command: "echo Bearer fixture" })).toBeUndefined();
    expect(geminiApprovalDetail("password=fixture")).toBeUndefined();
  });

  it("shows controls, bidi overrides and invisible separators without changing ordinary paths", () => {
    const command = "type C:\\notes\\example.txt";
    expect(geminiApprovalDetail(command)).toBe(command);
    const hidden = command + "\u202e\n\u001b\u0085\u2028\u2029\u{e0001}";
    const displayed = geminiApprovalDetail(hidden);
    expect(displayed).toContain("\\u202e\\n\\u001b\\u0085\\u2028\\u2029\\udb40\\udc01");
    expect(JSON.parse(displayed ?? "null")).toBe(hidden);
    expect(geminiApprovalDetail(displayed)).not.toBe(displayed);
  });

  it("refuses missing or over-budget actions even when escaping causes the overflow", () => {
    expect(geminiApprovalDetail(undefined)).toBeUndefined();
    expect(geminiApprovalDetail("")).toBeUndefined();
    expect(geminiApprovalDetail("x".repeat(4096))).toHaveLength(4096);
    expect(geminiApprovalDetail("x".repeat(4097))).toBeUndefined();
    expect(geminiApprovalDetail("x".repeat(4095) + "\u202e")).toBeUndefined();
  });
});

describe("Antigravity ACP model catalogue and selection", () => {
  it("binds category-free thought selectors without guessing across ambiguous controls", () => {
    const model = modelSelector(neon, [neon, carbon]);
    const current = { ...effortSelector("thought_level", "max", ["none", "max"]), category: null };
    const expected = { model: neon, reasoningEffort: "max" };
    expect(
      buildGeminiAcpModels([model, current])[0]?.capabilities?.optionDescriptors,
    ).toMatchObject([{ id: "reasoningEffort", currentValue: "max" }]);
    expect(matchesGeminiAcpSelection([model, current], expected)).toBe(true);
    expect(matchesGeminiAcpSelection([model], { model: neon })).toBe(true);
    expect(matchesGeminiAcpSelection([model], expected)).toBe(false);
    expect(matchesGeminiAcpSelection([model, { ...current, category: "mode" }], expected)).toBe(
      false,
    );
    expect(
      matchesGeminiAcpSelection([model, current, { ...current, id: "thinking_level" }], expected),
    ).toBe(false);
  });

  it("catalogues only account-advertised models and preserves negotiated values", () => {
    const models = buildGeminiAcpModels(
      [
        modelSelector(neon, [neon, hydrogen, "future-native-model"]),
        effortSelector("thinking_level", "native.extra", ["low", "native.extra"]),
      ],
      { image: true },
    );

    expect(models.map(({ slug }) => slug)).toEqual([neon, hydrogen, "future-native-model"]);
    expect(models[0]?.capabilities).toEqual({
      inputModalities: ["text", "image"],
      optionDescriptors: [
        {
          id: "reasoningEffort",
          type: "select",
          label: "Thinking level",
          options: [
            { id: "low", label: "low" },
            { id: "native.extra", label: "Extra" },
          ],
          currentValue: "native.extra",
        },
      ],
    });
    expect(models[1]?.capabilities?.optionDescriptors?.[0]).toEqual({
      id: "reasoningEffort",
      type: "select",
      label: "Thinking",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra" },
      ],
    });
    expect(models[2]?.capabilities?.optionDescriptors).toEqual([]);
  });

  it("previews Helium's four levels only until its own selector is available", () => {
    const helium = "gemini-helium";
    const advertised = [carbon, helium];
    const [, preview] = buildGeminiAcpModels([modelSelector(carbon, advertised)]);
    expect(preview?.capabilities?.optionDescriptors).toEqual([
      {
        id: "reasoningEffort",
        label: "Thinking",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra" },
        ],
      },
    ]);

    // Rollouts may restrict individual accounts. Live IDs and defaults win.
    const [, live] = buildGeminiAcpModels([
      modelSelector(helium, advertised),
      effortSelector("thinking_level", "high", ["high"]),
    ]);
    expect(live?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      options: [{ id: "high", label: "high" }],
      currentValue: "high",
    });
  });

  it("does not restore undocumented image or reasoning support over an explicit native restriction", () => {
    const [model] = buildGeminiAcpModels(
      [modelSelector(neon, [neon]), effortSelector("thinking_level", "", [])],
      { image: false },
    );
    expect(model?.capabilities).toEqual({
      inputModalities: ["text"],
      optionDescriptors: [],
    });
  });

  it.each(["claude-opus-5-5", "claude-sonnet-5-5"])(
    "offers the Antigravity thinking tiers for %s before it is selected",
    (claudeModel) => {
      // Discovery opens on Gemini Neon, whose Extra option must not leak
      // into the Claude entry. An inactive model inherits the native default.
      const models = buildGeminiAcpModels([
        modelSelector(neon, [neon, claudeModel]),
        effortSelector("thought_level", "xhigh", ["low", "medium", "high", "xhigh"]),
      ]);
      expect(
        models.find(({ slug }) => slug === claudeModel)?.capabilities?.optionDescriptors,
      ).toEqual([
        {
          id: "reasoningEffort",
          type: "select",
          label: "Thinking",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ]);
    },
  );

  it.effect("sets the newly advertised effort after the model acknowledges a switch", () =>
    Effect.gen(function* () {
      const { calls, runtime } = fixture(
        [modelSelector(neon, [neon, carbon]), effortSelector("neon-thinking", "high", ["high"])],
        (id) => [
          modelSelector(carbon, [neon, carbon]),
          effortSelector("carbon-thinking", id === "provider-model" ? "medium" : "low", [
            "low",
            "medium",
          ]),
        ],
      );
      const selected = yield* applyGeminiAcpSelection(runtime, {
        model: carbon,
        options: [{ id: "reasoningEffort", value: "low" }],
      });
      expect(calls).toEqual([
        ["provider-model", carbon],
        ["carbon-thinking", "low"],
      ]);
      expect(selected).toEqual({ model: carbon, reasoningEffort: "low" });
    }),
  );

  it.effect(
    "refuses an effort from the previous model after the new model changes the choices",
    () =>
      Effect.gen(function* () {
        const { calls, runtime } = fixture(
          [
            modelSelector(neon, [neon, carbon]),
            effortSelector("thinking_level", "xhigh", ["xhigh"]),
          ],
          () => [
            modelSelector(carbon, [neon, carbon]),
            effortSelector("thinking_level", "medium", ["low", "medium", "high"]),
          ],
        );
        const result = yield* Effect.result(
          applyGeminiAcpSelection(runtime, {
            model: carbon,
            options: [{ id: "reasoningEffort", value: "xhigh" }],
          }),
        );
        expect(result._tag).toBe("Failure");
        expect(calls).toEqual([["provider-model", carbon]]);
      }),
  );

  it.effect("refuses the unconfirmed model without sending the effort even when offered", () =>
    Effect.gen(function* () {
      const initial = [
        modelSelector(neon, [neon, carbon]),
        effortSelector("thinking_level", "high", ["low", "high"]),
      ];
      const { calls, runtime } = fixture(initial, () => initial);
      const result = yield* Effect.result(
        applyGeminiAcpSelection(runtime, {
          model: carbon,
          options: [{ id: "reasoningEffort", value: "low" }],
        }),
      );
      expect(result._tag).toBe("Failure");
      expect(calls).toEqual([["provider-model", carbon]]);
    }),
  );

  it.effect("refuses an unacknowledged effort", () =>
    Effect.gen(function* () {
      const initial = [
        modelSelector(neon, [neon]),
        effortSelector("thinking_level", "high", ["low", "high"]),
      ];
      const { calls, runtime } = fixture(initial, () => initial);
      const result = yield* Effect.result(
        applyGeminiAcpSelection(runtime, {
          model: neon,
          options: [{ id: "reasoningEffort", value: "low" }],
        }),
      );
      expect(result._tag).toBe("Failure");
      expect(calls).toEqual([["thinking_level", "low"]]);
    }),
  );

  it.effect("refuses a config ID alias that the ACP runtime would normalize", () =>
    Effect.gen(function* () {
      const initial = [
        modelSelector(neon, [neon, carbon]),
        effortSelector(" provider-model ", "high", ["high"]),
      ];
      const { calls, runtime } = fixture(initial, () => initial);
      const error = yield* applyGeminiAcpSelection(runtime, { model: carbon }).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "GeminiAcpSelectionError",
        issue: "The requested model is not advertised by this Antigravity session.",
      });
      expect(calls).toEqual([]);
      expect(buildGeminiAcpModels(initial)).toEqual([]);
    }),
  );

  it.effect("inherits the actual native effort when an otherwise known model is selected", () =>
    Effect.gen(function* () {
      const { calls, runtime } = fixture([modelSelector(neon, [neon, carbon])], () => [
        modelSelector(carbon, [neon, carbon]),
        effortSelector("thinking_level", "native.default", ["native.default"]),
      ]);
      expect(yield* applyGeminiAcpSelection(runtime, { model: carbon })).toEqual({
        model: carbon,
        reasoningEffort: "native.default",
      });
      expect(calls).toEqual([["provider-model", carbon]]);
    }),
  );

  it("qualifies _meta.antigravity.systemPrompt.append only from exact own boolean true", () => {
    expect(
      supportsGeminiSystemPromptAppend(
        asInit({ _meta: { antigravity: { systemPrompt: { append: true } } } }),
      ),
    ).toBe(true);
    expect(
      supportsGeminiSystemPromptAppend(
        asInit({ _meta: { antigravity: { systemPrompt: { append: false } } } }),
      ),
    ).toBe(false);
    expect(
      supportsGeminiSystemPromptAppend(
        asInit({ _meta: { antigravity: { systemPrompt: { append: "true" } } } }),
      ),
    ).toBe(false);
    expect(supportsGeminiSystemPromptAppend(asInit({ _meta: null }))).toBe(false);
    expect(supportsGeminiSystemPromptAppend(asInit(undefined))).toBe(false);

    const inheritedSystemPrompt = Object.create({ append: true });
    expect(
      supportsGeminiSystemPromptAppend(
        asInit({ _meta: { antigravity: { systemPrompt: inheritedSystemPrompt } } }),
      ),
    ).toBe(false);

    let invoked = false;
    const getterSystemPrompt = Object.defineProperty({}, "append", {
      enumerable: true,
      get() {
        invoked = true;
        return true;
      },
    });
    expect(
      supportsGeminiSystemPromptAppend(
        asInit({ _meta: { antigravity: { systemPrompt: getterSystemPrompt } } }),
      ),
    ).toBe(false);
    expect(invoked).toBe(false);
  });

  it("reads _meta.antigravity.tier.name safely from session setup metadata", () => {
    expect(
      readGeminiAcpTierLabel({
        _meta: { antigravity: { tier: { name: "  Google AI Ultra  ", id: "g1-ultra-tier" } } },
      }),
    ).toBe("Google AI Ultra");

    expect(readGeminiAcpTierLabel(undefined)).toBeUndefined();
    expect(readGeminiAcpTierLabel(null)).toBeUndefined();
    expect(readGeminiAcpTierLabel({ _meta: null })).toBeUndefined();
    expect(
      readGeminiAcpTierLabel({ _meta: { antigravity: { tier: { name: "   " } } } }),
    ).toBeUndefined();
    expect(
      readGeminiAcpTierLabel({
        _meta: { antigravity: { tier: { name: "Google\u0007Ultra" } } },
      }),
    ).toBeUndefined();
    expect(
      readGeminiAcpTierLabel({
        _meta: { antigravity: { tier: { name: "x".repeat(97) } } },
      }),
    ).toBeUndefined();

    const inheritedTier = Object.create({ name: "Google AI Ultra" });
    expect(
      readGeminiAcpTierLabel({ _meta: { antigravity: { tier: inheritedTier } } }),
    ).toBeUndefined();

    let invoked = false;
    const getterTier = Object.defineProperty({}, "name", {
      enumerable: true,
      get() {
        invoked = true;
        return "Google AI Ultra";
      },
    });
    expect(
      readGeminiAcpTierLabel({ _meta: { antigravity: { tier: getterTier } } }),
    ).toBeUndefined();
    expect(invoked).toBe(false);

    const proxiedTier = new Proxy({ name: "Google AI Ultra" }, {});
    expect(
      readGeminiAcpTierLabel({ _meta: { antigravity: { tier: proxiedTier } } }),
    ).toBeUndefined();
  });
});
