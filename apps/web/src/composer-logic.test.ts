import { describe, expect, it } from "vitest";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  isCollapsedCursorAdjacentToInlineToken,
  parseComposerCompactionCommand,
  parseStandaloneComposerGoalCommand,
  replaceTextRange,
} from "./composer-logic";

describe("detectComposerTrigger", () => {
  it("ignores @ tokens now that @ file search is removed", () => {
    const text = "Please check @src/com";
    expect(detectComposerTrigger(text, text.length)).toBeNull();
  });

  it("detects slash command token while typing command name", () => {
    const text = "/mo";
    const trigger = detectComposerTrigger(text, text.length);

    expect(trigger).toEqual({
      kind: "slash-command",
      query: "mo",
      rangeStart: 0,
      rangeEnd: text.length,
    });
  });

  it("keeps /model as a slash command item", () => {
    const text = "/model";
    const trigger = detectComposerTrigger(text, text.length);

    expect(trigger).toEqual({
      kind: "slash-command",
      query: "model",
      rangeStart: 0,
      rangeEnd: text.length,
    });
  });

  it("does not keep a subcommand trigger active after /model arguments", () => {
    const text = "/model spark";
    const trigger = detectComposerTrigger(text, text.length);

    expect(trigger).toBeNull();
  });

  it("detects non-model slash commands while typing", () => {
    const text = "/pl";
    const trigger = detectComposerTrigger(text, text.length);

    expect(trigger).toEqual({
      kind: "slash-command",
      query: "pl",
      rangeStart: 0,
      rangeEnd: text.length,
    });
  });

  it("keeps slash command detection active for provider commands", () => {
    const text = "/rev";
    const trigger = detectComposerTrigger(text, text.length);

    expect(trigger).toEqual({
      kind: "slash-command",
      query: "rev",
      rangeStart: 0,
      rangeEnd: text.length,
    });
  });

  it("detects $skill trigger at cursor", () => {
    const text = "Use $gh-fi";
    const trigger = detectComposerTrigger(text, text.length);

    expect(trigger).toEqual({
      kind: "skill",
      query: "gh-fi",
      rangeStart: "Use ".length,
      rangeEnd: text.length,
    });
  });

  it("does not detect @ trigger in the middle of existing text", () => {
    const text = "Please inspect @in this sentence";
    const cursorAfterAt = "Please inspect @".length;

    expect(detectComposerTrigger(text, cursorAfterAt)).toBeNull();
  });
});

describe("replaceTextRange", () => {
  it("replaces a text range and returns new cursor", () => {
    const replaced = replaceTextRange("hello @src", 6, 10, "");
    expect(replaced).toEqual({
      text: "hello ",
      cursor: 6,
    });
  });
});

describe("expandCollapsedComposerCursor", () => {
  it("keeps cursor unchanged when no skill segment is present", () => {
    expect(expandCollapsedComposerCursor("plain text", 5)).toBe(5);
    expect(expandCollapsedComposerCursor("what's in my @AGENTS.md ", 24)).toBe(24);
  });

  it("maps collapsed skill cursor to expanded text cursor", () => {
    const text = "run $review-follow-up then";
    const collapsedCursorAfterSkill = "run ".length + 2;
    const expandedCursorAfterSkill = "run $review-follow-up ".length;

    expect(expandCollapsedComposerCursor(text, collapsedCursorAfterSkill)).toBe(
      expandedCursorAfterSkill,
    );
  });
});

describe("collapseExpandedComposerCursor", () => {
  it("keeps cursor unchanged when no skill segment is present", () => {
    expect(collapseExpandedComposerCursor("plain text", 5)).toBe(5);
  });

  it("keeps replacement cursors aligned when another skill already exists earlier", () => {
    const text = "run $first-skill then $second-skill ";
    const expandedCursor = text.length;
    const collapsedCursor = collapseExpandedComposerCursor(text, expandedCursor);

    expect(collapsedCursor).toBe("run ".length + 1 + " then ".length + 2);
    expect(expandCollapsedComposerCursor(text, collapsedCursor)).toBe(expandedCursor);
  });

  it("maps expanded skill cursor back to collapsed cursor", () => {
    const text = "run $review-follow-up then";
    const collapsedCursorAfterSkill = "run ".length + 2;
    const expandedCursorAfterSkill = "run $review-follow-up ".length;

    expect(collapseExpandedComposerCursor(text, expandedCursorAfterSkill)).toBe(
      collapsedCursorAfterSkill,
    );
  });
});

