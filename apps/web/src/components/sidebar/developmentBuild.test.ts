import type { DesktopSourceUpdateState } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { compareDevelopmentBuild } from "./developmentBuild";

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
