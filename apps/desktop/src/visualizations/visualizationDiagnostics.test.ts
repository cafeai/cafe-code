import { describe, expect, it } from "vitest";
import {
  copyVisualizationSurfaceDiagnostics,
  type VisualizationSurfaceDiagnostics,
} from "./visualizationDiagnostics.ts";

const surface: VisualizationSurfaceDiagnostics = {
  phase: "quarantined",
  rejection: "native-policy",
  exclusiveProcess: false,
  frameCount: 1,
  rendererCount: 1,
  gone: false,
  destroyed: false,
  watchdogArmed: false,
  heartbeatMissed: false,
  assetBytes: 0,
  requestCount: 1,
  servedBytes: 68,
  captureOutcome: "not-attempted",
  captureWidth: 0,
  captureHeight: 0,
  geometryOutcome: "uncommitted",
  viewportWidth: 0,
  viewportHeight: 0,
  clipWidth: 0,
  clipHeight: 0,
  ownerZoom: 0,
  nativeVisibility: "hidden",
  visibilityHintSent: "not-sent",
  visibilityCommitted: false,
  layoutHeight: 0,
  layoutConstrained: false,
  layoutSequence: 0,
  layoutPublications: 0,
  layoutRefusals: 0,
  layoutRefusal: "none",
};

describe("bounded native visualization diagnostics", () => {
  it("copies every native scalar independently of its source", () => {
    const snapshot = copyVisualizationSurfaceDiagnostics(surface);
    expect(snapshot).toEqual(surface);
    expect(snapshot).not.toBe(surface);
    Object.assign(snapshot!, { phase: "retired" });
    expect(copyVisualizationSurfaceDiagnostics(surface)).toEqual(surface);
  });
  it.each([
    { phase: "alive" },
    { frameCount: -1 },
    { captureWidth: 1601 },
    { ownerZoom: Infinity },
    { nativeVisibility: "true" },
    { rawError: "private source sentinel" },
    { toJSON: () => ({ source: "private source sentinel" }) },
  ])("refuses malformed or extra native scalar fields: %j", (extra) => {
    expect(copyVisualizationSurfaceDiagnostics({ ...surface, ...extra })).toBeNull();
  });
  it("never evaluates a received getter or serializer while projecting diagnostics", () => {
    let reads = 0;
    const getter = { ...surface };
    Object.defineProperty(getter, "phase", {
      enumerable: true,
      get: () => {
        reads += 1;
        throw new Error("private sentinel");
      },
    });
    expect(copyVisualizationSurfaceDiagnostics(getter)).toBeNull();
    const serialized = {
      ...surface,
      toJSON: () => {
        reads += 1;
        return "private sentinel";
      },
    };
    expect(copyVisualizationSurfaceDiagnostics(serialized)).toBeNull();
    expect(reads).toBe(0);
  });
});
