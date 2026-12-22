import { describe, expect, it } from "vitest";
import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@cafecode/contracts";

import {
  isPersistedBindingContinuationMismatch,
  PROVIDER_CONTINUATION_KEY_REVISION,
  readPersistedBindingContinuationKey,
} from "./providerContinuation.ts";

const THREAD_ID = ThreadId.make("5000e971-fc26-4225-8760-ca07e68be098");
const GEMINI_INSTANCE = ProviderInstanceId.make("gemini");
const SCOPE_A = "f6f318134c88f28b952348aa82bb2f67c88444382071c0027c7df5fc6f111111";
const SCOPE_B = "c4714bbaa89e553a6bb84e8ad03ecb601c5f5a78809060c292be2ad91e49dd87";

describe("readPersistedBindingContinuationKey", () => {
  it("extracts a trimmed non-empty continuationKey and ignores malformed values", () => {
    expect(
      readPersistedBindingContinuationKey({ continuationKey: " gemini:instance:gemini " }),
    ).toBe("gemini:instance:gemini");
    expect(readPersistedBindingContinuationKey({ continuationKey: "" })).toBeUndefined();
    expect(readPersistedBindingContinuationKey({ continuationKey: "   " })).toBeUndefined();
    expect(readPersistedBindingContinuationKey({ continuationKey: 42 })).toBeUndefined();
    expect(readPersistedBindingContinuationKey({})).toBeUndefined();
    expect(readPersistedBindingContinuationKey(null)).toBeUndefined();
    expect(readPersistedBindingContinuationKey([])).toBeUndefined();
  });
});

