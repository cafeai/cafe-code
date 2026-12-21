// The bootstrap reader accepts an inherited native descriptor. Effect's
// portable File handle intentionally no longer exposes one.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { closeSync, openSync } from "node:fs";
import * as Effect from "effect/Effect";

export const openBootstrapFixture = (file: string) => {
  const open = Effect.sync(() => openSync(file, "r"));
  // Windows hands off the original to the reader. POSIX opens a duplicate
  // through /dev/fd or /proc/self/fd, leaving the original owned by this scope.
  return process.platform === "win32"
    ? open
    : Effect.acquireRelease(open, (fd) => Effect.sync(() => closeSync(fd)));
};
