import { describe, expect, it, vi } from "vitest";

import { createExpandedThreadListsStore } from "./expandedThreadListsStore";

describe("createExpandedThreadListsStore", () => {
  it("notifies only the toggled project's subscribers and cleans up on unsubscribe", () => {
    const store = createExpandedThreadListsStore();
    const projectAListener = vi.fn();
    const projectBListener = vi.fn();
    const anyListener = vi.fn();

    const unsubA = store.subscribeProject("project-a", projectAListener);
    const unsubB = store.subscribeProject("project-b", projectBListener);
    const unsubAny = store.subscribe(anyListener);

    expect(store.isExpanded("project-a")).toBe(false);
    expect(store.isExpanded("project-b")).toBe(false);

    store.expand("project-a");
    expect(store.isExpanded("project-a")).toBe(true);
    expect(store.isExpanded("project-b")).toBe(false);
    expect(store.getSnapshot().has("project-a")).toBe(true);
    expect(projectAListener).toHaveBeenCalledTimes(1);
    expect(projectBListener).toHaveBeenCalledTimes(0);
    expect(anyListener).toHaveBeenCalledTimes(1);

    // Repeating an idempotent expand does not emit redundant notifications.
    store.expand("project-a");
    expect(projectAListener).toHaveBeenCalledTimes(1);
    expect(anyListener).toHaveBeenCalledTimes(1);

    store.collapse("project-a");
    expect(store.isExpanded("project-a")).toBe(false);
    expect(projectAListener).toHaveBeenCalledTimes(2);
    expect(projectBListener).toHaveBeenCalledTimes(0);
    expect(anyListener).toHaveBeenCalledTimes(2);

    // Repeating an idempotent collapse does not emit redundant notifications.
    store.collapse("project-a");
    expect(projectAListener).toHaveBeenCalledTimes(2);
    expect(anyListener).toHaveBeenCalledTimes(2);

    unsubA();
    unsubB();
    unsubAny();

    store.expand("project-a");
    store.expand("project-b");
    expect(projectAListener).toHaveBeenCalledTimes(2);
    expect(projectBListener).toHaveBeenCalledTimes(0);
    expect(anyListener).toHaveBeenCalledTimes(2);
  });
});
