import * as Effect from "effect/Effect";
import { openPluginChannel } from "../desktopPlugins.ts";

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const config = {
        mode: "desktop",
        desktopReadinessToken: "aa".repeat(32),
        desktopPluginFds: [7, 8],
      } as const;
      for (const other of [
        { ...config, mode: "web" },
        { mode: "desktop", desktopPluginFds: [7, 8] },
        { mode: "desktop" },
      ] as const) {
        if ((yield* openPluginChannel(other)).manage) throw new Error("Unexpected plugin channel");
      }
      const { manage } = yield* openPluginChannel(config);
      if (!manage) throw new Error("Missing plugin channel");
      const [list, save] = yield* Effect.all(
        [
          manage({ kind: "list" }),
          manage({ kind: "install", id: "theme", archiveBase64: "UEsDBAAB".repeat(5000) }),
        ],
        { concurrency: 2 },
      );
      if (list.kind !== "library" || save.kind !== "error" || save.reason !== "invalid")
        throw new Error("Mismatched desktop response");
    }),
  ),
);
