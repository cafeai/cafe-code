import { logBudgetBytes } from "@cafecode/shared/logging";
import * as Effect from "effect/Effect";
// Native bounded directory iteration and bigint identity are required for no-follow accounting.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, opendir, realpath } from "node:fs/promises";
// Use native paths for the exact profile's two log directories.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";

const maxEntries = 65_536;

// Read only metadata in the configured logs root and its provider/ directory.
// No recursive traversal through arbitrary subdirectories or symlinks. Treat a
// failed, unexpectedly large or redirected sample as no remaining allowance.
// The next refresh may recover after rotation, user cleanup or a transient race.
async function sample(logsDir: string, signal: AbortSignal): Promise<number> {
  try {
    const root = await lstat(logsDir, { bigint: true });
    if (!root.isDirectory()) return 0;
    const path = await realpath(logsDir);
    const seen = new Set<bigint>();
    let remaining = BigInt(logBudgetBytes);
    let entries = maxEntries;
    for (const dir of [path, join(path, "provider")]) {
      if (signal.aborted) return 0;
      const info = await lstat(dir, { bigint: true });
      if (!info.isDirectory() || info.dev !== root.dev || (dir === path && info.ino !== root.ino))
        return 0;
      const stream = await opendir(dir);
      for await (const entry of stream) {
        if (signal.aborted || --entries < 0) return 0;
        if (!entry.isFile()) continue;
        const file = await lstat(join(dir, entry.name), { bigint: true });
        if (!file.isFile() || file.dev !== root.dev || file.size < 0n) return 0;
        if (file.nlink > 1n) {
          if (seen.has(file.ino)) continue;
          seen.add(file.ino);
        }
        remaining -= file.size;
        if (remaining <= 0n) return 0;
      }
    }
    return Number(remaining);
  } catch {
    return 0;
  }
}

/** Soft, profile-local allowance for optional provider event recording alone.
 * Queue reservations are synchronous across both streams. Other processes and
 * outstanding buffers may overlap samples, so this is not a disk quota. No
 * cleanup or catch-up writes are scheduled when diagnostics resume. */
export function makeDiagnosticLogBudget(logsDir: string) {
  let remaining = 0;
  const refresh = Effect.gen(function* () {
    // The owning scoped fiber serializes samples. Charge concurrent reservations
    // conservatively even when a sample may already include their flushed bytes.
    const start = remaining;
    const measured = yield* Effect.promise((signal) => sample(logsDir, signal));
    remaining = Math.max(0, measured - (start - remaining));
  });
  return {
    refresh,
    available: () => remaining > 0,
    reserve: (bytes: number) => {
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > remaining) return false;
      remaining -= bytes;
      return true;
    },
  };
}
