import {
  ApprovalRequestId,
  MessageId,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { fileURLToPath } from "node:url";
import { ServerConfig } from "../../config.ts";
import * as Management from "../../mcp/sessionConnection.ts";
import {
  installManagementSessionRuntime,
  makeManagementSessionRuntime,
  type ManagementSessionGrant,
} from "../../mcp/sessionRuntime.ts";
import { createAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import { musePrivateHomeEnvironment } from "../muse/profile.ts";
import { makeMuseAdapter } from "./MuseAdapter.ts";

// Redirect only the executable to a real, test-owned Node child. The adapter
// still owns the pipes, RPC framing, admission, failure and close lifecycle.
vi.mock("node:child_process", async (importOriginal) => {
  const native = await importOriginal<typeof import("node:child_process")>();
  return {
    ...native,
    spawn: (file: string, args: string[], options: import("node:child_process").SpawnOptions) => {
      assert.equal(file, process.execPath);
      return native.spawn(
        file,
        [fileURLToPath(new URL("../testUtils/museMspFixture.cjs", import.meta.url)), ...args],
        options,
      );
    },
  };
});

// Keep every adapter scope *inside* this layer. The fixture child holds its
// working directory until native close. If its finalizer belongs to the outer
// test scope, Windows refuses the layer's earlier directory removal and POSIX
// can unlink the trace while the child is still writing it.
const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cafe-muse-adapter-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const decodeEvent = Schema.decodeUnknownSync(ProviderRuntimeEvent);
const encodeCursor = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const threadId = ThreadId.make("muse-thread");
const instanceId = ProviderInstanceId.make("custom-muse");
const modelSelection = {
  instanceId,
  model: "muse-ember-1.1",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const send = { threadId, modelSelection, input: "fixture" };
const harness = Effect.fnUntraced(function* (mode = "normal", nativeHome?: string) {
  const { baseDir: cwd } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const adapter = yield* makeMuseAdapter({
    enabled: true,
    instanceId,
    nativeHome,
    binaryPath: process.execPath,
    env: {
      FIXTURE_MODE: mode,
      ...(nativeHome
        ? musePrivateHomeEnvironment(nativeHome)
        : { META_API_KEY: "synthetic-override" }),
      MUSE_NO_AUTO_UPDATE: "0",
      SystemRoot: process.env.SystemRoot,
    },
  });
  const changes = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const events: ProviderRuntimeEvent[] = [];
  yield* Stream.runForEach(adapter.streamEvents, (event) => {
    events.push(event);
    return Queue.offer(changes, event);
  }).pipe(Effect.forkScoped({ startImmediately: true }));
  const next = (kind: ProviderRuntimeEvent["type"]) =>
    Effect.gen(function* () {
      while (true) {
        const e = yield* Queue.take(changes);
        assert.deepEqual(decodeEvent(e), e);
        assert.equal(e.provider, "muse");
        assert.equal(e.providerInstanceId, instanceId);
        if (e.type === kind) return e;
      }
    }).pipe(Effect.timeout("8 seconds"));
  const calls = fs
    .readFileString(cwd + "/fixture-calls")
    .pipe(Effect.map((text) => text.trim().split("\n")));
  const start = {
    threadId,
    cwd,
    modelSelection,
    providerInstanceId: instanceId,
    runtimeMode: "full-access" as const,
  };
  return { start, adapter, events, next, calls };
});

const managementFixture = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runtime = makeManagementSessionRuntime();
  const grants: ManagementSessionGrant[] = [];
  const release = installManagementSessionRuntime({
    ...runtime,
    issue: (input) =>
      runtime.issue(input).pipe(
        Effect.map((grant) => {
          grants.push(grant);
          return grant;
        }),
      ),
  });
  const make = Management.makeManagementMcpSession;
  // Exercise real private connection files without requiring a dist build.
  // The MSP fixture inspects the launch and never executes the copied file.
  const files: string[] = [];
  const spy = vi.spyOn(Management, "makeManagementMcpSession").mockImplementation((input) =>
    make({
      ...input,
      bridgeSource: fileURLToPath(new URL("../testUtils/museMspFixture.cjs", import.meta.url)),
      port: 12345,
      nativeBridgeBinary: null,
    }).pipe(
      Effect.map((binding) => {
        if (binding) files.push(binding.launch.args[1]!);
        return binding;
      }),
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      spy.mockRestore();
      release();
      runtime.close();
    }),
  );
  const live = (index: number) =>
    Effect.tryPromise(() => runtime.authorize(grants[index]!.token)).pipe(Effect.isSuccess);
  return { fs, grants, files, live };
});

