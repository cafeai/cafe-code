import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { openDesktopRestartPipe } from "../desktopRestart.ts";

// The parent test owns the other end of fd 6. This peer opens no profiles,
// desktop instances, providers or network connections.
const debug = {
  mode: "desktop",
  dataProfile: "debug",
  desktopRestartFd: 6,
  desktopReadinessToken: "ab".repeat(32),
  providerDaemon: {
    transport: "ipc",
    daemonId: "0123456789abcdef",
    token: "fixture".repeat(8),
    httpBaseUrl: "http://provider-daemon.local",
  },
} as const;

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const { desktopRestartFd: _omit, ...legacy } = debug;
      for (const config of [
        legacy,
        { ...debug, mode: "web" },
        { ...debug, dataProfile: "production" },
        { ...debug, providerDaemon: undefined },
      ] as const) {
        if (openDesktopRestartPipe(config).schedule)
          throw new Error("Unexpected restart capability");
      }
      const { schedule } = openDesktopRestartPipe(debug);
      if (!schedule || !(yield* schedule(yield* Scope.Scope, Effect.die("handoff failed")))) {
        throw new Error("Restart unavailable");
      }
    }),
  ),
);
