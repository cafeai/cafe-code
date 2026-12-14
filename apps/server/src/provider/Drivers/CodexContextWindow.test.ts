import { describe, expect, it } from "vitest";
import {
  supportsCodexContextWindow,
  supportsCodexPostTurnCompaction,
} from "./CodexContextWindow.ts";

describe("qualified native Codex context-window configuration", () => {
  it("qualifies post-reply support separately from nominal window overrides", () => {
    for (const version of [
      null,
      undefined,
      "0.169.0",
      "0.177.3",
      "0.177.4-alpha.1",
      "0.178.0-rc.2",
    ]) {
      expect(supportsCodexPostTurnCompaction(version)).toBe(false);
    }
    expect(supportsCodexPostTurnCompaction("0.177.4")).toBe(true);
    expect(supportsCodexPostTurnCompaction("0.178.0")).toBe(true);
  });
  it("requires the reviewed stable owning CLI version, never a model label", () => {
    for (const version of [
      null,
      undefined,
      "",
      "invalid",
      "GPT-6.1 Sol",
      "0.162.0",
      "0.162.1-alpha.1",
      "0.163.0-alpha.5",
      "x".repeat(65),
    ]) {
      expect(supportsCodexContextWindow(version)).toBe(false);
    }
    expect(supportsCodexContextWindow("0.162.1")).toBe(true);
    expect(supportsCodexContextWindow("0.163.0")).toBe(true);
  });
});
