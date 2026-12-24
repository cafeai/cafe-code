import { expect, it, vi } from "vitest";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { cafeSecretReference } from "@cafecode/shared/cafeSecrets";
import {
  makeClaudeSecretHooks,
  mapSecretStrings,
  supportsClaudeSecretHooks,
} from "./claudeHooks.ts";
import type { ThreadSecretsStore } from "./store.ts";
import { secretRunnerInstructions, secretRunnerReminder } from "./instructions.ts";
import { parseSecretRequest } from "./runnerEntry.ts";

const id = "0123456789abcdef0123456789abcdef";
const invocation = "node /owned/bin.mjs --cafe-secret-exec /private/connection.json";
const hookInput = (event: Record<string, unknown>) =>
  ({
    session_id: "native",
    cwd: "/workspace",
    transcript_path: "/private/transcript",
    ...event,
  }) as HookInput;
const options = () => ({ signal: new AbortController().signal });
const make = (
  snapshot = async () => new Map([[id, "synthetic-secret-key"]]),
  isCurrent = () => true,
  version = "2.1.321",
  resuming = false,
) =>
  makeClaudeSecretHooks({
    store: { snapshot } as unknown as ThreadSecretsStore,
    threadId: "chat",
    nativeVersion: version,
    runnerInvocation: invocation,
    resuming,
    isCurrent,
    retire: vi.fn(async () => undefined),
  });

it.each(["2.1.321", "2.1.1", "unknown"])(
  "refreshes the current helper on Claude session/resume and prompt context (%s)",
  async (version) => {
    const snapshot = vi.fn(async () => {
      throw new Error("Synthetic vault outage");
    });
    let current = true;
    const owner = make(snapshot, () => current, version);
    for (const eventName of ["SessionStart", "UserPromptSubmit"] as const) {
      const refresh = owner.hooks[eventName][0]!.hooks[0]!;
      const event = hookInput({
        hook_event_name: eventName,
        source: "resume",
        prompt: "Do not copy this synthetic user prompt into guidance.",
      });
      expect(await refresh(event, undefined, options())).toEqual({
        hookSpecificOutput: {
          hookEventName: eventName,
          additionalContext:
            eventName === "SessionStart"
              ? secretRunnerInstructions(invocation)
              : secretRunnerReminder(invocation),
        },
      });
      const aborted = new AbortController();
      aborted.abort();
      expect(await refresh(event, undefined, { signal: aborted.signal })).toEqual({});
      current = false;
      expect(await refresh(event, undefined, options())).toEqual({});
      current = true;
    }
    owner.retire();
    expect(
      await owner.hooks.SessionStart[0]!.hooks[0]!(
        hookInput({ hook_event_name: "SessionStart", source: "resume" }),
        undefined,
        options(),
      ),
    ).toEqual({});
    expect(snapshot).not.toHaveBeenCalled();
  },
);

it("skips fresh and repeated ordinary prompts, refreshing only at history boundaries or on reference use", async () => {
  const snapshot = vi.fn(async () => new Map<string, string>());
  const owner = make(snapshot);
  const start = (source: string) =>
    owner.hooks.SessionStart[0]!.hooks[0]!(
      hookInput({ hook_event_name: "SessionStart", source }),
      undefined,
      options(),
    );
  const submit = (prompt: string) =>
    owner.hooks.UserPromptSubmit[0]!.hooks[0]!(
      hookInput({ hook_event_name: "UserPromptSubmit", prompt }),
      undefined,
      options(),
    );
  const refreshed = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: secretRunnerReminder(invocation),
    },
  };
  expect(await start("startup")).toEqual({});
  for (let index = 0; index < 10; index++) expect(await submit("Continue")).toEqual({});
  const reminder = refreshed.hookSpecificOutput.additionalContext;
  expect(reminder).toContain(`${invocation} '<JSON request>'`);
  expect(reminder).not.toContain(cafeSecretReference(id));
  expect(reminder.length).toBeLessThan(secretRunnerInstructions(invocation).length);
  expect(await submit(cafeSecretReference(id))).toEqual(refreshed);
  expect(await submit(`Again with ${cafeSecretReference(id)}`)).toEqual(refreshed);
  expect(await submit("Continue")).toEqual({});
  for (const source of ["resume", "compact", "clear", "fork"]) {
    expect(await start(source)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: secretRunnerInstructions(invocation),
      },
    });
    expect(await submit("Continue")).toEqual(refreshed);
    expect(await submit("Continue")).toEqual({});
  }
  expect(snapshot).not.toHaveBeenCalled();
});

