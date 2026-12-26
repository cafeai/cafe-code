import * as ProviderDateTime from "effect/DateTime";
// @effect-diagnostics nodeBuiltinImport:off
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ApprovalRequestId,
  AxiomSettings,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Data from "effect/Data";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { ServerConfig } from "../../config.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as TestSqliteClient from "../../persistence/TestSqliteClient.ts";
import { makeAstreaThreadStore, type AstreaThreadStore } from "../astreaThreadStore.ts";
import { makeAstreaContentFixture } from "../testUtils/astreaContentFixture.ts";
import { ownAstreaThread } from "../astreaPrivacy.ts";
import { storeAstreaAttachment } from "../astreaMedia.ts";
import { makeAxiomControl, makeAxiomRuntime } from "../acp/AxiomAcpSupport.ts";
import { AXIOM_LOGIN_ERRORS } from "../axiomAccount.ts";
import { makeAxiomAdapter, selectAxiomPermissionOption } from "./AxiomAdapter.ts";

const decodeProviderJsonString = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

class AxiomBrowserFixtureFailure extends Data.TaggedError("AxiomBrowserFixtureFailure")<{
  readonly message: string;
}> {
  override name = "Error";
}
const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const fixtureSettings = Schema.decodeSync(AxiomSettings)({ binaryPath: process.execPath });
const fixturePath = fileURLToPath(new URL("../testUtils/axiomMockPeer.ts", import.meta.url));
const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cafe-axiom-test-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const threadId = ThreadId.make("axiom-test-thread");
const instanceId = ProviderInstanceId.make("axiom-test-account");

const loginFixture = (scenario: string, browserFailure = false, withSession = false) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const config = yield* ServerConfig;
    const opened: string[] = [];
    const refreshed = yield* Deferred.make<void>();
    const peerSpawner = (scenario: string) =>
      ChildProcessSpawner.make(() =>
        spawner.spawn(
          ChildProcess.make(
            process.execPath,
            [fixturePath, "desktop-chat", config.baseDir, scenario],
            {
              shell: false,
              extendEnv: false,
              env: {
                ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                ...(process.env.windir ? { windir: process.env.windir } : {}),
              },
            },
          ),
        ),
      );
    const adapter = yield* makeAxiomAdapter(fixtureSettings, {
      instanceId,
      makeControl: (...args) =>
        makeAxiomControl(...args).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peerSpawner(scenario)),
        ),
      makeRuntime: (...args) =>
        makeAxiomRuntime(...args).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, peerSpawner("normal")),
        ),
      openLoginUrl: (url) =>
        browserFailure
          ? Effect.fail(new AxiomBrowserFixtureFailure({ message: "fixture browser failure" }))
          : Effect.sync(() => {
              opened.push(url);
            }),
      onAccountChanged: Deferred.succeed(refreshed, undefined).pipe(Effect.asVoid),
    });
    if (withSession)
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("axiom"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        interactionMode: "default",
        modelSelection: { instanceId, model: "test-model" },
      });
    return {
      adapter,
      opened,
      refreshed,
      methods: () =>
        JSON.parse(readFileSync(join(config.baseDir, "login-methods.json"), "utf8")) as string[],
    };
  });

