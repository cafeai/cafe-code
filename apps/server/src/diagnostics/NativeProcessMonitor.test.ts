// Native compiled Rust monitor test fixture retains its child-process, fs and path boundary.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  clearNativeProcessMonitorProbeCacheForTests,
  make as makeNativeProcessMonitor,
  resolveVerifiedNativeProcessMonitorPath,
} from "./NativeProcessMonitor.ts";

describe("NativeProcessMonitor", () => {
  let tempRoot: string;
  let compiledBinary: string | null = null;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-process-monitor-test-"));
    const outputPath = path.join(
      tempRoot,
      process.platform === "win32" ? "cafe-process-monitor.exe" : "cafe-process-monitor",
    );
    const { ensureNativeProcessMonitor } =
      await import("../../scripts/build-native-process-monitor.mjs");
    compiledBinary = ensureNativeProcessMonitor({ outputPath, optional: false });
  }, 120_000);

  afterAll(() => {
    clearNativeProcessMonitorProbeCacheForTests();
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("verifies the compiled Rust binary and samples the live process tree across repeated ticks", async () => {
    expect(compiledBinary).not.toBeNull();
    const verified = resolveVerifiedNativeProcessMonitorPath({
      candidatePath: compiledBinary!,
    });
    expect(verified).toBe(compiledBinary);

    // Spawn one harmless sleeping child so we observe both root and descendant rows.
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
      shell: false,
    });
    const sleeperClosed = new Promise<void>((resolve) => {
      sleeper.once("close", () => resolve());
    });
    try {
      const scope = await Effect.runPromise(Scope.make());
      try {
        const monitor = await Effect.runPromise(
          makeNativeProcessMonitor({ candidatePath: compiledBinary! }).pipe(Scope.provide(scope)),
        );

        const first = await Effect.runPromise(monitor.sampleRows(process.pid));
        expect(Option.isSome(first)).toBe(true);
        const firstRows = Option.getOrThrow(first);
        const selfRow = firstRows.find((row) => row.pid === process.pid);
        expect(selfRow).toBeDefined();
        expect(selfRow!.rssBytes).toBeGreaterThan(0);
        expect(firstRows.some((row) => row.pid === sleeper.pid)).toBe(true);
        // The helper excludes itself so it never appears as an active descendant.
        expect(firstRows.some((row) => row.command.includes("cafe-process-monitor"))).toBe(false);

        const second = await Effect.runPromise(monitor.sampleRows(process.pid));
        expect(Option.isSome(second)).toBe(true);
        expect(Option.getOrThrow(second).some((row) => row.pid === sleeper.pid)).toBe(true);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    } finally {
      sleeper.kill("SIGKILL");
      await sleeperClosed;
    }
  });

  it("returns Option.none when no verified binary exists", async () => {
    const scope = await Effect.runPromise(Scope.make());
    try {
      const monitor = await Effect.runPromise(
        makeNativeProcessMonitor({
          candidatePath: path.join(tempRoot, "does-not-exist"),
        }).pipe(Scope.provide(scope)),
      );
      const sample = await Effect.runPromise(monitor.sampleRows(process.pid));
      expect(Option.isNone(sample)).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});