it("retains one current invocation when a resume omits SessionStart or cancels its first submit", async () => {
  let current = false;
  const owner = make(undefined, () => current, "2.1.321", true);
  const submit = owner.hooks.UserPromptSubmit[0]!.hooks[0]!;
  const event = hookInput({ hook_event_name: "UserPromptSubmit", prompt: "Continue" });
  expect(await submit(event, undefined, options())).toEqual({});
  current = true;
  expect(await submit(event, undefined, { signal: AbortSignal.abort() })).toEqual({});
  expect(await submit(event, undefined, options())).toMatchObject({
    hookSpecificOutput: { additionalContext: secretRunnerInstructions(invocation) },
  });
  expect(await submit(event, undefined, options())).toEqual({});
});

it("keeps native arguments opaque and leaves exact runner calls to ordinary authorization", async () => {
  const owner = make();
  const pre = owner.hooks.PreToolUse[0]!.hooks[0]!;
  expect(
    await pre(
      hookInput({
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { content: cafeSecretReference(id) },
      }),
      "call",
      options(),
    ),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(
    await pre(
      hookInput({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: `${invocation} '{"env":{"KEY":"${cafeSecretReference(id)}"}}'` },
      }),
      "call",
      options(),
    ),
  ).toEqual({});
});

it("redacts matching native output while preserving its structured output shape", async () => {
  const owner = make();
  await owner.hooks.PreToolUse[0]!.hooks[0]!(
    hookInput({
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/workspace/file" },
    }),
    "call",
    options(),
  );
  const result = await owner.hooks.PostToolUse[0]!.hooks[0]!(
    hookInput({
      hook_event_name: "PostToolUse",
      tool_response: {
        stdout: "synthetic-secret-key",
        stderr: "",
        interrupted: false,
        isImage: false,
      },
      tool_name: "Bash",
      tool_input: {},
    }),
    "call",
    options(),
  );
  expect(result).toEqual({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: {
        stdout: cafeSecretReference(id),
        stderr: "",
        interrupted: false,
        isImage: false,
      },
    },
  });
});

it("withdraws delayed input admission when its exact query retires", async () => {
  let resolve!: (values: Map<string, string>) => void;
  const pending = new Promise<Map<string, string>>((done) => {
    resolve = done;
  });
  let current = true;
  const owner = make(
    () => pending,
    () => current,
  );
  const result = owner.hooks.PreToolUse[0]!.hooks[0]!(
    hookInput({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: {} }),
    "call",
    options(),
  );
  current = false;
  resolve(new Map([[id, "synthetic-secret-key"]]));
  expect(await result).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
});

