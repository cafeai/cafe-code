import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatRelayTargetLabel,
  parseSafeThreadPathname,
  readRelayTargetLabel,
  readRelayTargetLastPath,
  removeRelayTargetLabel,
  removeRelayTargetLastPath,
  saveRelayTargetLabel,
  saveRelayTargetLastPath,
  setRelayEntryMode,
  takeRelayEntryMode,
} from "./androidMetadata";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    clear: () => void map.clear(),
  };
}

describe("Android relay metadata", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("sessionStorage", createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stores sanitized host labels and removes them cleanly", () => {
    const id = "Z0x6I6P3Yp99Wj11xOmFCbjFyF1rExAsEbGAfHlVzO0";
    expect(formatRelayTargetLabel(id)).toBe("Z0x6I6P3Yp99");

    saveRelayTargetLabel(id, "  MacBook\n\tPro\u0007  ");
    expect(readRelayTargetLabel(id)).toBe("MacBook Pro");
    expect(formatRelayTargetLabel(id)).toBe("MacBook Pro");

    removeRelayTargetLabel(id);
    expect(readRelayTargetLabel(id)).toBeNull();
    expect(formatRelayTargetLabel(id)).toBe("Z0x6I6P3Yp99");
  });

  it("validates thread pathnames and enforces environmentId matching", () => {
    const id = "Z0x6I6P3Yp99Wj11xOmFCbjFyF1rExAsEbGAfHlVzO0";
    expect(parseSafeThreadPathname("/relay/connect")).toBeNull();
    expect(parseSafeThreadPathname("/settings/connections")).toBeNull();
    expect(parseSafeThreadPathname("/env-1/thread-1?secret=1")).toBeNull();
    expect(parseSafeThreadPathname("/env-1/thread-1#frag")).toBeNull();
    expect(parseSafeThreadPathname("/env-1/thread-1")).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
    });

    saveRelayTargetLastPath(id, "/settings/appearance");
    expect(readRelayTargetLastPath(id)).toBeNull();

    saveRelayTargetLastPath(id, "/env-1/thread-42");
    expect(readRelayTargetLastPath(id, "env-1")).toBe("/env-1/thread-42");
    expect(readRelayTargetLastPath(id, "other-env")).toBeNull();

    removeRelayTargetLastPath(id);
    expect(readRelayTargetLastPath(id)).toBeNull();
  });

  it("reads and clears relay entry mode one-shot", () => {
    expect(takeRelayEntryMode()).toBeNull();
    setRelayEntryMode("choose");
    expect(takeRelayEntryMode()).toBe("choose");
    expect(takeRelayEntryMode()).toBeNull();
    setRelayEntryMode("pair");
    expect(takeRelayEntryMode()).toBe("pair");
    expect(takeRelayEntryMode()).toBeNull();
  });
});
