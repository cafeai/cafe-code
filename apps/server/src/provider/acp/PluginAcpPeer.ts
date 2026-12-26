import type * as Path from "effect/Path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as AcpProtocol from "effect-acp/protocol";
import * as AcpSchema from "effect-acp/schema";
import { APPLICATION_VERSION } from "../../applicationVersion.ts";
import type { ApprovedDriver, ApprovedDriverRef } from "../ApprovedDriverCatalog.ts";
import { terminateProbeChild } from "../providerSnapshot.ts";
import { collectSessionConfigOptionValues } from "./AcpRuntimeModel.ts";

const encoder = new TextEncoder();
/** Stop pre-admission work immediately, including a hung initialize or
 * session/new. Already admitted turns drain under their own owner instead. */
export function awaitDriverRetirement(current: ApprovedDriverRef, approved: ApprovedDriver) {
  return SubscriptionRef.changes(current).pipe(
    Stream.filter((revision) => revision !== approved),
    Stream.runHead,
    Effect.asVoid,
  );
}

const initializedResponse = Schema.decodeUnknownEffect(AcpSchema.InitializeResponse);
const newSessionResponse = Schema.decodeUnknownEffect(AcpSchema.NewSessionResponse);
const resumeSessionResponse = Schema.decodeUnknownEffect(AcpSchema.ResumeSessionResponse);
const configOptionResponse = Schema.decodeUnknownEffect(AcpSchema.SetSessionConfigOptionResponse);
const modelResponse = Schema.decodeUnknownEffect(AcpSchema.SetSessionModelResponse);
const promptResponse = Schema.decodeUnknownEffect(AcpSchema.PromptResponse);
const id = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,256}$/u)));

export function pluginEnvironment(
  admitted: NodeJS.ProcessEnv,
  paths: Path.Path,
): NodeJS.ProcessEnv {
  // Never pass the server's env wholesale. In particular no loader overrides,
  // daemon handles, Cafe/MCP tokens or credentials for another provider. OS
  // account access remains intrinsic to the explicitly trusted native tier.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
  ]) {
    if (admitted[key]) env[key] = admitted[key];
  }
  const path = admitted.PATH ?? admitted.Path;
  const delimiter = paths.sep === "\\" ? ";" : ":";
  if (path) env.PATH = path.split(delimiter).filter(paths.isAbsolute).join(delimiter);
  return env;
}

type ModelState = Pick<AcpSchema.NewSessionResponse, "models" | "configOptions">;
function modelControl(setup: ModelState) {
  const options = setup.configOptions?.filter((option) => option.category === "model") ?? [];
  if (options.length !== 1) return undefined;
  const option = options[0];
  if (!option || option.type !== "select" || !id(option.id)) return undefined;
  return option;
}

/**
 * A private, inherited stdio pair authenticates exactly this child. It has
 * neither a network listener nor client file, shell, permission or MCP RPCs.
 * The same Effect ACP transport used for bundled agents decodes notifications,
 * fences request IDs and enforces the narrower external text frame budget.
 */
