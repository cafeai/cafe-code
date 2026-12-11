import { EnvironmentId } from "@cafecode/contracts";
import { createMemoryHistory } from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writePrimaryEnvironmentDescriptor } from "../environments/primary";
import {
  resetWorkspaceEnvironmentForTests,
  selectWorkspaceEnvironment,
} from "../environments/workspace";
import {
  installSettingsReturnTracker,
  resolveSettingsBackSteps,
} from "./useSettingsBackNavigation";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

describe("useSettingsBackNavigation history tracker", () => {
  beforeEach(() => {
    resetWorkspaceEnvironmentForTests();
    writePrimaryEnvironmentDescriptor({ environmentId: local } as never);
    selectWorkspaceEnvironment(local);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("jumps past multiple nested settings pages straight back to the originating chat", () => {
    const history = createMemoryHistory({ initialEntries: ["/local/thread-1"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings");
    history.replace("/settings/general");
    history.replace("/settings/providers");
    history.push("/settings/providers?account=codex");

    const steps = resolveSettingsBackSteps(tracker, history.location, local);
    expect(steps).toBe(2);

    history.go(-(steps ?? 0));
    expect(history.location.pathname).toBe("/local/thread-1");
  });

  it("jumps past repeated subpage pushes (Diagnostics, Account detail, Back to accounts)", () => {
    const history = createMemoryHistory({ initialEntries: ["/", "/local/thread-1"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/general");
    history.push("/settings/diagnostics");
    history.replace("/settings/providers");
    history.push("/settings/providers?account=codex");
    history.push("/settings/providers");
    history.push("/settings/providers?account=claude");

    const steps = resolveSettingsBackSteps(tracker, history.location, local);
    expect(steps).toBe(5);

    history.go(-(steps ?? 0));
    expect(history.location.pathname).toBe("/local/thread-1");
  });

  it("falls back to Desk when Settings was opened directly at index 0 and navigated deeper", () => {
    const history = createMemoryHistory({ initialEntries: ["/settings/providers"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/providers?account=codex");
    history.push("/settings/diagnostics");

    expect(resolveSettingsBackSteps(tracker, history.location, local)).toBeNull();
  });

  it("falls back to Desk instead of returning to /pair", () => {
    const history = createMemoryHistory({ initialEntries: ["/pair"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/general");
    history.push("/settings/diagnostics");

    expect(resolveSettingsBackSteps(tracker, history.location, local)).toBeNull();
  });

  it("skips earlier settings pages after arriving in Settings via browser Back from a later chat", () => {
    const history = createMemoryHistory({ initialEntries: ["/local/thread-1"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/general");
    history.push("/settings/providers?account=codex");
    history.push("/local/thread-2");
    history.back();

    expect(history.location.href).toBe("/settings/providers?account=codex");
    const steps = resolveSettingsBackSteps(tracker, history.location, local);
    expect(steps).toBe(2);

    history.go(-(steps ?? 0));
    expect(history.location.pathname).toBe("/local/thread-1");
  });

  it("falls back to Desk after browser Back into an index-0 Settings entry from a later chat", () => {
    const history = createMemoryHistory({ initialEntries: ["/settings/general"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/providers?account=codex");
    history.push("/local/thread-2");
    history.back();

    expect(history.location.href).toBe("/settings/providers?account=codex");
    expect(resolveSettingsBackSteps(tracker, history.location, local)).toBeNull();
  });

  it("blocks returning to a previous server's chat when servers switch in Settings, and restores return when switched back", () => {
    const history = createMemoryHistory({ initialEntries: ["/local/thread-1"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/general");
    history.push("/settings/providers?account=codex");

    // Switching to another server while deep in Settings must go to Desk ("/").
    selectWorkspaceEnvironment(remote);
    expect(resolveSettingsBackSteps(tracker, history.location, remote)).toBeNull();

    // Switching back to the server that entered Settings restores one-step return.
    selectWorkspaceEnvironment(local);
    expect(resolveSettingsBackSteps(tracker, history.location, local)).toBe(2);
  });

  it("never returns to another server's chat after navigating to Desk and pressing browser Back into Settings", () => {
    const history = createMemoryHistory({ initialEntries: ["/local/thread-1"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/general");
    history.push("/settings/providers?account=codex");

    // User switches to remote, leaves Settings to remote Desk ("/"), then hits browser Back.
    selectWorkspaceEnvironment(remote);
    history.push("/");
    history.back();

    expect(history.location.href).toBe("/settings/providers?account=codex");
    expect(resolveSettingsBackSteps(tracker, history.location, remote)).toBeNull();
  });

  it("supports a mid-history router seeded with an unobserved pre-settings entry", () => {
    const history = createMemoryHistory({
      initialEntries: ["/local/thread-1", "/settings/general"],
    });
    const tracker = installSettingsReturnTracker(history);

    history.push("/settings/providers?account=codex");

    const steps = resolveSettingsBackSteps(tracker, history.location, local);
    expect(steps).toBe(2);

    history.go(-(steps ?? 0));
    expect(history.location.pathname).toBe("/local/thread-1");
  });

  it("preserves return depth across a page reload via sessionStorage and rejects stale timelines", () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    vi.stubGlobal("window", { sessionStorage: storage });

    const beforeReload = createMemoryHistory({ initialEntries: ["/local/thread-1"] });
    installSettingsReturnTracker(beforeReload, { persistToSessionStorage: true });

    beforeReload.push("/settings/general");
    beforeReload.push("/settings/providers?account=codex");
    const savedState = beforeReload.location.state;

    // Simulate a reload landing at the exact same history entry (same __TSR_index & __TSR_key).
    const reloadedHistory = createMemoryHistory({
      initialEntries: ["/local/thread-1", "/settings/general", "/settings/providers?account=codex"],
    });
    Object.assign(reloadedHistory.location.state, savedState);

    const reloadedTracker = installSettingsReturnTracker(reloadedHistory, {
      persistToSessionStorage: true,
    });
    expect(resolveSettingsBackSteps(reloadedTracker, reloadedHistory.location, local)).toBe(2);

    // A brand-new visit in the same tab has a different __TSR_key and must not inherit stale state.
    const freshVisit = createMemoryHistory({ initialEntries: ["/settings/providers"] });
    const freshTracker = installSettingsReturnTracker(freshVisit, {
      persistToSessionStorage: true,
    });
    freshVisit.push("/settings/providers?account=codex");
    expect(resolveSettingsBackSteps(freshTracker, freshVisit.location, local)).toBeNull();
  });

  it("invalidates stale forward entries after branching with PUSH", () => {
    const history = createMemoryHistory({ initialEntries: ["/local/thread-1"] });
    const tracker = installSettingsReturnTracker(history);

    history.push("/local/thread-2");
    history.back();
    history.push("/settings/general");
    history.push("/settings/diagnostics");

    const steps = resolveSettingsBackSteps(tracker, history.location, local);
    expect(steps).toBe(2);

    history.go(-(steps ?? 0));
    expect(history.location.pathname).toBe("/local/thread-1");
  });

  it("bounds tracked history size and fails closed when consecutive settings pushes exceed the cap", () => {
    const history = createMemoryHistory({ initialEntries: ["/local/thread-1"] });
    const tracker = installSettingsReturnTracker(history);

    for (let i = 0; i < 140; i += 1) {
      history.push(`/settings/providers?account=acc-${i}`);
    }

    expect(tracker.entriesByIndex.size).toBeLessThanOrEqual(128);
    expect(resolveSettingsBackSteps(tracker, history.location, local)).toBeNull();
  });
});
