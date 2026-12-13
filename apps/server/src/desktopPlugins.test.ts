import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import {
  DesktopPluginRequest,
  MAX_PLUGIN_FRAME_BYTES,
  makePluginFrameDecoder,
  pluginFrame,
} from "@cafecode/shared/desktopPlugins";

it.effect.skipIf(process.platform === "win32")(
  "matches out-of-order plugin replies across the real inherited pipes",
  () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [import.meta.dirname + "/testUtils/desktopPluginPeer.ts"],
          {
            extendEnv: false,
            env: {},
            stderr: "inherit",
            additionalFds: { fd7: { type: "output" }, fd8: { type: "input" } },
          },
        ),
      );
      const requests = yield* child
        .getOutputFd(7)
        .pipe(
          Stream.map(makePluginFrameDecoder(DesktopPluginRequest)),
          Stream.flattenIterable,
          Stream.take(2),
          Stream.runCollect,
        );
      assert.lengthOf(requests, 2);
      const replies = requests.toReversed().map(({ sequence, command }) => {
        if (command.kind === "install")
          assert.equal(command.archiveBase64, "UEsDBAAB".repeat(5000));
        return pluginFrame({
          sequence,
          result:
            command.kind === "list"
              ? { kind: "library", plugins: [], unreadable: 0 }
              : { kind: "error", reason: "invalid" },
        });
      });
      yield* Stream.fromIterable(replies).pipe(Stream.run(child.getInputFd(8)));
      assert.equal(yield* child.exitCode, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("rejects oversized and malformed frames, including data split across reads", () => {
  const decode = makePluginFrameDecoder(DesktopPluginRequest);
  const request = {
    sequence: 1,
    command: { kind: "install", id: "theme", archiveBase64: "UEsDBA==" },
  } as const;
  const bytes = pluginFrame(request);
  const decoded = Array.from(bytes).flatMap((byte) => decode(Uint8Array.of(byte)));
  assert.deepEqual(decoded, [request]);
  assert.throws(() =>
    decode(new TextEncoder().encode('{"sequence":9,"command":{"kind":"list","path":"/tmp"}}\n')),
  );
  assert.deepEqual(decode(new Uint8Array(MAX_PLUGIN_FRAME_BYTES)), []);
  assert.throws(() => decode(Uint8Array.of(0)));
});

it("decodes a split large plugin followed by another command in the same read", () => {
  const decode = makePluginFrameDecoder(DesktopPluginRequest);
  const request = {
    sequence: 1,
    command: { kind: "install", id: "sky", archiveBase64: "UEsDBAAB".repeat(30_000) },
  } as const;
  const bytes = pluginFrame(request);
  const next = { sequence: 2, command: { kind: "list" } } as const;
  const split = 160_003;
  assert.isAbove(split, 160_000);
  assert.deepEqual(decode(bytes.subarray(0, 300)), []);
  assert.deepEqual(decode(bytes.subarray(300, split)), []);
  assert.deepEqual(decode(Buffer.concat([bytes.subarray(split), pluginFrame(next)])), [
    request,
    next,
  ]);
});