describe("clampCollapsedComposerCursor", () => {
  it("clamps to collapsed prompt length when skills are present", () => {
    const text = "run $review-follow-up then ";

    expect(clampCollapsedComposerCursor(text, text.length)).toBe(
      "run ".length + 1 + " then ".length,
    );
    expect(clampCollapsedComposerCursor(text, Number.POSITIVE_INFINITY)).toBe(
      "run ".length + 1 + " then ".length,
    );
  });
});

describe("replaceTextRange trailing space consumption", () => {
  it("double space after insertion when replacement ends with space", () => {
    const text = "and then $re summarize";
    const rangeStart = "and then ".length;
    const rangeEnd = "and then $re".length;

    const withoutConsume = replaceTextRange(text, rangeStart, rangeEnd, "$review ");
    expect(withoutConsume.text).toBe("and then $review  summarize");

    const extendedEnd = text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
    const withConsume = replaceTextRange(text, rangeStart, extendedEnd, "$review ");
    expect(withConsume.text).toBe("and then $review summarize");
  });
});

describe("isCollapsedCursorAdjacentToInlineToken", () => {
  it("returns false when no inline token exists", () => {
    expect(isCollapsedCursorAdjacentToInlineToken("plain text", 6, "left")).toBe(false);
    expect(isCollapsedCursorAdjacentToInlineToken("plain text", 6, "right")).toBe(false);
  });

  it("treats @tokens as plain text for adjacency checks", () => {
    const text = "open @AGENTS.md next";
    expect(isCollapsedCursorAdjacentToInlineToken(text, "open ".length + 1, "left")).toBe(false);
    expect(isCollapsedCursorAdjacentToInlineToken(text, "open ".length, "right")).toBe(false);
  });

  it("treats skill pills as inline tokens for adjacency checks", () => {
    const text = "run $review-follow-up next";
    const tokenStart = "run ".length;
    const tokenEnd = tokenStart + 1;

    expect(isCollapsedCursorAdjacentToInlineToken(text, tokenEnd, "left")).toBe(true);
    expect(isCollapsedCursorAdjacentToInlineToken(text, tokenStart, "right")).toBe(true);
    expect(isCollapsedCursorAdjacentToInlineToken(text, tokenStart, "left")).toBe(false);
    expect(isCollapsedCursorAdjacentToInlineToken(text, tokenEnd, "right")).toBe(false);
  });
});

describe("parseStandaloneComposerGoalCommand", () => {
  it("parses the Codex goal summary and lifecycle actions", () => {
    expect(parseStandaloneComposerGoalCommand(" /goal ")).toEqual({ action: "show" });
    expect(parseStandaloneComposerGoalCommand("/goal edit")).toEqual({ action: "edit" });
    expect(parseStandaloneComposerGoalCommand("/goal pause")).toEqual({ action: "pause" });
    expect(parseStandaloneComposerGoalCommand("/goal resume")).toEqual({ action: "resume" });
    expect(parseStandaloneComposerGoalCommand("/goal clear")).toEqual({ action: "clear" });
  });

  it("preserves the objective text for goal creation", () => {
    expect(parseStandaloneComposerGoalCommand("/goal Finish the M4.2 proof")).toEqual({
      action: "set",
      objective: "Finish the M4.2 proof",
    });
  });

  it("does not consume similarly named or embedded provider prompts", () => {
    expect(parseStandaloneComposerGoalCommand("/goals")).toBeNull();
    expect(parseStandaloneComposerGoalCommand("Please run /goal later")).toBeNull();
  });
});

describe("manual compaction commands", () => {
  it.each(["codex", "opencode"])("recognizes standalone commands for %s", (provider) => {
    expect(parseComposerCompactionCommand(provider, "  /COMPACT \n")).toBe("compact");
    expect(parseComposerCompactionCommand(provider, "/compact focus on tests")).toBe(
      "invalid-arguments",
    );
    expect(parseComposerCompactionCommand(provider, "/compact\nmore text")).toBe(
      "invalid-arguments",
    );
    expect(parseComposerCompactionCommand(provider, "Explain /compact")).toBeNull();
    expect(parseComposerCompactionCommand(provider, "/compact-other")).toBeNull();
  });
  it.each(["claudeAgent", "grok", "unknown"])(
    "preserves native prompt handling for %s",
    (provider) => {
      expect(parseComposerCompactionCommand(provider, "/compact")).toBeNull();
    },
  );
});
