// Native child/HTTP fixtures execute the real compiled bridge binary selected by sessionConnection.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { makeMcpManagement } from "./McpManagement.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../config.ts";
import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { SessionCredentialServiceLive } from "../auth/Layers/SessionCredentialService.ts";
import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import {
  makeInProcessManagementMcpSession,
  makeManagementMcpSession,
} from "./sessionConnection.ts";
import { readBridgeConnection } from "./localBridge.ts";
import * as Schema from "effect/Schema";

const encodeJsonText = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);
const decodeJsonText = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);

const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "cafe-session-mcp-test-" });
const sessionsLayer = SessionCredentialServiceLive.pipe(
  Layer.provide(SqlitePersistenceTest),
  Layer.provide(ServerSecretStoreLive),
  Layer.provide(configLayer),
);
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: "cafe-session-mcp-fixture-" })
    .pipe(Effect.flatMap(fs.realPath));
  const bridgeSource = path.join(root, "bridge.mjs");
  yield* fs.writeFileString(bridgeSource, "// isolated bridge fixture\n");
  const credentials = yield* SessionCredentialService;
  const input = {
    threadId: ThreadId.make("fixture-chat"),
    providerInstanceId: ProviderInstanceId.make("codex_personal"),
    bridgeSource,
    port: 12345,
    credentials,
  };
  return { fs, path, root, input, credentials };
});
it.layer(NodeServices.layer)("launch-time management connection", (it) => {
  it.effect(
    "publishes private per-session credentials without putting tokens in argv and revokes only its own grants",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const first = (yield* makeManagementMcpSession(f.input))!;
        yield* Effect.addFinalizer(() => first.dispose);
        const second = (yield* makeManagementMcpSession({
          ...f.input,
          threadId: ThreadId.make("other-chat"),
        }))!;
        yield* Effect.addFinalizer(() => second.dispose);
        const historical = (yield* makeManagementMcpSession({
          ...f.input,
          threadId: ThreadId.make("x".repeat(513)),
        }))!;
        yield* Effect.addFinalizer(() => historical.dispose);
        const a = yield* Effect.promise(() => readBridgeConnection(first.launch.args[1]!));
        const b = yield* Effect.promise(() => readBridgeConnection(second.launch.args[1]!));
        const legacy = yield* Effect.promise(() =>
          readBridgeConnection(historical.launch.args[1]!),
        );
        expect(first.name).not.toBe(second.name);
        expect(a.token).not.toBe(b.token);
        expect(encodeJsonText(first.launch)).not.toContain(a.token);
        expect(first.launch.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
        const firstVerified = yield* f.credentials.verify(a.token);
        const secondVerified = yield* f.credentials.verify(b.token);
        expect(firstVerified.role).toBe("owner");
        expect(firstVerified.managementLaunchContext).toEqual({
          threadId: f.input.threadId,
          providerInstanceId: f.input.providerInstanceId,
          launchNonce: expect.any(String),
        });
        expect(secondVerified.managementLaunchContext?.threadId).toBe("other-chat");
        expect(secondVerified.managementLaunchContext?.providerInstanceId).toBe(
          f.input.providerInstanceId,
        );
        expect(secondVerified.managementLaunchContext?.launchNonce).not.toBe(
          firstVerified.managementLaunchContext?.launchNonce,
        );
        // Unsupported optional metadata never blocks otherwise valid provider
        // startup. Such a token still has owner scope but needs an explicit ID.
        const historicalVerified = yield* f.credentials.verify(legacy.token);
        expect(historicalVerified.role).toBe("owner");
        expect(historicalVerified.managementLaunchContext).toBeUndefined();
        yield* first.dispose;
        yield* first.dispose;
        expect((yield* Effect.exit(f.credentials.verify(a.token)))._tag).toBe("Failure");
        expect((yield* f.credentials.verify(b.token)).role).toBe("owner");
        expect(yield* f.fs.exists(first.launch.args[1]!)).toBe(false);
        yield* second.dispose;
        expect((yield* Effect.exit(f.credentials.verify(b.token)))._tag).toBe("Failure");
        yield* historical.dispose;
        expect((yield* Effect.exit(f.credentials.verify(legacy.token)))._tag).toBe("Failure");
      }).pipe(
        // Own binding retirement inside the provided credential/SQLite layer.
        // The ambient test scope closes later, after that layer has finalized.
        Effect.scoped,
        Effect.provide(sessionsLayer.pipe(Layer.provideMerge(configLayer))),
      ),
  );
  it.effect("renews a multi-day connection without overriding owner revocation", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const binding = (yield* makeManagementMcpSession(f.input))!;
      yield* Effect.addFinalizer(() => binding.dispose);
      const first = yield* Effect.promise(() => readBridgeConnection(binding.launch.args[1]!));
      const originalIdentity = yield* f.credentials.verify(first.token);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.days(24));
      const next = yield* Effect.promise(() =>
        vi.waitFor(async () => {
          const current = await readBridgeConnection(binding.launch.args[1]!);
          expect(current.token).not.toBe(first.token);
          return current;
        }),
      );
      expect(next.token).not.toBe(first.token);
      const verified = yield* f.credentials.verify(next.token);
      expect(verified.sessionId).not.toBe(originalIdentity.sessionId);
      expect(verified.managementLaunchContext).toEqual(originalIdentity.managementLaunchContext);
      yield* f.credentials.revoke(verified.sessionId);
      yield* TestClock.adjust(Duration.days(1));
      expect(
        (yield* Effect.promise(() => readBridgeConnection(binding.launch.args[1]!))).token,
      ).toBe(next.token);
      expect((yield* Effect.exit(f.credentials.verify(next.token)))._tag).toBe("Failure");
      yield* binding.dispose;
      expect((yield* Effect.exit(f.credentials.verify(first.token)))._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(sessionsLayer.pipe(Layer.provideMerge(configLayer)))),
  );
  it.effect(
    "retires a failed launch credential and preserves replaced private files during cleanup",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        expect(
          (yield* Effect.exit(
            makeManagementMcpSession({
              ...f.input,
              bridgeSource: f.path.join(f.root, "absent.mjs"),
            }),
          ))._tag,
        ).toBe("Failure");
        expect((yield* f.credentials.listActive()).length).toBe(0);
        const binding = (yield* makeManagementMcpSession(f.input))!;
        const original = yield* Effect.promise(() => readBridgeConnection(binding.launch.args[1]!));
        const saved = f.path.join(f.root, "saved-connection.json");
        yield* f.fs.rename(binding.launch.args[1]!, saved);
        yield* f.fs.writeFileString(binding.launch.args[1]!, "replacement");
        yield* binding.dispose;
        expect((yield* Effect.exit(f.credentials.verify(original.token)))._tag).toBe("Failure");
        expect(yield* f.fs.readFileString(binding.launch.args[1]!)).toBe("replacement");
        yield* f.fs.remove(f.path.dirname(binding.launch.args[1]!), { recursive: true });
      }).pipe(Effect.provide(sessionsLayer.pipe(Layer.provideMerge(configLayer)))),
  );
  it.effect("retires every old installer credential without touching ordinary owner sessions", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const oldA = yield* f.credentials.issue({
        subject: "cafe-mcp-local-bridge",
        role: "owner",
        method: "bearer-session-token",
      });
      const oldB = yield* f.credentials.issue({
        subject: "cafe-mcp-local-bridge",
        role: "owner",
        method: "bearer-session-token",
      });
      const owner = yield* f.credentials.issue({
        subject: "browser-owner",
        role: "owner",
        method: "bearer-session-token",
      });
      const config = yield* ServerConfig;
      yield* makeMcpManagement.pipe(
        Effect.provideService(ServerConfig, { ...config, mode: "desktop" }),
      );
      expect((yield* Effect.exit(f.credentials.verify(oldA.token)))._tag).toBe("Failure");
      expect((yield* Effect.exit(f.credentials.verify(oldB.token)))._tag).toBe("Failure");
      expect((yield* f.credentials.verify(owner.token)).role).toBe("owner");
      expect((yield* f.credentials.verify(owner.token)).managementLaunchContext).toBeUndefined();
    }).pipe(
      Effect.provide(
        ServerSettingsService.layerTest().pipe(
          Layer.provideMerge(sessionsLayer),
          Layer.provideMerge(configLayer),
        ),
      ),
    ),
  );
  it.effect(
    "issues and rotates in-process management credentials without touching disk and fences getToken on dispose",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const binding = (yield* makeInProcessManagementMcpSession({
          threadId: f.input.threadId,
          providerInstanceId: f.input.providerInstanceId,
          port: f.input.port,
          credentials: f.credentials,
        }))!;
        yield* Effect.addFinalizer(() => binding.dispose);
        expect(binding.name).toMatch(/^cafe-code-[a-f0-9]{16}$/);
        expect(binding.http.target).toBe("cafe-code");
        expect(binding.http.url).toBe("http://127.0.0.1:12345/mcp");
        const firstToken = binding.http.getToken();
        const firstVerified = yield* f.credentials.verify(firstToken);
        expect(firstVerified.role).toBe("owner");
        expect(firstVerified.managementLaunchContext?.threadId).toBe(f.input.threadId);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.days(24));
        const nextToken = yield* Effect.promise(() =>
          vi.waitFor(() => {
            const current = binding.http.getToken();
            expect(current).not.toBe(firstToken);
            return current;
          }),
        );
        const nextVerified = yield* f.credentials.verify(nextToken);
        expect(nextVerified.sessionId).not.toBe(firstVerified.sessionId);
        expect(nextVerified.managementLaunchContext).toEqual(firstVerified.managementLaunchContext);
        yield* binding.dispose;
        expect(() => binding.http.getToken()).toThrow();
        expect((yield* Effect.exit(f.credentials.verify(firstToken)))._tag).toBe("Failure");
        expect((yield* Effect.exit(f.credentials.verify(nextToken)))._tag).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(sessionsLayer.pipe(Layer.provideMerge(configLayer)))),
  );
  it.effect(
    "launches the verified native bridge for live MCP calls without copying bridge.mjs and falls back to JS when tampered or unlaunchable",
    () =>
      Effect.gen(function* () {
        if (process.platform !== "linux" && process.platform !== "darwin") return;
        const f = yield* fixture;
        const { ensureNativeMcpBridge } = (yield* Effect.promise(
          () => import("../../scripts/build-native-mcp-bridge.mjs"),
        )) as {
          ensureNativeMcpBridge: (options?: {
            outputPath?: string;
            optional?: boolean;
          }) => string | undefined;
        };
        const realNative = ensureNativeMcpBridge({
          outputPath: f.path.join(f.root, "cafe-mcp-bridge"),
          optional: true,
        });
        if (!realNative) return;

        let seenAuth: string | undefined;
        const server = createServer((req, res) => {
          seenAuth = req.headers.authorization;
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number };
            const body = JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { tools: [{ name: "fixture_tool" }] },
            });
            res.writeHead(200, {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body, "utf8"),
            });
            res.end(body);
          });
        });
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }),
        );
        const port = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => {
                const addr = server.address();
                if (!addr || typeof addr === "string") {
                  reject(new Error("Missing loopback address"));
                  return;
                }
                resolve(addr.port);
              });
            }),
        );

        const nativeBinding = (yield* makeManagementMcpSession({
          threadId: f.input.threadId,
          providerInstanceId: f.input.providerInstanceId,
          port,
          credentials: f.credentials,
          nativeBridgeBinary: realNative,
        }))!;
        yield* Effect.addFinalizer(() => nativeBinding.dispose);
        expect(nativeBinding.launch.command).toBe(realNative);
        expect(nativeBinding.launch.args[0]).toBe("cafe-code");
        expect(nativeBinding.launch.env).toEqual({});
        const dirEntries = yield* f.fs.readDirectory(f.path.dirname(nativeBinding.launch.args[1]!));
        expect(dirEntries).toEqual(["connection.json"]);
        const conn = yield* Effect.promise(() =>
          readBridgeConnection(nativeBinding.launch.args[1]!, "cafe-code"),
        );
        expect((yield* f.credentials.verify(conn.token)).role).toBe("owner");

        // Actually execute the selected launch command and verify a real MCP round-trip.
        const replyLine = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              const child = spawn(nativeBinding.launch.command, [...nativeBinding.launch.args], {
                stdio: ["pipe", "pipe", "pipe"],
                env: { ...nativeBinding.launch.env },
              });
              let out = "";
              child.stdout.setEncoding("utf8");
              child.stdout.on("data", (chunk: string) => {
                out += chunk;
                const nl = out.indexOf("\n");
                if (nl >= 0) child.stdin.end();
              });
              child.once("error", reject);
              child.once("close", (code) => {
                if (code !== 0) reject(new Error(`Native bridge exited with code ${code}`));
                else resolve(out.trim());
              });
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
              );
            }),
        );
        expect(decodeJsonText(replyLine)).toEqual({
          jsonrpc: "2.0",
          id: 1,
          result: { tools: [{ name: "fixture_tool" }] },
        });
        expect(seenAuth).toBe(`Bearer ${conn.token}`);
        yield* nativeBinding.dispose;
        expect(yield* f.fs.exists(nativeBinding.launch.args[1]!)).toBe(false);

        // Post-selection tampering/invalidation on the same path must fail re-verification
        // and fall back cleanly to the JS bridge on the next session bind.
        yield* f.fs.writeFileString(realNative, "not-an-elf-binary");
        yield* f.fs.chmod(realNative, 0o755);
        const fallbackBinding = (yield* makeManagementMcpSession({
          ...f.input,
          nativeBridgeBinary: realNative,
        }))!;
        yield* Effect.addFinalizer(() => fallbackBinding.dispose);
        expect(fallbackBinding.launch.command).not.toBe(realNative);
        expect(fallbackBinding.launch.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
        yield* fallbackBinding.dispose;
      }).pipe(Effect.scoped, Effect.provide(sessionsLayer.pipe(Layer.provideMerge(configLayer)))),
  );
});
