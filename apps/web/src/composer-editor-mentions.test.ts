import { describe, expect, it } from "vitest";

import { splitPromptIntoComposerSegments } from "./composer-editor-mentions";

describe("splitPromptIntoComposerSegments", () => {
  it("keeps @tokens as plain text now that @ file mentions are removed", () => {
    expect(splitPromptIntoComposerSegments("Inspect @AGENTS.md please")).toEqual([
      { type: "text", text: "Inspect @AGENTS.md please" },
    ]);
  });

  it("splits skill tokens followed by whitespace into skill segments", () => {
    expect(splitPromptIntoComposerSegments("Use $review-follow-up please")).toEqual([
      { type: "text", text: "Use " },
      { type: "skill", name: "review-follow-up" },
      { type: "text", text: " please" },
    ]);
  });

  it("does not convert an incomplete trailing skill token", () => {
    expect(splitPromptIntoComposerSegments("Use $review-follow-up")).toEqual([
      { type: "text", text: "Use $review-follow-up" },
    ]);
  });
});

describe("chat references", () => {
  const uuid = "b5c0a510-da1c-40eb-b079-a814b605a782";
  const first = `cafe_thread_${uuid}`;
  const second = "cafe_thread_7dcb3142-18bb-8ea0-9669-9df6429ea281";

  it("preserves surrounding text and recognizes complete IDs immediately, including at the end", () => {
    expect(splitPromptIntoComposerSegments(`Use $review (${first}),\nthen ${second}`)).toEqual([
      { type: "text", text: "Use " },
      { type: "skill", name: "review" },
      { type: "text", text: " (" },
      { type: "chat", threadId: first },
      { type: "text", text: "),\nthen " },
      { type: "chat", threadId: second },
    ]);
  });

  it("keeps incomplete IDs, other identifiers, paths, and secret syntax literal", () => {
    for (const text of [
      uuid,
      "cafe_thread_<uuid>",
      first.slice(0, -1),
      `other_${first}`,
      `${first}0`,
      `${first}-suffix`,
      `${first}.json`,
      `https://example.test/${first}`,
      `[sec:${first}]`,
      `[sec:incomplete ${first}`,
    ]) {
      expect(splitPromptIntoComposerSegments(text)).toEqual([{ type: "text", text }]);
    }
  });
});