it("retains old-value output redaction after removal and denies unsupported native rewriting", async () => {
  let values = new Map([[id, "synthetic-secret-key"]]);
  const owner = make(async () => values);
  await owner.hooks.PreToolUse[0]!.hooks[0]!(
    hookInput({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: {} }),
    "call",
    options(),
  );
  values = new Map();
  expect(owner.redact({ output: "synthetic-secret-key" })).toEqual({
    output: cafeSecretReference(id),
  });
  const old = make(undefined, undefined, "2.1.320");
  expect(
    await old.hooks.PreToolUse[0]!.hooks[0]!(
      hookInput({
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { content: cafeSecretReference(id) },
      }),
      "call",
      options(),
    ),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(supportsClaudeSecretHooks("2.1.321-preview")).toBe(false);
  expect(supportsClaudeSecretHooks(undefined)).toBe(false);
});

it("never invokes received getters or prototype setters while transforming tool data", () => {
  const getter = vi.fn(() => "secret");
  const input = Object.defineProperty({}, "value", { get: getter, enumerable: true });
  expect(() => mapSecretStrings(input, (text) => text)).toThrow();
  expect(getter).not.toHaveBeenCalled();
  const inert = JSON.parse('{"__proto__":{"value":"secret"}}');
  expect(Object.getPrototypeOf(mapSecretStrings(inert, (text) => text))).toBe(Object.prototype);
});

it("admits structured env/stdin and file content requests without putting references in argv", () => {
  const reference = `[CAFE_SECRET_${id}]`;
  expect(
    parseSecretRequest(
      JSON.stringify({
        operation: "run",
        argv: ["node", "script.mjs"],
        env: { KEY: reference },
        stdin: reference,
      }),
    ),
  ).toMatchObject({ operation: "run", env: { KEY: reference } });
  expect(
    parseSecretRequest(
      JSON.stringify({
        operation: "write_file",
        path: "/workspace/.env",
        content: `KEY=${reference}`,
      }),
    ),
  ).toMatchObject({ operation: "write_file" });
});

it("rejects malformed requests and unqualified argument expansion before native acquisition", () => {
  const reference = `[CAFE_SECRET_${id}]`;
  for (const input of [
    { operation: "run", argv: [] },
    { operation: "run", argv: ["curl", reference] },
    { operation: "run", argv: ["node"], cwd: "relative" },
    { operation: "run", argv: ["node"], env: { "BAD=NAME": "value" } },
    { operation: "run", argv: ["node"], detached: true },
    { operation: "write_file", path: "relative", content: "data" },
    { operation: "read_file", path: "/workspace/file", secretThreadId: "other" },
  ])
    expect(() => parseSecretRequest(JSON.stringify(input))).toThrow();
});

it("allows large base64 image results unchanged while still scanning them for secrets and keeping the 2 MiB text bound", async () => {
  const retire = vi.fn(async () => undefined);
  const owner = makeClaudeSecretHooks({
    store: {
      snapshot: async () => new Map([[id, "synthetic-secret-key"]]),
    } as unknown as ThreadSecretsStore,
    threadId: "chat",
    nativeVersion: "2.1.321",
    runnerInvocation: invocation,
    isCurrent: () => true,
    retire,
  });
  await owner.hooks.PreToolUse[0]!.hooks[0]!(
    hookInput({
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/workspace/screenshot.png" },
    }),
    "call-prime",
    options(),
  );

  // >2 MiB base64 image in Claude Read FileReadOutput shape passes unchanged.
  const largeBase64 = "A".repeat(3_000_000);
  const readImageResult = await owner.hooks.PostToolUse[0]!.hooks[0]!(
    hookInput({
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/workspace/screenshot.png" },
      tool_response: {
        type: "image",
        file: {
          base64: largeBase64,
          type: "image/png",
          originalSize: 2_250_000,
        },
      },
    }),
    "call-read-image",
    options(),
  );
  expect(readImageResult).toEqual({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: {
        type: "image",
        file: {
          base64: largeBase64,
          type: "image/png",
          originalSize: 2_250_000,
        },
      },
    },
  });

  // >2 MiB base64 image in Anthropic/MCP block shape containing a secret is still redacted in full without 1 MiB truncation.
  const prefix = "B".repeat(2_200_000);
  const suffix = "C".repeat(100_000);
  const mcpImageWithSecret = await owner.hooks.PostToolUse[0]!.hooks[0]!(
    hookInput({
      hook_event_name: "PostToolUse",
      tool_name: "mcp__browser__screenshot",
      tool_input: {},
      tool_response: {
        content: [
          {
            type: "image",
            mimeType: "image/png",
            data: `${prefix}synthetic-secret-key${suffix}`,
          },
        ],
      },
    }),
    "call-mcp-image",
    options(),
  );
  expect(mcpImageWithSecret).toEqual({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: {
        content: [
          {
            type: "image",
            mimeType: "image/png",
            data: `${prefix}${cafeSecretReference(id)}${suffix}`,
          },
        ],
      },
    },
  });

  // Bash isImage:true and image data URLs also use the larger image base64 budget.
  const dataUrl = `data:image/png;base64,${"D".repeat(2_500_000)}`;
  const bashImageResult = await owner.hooks.PostToolUse[0]!.hooks[0]!(
    hookInput({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "screenshot" },
      tool_response: {
        stdout: dataUrl,
        stderr: "",
        interrupted: false,
        isImage: true,
      },
    }),
    "call-bash-image",
    options(),
  );
  expect(bashImageResult).toEqual({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: {
        stdout: dataUrl,
        stderr: "",
        interrupted: false,
        isImage: true,
      },
    },
  });
  expect(retire).not.toHaveBeenCalled();

  // Oversized image base64 (> 32 MiB) still trips the finite image budget and retires.
  const oversizeImageOwner = makeClaudeSecretHooks({
    store: {
      snapshot: async () => new Map([[id, "synthetic-secret-key"]]),
    } as unknown as ThreadSecretsStore,
    threadId: "chat",
    nativeVersion: "2.1.321",
    runnerInvocation: invocation,
    isCurrent: () => true,
    retire,
  });
  await oversizeImageOwner.hooks.PreToolUse[0]!.hooks[0]!(
    hookInput({
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/workspace/huge.png" },
    }),
    "call-prime-huge-img",
    options(),
  );
  await expect(
    oversizeImageOwner.hooks.PostToolUse[0]!.hooks[0]!(
      hookInput({
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        tool_input: { file_path: "/workspace/huge.png" },
        tool_response: {
          type: "image",
          file: {
            base64: "A".repeat(33_554_433),
            type: "image/png",
            originalSize: 25_200_000,
          },
        },
      }),
      "call-huge-img",
      options(),
    ),
  ).rejects.toThrow("Cafe Secrets retired its query");
  expect(retire).toHaveBeenCalledTimes(1);

  // Oversized plain text (> 2 MiB) still trips the text bound, calls retire, and throws.
  await expect(
    owner.hooks.PostToolUse[0]!.hooks[0]!(
      hookInput({
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        tool_input: { file_path: "/workspace/huge.txt" },
        tool_response: {
          type: "text",
          file: {
            filePath: "/workspace/huge.txt",
            content: "T".repeat(2_200_000),
            numLines: 1,
            startLine: 1,
            totalLines: 1,
          },
        },
      }),
      "call-huge-text",
      options(),
    ),
  ).rejects.toThrow("Cafe Secrets retired its query");
  expect(retire).toHaveBeenCalledTimes(2);
});
