// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, describe, type TestContext } from "vitest";
import {
  AxiomSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderMcpState,
  ThreadId,
} from "@cafecode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as AcpSchema from "effect-acp/schema";
import { ServerConfig } from "../src/config.ts";
import { AxiomDriver } from "../src/provider/Drivers/AxiomDriver.ts";
import { selectAxiomPermissionOption } from "../src/provider/Layers/AxiomAdapter.ts";
import type { AcpSessionRuntimeEvent } from "../src/provider/acp/AcpSessionRuntime.ts";
import {
  applyAxiomSelection,
  configureAxiomDesktopSession,
  decodeAxiom,
  makeAxiomControl,
  makeAxiomRuntime,
} from "../src/provider/acp/AxiomAcpSupport.ts";
import { AXIOM_CURRENT_INITIALIZE_RESPONSE } from "../src/provider/testUtils/axiomAcpContractFixture.ts";

const binaryPath = process.env.CAFE_AXIOMCLI_PATH;
if (!binaryPath || !path.isAbsolute(binaryPath)) {
  throw new Error(
    "Set CAFE_AXIOMCLI_PATH to the absolute native executable for this opt-in qualification suite.",
  );
}

const debugBinaryPath = process.env.CAFE_AXIOMCLI_DEBUG_PATH;
if (debugBinaryPath !== undefined && !path.isAbsolute(debugBinaryPath)) {
  throw new Error("CAFE_AXIOMCLI_DEBUG_PATH must be an absolute path when set.");
}

const decodeAxiomSettings = Schema.decodeSync(AxiomSettings);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const debugSettings = () => decodeAxiomSettings({ binaryPath: debugBinaryPath! });

interface TrackedChild {
  readonly pid: number;
  readonly exitCode: ChildProcessSpawner.ChildProcessHandle["exitCode"];
}

function makeIsolatedSpawner(
  nativeSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  environment: NodeJS.ProcessEnv,
  tracked: TrackedChild[],
) {
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) {
        return yield* Effect.die(new Error("Expected one exact native AxiomCLI child."));
      }
      const handle = yield* nativeSpawner.spawn(
        ChildProcess.make(command.command, command.args, {
          ...command.options,
          env: environment,
          extendEnv: false,
        }),
      );
      tracked.push({ pid: Number(handle.pid), exitCode: handle.exitCode });
      return handle;
    }),
  );
}

const assertAllTrackedExited = (tracked: readonly TrackedChild[]) =>
  Effect.gen(function* () {
    expect(tracked.length).toBeGreaterThan(0);
    for (const child of tracked) {
      yield* child.exitCode.pipe(Effect.ignore, Effect.timeout("5 seconds"));
      expect(() => process.kill(child.pid, 0)).toThrow();
    }
  });

function baseIsolatedEnv(root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    AXIOM_BASE_URL: "https://127.0.0.1:1",
    AXIOM_AUTH_URL: "https://127.0.0.1:1",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.windir ? { windir: process.env.windir } : {}),
    ...extra,
  };
}

function execFileAsync(file: string, args: readonly string[]) {
  return new Promise<void>((resolve, reject) => {
    execFile(file, args, (error) => (error ? reject(error) : resolve()));
  });
}

