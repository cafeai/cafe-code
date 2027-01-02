import { describe, expect, it } from "vitest";

import {
  hasOnlyKnownNativeFixtureDiagnostics,
  isSandboxedNativeFixtureDriver,
} from "./nativeVisualizationFixturePolicy.ts";

describe("native visualization fixture qualification", () => {
  // Synthetic log records exercise the parser independently of the machine
  // running Vitest. They cannot stand in for the real native retirement witness.
  const bus =
    '[17:0102/030405.678901:ERROR:dbus/bus.cc:406] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")';
  const proxy =
    "[17:0102/030405.678901:ERROR:dbus/object_proxy.cc:589] Failed to call method: org.freedesktop.DBus.NameHasOwner: object_path= /org/freedesktop/DBus: unknown error type: ";
  const crash =
    "[23:0102/030405.678901:FATAL:content/child/child_thread_impl.cc:379] Crashing because hung";

  it("admits only the exact patched Linux D-Bus sites and messages", () => {
    expect(hasOnlyKnownNativeFixtureDiagnostics([bus, proxy].join("\n"), "linux")).toBe(true);
    expect(hasOnlyKnownNativeFixtureDiagnostics(bus, "darwin")).toBe(false);
    for (const line of [
      bus.replace(":406", ":405"),
      proxy.replace(":589", ":572"),
      proxy.replace("NameHasOwner", "ListNames"),
      `${bus}\nunexpected diagnostic`,
    ]) {
      expect(hasOnlyKnownNativeFixtureDiagnostics(line, "linux")).toBe(false);
    }
  });

  it("matches the pinned crash to exactly one witnessed renderer retirement", () => {
    const stderr = [proxy, crash, bus].join("\n");
    expect(hasOnlyKnownNativeFixtureDiagnostics(stderr, "linux", [23])).toBe(true);
    expect(hasOnlyKnownNativeFixtureDiagnostics(stderr, "linux", [17])).toBe(false);
    expect(hasOnlyKnownNativeFixtureDiagnostics(stderr, "linux", [23, 24])).toBe(false);
    expect(hasOnlyKnownNativeFixtureDiagnostics(stderr, "linux")).toBe(false);
    expect(hasOnlyKnownNativeFixtureDiagnostics(`${stderr}\n${crash}`, "linux", [23])).toBe(false);
    const oldSite = crash.replace(":379", ":377");
    expect(hasOnlyKnownNativeFixtureDiagnostics(oldSite, "linux", [23])).toBe(false);
  });

  it("requires an out-of-process sandboxed SwiftShader observation", () => {
    const auxAttributes = {
      sandboxed: true,
      inProcessGpu: false,
      glImplementationParts: "(gl=egl-angle,angle=swiftshader)",
    };
    expect(isSandboxedNativeFixtureDriver({ auxAttributes })).toBe(true);
    for (const change of [
      { sandboxed: false },
      { inProcessGpu: true },
      { glImplementationParts: "(gl=egl-angle,angle=swiftshader-webgl)" },
    ]) {
      expect(
        isSandboxedNativeFixtureDriver({ auxAttributes: { ...auxAttributes, ...change } }),
      ).toBe(false);
    }
  });
});
