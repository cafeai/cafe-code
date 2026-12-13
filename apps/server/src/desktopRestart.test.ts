import { DESKTOP_RESTART_BYTE, DESKTOP_RESTART_FD } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { makeDesktopRestart } from "./desktopRestart.ts";

it.effect("only the admitted HTTP scope can release the one-shot desktop request", () =>
  Effect.gen(function* () {
    let sent = 0;
    const { schedule } = makeDesktopRestart(() => {
      sent++;
      return true;
    });
    if (!schedule) throw new Error("Missing restart scheduler");
    const first = yield* Scope.make();
    const other = yield* Scope.make();
    assert.isTrue(yield* schedule(first, Effect.die("unexpected failed send")));
    assert.isFalse(yield* schedule(other, Effect.void));
    yield* Scope.close(other, Exit.void);
    assert.equal(sent, 0);
    yield* Scope.close(first, Exit.void);
    assert.equal(sent, 1);
  }),
);

it.effect.skipIf(process.platform === "win32")(
  "delivers the Debug backend signal through the actual native child pipe",
  () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [import.meta.dirname + "/testUtils/desktopRestartPeer.ts"],
          {
            extendEnv: false,
            env: {},
            additionalFds: { fd6: { type: "output" } },
          },
        ),
      );
      const chunks = yield* child.getOutputFd(DESKTOP_RESTART_FD).pipe(Stream.runCollect);
      assert.equal(yield* child.exitCode, 0);
      assert.deepEqual(Array.from(Buffer.concat(chunks)), [DESKTOP_RESTART_BYTE]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