it.live(
  "gives each opening a private management connection and retires even a refused resume",
  () =>
    Effect.gen(function* () {
      const { grants, files, fs, live } = yield* managementFixture();
      const { adapter, start, calls, events } = yield* harness("mcp-chat");
      const first = yield* adapter.startSession(start);
      assert.isTrue(yield* live(0));
      assert.deepInclude(grants[0]?.managementLaunchContext, {
        threadId,
        providerInstanceId: instanceId,
      });
      assert.isTrue(yield* fs.exists(files[0]!));
      const resume = { ...start, resumeCursor: first.resumeCursor };
      const resumed = yield* adapter.startSession(resume);
      assert.deepEqual(resumed.resumeCursor, first.resumeCursor);
      assert.isFalse(yield* live(0));
      assert.isFalse(yield* fs.exists(files[0]!));
      assert.isTrue(yield* live(1));
      assert.notEqual(files[0], files[1]);
      assert.equal(new Set((yield* calls).filter((line) => line.startsWith("cafe-code-"))).size, 2);
      yield* adapter.stopSession(threadId);
      assert.isFalse(yield* live(1));
      assert.isFalse(yield* fs.exists(files[1]!));
      const refused = yield* harness("mcp-foreign");
      yield* Effect.flip(refused.adapter.startSession(resume));
      assert.lengthOf(grants, 3);
      assert.isFalse(yield* live(2));
      assert.isFalse(yield* fs.exists(files[2]!));
      const projected = encodeCursor([events, first, resumed]);
      assert.isFalse(grants.some(({ token }) => projected.includes(token)));
      assert.isFalse(files.some((file) => projected.includes(file)));
    }).pipe(Effect.provide(layer)),
);

it.live(
  "opens multi-root chats automatically and requires native MCP support and an admitted account",
  () =>
    Effect.gen(function* () {
      const { grants, fs, live } = yield* managementFixture();
      const denied = yield* harness("mcp-unavailable");
      yield* Effect.flip(denied.adapter.startSession(denied.start));
      const signedOut = yield* harness("mcp-key");
      yield* Effect.flip(signedOut.adapter.startSession(signedOut.start));
      assert.lengthOf(grants, 0);
      const all = yield* harness("mcp-roots");
      const path = yield* Path.Path;
      const extra = path.join(all.start.cwd, "extra");
      yield* fs.makeDirectory(extra);
      const start = { ...all.start, additionalDirectories: [extra] };
      const first = yield* all.adapter.startSession(start);
      assert.isTrue(yield* live(0));
      yield* all.adapter.stopSession(threadId);
      yield* all.adapter.startSession({ ...start, resumeCursor: first.resumeCursor });
      assert.isTrue(yield* live(1));
      yield* all.adapter.stopSession(threadId);
      const revoked = yield* harness("mcp-revoked");
      yield* revoked.adapter.startSession(revoked.start);
      yield* revoked.adapter.sendTurn(send).pipe(Effect.result);
      yield* revoked.next("session.exited");
      assert.isFalse(yield* live(2));
    }).pipe(Effect.provide(layer)),
);