async function createLoopbackHttpsFixture(
  context: TestContext,
  input: {
    readonly apiKey: string;
    readonly accountId?: string;
    readonly models: ReadonlyArray<Record<string, unknown>>;
  },
) {
  let rootPromise: Promise<string> | undefined;
  let server: https.Server | undefined;
  let retired = false;
  let closePromise: Promise<void> | undefined;

  const cleanup = () => {
    retired = true;
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
        });
      }
      if (rootPromise) {
        await fs.rm(await rootPromise, { recursive: true, force: true });
      }
    })();
    return closePromise;
  };

  context.signal.addEventListener("abort", () => void cleanup(), { once: true });
  context.onTestFinished(cleanup);

  rootPromise = fs.mkdtemp(path.join(os.tmpdir(), "cafe-axiom-e2e-https-"));
  const root = await fs.realpath(await rootPromise);
  if (retired || context.signal.aborted) {
    throw new Error("Loopback HTTPS fixture retired before initialization completed.");
  }

  const keyPath = path.join(root, "relay.key.pem");
  const certPath = path.join(root, "relay.cert.pem");
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign",
    "-addext",
    "extendedKeyUsage=serverAuth",
  ]);
  if (retired || context.signal.aborted) {
    throw new Error("Loopback HTTPS fixture retired after certificate generation.");
  }

  const [key, cert] = await Promise.all([
    fs.readFile(keyPath, "utf8"),
    fs.readFile(certPath, "utf8"),
  ]);
  if (retired || context.signal.aborted) {
    throw new Error("Loopback HTTPS fixture retired before HTTP listener bind.");
  }

  let authSessionRequests = 0;
  server = https.createServer({ key, cert }, (request, response) => {
    if (retired || context.signal.aborted) {
      response.destroy();
      return;
    }
    const auth = request.headers.authorization;
    if (auth !== `Bearer ${input.apiKey}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ authenticated: false }));
      return;
    }
    const reqUrl = new URL(request.url ?? "/", "https://127.0.0.1");
    if (request.method === "GET" && reqUrl.pathname === "/api/v1/auth/session") {
      authSessionRequests++;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          authenticated: true,
          account: {
            id: input.accountId ?? "cafe-e2e-account",
            display_name: "Cafe E2E",
            linked_methods: [],
          },
          session: {
            id: "cafe-e2e-session",
            expires_at: "2035-01-01T00:00:00Z",
          },
        }),
      );
      return;
    }
    if (request.method === "GET" && reqUrl.pathname === "/api/v1/relay/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(input.models));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server!.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server!.off("error", onError);
      resolve();
    };
    server!.once("error", onError);
    server!.once("listening", onListening);
    server!.listen({ host: "127.0.0.1", port: 0 });
  });

  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("Loopback HTTPS fixture did not bind an address.");
  }

  return {
    root,
    certPath,
    origin: `https://127.0.0.1:${address.port}`,
    getAuthSessionRequests: () => authSessionRequests,
  };
}

describe("Native AxiomCLI ACP qualification", () => {
  it("qualifies native Axiom ACP and extension metadata without a conversation or inference", async () => {
    const tracked: TrackedChild[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "cafe-axiom-protocol-" });
        const environment = baseIsolatedEnv(root);
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const isolatedSpawner = makeIsolatedSpawner(nativeSpawner, environment, tracked);

        const scope = yield* Scope.make("sequential");
        const { initialized, extension } = yield* makeAxiomControl(
          decodeAxiomSettings({ binaryPath }),
          root,
          environment,
          { keychainUi: process.platform === "darwin" ? "forbidden" : "interactive" },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, isolatedSpawner),
          Effect.provideService(Scope.Scope, scope),
        );

        expect(initialized.protocolVersion).toBe(1);
        expect(initialized.agentInfo?.name).toBe("axiomcli");
        expect(extension.features.securityEvidence).toBe(4);
        expect(extension.features.attachments).toBe(2);
        expect(extension.features.desktopChat).toBe(1);
        expect(extension.features.desktopAgent).toBe(1);
        expect(extension.features.webConsent).toBe(1);

        const reviewed = AXIOM_CURRENT_INITIALIZE_RESPONSE.agentCapabilities._meta.axiom.features;
        expect(extension.features.activity).toBe(reviewed.activity);
        expect(extension.features.desktopMcp).toBe(reviewed.desktopMcp);
        expect(extension.features.commandInvocation).toBe(reviewed.commandInvocation);
        expect(extension.features.billing).toBe(reviewed.billing);
        expect(extension.features.videoGeneration).toBe(reviewed.videoGeneration);
        expect(extension.features.videoResources).toBe(reviewed.videoResources);
        expect(extension.features.sessionContinuation).toBe(reviewed.sessionContinuation);
        expect(extension.features.composer).toBe(reviewed.composer);

        yield* Scope.close(scope, Exit.void);
        yield* assertAllTrackedExited(tracked);
      }).pipe(Effect.timeout(15_000), Effect.provide(NodeServices.layer), Effect.scoped),
    );
  }, 20_000);

  it("discovers unauthenticated native CLI through AxiomDriver and fails session startup closed", async () => {
    const tracked: TrackedChild[] = [];
    const instanceId = ProviderInstanceId.make("axiom-e2e-signed-out");
    const settings = decodeAxiomSettings({ binaryPath });
    await Effect.runPromise(
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "cafe-axiom-signedout-" });
        const workspace = path.join(root, "workspace");
        yield* fsEffect.makeDirectory(workspace, { recursive: true });
        const environment = baseIsolatedEnv(root);
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const isolatedSpawner = makeIsolatedSpawner(nativeSpawner, environment, tracked);

        const driver = yield* AxiomDriver.create({
          instanceId,
          displayName: "Axiom",
          enabled: true,
          environment: [],
          processEnvironment: environment,
          config: settings,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, isolatedSpawner),
          Effect.provide(ServerConfig.layerTest(workspace, { prefix: "cafe-axiom-srv-" })),
        );

        const snapshot = yield* driver.snapshot.refresh.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, isolatedSpawner),
        );
        expect(snapshot.installed).toBe(true);
        expect(typeof snapshot.version).toBe("string");
        // Isolated temp HOME has no user macOS Keychain, so --no-keychain-ui
        // reports "unknown" (unavailable Keychain) or "unauthenticated" when present.
        expect(["unauthenticated", "unknown"]).toContain(snapshot.auth.status);
        expect(snapshot.authActions).toEqual({ login: true });
        expect(snapshot.models).toEqual([]);

        const startFailure = yield* driver.adapter
          .startSession({
            threadId: ThreadId.make("e2e-signed-out-thread"),
            provider: ProviderDriverKind.make("axiom"),
            cwd: workspace,
            runtimeMode: "approval-required",
            interactionMode: "default",
            modelSelection: { instanceId, model: "tinfoil-e2e-model" },
          })
          .pipe(Effect.flip);
        expect(startFailure._tag).toContain("ProviderAdapter");

        yield* assertAllTrackedExited(tracked);
      }).pipe(Effect.timeout(25_000), Effect.provide(NodeServices.layer), Effect.scoped),
    );
  }, 30_000);

  it("authenticates against loopback HTTPS with pinned CA and enforces Keychain-backed store isolation", async (context) => {
    const apiKey = `axm_e2e_synthetic_${randomUUID().replaceAll("-", "")}`;
    const httpsFixture = await createLoopbackHttpsFixture(context, {
      apiKey,
      models: [
        {
          relay_contract_version: 2,
          id: "tinfoil-e2e-model",
          label: "Tinfoil · E2E Model",
          short_label: "Tinfoil E2E",
          model: "tinfoil-e2e-upstream",
          base_url: "https://inference.tinfoil.sh/v1",
          provider: "tinfoil",
          provider_label: "Tinfoil",
          e2ee_protocol: "tinfoil-ehbp-v1",
          e2ee_encryption_version: 1,
          attestation_protocol: "tinfoil-snp-sigstore-v1",
          context_window_tokens: 32768,
          max_output_tokens: 4096,
          input_price_microusd_per_million_tokens: 250_000,
          output_price_microusd_per_million_tokens: 1_500_000,
          supported_reasoning_efforts: ["low", "medium", "high"],
          supports_tools: true,
        },
        {
          relay_contract_version: 2,
          id: "near-e2e-model",
          label: "NEAR AI · E2E Model",
          short_label: "NEAR E2E",
          model: "near-e2e-upstream",
          base_url: "https://worker.near.ai/v1",
          provider: "near",
          provider_label: "NEAR AI",
          e2ee_protocol: "near-v3",
          e2ee_encryption_version: 2,
          attestation_protocol: "near-tdx-nvidia-gateway-v2",
          context_window_tokens: 32768,
          max_output_tokens: 4096,
          input_price_microusd_per_million_tokens: 250_000,
          output_price_microusd_per_million_tokens: 1_500_000,
          supported_reasoning_efforts: ["low", "medium", "high"],
          supports_tools: true,
        },
      ],
    });

    const tracked: TrackedChild[] = [];
    const instanceId = ProviderInstanceId.make("axiom-e2e-loopback");
    const settings = decodeAxiomSettings({ binaryPath });
    const threadId = ThreadId.make("e2e-loopback-thread");

    await Effect.runPromise(
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const stateRoot = path.join(httpsFixture.root, "state");
        const workspace = path.join(httpsFixture.root, "workspace");
        yield* fsEffect.makeDirectory(stateRoot, { recursive: true });
        yield* fsEffect.makeDirectory(workspace, { recursive: true });

        const environment = baseIsolatedEnv(stateRoot, {
          AXIOM_BASE_URL: httpsFixture.origin,
          AXIOM_AUTH_URL: httpsFixture.origin,
          AXIOM_LOCAL_RELAY_CA_FILE: httpsFixture.certPath,
          AXIOM_API_KEY: apiKey,
        });
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const isolatedSpawner = makeIsolatedSpawner(nativeSpawner, environment, tracked);

        const serverLayer = ServerConfig.layerTest(workspace, { prefix: "cafe-axiom-loop-srv-" });
        const driverScope = yield* Scope.make("sequential");
        const driver = yield* AxiomDriver.create({
          instanceId,
          displayName: "Axiom",
          enabled: true,
          environment: [],
          processEnvironment: environment,
          config: settings,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, isolatedSpawner),
          Effect.provide(serverLayer),
          Effect.provideService(Scope.Scope, driverScope),
        );

        const snapshot = yield* driver.snapshot.refresh;
        expect(httpsFixture.getAuthSessionRequests()).toBeGreaterThanOrEqual(1);
        expect(snapshot.installed).toBe(true);
        expect(encodeJson(snapshot)).not.toContain(apiKey);
        if (snapshot.auth.status === "authenticated") {
          expect(snapshot.models.map((entry) => entry.slug)).toEqual([
            "near-e2e-model",
            "tinfoil-e2e-model",
          ]);
        } else {
          // On macOS with an isolated empty HOME, release axiomcli reaches
          // opening_chats after /api/v1/auth/session and fails closed when
          // Keychain-backed SQLite encryption is unavailable.
          expect(snapshot.auth.status).toBe("unknown");
          expect(snapshot.models).toEqual([]);
          const startFailure = yield* driver.adapter
            .startSession({
              threadId,
              provider: ProviderDriverKind.make("axiom"),
              cwd: workspace,
              runtimeMode: "approval-required",
              interactionMode: "default",
              modelSelection: { instanceId, model: "tinfoil-e2e-model" },
            })
            .pipe(Effect.flip);
          expect(startFailure._tag).toContain("ProviderAdapter");
        }

        yield* Scope.close(driverScope, Exit.void);
        yield* assertAllTrackedExited(tracked);
      }).pipe(Effect.timeout(40_000), Effect.provide(NodeServices.layer), Effect.scoped),
    );
  }, 50_000);
});

