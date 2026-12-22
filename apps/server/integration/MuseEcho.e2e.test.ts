import { ProviderInstanceId, ProviderRuntimeEvent, ThreadId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, vi } from "vitest";
import { ServerConfig } from "../src/config.ts";
import { makeMuseAdapter } from "../src/provider/Layers/MuseAdapter.ts";

// Opt-in, private HOME and no credentials. Production has no echo switch.
// Run the real installed MSP binary while substituting only the billing and
// catalog replies that are absent on echo. Require native echo evidence for
// each opened session before allowing the synthetic input to reach stdio.
vi.mock("node:child_process", async (importOriginal) => {
  const native = await importOriginal<typeof import("node:child_process")>();
  return {
    ...native,
    spawn: (file: string, args: string[], options: import("node:child_process").SpawnOptions) => {
      assert.deepEqual(args, ["serve", "--provider", "meta", "--contributor-mode", "off"]);
      return native.spawn(
        file,
        ["serve", "--provider", "echo", "--contributor-mode", "off"],
        options,
      );
    },
  };
});

vi.mock("../src/provider/muse/transport.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/provider/muse/transport.ts")>();
  const { is, Struct, Literal, String } = await import("effect/Schema");
  const isEcho = is(
    Struct({ session: Struct({ providerId: Literal("echo"), sessionId: String }) }),
  );
  return {
    ...real,
    openMuseHost: (opts: import("../src/provider/muse/transport.ts").MuseHostOptions) =>
      real.openMuseHost(opts).pipe(
        Effect.map((host) => {
          let owner: string | undefined;
          const request: typeof host.request = (method, params) => {
            switch (method) {
              case "account/read":
                return Effect.succeed({ state: "accountLogin", credentialRequired: true });
              case "usage/refresh":
                return Effect.succeed({ subscriptionActive: true });
              case "model/list": {
                const source = { providerId: "meta", profileId: null };
                return Effect.succeed({
                  ...source,
                  source: "providerCatalog",
                  models: [
                    {
                      ...source,
                      modelId: "muse-ember-1.1",
                      displayLabel: "Echo fixture",
                      isDefault: true,
                    },
                  ],
                });
              }
              case "session/start":
              case "session/resume":
              case "session/read":
                return host.request(method, params).pipe(
                  Effect.map((result) => {
                    if (!isEcho(result))
                      throw new Error("This test requires a session owned by echo.");
                    if (method !== "session/read") owner = result.session.sessionId;
                    return { ...result, session: { ...result.session, providerId: "meta" } };
                  }),
                );
              case "turn/start":
                if (!owner || params.sessionId !== owner)
                  return Effect.die("Missing native echo ownership.");
                return host.request(method, params);
              default:
                return Effect.die("Unexpected native command.");
            }
          };
          return {
            ...host,
            request,
            get closed() {
              return host.closed;
            },
          };
        }),
      ),
  };
});

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cafecode-muse-echo-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const check = Schema.decodeUnknownSync(ProviderRuntimeEvent);
describe.skipIf(!process.env.CAFE_MUSE_ECHO_BINARY)("Muse Code echo host", () => {
  it.live("streams two separate turns across a joined child close and exact native resume", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "muse-echo-profile-" });
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "muse-echo-work-" });
      const instanceId = ProviderInstanceId.make("muse-echo");
      const threadId = ThreadId.make("echo-chat");
      const adapter = yield* makeMuseAdapter({
        enabled: true,
        instanceId,
        binaryPath: process.env.CAFE_MUSE_ECHO_BINARY!,
        env: {
          HOME: home,
          CFFIXED_USER_HOME: home,
          USERPROFILE: home,
          PATH: process.env.PATH,
          XDG_CONFIG_HOME: home + "/.config",
          XDG_DATA_HOME: home + "/.local/share",
          XDG_CACHE_HOME: home + "/.cache",
          TMPDIR: home,
          TEMP: home,
          TMP: home,
          SystemRoot: process.env.SystemRoot,
          APPDATA: home + "/appdata",
          LOCALAPPDATA: home + "/local",
        },
      });
      const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
      yield* Stream.runForEach(adapter.streamEvents, (e) => Queue.offer(events, e)).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const start = {
        cwd,
        threadId,
        runtimeMode: "full-access" as const,
        modelSelection: { instanceId, model: "muse-ember-1.1" },
      };
      const run = Effect.fnUntraced(function* (input: string) {
        const sent = yield* adapter.sendTurn({ threadId, input });
        let response = "";
        while (true) {
          const event = check(yield* Queue.take(events).pipe(Effect.timeout("10 seconds")));
          if (event.type === "content.delta") {
            assert.equal(event.turnId, sent.turnId);
            response += event.payload.delta;
          }
          if (event.type === "turn.completed") {
            assert.equal(event.turnId, sent.turnId);
            assert.equal(event.payload.state, "completed");
            break;
          }
        }
        assert.equal(response, "echo: " + input);
        yield* adapter.stopSession(threadId);
      });
      const first = yield* adapter.startSession(start);
      yield* run("first synthetic fixture");
      const second = yield* adapter.startSession({ ...start, resumeCursor: first.resumeCursor });
      assert.deepEqual(second.resumeCursor, first.resumeCursor);
      yield* run("second synthetic fixture");
    }).pipe(Effect.provide(layer)),
  );
});
