import { randomUUID } from "node:crypto";
import {
  type BehaviorDriver,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionStartInput,
  ThreadId,
} from "@cafecode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

export const driver: BehaviorDriver = {
  protocol: "acp",
  id: "demo-agent",
  name: "Demo",
  executable:
    process.platform === "win32" ? "C:/fixture-only-cafe-acp.exe" : "/fixture-only-cafe-acp",
  args: ["--acp"],
  models: [
    { id: "first", name: "First model" },
    { id: "next", name: "Next model" },
  ],
};
export const instanceId = ProviderInstanceId.make(driver.id);
export const provider = ProviderDriverKind.make(driver.id);
export const entry: ProviderInstanceConfig = {
  driver: provider,
  enabled: true,
  config: { protocol: "acp", pluginId: driver.id },
  accountGeneration: randomUUID(),
};
export const threadId = ThreadId.make("demo-chat");
export const opening = {
  threadId,
  provider,
  providerInstanceId: instanceId,
  cwd: process.platform === "win32" ? "C:/workspace" : "/workspace",
  runtimeMode: "full-access",
  modelSelection: { instanceId, model: "next" },
} satisfies ProviderSessionStartInput;

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      id: Schema.optional(Schema.Number),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      error: Schema.optional(Schema.Unknown),
    }),
  ),
);
type Message = ReturnType<typeof decode>;
const encodeFrame = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const closedPeer = () => Effect.die("No open peer");

const configOptions = (currentValue: string) => [
  {
    id: "select-model",
    type: "select",
    category: "model",
    name: "Model",
    currentValue,
    options: driver.models.map(({ id, name }) => ({ value: id, name })),
  },
];

export function pluginPeerFixture() {
  const commands: ChildProcess.StandardCommand[] = [];
  const messages: Message[] = [];
  const signals: string[] = [];
  const prompted = Deferred.makeUnsafe<void>();
  const stalled = Deferred.makeUnsafe<void>();
  let send: (value: unknown) => Effect.Effect<unknown> = closedPeer;
  let exit: () => Effect.Effect<unknown> = closedPeer;
  let prompt: Message | undefined;
  const behavior = {
    protocolVersion: 1,
    rejectSwitch: false,
    noResume: false,
    ignoreCancel: false,
    ignoreTerm: false,
    ignoreSwitch: false,
    stallMethod: "",
  };
  const update = (
    text: string,
    sequence: number,
    sessionId = "session-id",
    correlation: unknown = prompt?.params?.userMessageId,
  ) =>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        _meta: { "cafe/turn": correlation, "cafe/sequence": sequence },
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  const complete = (stopReason = "end_turn") =>
    send({
      jsonrpc: "2.0",
      id: prompt?.id,
      result: { stopReason, userMessageId: prompt?.params?.userMessageId },
    });
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
      commands.push(command);
      const output = yield* Queue.bounded<Uint8Array>(256);
      const exited = yield* Deferred.make<void>();
      const encode = (value: unknown) =>
        Queue.offer(output, new TextEncoder().encode(encodeFrame(value) + "\n"));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Deferred.await(exited).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        kill: (options) =>
          Effect.gen(function* () {
            signals.push(options?.killSignal ?? "");
            if (behavior.ignoreTerm && options?.killSignal === "SIGTERM")
              return yield* Effect.never;
            yield* Deferred.succeed(exited, undefined);
          }),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.gen(function* () {
            const message = decode(new TextDecoder().decode(chunk));
            const respond = (result: unknown) => encode({ jsonrpc: "2.0", id: message.id, result });
            messages.push(message);
            if (message.method === behavior.stallMethod) {
              yield* Deferred.succeed(stalled, undefined);
              return;
            }
            switch (message.method) {
              case "initialize":
                yield* respond({
                  protocolVersion: behavior.protocolVersion,
                  agentCapabilities: { loadSession: !behavior.noResume },
                  authMethods: [],
                });
                break;
              case "session/new":
                yield* respond({ sessionId: "session-id", configOptions: configOptions("first") });
                break;
              case "session/load":
                send = encode;
                yield* update("ignored replay", 1);
                yield* respond({ configOptions: configOptions("first") });
                break;
              case "session/set_config_option":
                if (behavior.ignoreSwitch) break;
                yield* respond({
                  configOptions: configOptions(
                    behavior.rejectSwitch ? "first" : String(message.params?.value),
                  ),
                });
                break;
              case "session/prompt":
                prompt = message;
                send = encode;
                exit = () => Deferred.succeed(exited, undefined);
                yield* Deferred.succeed(prompted, undefined);
                break;
              case "session/cancel":
                if (!behavior.ignoreCancel) yield* complete("cancelled");
                break;
            }
          }),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return {
    commands,
    messages,
    signals,
    prompted: Deferred.await(prompted),
    stalled: Deferred.await(stalled),
    behavior,
    update,
    complete,
    send: (value: unknown) => send(value),
    exit: () => exit(),
    spawner,
  };
}
