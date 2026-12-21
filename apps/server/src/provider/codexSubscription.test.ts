import type { ServerProvider } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";

import {
  codexAuthWithSubscriptionPlan,
  formatCodexSubscriptionLabel,
} from "./codexSubscription.ts";

describe("Codex subscription presentation", () => {
  it.each([undefined, null, "unknown", "future_plan", "__proto__", "constructor", "toString", 20])(
    "does not guess or echo unsupported metadata %s",
    (plan) => {
      expect(formatCodexSubscriptionLabel(plan)).toBe("ChatGPT Subscription");
    },
  );

  const auth = {
    status: "authenticated",
    type: "chatgpt",
    label: "ChatGPT Pro 200 Subscription",
    email: "subscriber@example.com",
  } as const satisfies ServerProvider["auth"];

  it("updates only the label and preserves account identity", () => {
    expect(codexAuthWithSubscriptionPlan(auth, "prolite")).toEqual({
      ...auth,
      label: "ChatGPT Pro 100 Subscription",
    });
    expect(codexAuthWithSubscriptionPlan(auth, "promax")).toEqual({
      ...auth,
      label: "ChatGPT Pro 500 Subscription",
    });
    expect(codexAuthWithSubscriptionPlan(auth, "pro")).toBe(auth);
  });

  it("keeps known or cached legacy presentation on missing sparse metadata, not on an unknown tier", () => {
    expect(codexAuthWithSubscriptionPlan(auth, undefined)).toBe(auth);
    expect(codexAuthWithSubscriptionPlan(auth, null)).toBe(auth);
    const cachedLegacyAuth = { ...auth, label: "ChatGPT Pro 5x Subscription" };
    expect(codexAuthWithSubscriptionPlan(cachedLegacyAuth, undefined)).toBe(cachedLegacyAuth);
    expect(codexAuthWithSubscriptionPlan(cachedLegacyAuth, "promax")).toEqual({
      ...cachedLegacyAuth,
      label: "ChatGPT Pro 500 Subscription",
    });
    expect(codexAuthWithSubscriptionPlan(auth, "unknown")).toEqual({
      ...auth,
      label: "ChatGPT Subscription",
    });
    expect(codexAuthWithSubscriptionPlan(auth, "future_plan").label).toBe("ChatGPT Subscription");
  });

  it.each([
    { status: "unauthenticated", type: "chatgpt" },
    { status: "unknown", type: "chatgpt" },
    { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
    { status: "authenticated", type: "amazonBedrock", label: "Amazon Bedrock" },
    { status: "authenticated" },
  ] satisfies ServerProvider["auth"][])(
    "never promotes or relabels other authentication: %j",
    (other) => {
      expect(codexAuthWithSubscriptionPlan(other, "pro")).toBe(other);
      expect(codexAuthWithSubscriptionPlan(other, "promax")).toBe(other);
    },
  );
});