const createDebugAuthFixture = async (context: TestContext) => {
  const apiKey = `axm_e2e_debug_${randomUUID().replaceAll("-", "")}`;
  const httpsFixture = await createLoopbackHttpsFixture(context, {
    apiKey,
    accountId: "local-test-account",
    models: [],
  });
  return {
    envFor: (stateRoot: string, runner: string) =>
      baseIsolatedEnv(stateRoot, {
        AXIOMCLI_TEST_RUNNER: runner,
        AXIOM_BASE_URL: httpsFixture.origin,
        AXIOM_AUTH_URL: httpsFixture.origin,
        AXIOM_LOCAL_RELAY_CA_FILE: httpsFixture.certPath,
        AXIOM_API_KEY: apiKey,
      }),
  };
};

describe.skipIf(!debugBinaryPath)("Native AxiomCLI debug-runner ACP lifecycle", () => {
  it("supports desktop session setup, MCP list, /help, multi-turn streaming, stop, resume, and model/thinking switching (echo)", async (context) => {
    const authFixture = await createDebugAuthFixture(context);
    const tracked: TrackedChild[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "cafe-axiom-echo-" });
        const workspace = path.join(root, "workspace");
        yield* fsEffect.makeDirectory(workspace, { recursive: true });
        const env = authFixture.envFor(root, "echo");
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = makeIsolatedSpawner(nativeSpawner, env, tracked);

        const scope1 = yield* Scope.make("sequential");
        const events1: AcpSessionRuntimeEvent[] = [];
        const runtime1 = yield* makeAxiomRuntime(
          debugSettings(),
          { cwd: workspace, frontend: "desktop-chat" },
          () => {},
          env,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Scope.Scope, scope1),
        );
        yield* Stream.runForEach(runtime1.getEvents(), (event) =>
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
            : Effect.sync(() => {
                events1.push(event);
              }),
        ).pipe(Effect.forkIn(scope1, { startImmediately: true }));

        const started1 = yield* runtime1.start();
        yield* applyAxiomSelection(runtime1, {
          instanceId: ProviderInstanceId.make("axiom-debug-e2e"),
          model: "glm-5-2",
          options: [{ id: "thinkingLevel", value: "medium" }],
        });
        const agent = yield* configureAxiomDesktopSession(runtime1, started1.sessionId, {
          cwd: workspace,
          enabled: true,
          permission: "approve_commands",
        });

        const mcpList = yield* runtime1
          .request("_axiom/desktop/mcp", {
            threadId: started1.sessionId,
            action: { kind: "list" },
          })
          .pipe(Effect.flatMap((value) => decodeAxiom(ProviderMcpState, value)));
        expect(mcpList.servers).toEqual([]);

        const helpResult = yield* runtime1
          .request("_axiom/session/command", {
            sessionId: started1.sessionId,
            command: "/help",
          })
          .pipe(Effect.flatMap((value) => decodeAxiom(AcpSchema.PromptResponse, value)));
        expect(helpResult.stopReason).toBe("end_turn");

        yield* runtime1.prompt({
          prompt: [{ type: "text", text: "first turn echo" }],
          _meta: {
            axiom: {
              clientItemId: randomUUID(),
              attachments: [],
              webEnabled: false,
              agentRevision: agent.revision,
            },
          },
        });
        yield* runtime1.finishPromptEvents;

        yield* applyAxiomSelection(runtime1, {
          instanceId: ProviderInstanceId.make("axiom-debug-e2e"),
          model: "alternate-model",
          options: [{ id: "thinkingLevel", value: "high" }],
        });
        yield* runtime1.prompt({
          prompt: [{ type: "text", text: "second turn echo" }],
          _meta: {
            axiom: {
              clientItemId: randomUUID(),
              attachments: [],
              webEnabled: false,
              agentRevision: agent.revision,
            },
          },
        });
        yield* runtime1.finishPromptEvents;

        const text1 = events1
          .filter((event) => event._tag === "ContentDelta")
          .map((event) => event.text)
          .join("");
        expect(text1).toContain("AxiomCLI received: first turn echo");
        expect(text1).toContain("AxiomCLI received: second turn echo");

        yield* Scope.close(scope1, Exit.void);
        yield* tracked.at(-1)!.exitCode.pipe(Effect.ignore, Effect.timeout("5 seconds"));

        // Resume persisted desktop-chat session (local_restore single config option) and switch model/thinking.
        const scope2 = yield* Scope.make("sequential");
        const events2: AcpSessionRuntimeEvent[] = [];
        const runtime2 = yield* makeAxiomRuntime(
          debugSettings(),
          {
            cwd: workspace,
            frontend: "desktop-chat",
            resumeSessionId: started1.sessionId,
            nativeResumeCwd: agent.workingDirectory,
          },
          () => {},
          env,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Scope.Scope, scope2),
        );
        yield* Stream.runForEach(runtime2.getEvents(), (event) =>
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
            : Effect.sync(() => {
                events2.push(event);
              }),
        ).pipe(Effect.forkIn(scope2, { startImmediately: true }));

        yield* runtime2.start();
        yield* applyAxiomSelection(runtime2, {
          instanceId: ProviderInstanceId.make("axiom-debug-e2e"),
          model: "glm-5-2",
          options: [{ id: "thinkingLevel", value: "low" }],
        });
        const configAfterSwitch = yield* runtime2.getConfigOptions;
        expect(configAfterSwitch.find((opt) => opt.id === "model")?.currentValue).toBe("glm-5-2");
        expect(configAfterSwitch.find((opt) => opt.id === "thinking")?.currentValue).toBe("low");

        yield* runtime2.prompt({
          prompt: [{ type: "text", text: "resumed turn echo" }],
          _meta: {
            axiom: {
              clientItemId: randomUUID(),
              attachments: [],
              webEnabled: false,
              agentRevision: agent.revision,
            },
          },
        });
        yield* runtime2.finishPromptEvents;
        const text2 = events2
          .filter((event) => event._tag === "ContentDelta")
          .map((event) => event.text)
          .join("");
        expect(text2).toContain("AxiomCLI received: resumed turn echo");

        yield* Scope.close(scope2, Exit.void);
        yield* assertAllTrackedExited(tracked);
      }).pipe(Effect.timeout(25_000), Effect.provide(NodeServices.layer), Effect.scoped),
    );
  }, 30_000);

  it("executes native workspace edit and retains trailing DiffAvailable after ToolCompleted", async (context) => {
    const authFixture = await createDebugAuthFixture(context);
    const tracked: TrackedChild[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "cafe-axiom-edit-" });
        const workspace = path.join(root, "workspace");
        yield* fsEffect.makeDirectory(workspace, { recursive: true });
        yield* fsEffect.writeFileString(path.join(workspace, "frontend.txt"), "before\n");

        const env = authFixture.envFor(root, "workspace_edit");
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = makeIsolatedSpawner(nativeSpawner, env, tracked);

        const scope = yield* Scope.make("sequential");
        const events: AcpSessionRuntimeEvent[] = [];
        const runtime = yield* makeAxiomRuntime(
          debugSettings(),
          { cwd: workspace, frontend: "desktop-chat" },
          () => {},
          env,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Scope.Scope, scope),
        );
        yield* Stream.runForEach(runtime.getEvents(), (event) =>
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
            : Effect.sync(() => {
                events.push(event);
              }),
        ).pipe(Effect.forkIn(scope, { startImmediately: true }));

        const started = yield* runtime.start();
        const agent = yield* configureAxiomDesktopSession(runtime, started.sessionId, {
          cwd: workspace,
          enabled: true,
          permission: "full_access",
        });

        yield* runtime.prompt({
          prompt: [{ type: "text", text: "apply edit" }],
          _meta: {
            axiom: {
              clientItemId: randomUUID(),
              attachments: [],
              webEnabled: false,
              agentRevision: agent.revision,
            },
          },
        });
        yield* runtime.finishPromptEvents;

        const toolEvents = events.filter(
          (event): event is Extract<typeof event, { _tag: "ToolCallUpdated" }> =>
            event._tag === "ToolCallUpdated",
        );
        const finalToolEvent = toolEvents.at(-1);
        const editedFilePath = path.join(agent.workingDirectory, "frontend.txt");
        expect(finalToolEvent?.toolCall).toMatchObject({
          kind: "edit",
          status: "completed",
          data: {
            locations: [{ path: editedFilePath }],
            content: [
              { type: "content", content: { type: "text", text: "updated frontend.txt" } },
              {
                type: "diff",
                path: editedFilePath,
                oldText: "before\n",
                newText: "after\n",
              },
            ],
          },
        });
        expect(yield* fsEffect.readFileString(path.join(workspace, "frontend.txt"))).toBe(
          "after\n",
        );

        yield* Scope.close(scope, Exit.void);
        yield* assertAllTrackedExited(tracked);
      }).pipe(Effect.timeout(25_000), Effect.provide(NodeServices.layer), Effect.scoped),
    );
  }, 30_000);

  it("handles native permission approval and structured UUID elicitation callbacks cleanly", async (context) => {
    const authFixture = await createDebugAuthFixture(context);
    const tracked: TrackedChild[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "cafe-axiom-callbacks-" });
        const workspace = path.join(root, "workspace");
        yield* fsEffect.makeDirectory(workspace, { recursive: true });
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        // 1) Permission callback ("approval" runner)
        {
          const env = authFixture.envFor(root, "approval");
          const spawner = makeIsolatedSpawner(nativeSpawner, env, tracked);
          const scope = yield* Scope.make("sequential");
          const events: AcpSessionRuntimeEvent[] = [];
          const runtime = yield* makeAxiomRuntime(
            debugSettings(),
            { cwd: workspace, frontend: "desktop-chat" },
            () => {},
            env,
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Scope.Scope, scope),
          );
          let permissionSeen = false;
          yield* runtime.handleRequestPermission((request) =>
            Effect.sync(() => {
              permissionSeen = true;
              const optionId = selectAxiomPermissionOption(request, "accept");
              if (!optionId) return { outcome: { outcome: "cancelled" as const } };
              return { outcome: { outcome: "selected" as const, optionId } };
            }),
          );
          yield* Stream.runForEach(runtime.getEvents(), (event) =>
            event._tag === "EventStreamBarrier"
              ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
              : Effect.sync(() => {
                  events.push(event);
                }),
          ).pipe(Effect.forkIn(scope, { startImmediately: true }));

          const started = yield* runtime.start();
          const agent = yield* configureAxiomDesktopSession(runtime, started.sessionId, {
            cwd: workspace,
            enabled: true,
            permission: "approve_commands",
          });
          yield* runtime.prompt({
            prompt: [{ type: "text", text: "trigger approval" }],
            _meta: {
              axiom: {
                clientItemId: randomUUID(),
                attachments: [],
                webEnabled: false,
                agentRevision: agent.revision,
              },
            },
          });
          yield* runtime.finishPromptEvents;
          expect(permissionSeen).toBe(true);
          const reply = events
            .filter((event) => event._tag === "ContentDelta")
            .map((event) => event.text)
            .join("");
          expect(reply).toContain("Approval response: allow_once");
          yield* Scope.close(scope, Exit.void);
        }

        // 2) Elicitation/question callback ("questions" runner)
        {
          const env = authFixture.envFor(root, "questions");
          const spawner = makeIsolatedSpawner(nativeSpawner, env, tracked);
          const scope = yield* Scope.make("sequential");
          const events: AcpSessionRuntimeEvent[] = [];
          const runtime = yield* makeAxiomRuntime(
            debugSettings(),
            { cwd: workspace, frontend: "desktop-chat" },
            () => {},
            env,
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Scope.Scope, scope),
          );
          let questionSeen = false;
          yield* runtime.handleExtRequest("elicitation/create", AcpSchema.ElicitationRequest, () =>
            Effect.sync(() => {
              questionSeen = true;
              return {
                action: "accept" as const,
                content: { theme: "cherry", note: "cafe-ok" },
              };
            }),
          );
          yield* Stream.runForEach(runtime.getEvents(), (event) =>
            event._tag === "EventStreamBarrier"
              ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
              : Effect.sync(() => {
                  events.push(event);
                }),
          ).pipe(Effect.forkIn(scope, { startImmediately: true }));

          const started = yield* runtime.start();
          const agent = yield* configureAxiomDesktopSession(runtime, started.sessionId, {
            cwd: workspace,
            enabled: true,
            permission: "approve_commands",
          });
          yield* runtime.prompt({
            prompt: [{ type: "text", text: "trigger questions" }],
            _meta: {
              axiom: {
                clientItemId: randomUUID(),
                attachments: [],
                webEnabled: false,
                agentRevision: agent.revision,
              },
            },
          });
          yield* runtime.finishPromptEvents;
          expect(questionSeen).toBe(true);
          const reply = events
            .filter((event) => event._tag === "ContentDelta")
            .map((event) => event.text)
            .join("");
          expect(reply).toContain("cherry");
          expect(reply).toContain("cafe-ok");
          yield* Scope.close(scope, Exit.void);
        }

        yield* assertAllTrackedExited(tracked);
      }).pipe(Effect.timeout(25_000), Effect.provide(NodeServices.layer), Effect.scoped),
    );
  }, 30_000);

  it("cancels an active turn cleanly and never admits debug providerId 'axiom' into AxiomDriver", async (context) => {
    const authFixture = await createDebugAuthFixture(context);
    const tracked: TrackedChild[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const fsEffect = yield* FileSystem.FileSystem;
        const root = yield* fsEffect.makeTempDirectoryScoped({ prefix: "cafe-axiom-cancel-" });
        const workspace = path.join(root, "workspace");
        yield* fsEffect.makeDirectory(workspace, { recursive: true });
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        // 1) Cancellation via real session/cancel notification ("blocking" runner)
        {
          const env = authFixture.envFor(root, "blocking");
          const spawner = makeIsolatedSpawner(nativeSpawner, env, tracked);
          const scope = yield* Scope.make("sequential");
          const turnActive = yield* Deferred.make<void>();
          const runtime = yield* makeAxiomRuntime(
            debugSettings(),
            { cwd: workspace, frontend: "desktop-chat" },
            () => {},
            env,
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Scope.Scope, scope),
          );
          yield* runtime.handleUnknownExtNotification((method, value) => {
            if (method !== "_axiom/event" || typeof value !== "object" || value === null) {
              return Effect.void;
            }
            const event = (value as { event?: { kind?: unknown; turnId?: unknown } }).event;
            if (event?.kind === "active_turn_changed" && typeof event.turnId === "string") {
              return Deferred.succeed(turnActive, undefined).pipe(Effect.asVoid);
            }
            return Effect.void;
          });

          const started = yield* runtime.start();
          const agent = yield* configureAxiomDesktopSession(runtime, started.sessionId, {
            cwd: workspace,
            enabled: true,
            permission: "approve_commands",
          });
          const promptFiber = yield* runtime
            .prompt({
              prompt: [{ type: "text", text: "wait until cancelled" }],
              _meta: {
                axiom: {
                  clientItemId: randomUUID(),
                  attachments: [],
                  webEnabled: false,
                  agentRevision: agent.revision,
                },
              },
            })
            .pipe(Effect.forkIn(scope));

          yield* Deferred.await(turnActive);
          yield* runtime.cancel;
          const promptResult = yield* Fiber.join(promptFiber);
          expect(promptResult.stopReason).toBe("cancelled");
          yield* Scope.close(scope, Exit.void);
        }

        // 2) Security negative: AxiomDriver refuses test-runner providerId === "axiom" models.
        {
          const env = authFixture.envFor(root, "echo");
          const spawner = makeIsolatedSpawner(nativeSpawner, env, tracked);
          const scope = yield* Scope.make("sequential");
          const driver = yield* AxiomDriver.create({
            instanceId: ProviderInstanceId.make("axiom-debug-negative"),
            displayName: "Axiom",
            enabled: true,
            environment: [],
            processEnvironment: env,
            config: debugSettings(),
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(ServerConfig.layerTest(workspace, { prefix: "cafe-axiom-neg-" })),
            Effect.provideService(Scope.Scope, scope),
          );
          const refreshed = yield* driver.snapshot.refresh;
          expect(refreshed.installed).toBe(true);
          expect(refreshed.auth.status).toBe("authenticated");
          expect(refreshed.models).toEqual([]);
          yield* Scope.close(scope, Exit.void);
        }

        yield* assertAllTrackedExited(tracked);
      }).pipe(Effect.timeout(25_000), Effect.provide(NodeServices.layer), Effect.scoped),
    );
  }, 30_000);
});
