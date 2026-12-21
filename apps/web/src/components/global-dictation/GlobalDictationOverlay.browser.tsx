import type { DesktopBridge, GlobalDictationEvent } from "@cafecode/contracts";
import {
  DICTATION_REWRITE_INSTRUCTIONS_MAX_CHARS,
  type DictationRewriteTextInput,
} from "@cafecode/contracts";
import { setUiLocale, uiText } from "@cafecode/shared/i18n";
import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const capture = vi.hoisted(() => ({
  cancel: vi.fn(),
  finalize: vi.fn(async () => undefined),
  start: vi.fn(),
  wait: vi.fn(async () => undefined),
}));
vi.mock("~/dictation/realtimeTranscription", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/dictation/realtimeTranscription")>()),
  startRealtimeTranscription: capture.start,
}));
vi.mock("~/globalDictation/waitForEnvironment", () => ({
  waitForDictationEnvironmentReady: capture.wait,
}));
vi.mock("~/environments/runtime", () => ({
  getPrimaryEnvironmentConnection: () => ({
    client: { dictation: { createClientSecret: vi.fn() } },
  }),
}));

import { GlobalDictationApp } from "~/globalDictation/entry";
import {
  GlobalDictationInsertError,
  GlobalDictationOverlay,
  type GlobalDictationOverlayProps,
  type GlobalDictationVoiceCommandControl,
} from "./GlobalDictationOverlay";

function props(overrides: Partial<GlobalDictationOverlayProps> = {}): GlobalDictationOverlayProps {
  return {
    sessionId: "session-one",
    phase: "review",
    transcript: "Hello, WORLD!",
    onStopRecording: vi.fn(),
    onCancel: vi.fn(),
    onCopy: vi.fn(),
    onSave: vi.fn(),
    onInsert: vi.fn(),
    ...overrides,
  };
}

