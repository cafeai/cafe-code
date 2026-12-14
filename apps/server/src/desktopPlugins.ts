// The inherited Node pipe handles require descriptor IO and native close events.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import {
  DesktopPluginResponse,
  makePluginFrameDecoder,
  pluginFrame,
  type DesktopPluginHandler,
  type DesktopPluginResult,
} from "@cafecode/shared/desktopPlugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { ServerConfig, type ServerConfigShape } from "./config.ts";

export class DesktopPlugins extends Context.Service<
  DesktopPlugins,
  {
    readonly manage?: DesktopPluginHandler;
  }
>()("cafecode/server/DesktopPlugins") {}

const unavailable = { kind: "error", reason: "unavailable" } as const;

// No address, token or path is accepted from the MCP client. Own the two
// descriptors once per backend, shared by every authenticated HTTP request.
export const openPluginChannel = Effect.fnUntraced(function* (
  config: Pick<ServerConfigShape, "mode" | "desktopReadinessToken" | "desktopPluginFds">,
): Effect.fn.Return<Context.Service.Shape<typeof DesktopPlugins>, typeof unavailable, Scope.Scope> {
  if (
    config.mode !== "desktop" ||
    !config.desktopReadinessToken ||
    config.desktopPluginFds?.[0] !== 7 ||
    config.desktopPluginFds[1] !== 8
  )
    return {};

  const pending = new Map<number, (result: DesktopPluginResult) => void>();
  let retired = false;
  const retire = () => {
    retired = true;
    for (const finish of pending.values()) finish(unavailable);
    pending.clear();
  };
  const open = (fd: 7 | 8) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const info = fstatSync(fd);
          if (!info.isFIFO() && !info.isSocket()) throw new Error("Expected inherited pipe");
          const socket = new Socket({ fd, readable: fd === 8, writable: fd === 7 });
          const closed = new Promise<void>((resolve) =>
            socket.once("close", () => {
              retire();
              resolve();
            }),
          );
          socket.on("error", retire);
          socket.on("end", retire);
          return { socket, closed };
        },
        catch: () => unavailable,
      }),
      ({ socket, closed }) =>
        Effect.promise(async () => {
          retire();
          socket.destroy();
          await closed;
        }),
    );
  const { socket: output } = yield* open(7);
  const { socket: input } = yield* open(8);
  const decode = makePluginFrameDecoder(DesktopPluginResponse);
  input.on("data", (chunk: Buffer) => {
    if (retired) return;
    try {
      for (const { sequence, result } of decode(chunk)) {
        const finish = pending.get(sequence);
        pending.delete(sequence);
        finish?.(result);
      }
    } catch {
      retire();
      input.destroy();
    }
  });

  let sequence = 0;
  const manage: DesktopPluginHandler = (command) =>
    Effect.callback<DesktopPluginResult>((resume) => {
      if (
        retired ||
        pending.size >= 8 ||
        output.writableNeedDrain ||
        !Number.isSafeInteger(sequence + 1)
      ) {
        return resume(Effect.succeed(unavailable));
      }
      const id = ++sequence;
      pending.set(id, (result) => resume(Effect.succeed(result)));
      try {
        output.write(pluginFrame({ sequence: id, command }));
      } catch {
        retire();
      }
      // Late responses never finish another request. No automatic resend.
      return Effect.sync(() => {
        pending.delete(id);
      });
    }).pipe(
      Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(unavailable) }),
    );
  return { manage };
});

export const DesktopPluginsLive = Layer.effect(
  DesktopPlugins,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* openPluginChannel(config).pipe(Effect.orElseSucceed(() => ({})));
  }),
);
