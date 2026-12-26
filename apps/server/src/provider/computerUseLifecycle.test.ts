import { CODEX_MAX_CONCURRENT_SUBAGENTS, ComputerUseReport } from "@cafecode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import type { V2McpServerToolCallParams } from "effect-codex-app-server/schema";
import { makeComputerUseLifecycle } from "./computerUseLifecycle.ts";

const item = { id: "call", type: "mcpToolCall", server: "cua_repl", tool: "js" };
const isReport = Schema.is(ComputerUseReport);

function harness(options: Partial<Parameters<typeof makeComputerUseLifecycle>[0]> = {}) {
  const calls: V2McpServerToolCallParams[] = [];
  const lifecycle = makeComputerUseLifecycle({
    platform: "macos",
    ...options,
    call: (params) => {
      calls.push(params);
      return options.call?.(params) ?? Effect.succeed({ isError: false });
    },
  });
  function use(thread = "root", turn = "turn") {
    lifecycle.started(thread, turn, item, "root");
    lifecycle.completed(thread, turn, item);
  }
  return { ...lifecycle, calls, use };
}

describe("Computer Use lifecycle", () => {
  it.effect(
    "requires an exact outstanding call and publishes only content-free invalidations",
    () =>
      Effect.gen(function* () {
        const changes: unknown[][] = [];
        const h = harness({ onChange: (...args) => changes.push(args) });
        const initial = h.report();
        expect(initial).toMatchObject({ state: "idle", canClear: false });
        expect(yield* h.clear(initial.revision)).toBeNull();
        for (const other of [
          null,
          { ...item, type: "dynamicToolCall" },
          { ...item, server: "other" },
          { ...item, tool: "turn_ended" },
          { ...item, pluginId: "user-supplied" },
          { ...item, environmentId: "remote" },
        ]) {
          h.started("root", "turn", other, "root");
        }
        expect(h.report()).toEqual(initial);
        expect(changes).toEqual([]);

        h.started("root", "turn", { ...item, arguments: { code: "private" } }, "root");
        h.started("root", "turn", item, "root");
        const reset = { ...item, id: "parallel", tool: "js_reset" };
        h.started("root", "turn", reset, "root");
        h.completed("root", "turn", item);
        const active = h.report();
        expect(active).toMatchObject({ state: "active", canClear: false });
        h.completed("child", "turn", reset);
        h.completed("root", "old", reset);
        h.completed("root", "turn", { ...reset, server: "other" });
        h.completed("root", "turn", { ...reset, tool: "js" });
        expect(h.report()).toEqual(active);
        expect(yield* h.clear(active.revision)).toBeNull();
        h.completed("root", "turn", reset);
        const pending = h.report();
        expect(pending).toEqual({
          platform: "macos",
          revision: expect.any(String),
          state: "pending",
          canClear: true,
        });
        expect(isReport(pending)).toBe(true);
        expect(changes).toEqual([[], [], [], []]);
        expect(yield* h.clear(active.revision)).toBeNull();
        expect(h.calls).toEqual([]);
      }),
  );

  it.effect("releases between calls and only resets on a new explicit post-turn action", () =>
    Effect.gen(function* () {
      const h = harness();
      h.use();
      const first = h.report();
      expect(yield* h.clear(first.revision)).toMatchObject({ state: "idle", canClear: false });
      expect(yield* h.clear(first.revision)).toBeNull();
      h.use();
      yield* h.finish("root", "old", "Stop");
      expect(h.report().state).toBe("pending");
      yield* h.finish("root", "turn", "Stop");
      yield* h.finish("root", "turn", "Stop");
      const ended = h.report();
      expect(ended).toMatchObject({ state: "idle", canClear: true });
      expect(yield* h.clear(first.revision)).toBeNull();
      expect(yield* h.clear(ended.revision)).toMatchObject({ state: "idle", canClear: false });
      expect(yield* h.clear(h.report().revision)).toBeNull();
      const stop = {
        threadId: "root",
        server: "cua_repl",
        tool: "turn_ended",
        arguments: { hook_event_name: "Stop", session_id: "root", turn_id: "turn" },
      };
      expect(h.calls).toEqual([
        stop,
        stop,
        { threadId: "root", server: "cua_repl", tool: "js_reset", arguments: {} },
      ]);
    }),
  );

  it.effect("does not stall unrelated notifications and joins the hook once on close", () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const release = yield* Latch.make();
      const h = harness({ call: () => release.await.pipe(Effect.as({})) });
      h.use();
      yield* h.finishIn(scope, "root", "turn", "Stop");
      yield* h.finishIn(scope, "root", "turn", "Stop");
      expect(h.report().state).toBe("cleaning");
      h.started("child", "child-turn", item, "root");
      expect(h.report().state).toBe("active");
      const close = yield* Effect.forkChild(h.close, { startImmediately: true });
      expect(h.calls.map((call) => call.threadId)).toEqual(["root", "child"]);
      yield* release.open;
      yield* Fiber.join(close);
      expect(h.report()).toMatchObject({ state: "idle", canClear: false });
      expect(h.calls).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("joins simultaneous completion and refuses a second clear while busy", () =>
    Effect.gen(function* () {
      const started = yield* Latch.make();
      const release = yield* Latch.make();
      const h = harness({
        call: () => started.open.pipe(Effect.andThen(release.await), Effect.as({})),
      });
      h.use();
      const revision = h.report().revision;
      const clear = yield* Effect.forkChild(h.clear(revision));
      yield* started.await;
      expect(h.report()).toMatchObject({ state: "cleaning", canClear: false });
      expect(yield* h.clear(revision)).toBeNull();
      expect(yield* h.clear(h.report().revision)).toBeNull();
      const finish = yield* Effect.forkChild(h.finish("root", "turn", "Stop"), {
        startImmediately: true,
      });
      yield* release.open;
      yield* Fiber.join(finish);
      yield* Fiber.join(clear);
      expect(h.report()).toMatchObject({ state: "idle", canClear: true });
      expect(h.calls).toHaveLength(1);
    }),
  );

  it.effect("a later call survives a late clear RPC and cancels queued resets", () =>
    Effect.gen(function* () {
      const started = yield* Latch.make();
      const release = yield* Latch.make();
      const h = harness({
        call: ({ tool }) =>
          tool === "js_reset"
            ? started.open.pipe(Effect.andThen(release.await), Effect.as({ isError: true }))
            : Effect.succeed({}),
      });
      for (const owner of ["root", "a", "b", "c", "d"]) {
        h.use(owner);
        yield* h.finish(owner, "turn", "Stop");
      }
      const clear = yield* Effect.forkChild(h.clear(h.report().revision));
      yield* started.await;
      h.started("root", "new", item, "root");
      yield* release.open;
      yield* Fiber.join(clear);
      expect(h.report()).toMatchObject({ state: "active", canClear: false });
      expect(h.calls.some(({ threadId, tool }) => threadId === "d" && tool === "js_reset")).toBe(
        false,
      );
      h.completed("root", "new", item);
      yield* h.finish("root", "new", "Interrupt");
      expect(h.calls.at(-1)).toMatchObject({
        threadId: "root",
        tool: "turn_ended",
        arguments: { hook_event_name: "Interrupt", turn_id: "new" },
      });
    }),
  );

  for (const platform of ["macos", "windows"] as const) {
    it.effect(`scopes ${platform} interruptions and close to the original owner`, () =>
      Effect.gen(function* () {
        const h = harness({ platform });
        h.use("child", "child-turn");
        h.started("root", "root-turn", item, "root");
        yield* h.finish("child", "child-turn", "Interrupt");
        expect(h.report().state).toBe("active");
        yield* h.close;
        h.use("retired");
        yield* h.close;
        expect(yield* h.clear(h.report().revision)).toBeNull();
        expect(h.calls).toEqual([
          {
            threadId: "child",
            server: "cua_repl",
            tool: "turn_ended",
            arguments: {
              hook_event_name: "SubagentStop",
              session_id: platform === "windows" ? "root" : "child",
              turn_id: "child-turn",
            },
          },
          {
            threadId: "root",
            server: "cua_repl",
            tool: "turn_ended",
            arguments: { hook_event_name: "Interrupt", session_id: "root", turn_id: "root-turn" },
          },
        ]);
      }),
    );
  }

  it.effect(
    "retains a rejected child cleanup across root success without retry or retargeting",
    () =>
      Effect.gen(function* () {
        const h = harness({
          call: ({ threadId }) =>
            threadId === "child"
              ? Effect.fail(CodexAppServerRequestError.invalidRequest("sensitive details"))
              : Effect.succeed({}),
        });
        h.use();
        h.use("child");
        yield* h.finish("child", "turn", "SubagentStop");
        yield* h.finish("root", "turn", "Stop");
        expect(h.report()).toMatchObject({ state: "failed", canClear: true });
        expect(yield* h.clear(h.report().revision)).toMatchObject({
          state: "failed",
          canClear: false,
        });
        yield* h.close;
        expect(
          h.calls.filter(({ threadId }) => threadId === "child").map(({ tool }) => tool),
        ).toEqual(["turn_ended", "js_reset"]);
        expect(h.calls).toHaveLength(4);
      }),
  );

  it.effect("allows the native four-second hook but records a timeout without replaying it", () =>
    Effect.gen(function* () {
      const h = harness({
        call: ({ tool }) =>
          tool === "turn_ended" ? Effect.never : Effect.succeed({ isError: true }),
      });
      h.use();
      const pending = yield* Effect.forkChild(h.finish("root", "turn", "Stop"));
      yield* TestClock.adjust("4 seconds");
      expect(h.report()).toMatchObject({ state: "cleaning", canClear: false });
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(pending);
      expect(h.report()).toMatchObject({ state: "failed", canClear: true });
      yield* h.finish("root", "turn", "Stop");
      expect(yield* h.clear(h.report().revision)).toMatchObject({
        state: "failed",
        canClear: false,
      });
      expect(h.calls.map(({ tool }) => tool)).toEqual(["turn_ended", "js_reset"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "an interrupted explicit reset consumes the revision and never wedges the next turn",
    () =>
      Effect.gen(function* () {
        const started = yield* Latch.make();
        const h = harness({
          call: ({ tool }) =>
            tool === "js_reset"
              ? started.open.pipe(Effect.andThen(Effect.never))
              : Effect.succeed({}),
        });
        h.use();
        yield* h.finish("root", "turn", "Stop");
        const clear = yield* Effect.forkChild(h.clear(h.report().revision));
        yield* started.await;
        yield* Fiber.interrupt(clear);
        expect(h.report()).toMatchObject({ state: "failed", canClear: false });
        expect(yield* h.clear(h.report().revision)).toBeNull();
        h.use("root", "next");
        yield* h.finish("root", "next", "Stop");
        expect(h.report()).toMatchObject({ state: "idle", canClear: true });
        expect(h.calls.map(({ tool }) => tool)).toEqual(["turn_ended", "js_reset", "turn_ended"]);
      }),
  );

  it.effect("keeps an unidentifiable call active and retains a bounded set of retired owners", () =>
    Effect.gen(function* () {
      const h = harness();
      h.started("root", "turn", { ...item, id: undefined }, "root");
      h.completed("root", "turn", item);
      for (let n = 0; n < CODEX_MAX_CONCURRENT_SUBAGENTS + 2; n++) {
        const child = `child-${n}`;
        h.use(child);
        yield* h.finish(child, "turn", "SubagentStop");
      }
      expect(h.report()).toMatchObject({ state: "active", canClear: false });
      yield* h.finish("root", "turn", "Stop");
      yield* h.clear(h.report().revision);
      const resets = h.calls.filter(({ tool }) => tool === "js_reset");
      expect(resets).toHaveLength(CODEX_MAX_CONCURRENT_SUBAGENTS + 1);
      expect(resets[0]?.threadId).toBe("root");
      expect(resets.some(({ threadId }) => threadId === "child-0")).toBe(false);
    }),
  );
});
