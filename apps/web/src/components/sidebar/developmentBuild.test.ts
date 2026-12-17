import type { DesktopSourceUpdateState } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { compareDevelopmentBuild, resolveDevelopmentBuildBadgeStatus } from "./developmentBuild";

const revision = "a".repeat(40);
const previous = "a".repeat(39) + "b";
const current = { version: "1.2.3", revision };
const checkout: DesktopSourceUpdateState = {
  branch: "dev",
  trackedBranch: "dev",
  localHash: revision,
  remoteHash: previous,
  runtimeHash: revision,
  mergeBaseHash: previous,
  status: "ahead",
  dirty: false,
  checkedAt: null,
  message: null,
  daemonBuild: current,
};

describe("development build comparison", () => {
  it("detects an old bundle even after relaunching from the latest checkout", () => {
    const status = compareDevelopmentBuild(checkout, { ...current, revision: previous }, current);
    expect(status.mismatch).toBe(true);
    expect(status.components.map((row) => row.differs)).toEqual([true, false, false]);
  });

  it("separates checkout drift, package versions and independent provider builds", () => {
    const aligned = compareDevelopmentBuild(checkout, current, current);
    expect(aligned).toMatchObject({ complete: true, mismatch: false });
    const changed = compareDevelopmentBuild(
      { ...checkout, daemonBuild: { ...current, revision: previous } },
      current,
      { ...current, version: "1.2.2" },
    );
    expect(changed.components.map((row) => row.differs)).toEqual([false, true, true]);
  });

  it("cannot infer revisions from a launch hash, matching version strings or a partial ID", () => {
    const legacy = { ...checkout };
    delete legacy.daemonBuild;
    expect(compareDevelopmentBuild(legacy, current, current)).toMatchObject({
      complete: false,
      mismatch: false,
    });
    expect(
      compareDevelopmentBuild(checkout, current, { ...current, revision: revision.slice(0, 8) })
        .complete,
    ).toBe(false);
    expect(compareDevelopmentBuild(undefined, current, current).complete).toBe(false);
  });
});

describe("development build badge status", () => {
  it("falls back to dev when state is missing or the branch is untracked", () => {
    expect(resolveDevelopmentBuildBadgeStatus(null)).toEqual({ kind: "dev" });
    expect(resolveDevelopmentBuildBadgeStatus(undefined)).toEqual({ kind: "dev" });
    expect(
      resolveDevelopmentBuildBadgeStatus({
        ...checkout,
        trackedBranch: null,
        status: "behind",
        remoteHash: previous,
      }),
    ).toEqual({ kind: "dev" });
  });

  it("prioritizes behind over rebuild on tracked branches", () => {
    expect(
      resolveDevelopmentBuildBadgeStatus({
        ...checkout,
        trackedBranch: "dev",
        status: "behind",
        runtimeHash: previous,
        remoteHash: "b".repeat(40),
      }),
    ).toEqual({ kind: "behind", branch: "dev", remoteHash: "b".repeat(40) });

    expect(
      resolveDevelopmentBuildBadgeStatus({
        ...checkout,
        trackedBranch: "main",
        status: "behind",
        remoteHash: null,
      }),
    ).toEqual({ kind: "behind", branch: "main", remoteHash: null });
  });

  it("reports rebuild when the checkout hash differs from the running build", () => {
    expect(
      resolveDevelopmentBuildBadgeStatus({
        ...checkout,
        trackedBranch: "dev",
        status: "current",
        runtimeHash: previous,
      }),
    ).toEqual({ kind: "rebuild", branch: "dev" });
  });

  it("returns dev for current, ahead, diverged, checking, or error when runtime matches", () => {
    for (const status of ["current", "ahead", "diverged", "checking", "error"] as const) {
      expect(
        resolveDevelopmentBuildBadgeStatus({
          ...checkout,
          status,
        }),
      ).toEqual({ kind: "dev" });
    }
  });
});
