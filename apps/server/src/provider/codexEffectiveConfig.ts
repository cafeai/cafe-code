import * as Effect from "effect/Effect";
import type { CodexAppServerClientShape } from "effect-codex-app-server/client";

/**
 * Codex 0.180 can skip assembling per-setting origin metadata. Both MCP
 * preflights need only the effective values for the exact working directory.
 * Older app servers may still include origins, so project only the config
 * here and leave each caller's deadline and failure handling intact. Never
 * cache the result across independent checks or native session owners.
 */
export function readCodexEffectiveConfig(
  client: Pick<CodexAppServerClientShape, "request">,
  cwd: string,
) {
  return client
    .request("config/read", { cwd, excludeOrigins: true })
    .pipe(Effect.map(({ config }) => config));
}