describe("AstreaAI native sign-in", () => {
  it.effect("refuses sign-in while the separate daemon owns this account's sessions", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-signed-out");
      expect(yield* fixture.adapter.login!(Effect.succeed(true)).pipe(Effect.flip)).toMatchObject({
        issue: AXIOM_LOGIN_ERRORS.busy,
      });
      expect(fixture.methods()).toEqual(["initialize", "_axiom/account/status"]);
      expect(fixture.opened).toEqual([]);
      expect(yield* Deferred.isDone(fixture.refreshed)).toBe(false);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("does not treat unavailable daemon inventory as an empty account", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-signed-out");
      expect(
        yield* fixture.adapter.login!(Effect.die(new Error("private fixture failure"))).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ issue: AXIOM_LOGIN_ERRORS.account });
      expect(fixture.methods()).toEqual(["initialize", "_axiom/account/status"]);
      expect(fixture.opened).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("refreshes an already valid account while retaining its open Cafe session", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-valid", false, true);
      expect(yield* fixture.adapter.login!()).toBe("authenticated");
      expect(yield* fixture.adapter.hasSession(threadId)).toBe(true);
      expect(fixture.methods()).toEqual(["initialize", "_axiom/account/status"]);
      expect(fixture.opened).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("still refuses an account-changing login while a Cafe session is open", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-signed-out", false, true);
      expect(yield* fixture.adapter.login!().pipe(Effect.flip)).toMatchObject({
        issue: AXIOM_LOGIN_ERRORS.busy,
      });
      expect(yield* fixture.adapter.hasSession(threadId)).toBe(true);
      expect(fixture.methods()).toEqual(["initialize", "_axiom/account/status"]);
      expect(fixture.opened).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("opens the private checked URL when desktop-chat delegates browser launch", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-signed-out");
      expect(yield* fixture.adapter.login!()).toBe("started");
      yield* Deferred.await(fixture.refreshed);
      expect(fixture.opened).toEqual([
        "https://auth.ai.astrea.systems/native/authorize?authorization_id=fixture&state=fixture-private-authorization-state",
      ]);
      expect(fixture.methods()).toEqual([
        "initialize",
        "_axiom/account/status",
        "_axiom/account/native_login_start",
        "_axiom/account/native_login_complete",
      ]);
      expect(yield* fixture.adapter.listSessions()).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("does not create a login when the account check is unavailable", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-unavailable");
      const outcome = yield* fixture.adapter.login!().pipe(Effect.flip);
      expect(outcome).toMatchObject({ issue: AXIOM_LOGIN_ERRORS.account });
      expect(fixture.methods()).toEqual(["initialize", "_axiom/account/status"]);
      expect(fixture.opened).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("cancels an untrusted native URL without opening it or completing login", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-invalid-url");
      expect(yield* fixture.adapter.login!().pipe(Effect.flip)).toMatchObject({
        issue: AXIOM_LOGIN_ERRORS.url,
      });
      expect(fixture.opened).toEqual([]);
      expect(fixture.methods()).toEqual([
        "initialize",
        "_axiom/account/status",
        "_axiom/account/native_login_start",
        "_axiom/account/native_login_cancel",
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("cancels the native capability when the host browser cannot open", () =>
    Effect.gen(function* () {
      const fixture = yield* loginFixture("login-signed-out", true);
      expect(yield* fixture.adapter.login!().pipe(Effect.flip)).toMatchObject({
        issue: AXIOM_LOGIN_ERRORS.browser,
      });
      expect(fixture.methods()).toEqual([
        "initialize",
        "_axiom/account/status",
        "_axiom/account/native_login_start",
        "_axiom/account/native_login_cancel",
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});

const setupWith = (
  configuration: {
    threadStore?: AstreaThreadStore;
    sql?: SqlClient.SqlClient;
    observeLog?: () => void;
    scenario?: string;
    interactionMode?: "plan" | "default";
    runtimeMode?: "approval-required" | "full-access";
  } = {},
) =>
  Effect.gen(function* () {
    const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const config = yield* ServerConfig;
    const makeRuntime: typeof makeAxiomRuntime = (
      settings,
      options,
      identity,
      environment,
      accountKey,
    ) => {
      // Simulate a generic driver injecting logging dynamically despite the
      // AstreaAI runtime's narrower TypeScript options.
      const logger = () => Effect.sync(() => configuration.observeLog?.());
      const dynamicOptions = configuration.observeLog
        ? {
            ...options,
            requestLogger: logger,
            protocolLogging: { logIncoming: true, logOutgoing: true, logger },
          }
        : options;
      return makeAxiomRuntime(settings, dynamicOptions, identity, environment, accountKey).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            nativeSpawner.spawn(
              ChildProcess.make(
                process.execPath,
                [
                  fixturePath,
                  options.frontend ?? "desktop-chat",
                  config.baseDir,
                  configuration.scenario ?? "normal",
                ],
                {
                  shell: false,
                  extendEnv: false,
                  env: {
                    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                    ...(process.env.windir ? { windir: process.env.windir } : {}),
                  },
                },
              ),
            ),
          ),
        ),
      );
    };
    const adapter = yield* makeAxiomAdapter(fixtureSettings, {
      instanceId,
      makeRuntime,
      ...(configuration.sql ? { sql: configuration.sql } : {}),
      ...(configuration.threadStore ? { threadStore: configuration.threadStore } : {}),
    });
    const events: ProviderRuntimeEvent[] = [];
    const completions = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const complete = yield* Deferred.make<void>();
    const approval = yield* Deferred.make<ProviderRuntimeEvent>();
    const question = yield* Deferred.make<ProviderRuntimeEvent>();
    const active = yield* Deferred.make<void>();
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.sync(() => events.push(event)).pipe(
        Effect.andThen(
          event.type === "turn.completed"
            ? Queue.offer(completions, event).pipe(
                Effect.andThen(Deferred.succeed(complete, undefined)),
              )
            : event.type === "request.opened"
              ? Deferred.succeed(approval, event)
              : event.type === "user-input.requested"
                ? Deferred.succeed(question, event)
                : event.type === "content.delta"
                  ? Deferred.succeed(active, undefined)
                  : Effect.void,
        ),
      ),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    const session = yield* adapter.startSession({
      threadId,
      provider: ProviderDriverKind.make("axiom"),
      cwd: process.cwd(),
      runtimeMode: configuration.runtimeMode ?? "approval-required",
      interactionMode: configuration.interactionMode ?? "default",
      modelSelection: {
        instanceId,
        model: "test-model",
        options: [{ id: "thinkingLevel", value: "high" }],
      },
    });
    const readReport = Effect.gen(function* () {
      const current = (yield* adapter.listSessions())[0]!;
      return (yield* adapter.readSecurity!({
        instanceId,
        threadId,
        runtimeId: current.subagentRuntimeId!,
        modelId: current.model!,
        configurationKey: current.commandCatalogConfigurationKey!,
      })).report;
    });
    return {
      adapter,
      session,
      events,
      completions,
      complete,
      approval,
      question,
      active,
      readReport,
    };
  });
const setup = setupWith();

describe("AstreaAI scoped ACP adapter", () => {
  it.effect(
    "delivers encrypted file and image bytes, publishes streamed tool media once and suppresses ACP transcripts",
    () =>
      Effect.gen(function* () {
        const { sql, state, register, project } = yield* makeAstreaContentFixture(
          threadId,
          instanceId,
        );
        state.account = "fixture-account";
        yield* register();
        yield* project;
        const content = yield* ownAstreaThread(sql, threadId, instanceId);
        const threadStore = makeAstreaThreadStore({
          sql,
          instanceId,
          scope: "fixture",
          profileId: content.profileId,
        });
        let logs = 0;
        const { adapter, complete, events } = yield* setupWith({
          scenario: "thread-binding",
          threadStore,
          sql,
          observeLog: () => {
            logs++;
          },
        });
        const [binding] = yield* sql<{
          nativeId: string;
          creationId: string;
        }>`SELECT native_id AS nativeId,creation_id AS creationId
        FROM astrea_thread_bindings WHERE thread_id=${threadId}`;
        state.nativeId = binding!.nativeId;
        state.creationId = binding!.creationId;
        state.media.set("native-image", Buffer.from("generated-image"));
        state.media.set("native-video", Buffer.from("generated-video"));
        const file = yield* storeAstreaAttachment(sql, threadId, content, {
          type: "file",
          name: "input.pdf",
          mimeType: "application/pdf",
          bytes: Buffer.from("private-file"),
          provisional: false,
        });
        const image = yield* storeAstreaAttachment(sql, threadId, content, {
          type: "image",
          name: "input.png",
          mimeType: "image/png",
          bytes: Buffer.from("private-image"),
          provisional: false,
        });
        const input = {
          threadId,
          messageId: MessageId.make("media-turn"),
          input: "generated resources",
          attachments: [file, image],
        };
        expect(
          yield* Effect.isFailure(
            adapter.sendTurn({ ...input, attachments: [{ ...file, id: "unowned" }] }),
          ),
        ).toBe(true);
        yield* adapter.sendTurn(input);
        yield* Deferred.await(complete);
        const media = events.filter(
          (event) =>
            event.type === "content.delta" && event.payload.delta.includes("/astrea-media/"),
        );
        expect(
          media,
          encodeProviderJsonString({
            requests: state.requests,
            events: events.map((event) =>
              event.type === "turn.completed" ? event.payload.state : event.type,
            ),
          }),
        ).toHaveLength(1);
        expect(media[0]).toMatchObject({
          itemId: expect.stringMatching(/^astrea-media_[a-f0-9]{64}$/u),
          payload: {
            streamKind: "assistant_text",
            delta: expect.stringMatching(/\.png\)\n\n!\[Generated video\].*\.mp4\)$/u),
          },
        });
        expect(events.find((event) => event.type === "turn.completed")?.payload).toMatchObject({
          state: "completed",
        });
        expect(logs).toBe(0);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory()), Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "requires durable ownership and refuses an already accepted message before starting another bound turn",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const now = "2026-12-25T00:00:00Z";
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
        VALUES(${threadId},NULL,'Locked',${now},${now})`;
        const threadStore = makeAstreaThreadStore({
          sql,
          instanceId,
          scope: "fixture",
          profileId: "a".repeat(64),
        });
        const { adapter, session, events, complete } = yield* setupWith({
          scenario: "thread-binding",
          threadStore,
        });
        expect(session.resumeCursor).toMatchObject({ schemaVersion: 3 });
        expect(encodeProviderJsonString(session.resumeCursor)).not.toContain("fixture-account");
        expect(yield* sql`SELECT 1 FROM provider_native_history WHERE owned=1`).toHaveLength(1);
        expect(yield* Effect.isFailure(adapter.sendTurn({ threadId, input: "unidentified" }))).toBe(
          true,
        );
        const message = {
          threadId,
          messageId: MessageId.make("stable-id"),
          input: "normal prompt",
        };
        yield* adapter.sendTurn(message);
        yield* Deferred.await(complete);
        expect(yield* adapter.sendTurn(message).pipe(Effect.flip)).toMatchObject({
          operation: "sendTurn",
          issue: expect.stringContaining("already accepted"),
        });
        yield* sql`UPDATE provider_native_history SET claimed=1`;
        expect(yield* Effect.isFailure(adapter.compactThread!(threadId))).toBe(true);
        expect(
          yield* Effect.isFailure(
            adapter.sendTurn({ ...message, messageId: MessageId.make("another-id") }),
          ),
        ).toBe(true);
        expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory()), Effect.provide(layer), Effect.scoped),
  );
  it.effect("rejects a temporary native session before admission", () =>
    Effect.gen(function* () {
      expect((yield* setupWith({ scenario: "temporary-session" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "blocks v3 server grants missing from the v2 tool list even with a matching revision",
    () =>
      Effect.gen(function* () {
        const { adapter, events } = yield* setupWith({ scenario: "hidden-mcp" });
        const denied = yield* adapter
          .sendTurn({ threadId, input: "fixture", axiomMcpRevision: 0 })
          .pipe(Effect.flip);
        expect(denied.message).toContain("complete AstreaAI MCP selection");
        expect(events.some((event) => event.type === "turn.started")).toBe(false);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("starts and sends with a disabled account-wide remote MCP connection", () =>
    Effect.gen(function* () {
      const { adapter, session, complete, readReport } = yield* setupWith({
        scenario: "remote-mcp",
      });
      const read = yield* adapter.manageMcp!({
        instanceId,
        threadId,
        runtimeId: session.subagentRuntimeId!,
        modelId: session.model!,
        configurationKey: session.commandCatalogConfigurationKey!,
        action: { kind: "list" },
      });
      expect(read.state?.servers).toMatchObject([
        {
          name: "fixture_remote",
          command: "",
          enabled: false,
          remote: { url: "https://example.invalid/mcp", auth: "none" },
        },
      ]);
      yield* adapter.sendTurn({ threadId, input: "normal prompt" });
      yield* Deferred.await(complete);
      expect((yield* readReport)?.reply.state).toBe("verified");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "recovers native settlements with omitted cursors and retains their stable identity on resume",
    () =>
      Effect.gen(function* () {
        const { adapter, session, events } = yield* setupWith({ scenario: "recover-billing" });
        const first = events.find((event) => event.type === "thread.usage-accounting.updated");
        if (first?.type !== "thread.usage-accounting.updated")
          return yield* Effect.die("Missing recovered native cost");
        expect(first.createdAt).toBe(
          ProviderDateTime.formatIso(ProviderDateTime.makeUnsafe(1791849601000)),
        );
        expect(first.payload.models[0]?.reportedCostMicrousd).toBe("99");
        yield* adapter.readThread(threadId);
        expect(
          events.filter((event) => event.type === "thread.usage-accounting.updated"),
        ).toHaveLength(1);
        yield* adapter.stopSession(threadId);
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("axiom"),
          cwd: process.cwd(),
          runtimeMode: "approval-required",
          resumeCursor: session.resumeCursor,
          modelSelection: { instanceId, model: "test-model" },
        });
        const recovered = events.filter(
          (event) => event.type === "thread.usage-accounting.updated",
        );
        expect(recovered).toHaveLength(2);
        expect(recovered[1]?.payload).toEqual(first.payload);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "manages native MCP with exact idle ownership and binds prompts to reviewed revisions",
    () =>
      Effect.gen(function* () {
        const { adapter, session, events, complete } = yield* setup;
        const input = {
          instanceId,
          threadId,
          runtimeId: session.subagentRuntimeId!,
          modelId: session.model!,
          configurationKey: session.commandCatalogConfigurationKey!,
        };
        const initial = yield* adapter.manageMcp!({ ...input, action: { kind: "list" } });
        expect(initial.state?.revision).toBe(0);
        const saved = yield* adapter.manageMcp!({
          ...input,
          expectedRevision: 0,
          action: {
            kind: "save",
            server: {
              name: "fixture",
              command: process.execPath,
              args: [],
              enabled: true,
              env: { PRIVATE_FIXTURE: "secret-value" },
            },
          },
        });
        expect(saved.state?.revision).toBe(1);
        expect(encodeProviderJsonString(saved)).not.toContain("secret-value");
        expect(encodeProviderJsonString(saved)).not.toContain("private-native-credential");
        expect(
          (yield* adapter.manageMcp!({
            ...input,
            expectedRevision: 0,
            action: { kind: "delete", name: "fixture" },
          }).pipe(Effect.result))._tag,
        ).toBe("Failure");
        const tested = yield* adapter.manageMcp!({
          ...input,
          expectedRevision: 1,
          action: { kind: "test", name: "fixture" },
        });
        const selected = yield* adapter.manageMcp!({
          ...input,
          expectedRevision: tested.state!.revision,
          action: { kind: "select", tools: [tested.state!.servers[0]!.tools[0]!.name] },
        });
        expect(
          (yield* adapter
            .sendTurn({ threadId, input: "configuration fixture", axiomMcpRevision: 2 })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(
          (yield* adapter
            .sendTurn({ threadId, input: "configuration fixture" })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        yield* adapter.sendTurn({
          threadId,
          input: "configuration fixture",
          axiomMcpRevision: selected.state!.revision,
        });
        yield* Deferred.await(complete);
        const delta = events.find((event) => event.type === "content.delta");
        expect(
          delta?.type === "content.delta"
            ? decodeProviderJsonString(delta.payload.delta).mcpRevision
            : null,
        ).toBe(3);
        expect(
          (yield* adapter.manageMcp!({
            ...input,
            runtimeId: "foreign-runtime" as typeof input.runtimeId,
            action: { kind: "list" },
          }).pipe(Effect.result))._tag,
        ).toBe("Failure");
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "sends explicit message web consent and only steers with the active turn's setting",
    () =>
      Effect.gen(function* () {
        const { adapter, events, active, complete } = yield* setup;
        const turn = yield* adapter.sendTurn({
          threadId,
          input: "hold configuration fixture",
          axiomWebEnabled: true,
        });
        yield* Deferred.await(active);
        const delta = events.find((event) => event.type === "content.delta");
        if (delta?.type !== "content.delta")
          return yield* Effect.die("Missing native consent observation");
        expect(decodeProviderJsonString(delta.payload.delta)).toMatchObject({
          webEnabled: true,
          agentRevision: 1,
        });
        const changed = yield* adapter
          .steerTurn({
            threadId,
            expectedTurnId: turn.turnId,
            input: "Changed consent",
            axiomWebEnabled: false,
          })
          .pipe(Effect.result);
        expect(changed._tag).toBe("Failure");
        const steered = yield* adapter.steerTurn({
          threadId,
          expectedTurnId: turn.turnId,
          input: "Keep current consent",
          axiomWebEnabled: true,
        });
        expect(steered.turnId).toBe(turn.turnId);
        yield* adapter.interruptTurn(threadId, turn.turnId);
        yield* Deferred.await(complete);
        const nextContent = yield* Deferred.make<ProviderRuntimeEvent>();
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          event.type === "content.delta" ? Deferred.succeed(nextContent, event) : Effect.void,
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        const next = yield* adapter.sendTurn({ threadId, input: "hold configuration fixture" });
        const nextDelta = yield* Deferred.await(nextContent);
        if (nextDelta.type !== "content.delta")
          return yield* Effect.die("Missing next native consent observation");
        expect(decodeProviderJsonString(nextDelta.payload.delta)).toMatchObject({
          webEnabled: false,
          agentRevision: 1,
        });
        yield* adapter.interruptTurn(threadId, next.turnId);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "binds a desktop Agent to Cafe's project and retains its revision on unchanged turns",
    () =>
      Effect.gen(function* () {
        const { adapter, session, events, complete } = yield* setup;
        yield* adapter.sendTurn({ threadId, input: "configuration fixture" });
        yield* Deferred.await(complete);
        const delta = events.find((event) => event.type === "content.delta");
        if (delta?.type !== "content.delta")
          return yield* Effect.die("Missing configuration observation");
        expect(
          events.filter((event) => event.type === "thread.usage-accounting.updated"),
        ).toHaveLength(1);
        const billing = events.find((event) => event.type === "thread.usage-accounting.updated");
        expect(
          billing?.type === "thread.usage-accounting.updated" ? billing.payload.models[0] : null,
        ).toMatchObject({ inputTokens: 100, outputTokens: 30, reportedCostMicrousd: "123456" });
        expect(decodeProviderJsonString(delta.payload.delta)).toMatchObject({
          frontend: "desktop-chat",
          agent: {
            enabled: true,
            permission: "approve_commands",
            workingDirectory: (session.resumeCursor as { nativeCwd: string }).nativeCwd,
            revision: 1,
          },
          agentRevision: 1,
          webEnabled: false,
        });
        expect((yield* adapter.listSessions())[0]?.resumeCursor).toMatchObject({
          agentRevision: 1,
        });
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("disables native Agent tools in plan mode and binds full access explicitly", () =>
    Effect.gen(function* () {
      const { adapter, events, complete } = yield* setupWith({
        interactionMode: "plan",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId, input: "configuration fixture" });
      yield* Deferred.await(complete);
      const delta = events.find((event) => event.type === "content.delta");
      if (delta?.type !== "content.delta")
        return yield* Effect.die("Missing configuration observation");
      expect(decodeProviderJsonString(delta.payload.delta)).toMatchObject({
        agent: { enabled: false, permission: "full_access", revision: 1 },
        webEnabled: false,
      });
      expect(
        (yield* adapter
          .sendTurn({ threadId, input: " ", interactionMode: "default" })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect((yield* adapter.listSessions())[0]?.resumeCursor).toMatchObject({ agentRevision: 1 });
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "hold configuration fixture",
        interactionMode: "default",
      });
      const current = (yield* adapter.listSessions())[0]!;
      expect(current.resumeCursor).toMatchObject({ agentRevision: 2 });
      yield* adapter.interruptTurn(threadId, turn.turnId);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("carries the approved Agent revision into exact-turn steering with full access", () =>
    Effect.gen(function* () {
      const { adapter, events, complete, active } = yield* setupWith({
        runtimeMode: "full-access",
      });
      const started = yield* adapter.sendTurn({ threadId, input: "hold configuration fixture" });
      yield* Deferred.await(active);
      const delta = events.find((event) => event.type === "content.delta");
      if (delta?.type !== "content.delta")
        return yield* Effect.die("Missing configuration observation");
      expect(decodeProviderJsonString(delta.payload.delta)).toMatchObject({
        agent: { enabled: true, permission: "full_access", revision: 1 },
      });
      const steered = yield* adapter.steerTurn({
        threadId,
        expectedTurnId: started.turnId,
        input: "Use the scoped fixture",
        attachments: [],
      });
      expect(steered.turnId).toBe(started.turnId);
      yield* adapter.interruptTurn(threadId, started.turnId);
      yield* Deferred.await(complete);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("rejects invalid bootstrap and a configuration receipt for another workspace", () =>
    Effect.gen(function* () {
      for (const scenario of [
        "invalid-bootstrap",
        "wrong-workspace",
        "wrong-revision",
        "wrong-thread",
        "wrong-permission",
      ])
        expect((yield* setupWith({ scenario }).pipe(Effect.result))._tag).toBe("Failure");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "refuses changed native Agent configuration before admitting another prompt or resume",
    () =>
      Effect.gen(function* () {
        const { adapter, events, complete } = yield* setup;
        yield* adapter.sendTurn({ threadId, input: "change agent configuration" });
        yield* Deferred.await(complete);
        const old = (yield* adapter.listSessions())[0]!;
        expect(
          (yield* adapter.sendTurn({ threadId, input: "normal prompt" }).pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
        yield* adapter.stopSession(threadId);
        expect(
          (yield* adapter
            .startSession({
              threadId,
              cwd: process.cwd(),
              runtimeMode: "approval-required",
              resumeCursor: old.resumeCursor,
              modelSelection: { instanceId, model: "test-model" },
            })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(yield* adapter.listSessions()).toHaveLength(0);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "handles normal prompts, accounting, web tools, thinking defaults, command routing, attachment validation, and unverified failure",
    () =>
      Effect.gen(function* () {
        const { adapter, session, events, completions, readReport } = yield* setup;
        expect(session.resumeCursor).toMatchObject({
          schemaVersion: 2,
          frontend: "desktop-chat",
          agentRevision: 1,
          accountKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        });

        let cursor = events.length;
        const firstTurn = yield* adapter.sendTurn({ threadId, input: "normal prompt" });
        expect(firstTurn.turnId).toBeTruthy();
        yield* Queue.take(completions);
        expect((yield* adapter.listSessions())[0]?.securityReport).toBeUndefined();
        expect((yield* readReport)?.reply.state).toBe("verified");
        const history = yield* adapter.readThread(threadId);
        expect(history.turns).toEqual([
          {
            id: firstTurn.turnId,
            items: [{ id: "assistant-1", type: "agentMessage", text: "Fixture reply" }],
          },
        ]);
        let slice = events.slice(cursor);
        expect(
          slice.some(
            (event) => event.type === "content.delta" && event.payload.delta === "Fixture reply",
          ),
        ).toBe(true);
        expect(slice.filter((event) => event.type === "turn.completed")).toHaveLength(1);
        expect(encodeProviderJsonString(slice)).not.toContain("fixture-account");

        cursor = events.length;
        yield* adapter.sendTurn({ threadId, input: "accounting before verification" });
        yield* Queue.take(completions);
        expect((yield* readReport)?.reply.state).toBe("verified");
        expect(
          events.slice(cursor).filter((event) => event.type === "thread.usage-accounting.updated"),
        ).toHaveLength(1);

        cursor = events.length;
        yield* adapter.sendTurn({ threadId, input: "native web tools" });
        yield* Queue.take(completions);
        slice = events.slice(cursor);
        for (const [name, title, detail] of [
          ["web_search", "Searched the web", "fixture web query"],
          ["fetch_url", "Opened web page", "https://example.com/fixture"],
        ]) {
          const matching = slice.filter(
            (event) =>
              (event.type === "item.updated" || event.type === "item.completed") &&
              event.itemId?.endsWith(`:${name}`),
          );
          expect(matching).toHaveLength(3);
          for (const event of matching)
            expect(event.payload).toMatchObject({
              title,
              detail,
              itemType: "web_search",
              data: { nativeToolName: name },
            });
        }
        expect(
          slice.find(
            (event) => event.type === "item.updated" && event.itemId?.endsWith(":search_text"),
          )?.payload,
        ).toMatchObject({ title: "Searched files" });

        cursor = events.length;
        yield* adapter.sendTurn({
          threadId,
          input: "configuration fixture",
          modelSelection: { instanceId, model: "test-model" },
        });
        yield* Queue.take(completions);
        const reply = events
          .slice(cursor)
          .filter((event) => event.type === "content.delta")
          .map((event) => event.payload.delta)
          .join("");
        expect(decodeProviderJsonString(reply).thinking).toBe("medium");

        for (const input of [
          "/help",
          "/security accept-outdated",
          "/compact pasted ordinary text",
        ]) {
          cursor = events.length;
          yield* adapter.sendTurn({ threadId, input });
          yield* Queue.take(completions);
          expect(
            events
              .slice(cursor)
              .filter((event) => event.type === "content.delta")
              .map((event) => event.payload.delta)
              .join(""),
          ).toBe(`Literal prompt: ${input}`);
          expect((yield* readReport)?.reply.state).toBe("verified");
        }

        for (const [name, input] of [
          ["help", "/help"],
          ["compact", "/compact preserve the API decisions"],
        ] as const) {
          cursor = events.length;
          yield* adapter.sendTurn({ threadId, input, axiomCommand: { name } });
          yield* Queue.take(completions);
          slice = events.slice(cursor);
          expect(
            slice
              .filter((event) => event.type === "content.delta")
              .map((event) => event.payload.delta)
              .join(""),
          ).toBe(`Native command: ${input}`);
          expect(slice.filter((event) => event.type === "turn.completed")).toMatchObject([
            { payload: { state: "completed" } },
          ]);
          expect((yield* readReport)?.reply.state).toBe("incomplete");
        }

        cursor = events.length;
        for (const [name, input] of [
          ["help", "/compact"],
          ["not-advertised", "/not-advertised"],
          ["security", "/security accept-outdated"],
          ["attestation", "/attestation accept-outdated"],
          ["signin", "/signin"],
          ["delete-sessions", "/delete-sessions"],
          ["reasoning", "/reasoning high"],
        ] as const) {
          expect(
            (yield* adapter
              .sendTurn({ threadId, input, axiomCommand: { name } })
              .pipe(Effect.result))._tag,
          ).toBe("Failure");
        }
        const imageFailure = yield* adapter
          .sendTurn({
            threadId,
            input: "Check image",
            attachments: [
              {
                type: "image",
                id: `${threadId}-00000000-0000-4000-8000-000000000001`,
                name: "oversized.png",
                mimeType: "image/png",
                sizeBytes: 5 * 1024 * 1024 + 1,
              },
            ],
          })
          .pipe(Effect.flip);
        expect(imageFailure).toMatchObject({
          _tag: "ProviderAdapterValidationError",
          startupFailureCategory: "image-attachment-too-large",
        });
        expect(events.slice(cursor).filter((event) => event.type === "turn.started")).toHaveLength(
          0,
        );

        cursor = events.length;
        yield* adapter.sendTurn({ threadId, input: "unverified prompt" });
        yield* Queue.take(completions);
        expect((yield* readReport)?.reply.state).toBe("failed");
        expect(
          events.slice(cursor).filter((event) => event.type === "turn.completed"),
        ).toMatchObject([
          {
            payload: {
              state: "failed",
              errorMessage: "AstreaAI could not complete this response.",
            },
          },
        ]);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  for (const prompt of ["legacy native failure", "structured native failure"]) {
    it.effect(`reports ${prompt} once without exposing native error text`, () =>
      Effect.gen(function* () {
        const { adapter, events, complete, readReport } = yield* setup;
        yield* adapter.sendTurn({ threadId, input: prompt });
        yield* Deferred.await(complete);
        expect(events.filter((event) => event.type === "turn.completed")).toMatchObject([
          {
            payload: {
              state: "failed",
              errorMessage: "AstreaAI could not complete this response.",
            },
          },
        ]);
        expect((yield* adapter.listSessions())[0]?.status).toBe("error");
        expect((yield* readReport)?.reply.state).toBe("failed");
        expect(encodeProviderJsonString(events)).not.toContain("private fixture failure");
        expect(events.filter((event) => event.type === "content.delta")).toHaveLength(
          prompt === "structured native failure" ? 1 : 0,
        );
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
  }
  for (const input of ["/help", "/security accept-outdated", "/compact pasted ordinary text"]) {
    it.effect(`keeps unselected slash prompt literal: ${input}`, () =>
      Effect.gen(function* () {
        const { adapter, events, complete, readReport } = yield* setup;
        yield* adapter.sendTurn({ threadId, input });
        yield* Deferred.await(complete);
        expect(
          events
            .filter((event) => event.type === "content.delta")
            .map((event) => event.payload.delta)
            .join(""),
        ).toBe(`Literal prompt: ${input}`);
        expect((yield* readReport)?.reply.state).toBe("verified");
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
  }
  for (const [name, input] of [
    ["help", "/help"],
    ["compact", "/compact preserve the API decisions"],
  ] as const) {
    it.effect(`dispatches deliberately selected native ${name} without model receipts`, () =>
      Effect.gen(function* () {
        const { adapter, events, complete, readReport } = yield* setup;
        yield* adapter.sendTurn({ threadId, input, axiomCommand: { name } });
        yield* Deferred.await(complete);
        expect(
          events
            .filter((event) => event.type === "content.delta")
            .map((event) => event.payload.delta)
            .join(""),
        ).toBe(`Native command: ${input}`);
        expect(events.filter((event) => event.type === "turn.completed")).toMatchObject([
          { payload: { state: "completed" } },
        ]);
        expect((yield* readReport)?.reply.state).toBe("incomplete");
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
  }
  it.effect("rejects stale or unadvertised explicit command intent before starting work", () =>
    Effect.gen(function* () {
      const { adapter, events } = yield* setup;
      for (const [name, input] of [
        ["help", "/compact"],
        ["not-advertised", "/not-advertised"],
      ] as const) {
        expect(
          (yield* adapter.sendTurn({ threadId, input, axiomCommand: { name } }).pipe(Effect.result))
            ._tag,
        ).toBe("Failure");
      }
      expect(events.filter((event) => event.type === "turn.started")).toHaveLength(0);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("routes the exact offered approval id and clears pending ownership", () =>
    Effect.gen(function* () {
      const { adapter, approval, complete, readReport } = yield* setup;
      yield* adapter.sendTurn({ threadId, input: "approval prompt" });
      const request = yield* Deferred.await(approval);
      expect(request.type).toBe("request.opened");
      if (request.type !== "request.opened" || !request.requestId)
        return yield* Effect.die("Missing exact approval identity");
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(request.requestId),
        "acceptForSession",
      );
      yield* Deferred.await(complete);
      expect((yield* readReport)?.reply.state).toBe("verified");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("stops a long prompt exactly once and keeps partial reply incomplete", () =>
    Effect.gen(function* () {
      const { adapter, complete, events, active, readReport } = yield* setup;
      const started = yield* adapter.sendTurn({ threadId, input: "hold prompt" });
      yield* Deferred.await(active);
      yield* adapter.interruptTurn(threadId, started.turnId);
      yield* Deferred.await(complete);
      expect((yield* readReport)?.reply.state).toBe("incomplete");
      expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
      yield* adapter.stopSession(threadId);
      expect(yield* adapter.hasSession(threadId)).toBe(false);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("rejects wrong-account resume without silently creating a new conversation", () =>
    Effect.gen(function* () {
      const { adapter, session } = yield* setup;
      yield* adapter.stopSession(threadId);
      const result = yield* adapter
        .startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
          resumeCursor: { ...(session.resumeCursor as object), accountKey: "b".repeat(64) },
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(yield* adapter.hasSession(threadId)).toBe(false);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("handles cancellation before native prompt admission without leaving work active", () =>
    Effect.gen(function* () {
      const { adapter, complete, events, readReport } = yield* setup;
      const started = yield* adapter.sendTurn({ threadId, input: "hold prompt" });
      yield* adapter.interruptTurn(threadId, started.turnId);
      yield* Deferred.await(complete);
      expect((yield* readReport)?.reply.state).toBe("incomplete");
      expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "validates multi-choice answers and acknowledges only one concurrent native response",
    () =>
      Effect.gen(function* () {
        const { adapter, question, complete, readReport } = yield* setup;
        yield* adapter.sendTurn({ threadId, input: "question prompt" });
        const request = yield* Deferred.await(question);
        if (!request.requestId) return yield* Effect.die("Missing exact question identity");
        const requestId = ApprovalRequestId.make(request.requestId);
        expect(
          (yield* adapter
            .respondToUserInput(threadId, requestId, { choices: ["unoffered"] })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        const attempts = yield* Effect.all(
          [
            adapter
              .respondToUserInput(threadId, requestId, { choices: ["first"] })
              .pipe(Effect.result),
            adapter
              .respondToUserInput(threadId, requestId, { choices: ["first"] })
              .pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        // The native callback can accept only one reply even while its terminal
        // event/finalizer is still queued. A losing caller must not get an ACK.
        expect(attempts.filter((attempt) => attempt._tag === "Success")).toHaveLength(1);
        expect(attempts.filter((attempt) => attempt._tag === "Failure")).toHaveLength(1);
        yield* Deferred.await(complete);
        expect((yield* readReport)?.reply.state).toBe("verified");
        expect(
          (yield* adapter
            .respondToUserInput(threadId, requestId, { choices: ["first"] })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("continues after two UUID-bound choice answers and accepts the next prompt", () =>
    Effect.gen(function* () {
      const { adapter, question, complete, events } = yield* setup;
      const first = yield* adapter.sendTurn({ threadId, input: "string question prompt" });
      const request = yield* Deferred.await(question);
      if (!request.requestId) return yield* Effect.die("Missing exact question identity");
      const requestId = ApprovalRequestId.make(request.requestId);
      expect(request.payload).toMatchObject({ questions: [{ id: "build" }, { id: "scope" }] });
      expect(
        (yield* adapter
          .respondToUserInput(threadId, requestId, {
            build: "local build",
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(events.filter((event) => event.type === "user-input.resolved")).toHaveLength(0);
      yield* adapter.respondToUserInput(threadId, requestId, {
        build: "local build",
        scope: "npm only",
      });
      yield* Deferred.await(complete);
      expect(events.filter((event) => event.type === "turn.completed")).toMatchObject([
        { turnId: first.turnId, payload: { state: "completed" } },
      ]);
      expect(events.filter((event) => event.type === "user-input.resolved")).toMatchObject([
        { requestId, payload: { answers: { build: "local build", scope: "npm only" } } },
      ]);
      expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
      const nextComplete = yield* Deferred.make<ProviderRuntimeEvent>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "turn.completed" && event.turnId !== first.turnId
          ? Deferred.succeed(nextComplete, event).pipe(Effect.asVoid)
          : Effect.void,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      const next = yield* adapter.sendTurn({ threadId, input: "normal follow-up prompt" });
      expect(yield* Deferred.await(nextComplete)).toMatchObject({
        turnId: next.turnId,
        payload: { state: "completed" },
      });
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("cancels the exact approval without manufacturing a denial option", () =>
    Effect.gen(function* () {
      const { adapter, approval, complete, readReport } = yield* setup;
      yield* adapter.sendTurn({ threadId, input: "approval prompt" });
      const request = yield* Deferred.await(approval);
      if (!request.requestId) return yield* Effect.die("Missing exact approval identity");
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(request.requestId),
        "cancel",
      );
      yield* Deferred.await(complete);
      expect((yield* readReport)?.reply.state).toBe("incomplete");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("resumes the account-bound native session and refuses foreign security reads", () =>
    Effect.gen(function* () {
      const { adapter, complete, events } = yield* setup;
      yield* adapter.sendTurn({ threadId, input: "normal prompt" });
      yield* Deferred.await(complete);
      const old = (yield* adapter.listSessions())[0]!;
      for (const wrong of [
        { instanceId: ProviderInstanceId.make("other-account") },
        { modelId: "other-model" },
        { configurationKey: "f".repeat(64) },
      ])
        expect(
          (yield* adapter.readSecurity!({
            instanceId,
            threadId,
            runtimeId: old.subagentRuntimeId!,
            modelId: old.model!,
            configurationKey: old.commandCatalogConfigurationKey!,
            ...wrong,
          })).report,
        ).toBeNull();
      yield* adapter.stopSession(threadId);
      const resumed = yield* adapter.startSession({
        threadId,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        resumeCursor: old.resumeCursor,
        modelSelection: { instanceId, model: "test-model" },
      });
      expect(resumed.resumeCursor).toMatchObject(old.resumeCursor as object);
      expect(resumed.subagentRuntimeId).not.toBe(old.subagentRuntimeId);
      // The retiring session has already left the adapter when its exit is
      // published. The exit must still carry its own generation, never none and
      // never the replacement's, or ingestion cannot settle the old session.
      const exit = events.findIndex((event) => event.type === "session.exited");
      expect(exit).toBeGreaterThan(0);
      expect(new Set(events.slice(0, exit + 1).map((event) => event.subagentRuntimeId))).toEqual(
        new Set([old.subagentRuntimeId]),
      );
      expect(new Set(events.slice(exit + 1).map((event) => event.subagentRuntimeId))).toEqual(
        new Set([resumed.subagentRuntimeId]),
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it("never guesses a prefix grant or an unavailable session choice", () => {
    const request = {
      sessionId: "native",
      toolCall: { toolCallId: "tool" },
      options: [{ optionId: "prefix-only", name: "Prefix", kind: "allow_always" as const }],
    };
    expect(selectAxiomPermissionOption(request, "acceptForSession")).toBeUndefined();
    expect(selectAxiomPermissionOption(request, "accept")).toBeUndefined();
  });
  it.effect("refreshes only exact idle configuration and rejects unreviewed consent", () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup;
      const current = (yield* adapter.listSessions())[0]!;
      const input = {
        instanceId,
        threadId,
        runtimeId: current.subagentRuntimeId!,
        modelId: current.model!,
        configurationKey: current.commandCatalogConfigurationKey!,
      };
      expect(
        (yield* adapter.refreshSecurity!({ ...input, configurationKey: "d".repeat(64) }).pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");
      expect(
        (yield* adapter.refreshSecurity!({ ...input, acceptOutdatedTee: true }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      const refreshed = yield* adapter.refreshSecurity!(input);
      expect(refreshed.report?.attestation.state).toBe("verified");
      expect(refreshed.report?.reply.state).toBe("none");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("reapIdleSession only closes idle sessions matching exact subagentRuntimeId", () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup;
      const current = (yield* adapter.listSessions())[0]!;
      expect(current.subagentRuntimeId).toBeDefined();
      const wrongRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000099");
      expect(yield* adapter.reapIdleSession!(threadId, wrongRuntimeId)).toBe(false);
      expect(yield* adapter.hasSession(threadId)).toBe(true);

      expect(yield* adapter.reapIdleSession!(threadId, current.subagentRuntimeId!)).toBe(true);
      expect(yield* adapter.hasSession(threadId)).toBe(false);
      expect(yield* adapter.listSessions()).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect(
    "switches model and thinking on a desktop resumed session despite single-entry local_restore options",
    () =>
      Effect.gen(function* () {
        const { adapter, events, complete } = yield* setup;
        yield* adapter.sendTurn({ threadId, input: "normal prompt" });
        yield* Deferred.await(complete);
        const old = (yield* adapter.listSessions())[0]!;
        yield* adapter.stopSession(threadId);

        const resumedComplete = yield* Deferred.make<ProviderRuntimeEvent>();
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          event.type === "turn.completed" && event.turnId !== old.activeTurnId
            ? Deferred.succeed(resumedComplete, event).pipe(Effect.asVoid)
            : Effect.void,
        ).pipe(Effect.forkScoped({ startImmediately: true }));

        const resumed = yield* adapter.startSession({
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
          resumeCursor: old.resumeCursor,
          modelSelection: {
            instanceId,
            model: "other-model",
            options: [{ id: "thinkingLevel", value: "medium" }],
          },
        });
        expect(resumed.model).toBe("other-model");

        yield* adapter.sendTurn({
          threadId,
          input: "configuration fixture",
          modelSelection: {
            instanceId,
            model: "other-model",
            options: [{ id: "thinkingLevel", value: "high" }],
          },
        });
        yield* Deferred.await(resumedComplete);
        const deltas = events
          .filter((event) => event.type === "content.delta")
          .map((event) => event.payload.delta);
        const configReply = decodeProviderJsonString(deltas.at(-1)!);
        expect(configReply.model).toBe("other-model");
        expect(configReply.thinking).toBe("high");
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("retains trailing file-edit diff and locations emitted after ToolCompleted", () =>
    Effect.gen(function* () {
      const { adapter, events, complete } = yield* setup;
      yield* adapter.sendTurn({ threadId, input: "trailing file diff" });
      yield* Deferred.await(complete);

      const editCompleted = events.filter(
        (event) =>
          event.type === "item.completed" &&
          event.itemId?.endsWith(":replace_text") &&
          event.payload.itemType === "file_change",
      );
      expect(editCompleted).toHaveLength(2);
      expect(editCompleted[1]?.payload).toMatchObject({
        itemType: "file_change",
        status: "completed",
        data: {
          locations: [{ path: "/workspace/fixture.txt" }],
          content: [
            { type: "content", content: { type: "text", text: "updated fixture.txt" } },
            {
              type: "diff",
              path: "/workspace/fixture.txt",
              oldText: "before\n",
              newText: "after\n",
            },
          ],
        },
      });
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.effect("maps AstreaAI -32001 RPC errors to an authentication-required detail", () =>
    Effect.gen(function* () {
      const { adapter } = yield* setupWith({ scenario: "auth-required-config" });
      const failure = yield* adapter
        .sendTurn({
          threadId,
          input: "switch model",
          modelSelection: {
            instanceId,
            model: "other-model",
            options: [{ id: "thinkingLevel", value: "high" }],
          },
        })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({
        _tag: "ProviderAdapterRequestError",
        detail: "The AstreaAI provider requires authentication.",
      });
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});