export const connectPluginAcp = Effect.fn("connectPluginAcp")(function* (input: {
  readonly paths: Path.Path;
  readonly approved: ApprovedDriver;
  readonly isCurrent: () => boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly cwd?: string;
  readonly onUpdate?: (notification: AcpSchema.SessionNotification) => Effect.Effect<void>;
}) {
  const { approved, spawner } = input;
  const { executable, args } = approved.driver;
  if (
    !input.paths.isAbsolute(executable) ||
    (input.paths.sep === "\\" && executable.startsWith("/")) ||
    !(yield* approved.admitted) ||
    !input.isCurrent()
  )
    return yield* Effect.fail("unavailable");
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, args, {
      cwd: input.cwd ?? input.paths.dirname(executable),
      env: input.env,
      extendEnv: false,
      shell: false,
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
  );
  yield* Effect.addFinalizer(() => terminateProbeChild(child, "1 second"));
  if (!input.isCurrent()) return yield* Effect.fail("revoked");
  const exited = yield* Deferred.make<void>();
  const terminated = Deferred.succeed(exited, undefined).pipe(Effect.asVoid);
  yield* child.exitCode.pipe(Effect.ignore, Effect.andThen(terminated), Effect.forkScoped);
  const protocol = yield* AcpProtocol.makeAcpPatchedProtocol({
    stdio: Stdio.make({
      args: Effect.succeed([]),
      stdin: child.stdout,
      stdout: () =>
        Sink.mapInput(child.stdin, (value: string | Uint8Array) =>
          typeof value === "string" ? encoder.encode(value) : value,
        ),
      stderr: () => Sink.drain,
    }),
    textOnlyPeer: true,
    serverRequestMethods: new Set(),
    onTermination: () => terminated,
    onNotification: (event) =>
      event._tag === "SessionUpdate" && input.onUpdate ? input.onUpdate(event.params) : Effect.void,
  });
  const initialized = yield* protocol
    .request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "Cafe Code", version: APPLICATION_VERSION },
      clientCapabilities: {},
    })
    .pipe(Effect.flatMap(initializedResponse));
  if (initialized.protocolVersion !== 1) return yield* Effect.fail("protocol");
  const open = (cwd: string, resume: string | undefined) =>
    Effect.gen(function* () {
      if (!(yield* approved.admitted) || !input.isCurrent()) return yield* Effect.fail("revoked");
      const params = { cwd, mcpServers: [] };
      if (resume === undefined) {
        const created = yield* protocol
          .request("session/new", params)
          .pipe(Effect.flatMap(newSessionResponse));
        if (!id(created.sessionId)) return yield* Effect.fail("identity");
        return created;
      }
      if (!id(resume)) return yield* Effect.fail("identity");
      // Load replay is ignored until the native reply has been acknowledged.
      // Never replace a rejected resume with a fresh conversation.
      const capabilities = initialized.agentCapabilities;
      const method = capabilities?.sessionCapabilities?.resume
        ? "session/resume"
        : capabilities?.loadSession
          ? "session/load"
          : null;
      if (!method) return yield* Effect.fail("resume");
      const response = yield* protocol.request(method, { ...params, sessionId: resume });
      if (
        typeof response === "object" &&
        response &&
        "sessionId" in response &&
        response.sessionId !== resume
      )
        return yield* Effect.fail("identity");
      const result = yield* resumeSessionResponse(response);
      return { ...result, sessionId: resume };
    });
  const select = (sessionId: string, setup: ModelState, model: string, phase: "open" | "prompt") =>
    Effect.gen(function* () {
      if (!approved.driver.models.some((candidate) => candidate.id === model))
        return yield* Effect.fail("model");
      const option = modelControl(setup);
      if (option) {
        if (!collectSessionConfigOptionValues(option).includes(model))
          return yield* Effect.fail("model");
        // An open reply is an authoritative snapshot only for that operation.
        // Reconfirm on every turn in case native state changed while idle.
        if (phase === "open" && option.currentValue === model) return setup;
        const selected = yield* protocol
          .request("session/set_config_option", {
            sessionId,
            configId: option.id,
            value: model,
          })
          .pipe(Effect.flatMap(configOptionResponse));
        const confirmed = modelControl(selected);
        if (
          confirmed?.id !== option.id ||
          confirmed.currentValue !== model ||
          !collectSessionConfigOptionValues(confirmed).includes(model)
        )
          return yield* Effect.fail("model");
        return selected;
      }
      const { models } = setup;
      if (
        setup.configOptions?.some((control) => control.category === "model") ||
        !models?.availableModels.some((candidate) => candidate.modelId === model)
      ) {
        return yield* Effect.fail("model");
      }
      if (phase === "open" && models.currentModelId === model) return setup;
      yield* protocol
        .request("session/set_model", { sessionId, modelId: model })
        .pipe(Effect.flatMap(modelResponse));
      return { ...setup, models: { ...models, currentModelId: model } };
    });
  return {
    open,
    select,
    awaitExit: Deferred.await(exited),
    hasExited: Deferred.isDone(exited),
    cancel: (sessionId: string) => protocol.notify("session/cancel", { sessionId }),
    prompt: (
      sessionId: string,
      text: string,
      requestId: string,
      admission: AcpProtocol.AcpRequestQueueAdmission,
    ) =>
      protocol
        .request(
          "session/prompt",
          {
            sessionId,
            prompt: [{ type: "text", text }],
            userMessageId: requestId,
            _meta: { "cafe/turn": requestId },
          },
          admission,
        )
        .pipe(Effect.flatMap(promptResponse)),
  };
});

export type PluginAcpPeer = Effect.Success<ReturnType<typeof connectPluginAcp>>;