describe("isPersistedBindingContinuationMismatch", () => {
  it.each(["gemini", "codex", "claudeAgent", "grok"] as const)(
    "compares explicit runtimePayload.continuationKey for %s",
    (driver) => {
      const base = {
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make(driver),
        providerInstanceId: ProviderInstanceId.make(driver),
        resumeCursor: { sessionId: "session-1" },
      };

      expect(
        isPersistedBindingContinuationMismatch({
          binding: { ...base, runtimePayload: { continuationKey: `${driver}:home:/private` } },
          desiredContinuationKey: `${driver}:home:/private`,
        }),
      ).toBe(false);

      expect(
        isPersistedBindingContinuationMismatch({
          binding: { ...base, runtimePayload: { continuationKey: `${driver}:home:/private` } },
          desiredContinuationKey: `${driver}:home:/shared`,
        }),
      ).toBe(true);
    },
  );

  it("keeps Claude chats saved before CLAUDE_CONFIG_DIR was part of the key", () => {
    const binding = (runtimePayload: unknown, provider = "claudeAgent") => ({
      threadId: THREAD_ID,
      provider: ProviderDriverKind.make(provider),
      providerInstanceId: ProviderInstanceId.make("claude_work"),
      resumeCursor: { resume: "session-1" },
      runtimePayload,
    });
    const mismatch = (runtimePayload: unknown, desired: string, provider?: string) =>
      isPersistedBindingContinuationMismatch({
        binding: binding(runtimePayload, provider),
        desiredContinuationKey: desired,
      });
    const older = { continuationKey: "claude:home:/Users/a" };
    const current = "claude:home:/Users/a:config:/Users/a/work";

    expect(mismatch(older, current)).toBe(false);
    // Another home, or a home that merely shares a prefix, is another account.
    expect(mismatch(older, "claude:home:/Users/b:config:/Users/a/work")).toBe(true);
    expect(mismatch(older, "claude:home:/Users/ab:config:/Users/a/work")).toBe(true);
    // A key saved by this version already says there was no override.
    expect(
      mismatch({ ...older, continuationKeyRevision: PROVIDER_CONTINUATION_KEY_REVISION }, current),
    ).toBe(true);
    expect(
      mismatch({ continuationKey: "claude:home:/Users/a:config:/Users/a/play" }, current),
    ).toBe(true);
    expect(mismatch(older, current, "codex")).toBe(true);
  });

  it("detects legacy Gemini cursor home mismatches when runtimePayload.continuationKey is absent", () => {
    const privateKeyA = `gemini:instance:gemini:home:${SCOPE_A}`;
    const privateKeyB = `gemini:instance:gemini:home:${SCOPE_B}`;
    const sharedKey = "gemini:instance:gemini";

    const legacyPrivateBinding = {
      threadId: THREAD_ID,
      provider: ProviderDriverKind.make("gemini"),
      providerInstanceId: GEMINI_INSTANCE,
      resumeCursor: {
        version: 1,
        instanceId: GEMINI_INSTANCE,
        threadId: THREAD_ID,
        cwd: "/tmp/workspace",
        sessionId: "80ba61e6-d47f-4f60-8ada-268dcf7e6e23",
        nativeHomeScope: SCOPE_A,
      },
      runtimePayload: { cwd: "/tmp/workspace" },
    };

    const legacySharedBinding = {
      ...legacyPrivateBinding,
      resumeCursor: {
        version: 1,
        instanceId: GEMINI_INSTANCE,
        threadId: THREAD_ID,
        cwd: "/tmp/workspace",
        sessionId: "shared-session-1",
      },
    };

    // Private -> shared (the live 5000e971 failure case)
    expect(
      isPersistedBindingContinuationMismatch({
        binding: legacyPrivateBinding,
        desiredContinuationKey: sharedKey,
      }),
    ).toBe(true);

    // Shared -> private
    expect(
      isPersistedBindingContinuationMismatch({
        binding: legacySharedBinding,
        desiredContinuationKey: privateKeyA,
      }),
    ).toBe(true);

    // Private A -> private B
    expect(
      isPersistedBindingContinuationMismatch({
        binding: legacyPrivateBinding,
        desiredContinuationKey: privateKeyB,
      }),
    ).toBe(true);

    // Same home matches
    expect(
      isPersistedBindingContinuationMismatch({
        binding: legacyPrivateBinding,
        desiredContinuationKey: privateKeyA,
      }),
    ).toBe(false);
    expect(
      isPersistedBindingContinuationMismatch({
        binding: legacySharedBinding,
        desiredContinuationKey: sharedKey,
      }),
    ).toBe(false);
  });

  it("avoids false positives on non-GeminiDriver keys or malformed legacy cursors", () => {
    const base = {
      threadId: THREAD_ID,
      provider: ProviderDriverKind.make("gemini"),
      providerInstanceId: GEMINI_INSTANCE,
      runtimePayload: {},
    };

    // Mock continuation key namespace
    expect(
      isPersistedBindingContinuationMismatch({
        binding: {
          ...base,
          resumeCursor: {
            version: 1,
            instanceId: GEMINI_INSTANCE,
            threadId: THREAD_ID,
            sessionId: "s1",
            nativeHomeScope: SCOPE_A,
          },
        },
        desiredContinuationKey: "test:gemini",
      }),
    ).toBe(false);

    // Mismatched threadId
    expect(
      isPersistedBindingContinuationMismatch({
        binding: {
          ...base,
          resumeCursor: {
            version: 1,
            instanceId: GEMINI_INSTANCE,
            threadId: "other-thread",
            sessionId: "s1",
            nativeHomeScope: SCOPE_A,
          },
        },
        desiredContinuationKey: "gemini:instance:gemini",
      }),
    ).toBe(false);

    // Mismatched instanceId
    expect(
      isPersistedBindingContinuationMismatch({
        binding: {
          ...base,
          resumeCursor: {
            version: 1,
            instanceId: "gemini_2",
            threadId: THREAD_ID,
            sessionId: "s1",
            nativeHomeScope: SCOPE_A,
          },
        },
        desiredContinuationKey: "gemini:instance:gemini",
      }),
    ).toBe(false);

    // Malformed nativeHomeScope
    expect(
      isPersistedBindingContinuationMismatch({
        binding: {
          ...base,
          resumeCursor: {
            version: 1,
            instanceId: GEMINI_INSTANCE,
            threadId: THREAD_ID,
            sessionId: "s1",
            nativeHomeScope: "not-a-sha256",
          },
        },
        desiredContinuationKey: "gemini:instance:gemini",
      }),
    ).toBe(false);
  });

  it("returns false for legacy non-Gemini bindings without runtimePayload.continuationKey", () => {
    expect(
      isPersistedBindingContinuationMismatch({
        binding: {
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          resumeCursor: { threadId: "codex-thread-1" },
          runtimePayload: { cwd: "/tmp/workspace" },
        },
        desiredContinuationKey: "codex:home:/Users/example/.codex",
      }),
    ).toBe(false);
  });
});
