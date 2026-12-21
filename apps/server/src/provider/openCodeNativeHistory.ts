import * as Effect from "effect/Effect";
import type { OpenCodeSettings } from "@cafecode/contracts";
import type { OpenCodeRuntimeShape } from "./opencodeRuntime.ts";
import type { OpenCodeProtocolVersion } from "./opencodeV2Client.ts";
import type { NativeHistoryTarget, NativeRemoval } from "./nativeHistory.ts";

export function deleteOpenCodeHistory(
  runtime: Pick<OpenCodeRuntimeShape, "connectToOpenCodeServer" | "createOpenCodeSdkClient">,
  config: Pick<OpenCodeSettings, "binaryPath" | "serverUrl" | "serverPassword">,
  env: NodeJS.ProcessEnv,
  protocol: OpenCodeProtocolVersion | undefined,
  target: NativeHistoryTarget,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const server = yield* runtime.connectToOpenCodeServer({
        binaryPath: config.binaryPath,
        serverUrl: config.serverUrl,
        environment: env,
        ...(config.serverUrl
          ? { serverPassword: config.serverPassword }
          : protocol
            ? { protocol }
            : {}),
      });
      const password = server.external ? config.serverPassword : server.serverPassword;
      const directory = target.cwd;
      const client = runtime.createOpenCodeSdkClient({
        baseUrl: server.url,
        directory,
        ...(password ? { serverPassword: password } : {}),
        ...(server.protocol ? { protocol: server.protocol } : {}),
      });
      const params = { sessionID: target.nativeId, directory };
      return yield* Effect.tryPromise(async (signal): Promise<NativeRemoval> => {
        const { data: session } = await client.session.get(params, { signal });
        if (!session || session.id !== target.nativeId || session.directory !== directory)
          return "changed";
        // Both API generations cascade to children. Do not lose a user's
        // independent fork just because its native parent was created by Cafe.
        const { data: children } = await client.session.children(params, { signal });
        if (!Array.isArray(children) || children.length) return "shared";
        const { data: status } = await client.session.status({ directory }, { signal });
        if (!status || (status[target.nativeId] && status[target.nativeId]?.type !== "idle"))
          return "busy";
        const result = await client.session.delete(params, { signal });
        if (result.data !== true) return "unconfirmed";
        // Some servers ACK a request before durable removal. Only a definitive
        // absence on this same server is evidence, never a network exception.
        const check = await client.session.get(params, { signal }).catch((error: unknown) => {
          if (
            error &&
            typeof error === "object" &&
            "response" in error &&
            error.response &&
            typeof error.response === "object" &&
            "status" in error.response &&
            error.response.status === 404
          )
            return null;
          throw error;
        });
        return check === null || check.response?.status === 404 ? "removed" : "unconfirmed";
      });
    }),
  );
}