describe("GlobalDictationOverlay", () => {
  it("keeps an approved rewrite pending across a language switch and renders its result in the current language", async () => {
    setUiLocale("en");
    let finish: (value: string) => void = () => undefined;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    let signal: AbortSignal | undefined;
    const rewriteText = vi.fn((_input: DictationRewriteTextInput, value: AbortSignal) => {
      signal = value;
      return pending;
    });
    const screen = await render(
      <GlobalDictationOverlay {...props({ rewriteText, formalConsentGranted: true })} />,
    );
    try {
      await page.getByRole("button", { name: "Formal", exact: true }).click();
      expect(rewriteText).toHaveBeenCalledOnce();
      setUiLocale("ko");
      await expect
        .element(
          page.getByText(uiText("Refining your draft…", undefined, undefined, "ko"), {
            exact: true,
          }),
        )
        .toBeInTheDocument();
      expect(signal?.aborted).toBe(false);
      finish("The approved rewritten draft.");
      await expect
        .element(
          page.getByRole("textbox", {
            name: uiText("Editable draft", undefined, undefined, "ko"),
            exact: true,
          }),
        )
        .toHaveValue("The approved rewritten draft.");
      await expect
        .element(
          page.getByText(
            uiText(
              "{value0} draft ready.",
              { value0: uiText("Formal", undefined, undefined, "ko") },
              undefined,
              "ko",
            ),
            { exact: true },
          ),
        )
        .toBeInTheDocument();
      expect(rewriteText).toHaveBeenCalledOnce();
    } finally {
      await screen.unmount();
      setUiLocale("en");
    }
  });
  it("keeps the draft and warns against duplicate writes after an uncertain insert", async () => {
    const onCopy = vi.fn();
    const onInsert = vi.fn(async () => {
      throw new GlobalDictationInsertError("insertion_uncertain");
    });
    const screen = await render(<GlobalDictationOverlay {...props({ onInsert, onCopy })} />);
    try {
      await page.getByRole("button", { name: "Insert", exact: true }).click();
      await expect.element(page.getByText(/may have reached the original app/)).toBeInTheDocument();
      await expect
        .element(page.getByText(/will not repeat the write automatically/))
        .toBeInTheDocument();
      expect(document.body.textContent).not.toContain("Nothing was inserted");
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("Hello, WORLD!");
      expect(onInsert).toHaveBeenCalledOnce();
      expect(onCopy).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("hides private insertion details in an unclassified exception", async () => {
    const onInsert = vi.fn(async () => {
      throw new Error("private target text and path");
    });
    const screen = await render(<GlobalDictationOverlay {...props({ onInsert })} />);
    try {
      await page.getByRole("button", { name: "Insert", exact: true }).click();
      await expect
        .element(page.getByText(/Could not insert. Your draft is unchanged/))
        .toBeInTheDocument();
      expect(document.body.textContent).not.toContain("private target text and path");
      expect(onInsert).toHaveBeenCalledOnce();
    } finally {
      await screen.unmount();
    }
  });

  it("does not replace manual edits silently when a style or reset is selected", async () => {
    const screen = await render(<GlobalDictationOverlay {...props()} />);
    try {
      const draft = page.getByRole("textbox", { name: "Editable draft" });
      await draft.fill("Important manually edited text");
      await page.getByRole("button", { name: "lowercase", exact: true }).click();
      await expect.element(draft).toHaveValue("Important manually edited text");
      await expect.element(page.getByText(/replaces your manual edits/)).toBeInTheDocument();
      await page.getByRole("button", { name: "Keep edits" }).click();
      await expect.element(draft).toHaveValue("Important manually edited text");
      await page.getByRole("button", { name: "lowercase", exact: true }).click();
      await page.getByRole("button", { name: "Replace draft" }).click();
      await expect.element(draft).toHaveValue("hello, world!");
      await page.getByRole("button", { name: "no punctuation", exact: true }).click();
      await expect.element(draft).toHaveValue("Hello WORLD");
    } finally {
      await screen.unmount();
    }
  });

  it("asks before closing a nonempty review draft from either close control", async () => {
    const onCancel = vi.fn();
    const screen = await render(<GlobalDictationOverlay {...props({ onCancel })} />);
    try {
      await page.getByRole("button", { name: "Close dictation" }).click();
      expect(onCancel).not.toHaveBeenCalled();
      await expect.element(page.getByText(/Discard this draft/)).toBeInTheDocument();
      await page.getByRole("button", { name: "Keep drafting" }).click();
      await page.getByRole("button", { name: "Cancel" }).click();
      expect(onCancel).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Discard draft" }).click();
      expect(onCancel).toHaveBeenCalledOnce();
    } finally {
      await screen.unmount();
    }
  });

  it("requires explicit cost/privacy consent before requesting a formal rewrite", async () => {
    const rewriteText = vi.fn(
      async (_request: DictationRewriteTextInput, _signal: AbortSignal) => "Greetings, world.",
    );
    const screen = await render(<GlobalDictationOverlay {...props({ rewriteText })} />);
    try {
      await page.getByRole("button", { name: "Formal" }).click();
      expect(rewriteText).not.toHaveBeenCalled();
      await expect.element(page.getByText(/additional API credits/)).toBeInTheDocument();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("Greetings, world.");
      expect(rewriteText).toHaveBeenCalledOnce();
      expect(rewriteText.mock.calls[0]?.[0]).toEqual({
        text: "Hello, WORLD!",
        style: "formal",
        consent: true,
      });
    } finally {
      await screen.unmount();
    }
  });

  it("retains the original draft and hides raw provider error text when rewriting fails", async () => {
    const rewriteText = vi.fn(async () => {
      throw new Error("private upstream response with secret text");
    });
    const screen = await render(<GlobalDictationOverlay {...props({ rewriteText })} />);
    try {
      await page.getByRole("button", { name: "Formal" }).click();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("Hello, WORLD!");
      await expect.element(page.getByText(/could not finish/)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("private upstream response");
    } finally {
      await screen.unmount();
    }
  });

  it("keeps a manual edit when a late formal rewrite resolves", async () => {
    const pending: { finish?: (result: string) => void } = {};
    const rewriteText = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          pending.finish = resolve;
        }),
    );
    const screen = await render(<GlobalDictationOverlay {...props({ rewriteText })} />);
    try {
      await page.getByRole("button", { name: "Formal" }).click();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      const draft = page.getByRole("textbox", { name: "Editable draft" });
      await draft.fill("My newer manual edit");
      pending.finish?.("This late response must be discarded.");
      await expect.element(draft).toHaveValue("My newer manual edit");
    } finally {
      await screen.unmount();
    }
  });

  it("parses finalized style audio only after arming the separate command mic", async () => {
    const onStart = vi.fn();
    const onStop = vi.fn();
    const voiceCommand: GlobalDictationVoiceCommandControl = {
      phase: "idle",
      result: { id: "stale", transcript: "style formal" },
      onStart,
      onStop,
    };
    const initial = props({ voiceCommand });
    const screen = await render(<GlobalDictationOverlay {...initial} />);
    try {
      const draft = page.getByRole("textbox", { name: "Editable draft" });
      await expect.element(draft).toHaveValue("Hello, WORLD!");
      await page.getByRole("button", { name: "Start voice style command" }).click();
      expect(onStart).toHaveBeenCalledOnce();
      await expect.element(draft).toHaveValue("Hello, WORLD!");
      await screen.rerender(
        <GlobalDictationOverlay
          {...props({
            voiceCommand: {
              ...voiceCommand,
              result: { id: "new", transcript: "Style lowercase." },
            },
          })}
        />,
      );
      await expect.element(draft).toHaveValue("hello, world!");
      await expect
        .element(page.getByRole("button", { name: "Start voice style command" }))
        .toHaveAttribute("aria-pressed", "false");
    } finally {
      await screen.unmount();
    }
  });

  it("disarms after command stop fails and ignores a late result", async () => {
    const fail = vi.fn(async () => {
      throw new Error("private capture failure");
    });
    const voiceCommand: GlobalDictationVoiceCommandControl = {
      phase: "idle",
      onStart: vi.fn(),
      onStop: fail,
    };
    const screen = await render(<GlobalDictationOverlay {...props({ voiceCommand })} />);
    try {
      await page.getByRole("button", { name: "Start voice style command" }).click();
      await page.getByRole("button", { name: "Stop voice style command" }).click();
      await expect
        .element(page.getByText(/command microphone could not finish/))
        .toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Start voice style command" }))
        .toHaveAttribute("aria-pressed", "false");
      await screen.rerender(
        <GlobalDictationOverlay
          {...props({
            voiceCommand: {
              ...voiceCommand,
              result: { id: "late-failed", transcript: "style lowercase" },
            },
          })}
        />,
      );
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("Hello, WORLD!");
      expect(document.body.textContent).not.toContain("private capture failure");
    } finally {
      await screen.unmount();
    }
  });

  it("fences a late custom rewrite when Copy exports the reviewed draft", async () => {
    const pending: { rewrite?: (value: string) => void; action?: () => void } = {};
    const action = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          pending.action = resolve;
        }),
    );
    const rewriteText = vi.fn(
      (_request: DictationRewriteTextInput, _signal: AbortSignal) =>
        new Promise<string>((resolve) => {
          pending.rewrite = resolve;
        }),
    );
    const screen = await render(
      <GlobalDictationOverlay {...props({ rewriteText, onCopy: action })} />,
    );
    try {
      await page.getByRole("button", { name: "Custom", exact: true }).click();
      await page.getByRole("textbox", { name: "Custom style instructions" }).fill("Warm.");
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      await page.getByRole("button", { name: "Copy", exact: true }).click();
      expect(action).toHaveBeenCalledExactlyOnceWith("Hello, WORLD!");
      expect(rewriteText.mock.calls[0]?.[1].aborted).toBe(true);
      await expect
        .element(page.getByRole("button", { name: "Formal", exact: true }))
        .toBeDisabled();
      await expect.element(page.getByRole("button", { name: "Apply custom style" })).toBeDisabled();
      pending.rewrite?.("A stale rewrite that was never exported.");
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("Hello, WORLD!");
      pending.action?.();
      await expect.element(page.getByRole("button", { name: "Formal", exact: true })).toBeEnabled();
    } finally {
      pending.rewrite?.("Ignored after unmount.");
      pending.action?.();
      await screen.unmount();
    }
  });

  it("revokes pending custom consent when Insert exports the draft", async () => {
    const action = vi.fn();
    const rewriteText = vi.fn(async () => "Must not run.");
    const screen = await render(
      <GlobalDictationOverlay {...props({ rewriteText, onInsert: action })} />,
    );
    try {
      await page.getByRole("button", { name: "Custom", exact: true }).click();
      await page.getByRole("textbox", { name: "Custom style instructions" }).fill("Warm.");
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await expect
        .element(page.getByRole("button", { name: "Allow & rewrite" }))
        .toBeInTheDocument();
      await page.getByRole("button", { name: "Insert", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "Allow & rewrite" }))
        .not.toBeInTheDocument();
      expect(action).toHaveBeenCalledExactlyOnceWith("Hello, WORLD!");
      expect(rewriteText).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("disarms a spoken style before exporting and ignores its late result", async () => {
    const voiceCommand: GlobalDictationVoiceCommandControl = {
      phase: "idle",
      onStart: vi.fn(),
      onStop: vi.fn(),
    };
    const rewriteText = vi.fn(async () => "Must not run.");
    const initial = props({ voiceCommand, rewriteText, formalConsentGranted: true });
    const screen = await render(<GlobalDictationOverlay {...initial} />);
    try {
      await page.getByRole("button", { name: "Start voice style command" }).click();
      await page.getByRole("button", { name: "Copy", exact: true }).click();
      await screen.rerender(
        <GlobalDictationOverlay
          {...initial}
          voiceCommand={{ ...voiceCommand, phase: "finalizing" }}
        />,
      );
      await expect
        .element(page.getByRole("button", { name: "Start voice style command" }))
        .toBeDisabled();
      await screen.rerender(
        <GlobalDictationOverlay
          {...initial}
          voiceCommand={{
            ...voiceCommand,
            result: { id: "late-export", transcript: "style formal" },
          }}
        />,
      );
      expect(voiceCommand.onStop).toHaveBeenCalledOnce();
      expect(initial.onCopy).toHaveBeenCalledExactlyOnceWith("Hello, WORLD!");
      expect(rewriteText).not.toHaveBeenCalled();
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("Hello, WORLD!");
    } finally {
      await screen.unmount();
    }
  });

  it("ignores a previous command's late start failure after a new command is armed", async () => {
    const pending: { fail?: (error: Error) => void } = {};
    const onStart = vi.fn<() => void | Promise<void>>().mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          pending.fail = reject;
        }),
    );
    const voiceCommand: GlobalDictationVoiceCommandControl = {
      phase: "idle",
      onStart,
      onStop: vi.fn(),
    };
    const initial = props({ voiceCommand });
    const screen = await render(<GlobalDictationOverlay {...initial} />);
    try {
      await page.getByRole("button", { name: "Start voice style command" }).click();
      await screen.rerender(
        <GlobalDictationOverlay
          {...initial}
          voiceCommand={{
            ...voiceCommand,
            result: { id: "first-final", transcript: "cancel command" },
          }}
        />,
      );
      await page.getByRole("button", { name: "Start voice style command" }).click();
      pending.fail?.(new Error("obsolete start failure"));
      await expect
        .element(page.getByRole("button", { name: "Stop voice style command" }))
        .toHaveAttribute("aria-pressed", "true");
      await screen.rerender(
        <GlobalDictationOverlay
          {...initial}
          voiceCommand={{
            ...voiceCommand,
            result: { id: "second-final", transcript: "style lowercase" },
          }}
        />,
      );
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("hello, world!");
      expect(document.body.textContent).not.toContain("could not finish");
    } finally {
      pending.fail?.(new Error("cancelled test"));
      await screen.unmount();
    }
  });

  it("reviews a spoken custom style before Apply and separate privacy consent", async () => {
    const rewriteText = vi.fn(
      async (_request: DictationRewriteTextInput, _signal: AbortSignal) => "A warm, concise draft.",
    );
    const onInsert = vi.fn();
    const onCopy = vi.fn();
    const onSave = vi.fn();
    const voiceCommand: GlobalDictationVoiceCommandControl = {
      phase: "idle",
      onStart: vi.fn(),
      onStop: vi.fn(),
      result: { id: "stale-custom", transcript: "style old instructions" },
    };
    const initial = props({
      rewriteText,
      formalConsentGranted: true,
      voiceCommand,
      onInsert,
      onCopy,
      onSave,
    });
    const screen = await render(<GlobalDictationOverlay {...initial} />);
    try {
      await expect
        .element(page.getByRole("textbox", { name: "Custom style instructions" }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Start voice style command" }).click();
      await screen.rerender(
        <GlobalDictationOverlay
          {...initial}
          voiceCommand={{
            ...voiceCommand,
            result: {
              id: "fresh-custom",
              transcript: "Style Warm and concise. Keep NASA uppercase.",
            },
          }}
        />,
      );
      await expect
        .element(page.getByRole("textbox", { name: "Custom style instructions" }))
        .toHaveValue("Warm and concise. Keep NASA uppercase.");
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("Hello, WORLD!");
      expect(rewriteText).not.toHaveBeenCalled();
      expect(onInsert).not.toHaveBeenCalled();
      expect(onCopy).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Apply custom style" }).click();
      expect(rewriteText).not.toHaveBeenCalled();
      await expect
        .element(page.getByText(/original transcript and your style instructions to OpenAI/))
        .toBeInTheDocument();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("A warm, concise draft.");
      expect(rewriteText).toHaveBeenCalledExactlyOnceWith(
        {
          text: "Hello, WORLD!",
          style: "custom",
          instructions: "Warm and concise. Keep NASA uppercase.",
          consent: true,
        },
        expect.any(AbortSignal),
      );
      expect(onInsert).not.toHaveBeenCalled();
      expect(onCopy).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("confirms replacement of manual edits and rewrites from the immutable original", async () => {
    const rewriteText = vi.fn(
      async (_request: DictationRewriteTextInput, _signal: AbortSignal) => "A custom draft.",
    );
    const initial = props({ rewriteText });
    const screen = await render(<GlobalDictationOverlay {...initial} />);
    try {
      await page.getByRole("textbox", { name: "Editable draft" }).fill("My manual revision");
      await screen.rerender(
        <GlobalDictationOverlay {...initial} transcript="A late transcript must be ignored" />,
      );
      await page.getByRole("button", { name: "Custom", exact: true }).click();
      const instructions = page.getByRole("textbox", { name: "Custom style instructions" });
      await expect
        .element(instructions)
        .toHaveAttribute("maxlength", String(DICTATION_REWRITE_INSTRUCTIONS_MAX_CHARS));
      await expect.element(page.getByRole("button", { name: "Apply custom style" })).toBeDisabled();
      await instructions.fill("Keep it short.");
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await expect.element(page.getByText(/replaces your manual edits/)).toBeInTheDocument();
      expect(rewriteText).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Keep edits" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("My manual revision");
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await page.getByRole("button", { name: "Replace draft" }).click();
      expect(rewriteText).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("A custom draft.");
      expect(rewriteText).toHaveBeenCalledExactlyOnceWith(
        { text: "Hello, WORLD!", style: "custom", instructions: "Keep it short.", consent: true },
        expect.any(AbortSignal),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("revokes old consent and ignores a late custom rewrite after instructions change", async () => {
    const completions: Array<(result: string) => void> = [];
    const rewriteText = vi.fn(
      (_request: DictationRewriteTextInput, _signal: AbortSignal) =>
        new Promise<string>((resolve) => completions.push(resolve)),
    );
    const screen = await render(<GlobalDictationOverlay {...props({ rewriteText })} />);
    try {
      await page.getByRole("button", { name: "Custom", exact: true }).click();
      const instructions = page.getByRole("textbox", { name: "Custom style instructions" });
      await instructions.fill("Warm.");
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await instructions.fill("Concise.");
      await expect
        .element(page.getByRole("button", { name: "Allow & rewrite" }))
        .not.toBeInTheDocument();
      expect(rewriteText).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      await instructions.fill("Friendly.");
      expect(rewriteText.mock.calls[0]?.[1].aborted).toBe(true);
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      completions[1]?.("The newer friendly draft.");
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("The newer friendly draft.");
      completions[0]?.("An obsolete concise draft.");
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("The newer friendly draft.");
      expect(rewriteText).toHaveBeenCalledTimes(2);
    } finally {
      await screen.unmount();
    }
  });

  it("does not let a previous session's custom rewrite replace the new draft", async () => {
    const pending: { finish?: (result: string) => void } = {};
    const rewriteText = vi.fn(
      (_request: DictationRewriteTextInput, _signal: AbortSignal) =>
        new Promise<string>((resolve) => {
          pending.finish = resolve;
        }),
    );
    const screen = await render(<GlobalDictationOverlay {...props({ rewriteText })} />);
    try {
      await page.getByRole("button", { name: "Custom", exact: true }).click();
      await page.getByRole("textbox", { name: "Custom style instructions" }).fill("A warm style.");
      await page.getByRole("button", { name: "Apply custom style" }).click();
      await page.getByRole("button", { name: "Allow & rewrite" }).click();
      await screen.rerender(
        <GlobalDictationOverlay
          {...props({ rewriteText, sessionId: "session-two", transcript: "A new original." })}
        />,
      );
      expect(rewriteText.mock.calls[0]?.[1].aborted).toBe(true);
      pending.finish?.("Old session response.");
      await expect
        .element(page.getByRole("textbox", { name: "Editable draft" }))
        .toHaveValue("A new original.");
      await expect
        .element(page.getByRole("textbox", { name: "Custom style instructions" }))
        .not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("rejects a spoken action and never invokes an external action", async () => {
    const onInsert = vi.fn();
    const onCopy = vi.fn();
    const onSave = vi.fn();
    const rewriteText = vi.fn(async () => "Unwanted rewrite");
    const onStart = vi.fn();
    const voiceCommand: GlobalDictationVoiceCommandControl = {
      phase: "idle",
      onStart,
      onStop: vi.fn(),
    };
    const screen = await render(
      <GlobalDictationOverlay
        {...props({ voiceCommand, onInsert, onCopy, onSave, rewriteText })}
      />,
    );
    try {
      await page.getByRole("button", { name: "Start voice style command" }).click();
      await screen.rerender(
        <GlobalDictationOverlay
          {...props({
            voiceCommand: {
              ...voiceCommand,
              result: { id: "unsafe", transcript: "style lowercase and insert" },
            },
            onInsert,
            onCopy,
            onSave,
            rewriteText,
          })}
        />,
      );
      await expect.element(page.getByText(/Command not recognized/)).toBeInTheDocument();
      expect(onInsert).not.toHaveBeenCalled();
      expect(onCopy).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
      expect(rewriteText).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
});

describe("global dictation language lifetime", () => {
  it("updates captured native guidance without retiring capture, re-subscribing, or replaying ready", async () => {
    setUiLocale("en");
    const originalBridge = window.desktopBridge;
    const originalTitle = document.title;
    let listener: ((event: GlobalDictationEvent) => void) | undefined;
    const unsubscribe = vi.fn();
    const onEvent = vi.fn((value: (event: GlobalDictationEvent) => void) => {
      listener = value;
      return unsubscribe;
    });
    const action = vi.fn(async () => ({ ok: true }));
    capture.cancel.mockReset();
    capture.start
      .mockReset()
      .mockResolvedValue({ cancel: capture.cancel, stopAndFinalize: capture.finalize });
    window.desktopBridge = {
      onGlobalDictationEvent: onEvent,
      globalDictationAction: action,
    } as unknown as DesktopBridge;
    const screen = await render(<GlobalDictationApp />);
    try {
      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce());
      listener!({
        type: "start",
        sessionId: "synthetic-capture",
        insertAvailable: false,
        guidance: "accessibility_permission_required",
        reason: "Old sender fallback remains opaque.",
      });
      await vi.waitFor(() => expect(capture.start).toHaveBeenCalledOnce());
      const input = capture.start.mock.calls[0]![0] as { signal: AbortSignal };
      await expect
        .element(
          page.getByText(
            uiText(
              "To enable Insert, allow Cafe Code Accessibility in macOS System Settings. You can still Copy or Save.",
            ),
            { exact: true },
          ),
        )
        .toBeInTheDocument();
      for (const locale of ["ja", "ko"] as const) {
        setUiLocale(locale);
        await expect
          .element(
            page.getByText(
              uiText(
                "To enable Insert, allow Cafe Code Accessibility in macOS System Settings. You can still Copy or Save.",
                undefined,
                undefined,
                locale,
              ),
              { exact: true },
            ),
          )
          .toBeInTheDocument();
        expect(document.title).toBe(uiText("Cafe Dictation", undefined, undefined, locale));
        expect(input.signal.aborted).toBe(false);
        expect(capture.cancel).not.toHaveBeenCalled();
        expect(capture.start).toHaveBeenCalledOnce();
        expect(onEvent).toHaveBeenCalledOnce();
        expect(unsubscribe).not.toHaveBeenCalled();
        expect(action).toHaveBeenCalledOnce();
      }
    } finally {
      await screen.unmount();
      expect(capture.cancel).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
      if (originalBridge === undefined) delete window.desktopBridge;
      else window.desktopBridge = originalBridge;
      document.title = originalTitle;
      setUiLocale("en");
    }
  });
});
