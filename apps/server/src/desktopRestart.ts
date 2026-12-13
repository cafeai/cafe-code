// Only the inherited pipe is eligible. No path or ambient environment lookup.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { fstatSync, writeSync } from "node:fs";
import { DESKTOP_RESTART_BYTE, DESKTOP_RESTART_FD } from "@cafecode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { ServerConfig, type ServerConfigShape } from "./config.ts";

export class DesktopRestart extends Context.Service<
  DesktopRestart,
  {
    readonly schedule?: (
      requestScope: Scope.Scope,
      onFailure: Effect.Effect<void>,
    ) => Effect.Effect<boolean>;
  }
>()("cafecode/server/DesktopRestart") {}

/** One shared reservation across all stateless MCP requests to this backend.
 * The HTTP scope closes after its response is written (or the client leaves).
 * This gives the invoking chat its receipt before teardown without guessing
 * how long SQLite settlement and response delivery will take. A disconnect
 * never cancels or replays an action that was already admitted.
 */
export function makeDesktopRestart(
  send: () => boolean,
): Context.Service.Shape<typeof DesktopRestart> {
  let reserved = false;
  return {
    schedule: (requestScope, onFailure) =>
      Effect.gen(function* () {
        if (reserved) return false;
        reserved = true;
        yield* Scope.addFinalizer(
          requestScope,
          Effect.suspend(() => (send() ? Effect.void : onFailure)),
        );
        return true;
      }),
  };
}

export function openDesktopRestartPipe(
  config: Pick<
    ServerConfigShape,
    "mode" | "dataProfile" | "desktopReadinessToken" | "providerDaemon" | "desktopRestartFd"
  >,
): Context.Service.Shape<typeof DesktopRestart> {
  if (
    config.mode !== "desktop" ||
    config.dataProfile !== "debug" ||
    !config.desktopReadinessToken ||
    config.providerDaemon?.transport !== "ipc" ||
    !config.providerDaemon.daemonId ||
    config.desktopRestartFd !== DESKTOP_RESTART_FD
  )
    return {};
  try {
    const descriptor = fstatSync(DESKTOP_RESTART_FD);
    if (!descriptor.isFIFO() && !descriptor.isSocket()) return {};
  } catch {
    return {};
  }
  return makeDesktopRestart(() => {
    try {
      // One byte, once, on a dedicated empty pipe. Never retry an uncertain
      // write or transfer the request to a later desktop/backend generation.
      return writeSync(DESKTOP_RESTART_FD, Uint8Array.of(DESKTOP_RESTART_BYTE)) === 1;
    } catch {
      return false;
    }
  });
}

export const DesktopRestartLive = Layer.effect(
  DesktopRestart,
  Effect.map(Effect.service(ServerConfig), openDesktopRestartPipe),
);
