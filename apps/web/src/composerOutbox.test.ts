import { scopeThreadRef } from "@cafecode/client-runtime";
import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { describe, expect, it, vi } from "vitest";

import { createComposerOutbox } from "./composerOutbox";

const local = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("shared-id"));
const remote = scopeThreadRef(EnvironmentId.make("remote"), local.threadId);
const peer = scopeThreadRef(local.environmentId, ThreadId.make("another-id"));

describe("renderer outbox ownership", () => {
  it("retains pending owners across navigation and retires only a purged chat or removed environment", () => {
    const registry = createComposerOutbox();
    const watch = (scope: typeof local, empty: boolean) => {
      const retire = vi.fn();
      const entry = { scope, retire, empty: () => empty, mounted: 0, retired: false };
      registry.entries.set(JSON.stringify(scope), entry);
      return entry;
    };
    const a = watch(local, true);
    const b = watch(remote, false);
    const c = watch(peer, false);
    const reservation = registry.reserve(local, 0)!;
    registry.prune();
    expect(a.retired).toBe(false);
    expect(registry.reserve(local, 0)).toBeNull();
    expect(registry.reserve(remote, 0)).not.toBeNull();
    registry.retire(local.environmentId, local.threadId);
    expect(a.retired).toBe(true);
    expect(a.retire).toHaveBeenCalledOnce();
    expect(b.retire).not.toHaveBeenCalled();
    expect(c.retire).not.toHaveBeenCalled();
    // No stale completion can release the successor's gate.
    expect(registry.reserve(local, 0)).not.toBeNull();
    reservation.release();
    expect(registry.reserve(local, 0)).toBeNull();
    registry.retire(local.environmentId);
    expect(c.retire).toHaveBeenCalledOnce();
    expect(b.retire).not.toHaveBeenCalled();
    registry.retire();
    expect(b.retire).toHaveBeenCalledOnce();
    expect(registry.entries.size).toBe(0);
  });

  it("reserves recovery capacity before submission without evicting an older message", () => {
    const registry = createComposerOutbox();
    const imageBytes = 250 * 1024 * 1024;
    const full = registry.reserve(local, imageBytes)!;
    full.settled();
    expect(registry.reserve(remote, 1)).toBeNull();
    expect(registry.reserve(remote, 1, full)).toBeNull();
    expect(registry.reserve(local, Number.NaN)).toBeNull();
    const retry = registry.reserve(local, imageBytes, full)!;
    retry.release();
    expect(registry.reserve(remote, 1)).toBeNull();
    full.release();
    const rows = Array.from({ length: 64 }, () => {
      const row = registry.reserve(local, 0)!;
      row.settled();
      return row;
    });
    expect(registry.reserve(peer, 0)).toBeNull();
    rows[0]!.release();
    expect(registry.reserve(peer, 0)).not.toBeNull();
  });
});