it.live(
  "rejects a mismatched native data directory before account access or session creation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "muse-private-test-" });
      const wrong = yield* harness("foreign-home", home);
      const error = yield* Effect.flip(wrong.adapter.startSession(wrong.start));
      assert.include(error.message, "private profile");
      assert.notInclude(error.message, home);
      assert.deepEqual(yield* wrong.calls, ["initialize", "closed"]);
      const unqualified = yield* harness("private-newer", home);
      yield* Effect.flip(unqualified.adapter.startSession(unqualified.start));
      assert.deepEqual(yield* unqualified.calls, ["initialize", "closed", "initialize", "closed"]);
      const isolated = yield* harness("private", home);
      const opened = yield* isolated.adapter.startSession(isolated.start);
      assert.equal(opened.providerInstanceId, instanceId);
      yield* isolated.adapter.stopSession(threadId);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("projects only a refresh hint from a valid live usage observation", () =>
  Effect.gen(function* () {
    const { adapter, start, events, next } = yield* harness("usage");
    const session = yield* adapter.startSession(start);
    const turn = yield* adapter.sendTurn(send);
    yield* next("turn.completed");
    const hints = events.filter((e) => e.type === "account.rate-limits.updated");
    assert.lengthOf(hints, 1);
    assert.deepEqual(hints[0]?.payload, { rateLimits: { refresh: true } });
    assert.equal(hints[0]?.subagentRuntimeId, session.subagentRuntimeId);
    assert.equal(hints[0]?.turnId, turn.turnId);
    assert.notInclude(encodeCursor(events), "internal-tier");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("streams once, joins close and resumes the exact native conversation without replay", () =>
  Effect.gen(function* () {
    const { adapter, start, events, next, calls } = yield* harness();
    const first = yield* adapter.startSession(start);
    assert.notInclude(encodeCursor(first.resumeCursor), "test-private");
    const turn = yield* adapter.sendTurn(send);
    const completed = yield* next("turn.completed");
    assert.equal(completed.turnId, turn.turnId);
    assert.deepInclude(completed.payload, { state: "completed" });
    assert.deepEqual(
      events.flatMap((e) => (e.type === "content.delta" ? [e.payload.delta] : [])),
      ["reply"],
    );
    assert.isFalse(
      yield* adapter.reapIdleSession(
        threadId,
        SubagentRuntimeId.make("ce4620d6-7804-45b1-897b-0dba48c2a9df"),
      ),
    );
    assert.isTrue(yield* adapter.reapIdleSession(threadId, first.subagentRuntimeId!));
    assert.equal((yield* calls).at(-1), "closed");
    const resumed = yield* adapter.startSession({ ...start, resumeCursor: first.resumeCursor });
    assert.deepEqual(resumed.resumeCursor, first.resumeCursor);
    assert.notEqual(resumed.subagentRuntimeId, first.subagentRuntimeId);
    yield* adapter.stopSession(threadId);
    assert.deepEqual(
      (yield* calls).filter((x) =>
        ["session/start", "session/resume", "turn/start", "closed"].includes(x),
      ),
      ["session/start", "turn/start", "closed", "session/resume", "closed"],
    );
    assert.lengthOf(
      events.filter((e) => e.type === "turn.completed"),
      1,
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("sends chat-owned image bytes once and rejects foreign files before turn admission", () =>
  Effect.gen(function* () {
    const { adapter, start, calls, next } = yield* harness("image");
    const { attachmentsDir } = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const image = {
      type: "image" as const,
      id: createAttachmentId(threadId)!,
      name: "fixture.png",
      mimeType: "image/png",
      sizeBytes: data.byteLength,
    };
    const path = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* fs.writeFile(path, data);
    yield* adapter.startSession(start);
    yield* Effect.flip(
      adapter.sendTurn({ ...send, attachments: [{ ...image, id: createAttachmentId("other")! }] }),
    );
    yield* Effect.flip(adapter.sendTurn({ ...send, attachments: [{ ...image, sizeBytes: 1 }] }));
    yield* adapter.sendTurn({ ...send, attachments: [image] });
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "completed" });
    assert.lengthOf(
      (yield* calls).filter((x) => x === "turn/start"),
      1,
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("keeps foreground completion live and interrupts only the admitted turn", () =>
  Effect.gen(function* () {
    const { adapter, start, next, calls } = yield* harness("hold");
    const owner = yield* adapter.startSession(start);
    const { turnId } = yield* adapter.sendTurn(send);
    yield* adapter.interruptTurn(threadId, TurnId.make("wrong"));
    assert.isFalse(yield* adapter.reapIdleSession(threadId, owner.subagentRuntimeId!));
    yield* Effect.flip(adapter.sendTurn(send));
    yield* adapter.interruptTurn(threadId, turnId);
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "cancelled" });
    assert.deepEqual(
      (yield* calls).filter((x) => x.startsWith("turn/")),
      ["turn/start", "turn/interrupt"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("answers a presented question once, with native settlement", () =>
  Effect.gen(function* () {
    const { adapter, start, next, calls } = yield* harness("ask");
    yield* adapter.startSession(start);
    yield* adapter.sendTurn(send);
    const opened = yield* next("user-input.requested");
    const id = ApprovalRequestId.make(opened.requestId!);
    yield* Effect.flip(adapter.respondToUserInput(threadId, id, { wrong: "alpha" }));
    yield* adapter.respondToUserInput(threadId, id, { q: "alpha" });
    yield* next("user-input.resolved");
    yield* next("turn.completed");
    yield* Effect.flip(adapter.respondToUserInput(threadId, id, { q: "alpha" }));
    assert.lengthOf(
      (yield* calls).filter((x) => x === "userInput/answer"),
      1,
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "refuses keys, inactive plans, incompatible peers and unadopted Full access before sending",
  () =>
    Effect.gen(function* () {
      let lastCount = 0;
      for (const mode of ["key", "inactive", "incompatible", "sandbox", "switch"]) {
        const { adapter, start, calls } = yield* harness(mode);
        if (mode === "switch") {
          yield* adapter.startSession(start);
          yield* Effect.flip(adapter.sendTurn(send));
        } else yield* Effect.flip(adapter.startSession(start));
        const recorded = yield* calls;
        const batch = recorded.slice(lastCount);
        lastCount = recorded.length;
        assert.equal(batch.at(-1), "closed");
        if (mode === "key" || mode === "inactive" || mode === "incompatible")
          assert.notInclude(batch, "session/start");
        assert.notInclude(batch, "turn/start");
        assert.isFalse(yield* adapter.hasSession(threadId));
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("rejects mismatched resumes, unsupported effort and unconfirmed background idleness", () =>
  Effect.gen(function* () {
    const { adapter, start, calls } = yield* harness("background");
    const first = yield* adapter.startSession(start);
    assert.isFalse(yield* adapter.reapIdleSession(threadId, first.subagentRuntimeId!));
    yield* Effect.flip(
      adapter.sendTurn({
        ...send,
        modelSelection: {
          ...modelSelection,
          options: [{ id: "reasoningEffort", value: "invented" }],
        },
      }),
    );
    yield* adapter.stopSession(threadId);
    const other = yield* harness("foreign");
    yield* Effect.flip(
      other.adapter.startSession({
        ...start,
        threadId: ThreadId.make("other"),
        resumeCursor: first.resumeCursor,
      }),
    );
    yield* Effect.flip(other.adapter.startSession({ ...start, resumeCursor: first.resumeCursor }));
    assert.deepEqual(
      (yield* calls).filter((x) => ["turn/start", "session/start", "session/resume"].includes(x)),
      ["session/start", "session/resume"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "never resends an unconfirmed command, leaks a refusal payload, or continues on revoked login",
  () =>
    Effect.gen(function* () {
      let count = 0;
      for (const mode of ["lost", "reject", "revoked"]) {
        const { adapter, start, next, calls } = yield* harness(mode);
        yield* adapter.startSession(start);
        if (mode === "revoked") {
          yield* adapter.sendTurn(send);
          assert.deepInclude((yield* next("turn.completed")).payload, { state: "failed" });
        } else {
          const failure = yield* Effect.flip(adapter.sendTurn(send));
          assert.notInclude(failure.message, "test-private");
          assert.notInclude(failure.message, "fixture");
        }
        yield* next("session.exited");
        assert.isFalse(yield* adapter.hasSession(threadId));
        assert.lengthOf(
          (yield* calls).filter((x) => x === "turn/start"),
          ++count,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

const steer = (expectedTurnId: TurnId, intentSequence = 31) => ({
  threadId,
  expectedTurnId,
  input: "redirect",
  messageId: MessageId.make("message-" + intentSequence),
  intentSequence,
});
const receiptKind = "turn.steer.muse-receipt";

it.live("matches one native insertion before the ACK and ignores a repeated item", () =>
  Effect.gen(function* () {
    const { adapter, start, next, events, calls } = yield* harness("steer-early");
    const owner = yield* adapter.startSession(start);
    const { turnId } = yield* adapter.sendTurn(send);
    yield* Effect.flip(adapter.steerTurn(steer(TurnId.make("wrong"))));
    yield* Effect.flip(adapter.steerTurn({ ...steer(turnId), inputOrigin: "scheduled" }));
    yield* Effect.flip(adapter.steerTurn({ ...steer(turnId), input: "[sec:example]" }));
    const result = yield* adapter.steerTurn(steer(turnId));
    assert.equal(result.turnId, turnId);
    const receipt = yield* next(receiptKind);
    assert.equal(receipt.subagentRuntimeId, owner.subagentRuntimeId);
    assert.equal(receipt.turnId, turnId);
    assert.deepEqual(receipt.payload, {
      messageId: "message-31",
      intentSequence: 31,
      outcome: "submitted",
      nextTurn: false,
    });
    yield* next("turn.completed");
    const stale = yield* Effect.flip(adapter.steerTurn(steer(turnId, 32)));
    assert.deepInclude(stale, { remoteErrorTag: "muse-follow-up-not-admitted" });
    assert.lengthOf(
      events.filter((e) => e.type === receiptKind),
      1,
    );
    assert.deepEqual(
      (yield* calls).filter((x) => x.startsWith("turn/")),
      ["turn/start", "turn/steer"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("groups two pending steers in the exact native successor and stops that successor", () =>
  Effect.gen(function* () {
    const { adapter, start, next, calls, events } = yield* harness("steer-multiple");
    yield* adapter.startSession(start);
    const { turnId } = yield* adapter.sendTurn(send);
    for (const seq of [31, 32]) yield* adapter.steerTurn(steer(turnId, seq));
    for (const seq of [31, 32]) {
      const receipt = yield* next(receiptKind);
      assert.equal(receipt.turnId, turnId);
      assert.deepEqual(receipt.payload, {
        messageId: "message-" + seq,
        intentSequence: seq,
        outcome: "submitted",
        nextTurn: true,
      });
    }
    const delta = yield* next("content.delta");
    assert.equal(delta.turnId, turnId);
    assert.deepInclude(delta.payload, { delta: "new reply" });
    assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turnId);
    yield* adapter.interruptTurn(threadId, turnId);
    const end = yield* next("turn.completed");
    assert.equal(end.turnId, turnId);
    assert.deepInclude(end.payload, { state: "cancelled" });
    assert.lengthOf(
      events.filter((e) => e.type === "turn.started"),
      1,
    );
    assert.lengthOf(
      events.filter((e) => e.type === "turn.completed"),
      1,
    );
    assert.deepEqual(
      (yield* calls).filter((x) => x.startsWith("turn/")),
      ["turn/start", "turn/steer", "turn/steer", "turn/interrupt"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("reclaims unconsumed steers before Stop and requires individual unqueue events", () =>
  Effect.gen(function* () {
    const { adapter, start, next, calls } = yield* harness("steer-stop-confirmed");
    yield* adapter.startSession(start);
    const { turnId } = yield* adapter.sendTurn(send);
    yield* adapter.steerTurn(steer(turnId));
    yield* adapter.steerTurn(steer(turnId, 32));
    yield* adapter.interruptTurn(threadId, turnId);
    const ids = new Set<number>();
    for (let index = 0; index < 2; index++) {
      const event = yield* next(receiptKind);
      if (event.type !== receiptKind) return yield* Effect.die("Missing Muse receipt");
      assert.equal(event.payload.outcome, "cancelled");
      assert.equal(event.turnId, turnId);
      ids.add(event.payload.intentSequence);
    }
    assert.deepEqual(ids, new Set([31, 32]));
    assert.deepInclude((yield* next("turn.completed")).payload, { state: "cancelled" });
    assert.deepEqual(
      (yield* calls).filter((x) => x.startsWith("turn/")),
      ["turn/start", "turn/steer", "turn/steer", "turn/unqueue", "turn/unqueue", "turn/interrupt"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "keeps missing, foreign or malformed insertions unconfirmed on cancellation or retirement",
  () =>
    Effect.gen(function* () {
      for (const mode of [
        "steer-invalid",
        "steer-foreign-start",
        "steer-stop",
        "steer-stop-refused",
        "steer-gap",
      ]) {
        const { adapter, start, next, events } = yield* harness(mode);
        yield* adapter.startSession(start);
        const { turnId } = yield* adapter.sendTurn(send);
        yield* adapter.steerTurn(steer(turnId));
        if (mode.startsWith("steer-stop")) yield* adapter.interruptTurn(threadId, turnId);
        const receipt = yield* next(receiptKind);
        assert.deepEqual(receipt.payload, {
          messageId: "message-31",
          intentSequence: 31,
          outcome: "unconfirmed",
          nextTurn: false,
        });
        yield* next("turn.completed");
        assert.lengthOf(
          events.filter((e) => e.type === receiptKind),
          1,
        );
        yield* adapter.stopSession(threadId);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "only allows queue fallback on a verified pre-write refusal and never replays uncertain steers",
  () =>
    Effect.gen(function* () {
      let count = 0;
      for (const mode of [
        "steer-idle",
        "steer-wait",
        "steer-switch",
        "steer-foreign",
        "steer-mismatch",
        "steer-lost",
      ]) {
        const { adapter, start, calls, events } = yield* harness(mode);
        yield* adapter.startSession(start);
        const { turnId } = yield* adapter.sendTurn(send);
        const failure = yield* Effect.flip(adapter.steerTurn(steer(turnId)));
        const tag = "remoteErrorTag" in failure ? failure.remoteErrorTag : undefined;
        assert.equal(
          tag,
          mode === "steer-idle" || mode === "steer-wait"
            ? "muse-follow-up-not-admitted"
            : undefined,
        );
        yield* adapter.stopSession(threadId);
        const trace = yield* calls;
        const attempts = trace.slice(count).filter((method) => method.startsWith("turn/"));
        count = trace.length;
        assert.deepEqual(
          attempts,
          mode === "steer-mismatch" || mode === "steer-lost"
            ? ["turn/start", "turn/steer"]
            : ["turn/start"],
        );
        assert.isFalse(
          events.some((e) => e.type === receiptKind && e.payload.outcome === "submitted"),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
