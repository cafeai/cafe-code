import { createHash, randomUUID } from "node:crypto";
// Asset namespace/identity traps must retain their actual native filesystem IO.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
// The fixture exercises actual native socket buffering and finish/close leases.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as http from "node:http";
// Fixture asset paths use the same host grammar as production admission.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import type { GeneratedVisualizationNativeWitness } from "@cafecode/contracts/visualizationApi";
import {
  VisualizationGenerationId,
  VisualizationArtifactId,
  VisualizationRevisionId,
  type GeneratedVisualizationReference,
} from "@cafecode/contracts/visualizations";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { vi } from "vitest";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import * as TestSqliteClient from "../persistence/TestSqliteClient.ts";
import { copyVisualizationHistory, reconcileVisualizationHistory } from "./history.ts";
import {
  makeVisualizationArtifactService,
  computeGeneratedVisualizationInputSha256,
} from "./store.ts";
import { makeVisualizationSessionRuntime } from "./sessionRuntime.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import { GENERATED_VISUALIZATION_INSTRUCTIONS, registerVisualizationTools } from "./mcp.ts";
import { claimVisualizationNativeItem } from "./nativePrivacy.ts";
import { visualizationFluidScript } from "@cafecode/shared/visualizationFluidRuntime";
import { VISUALIZATION_FONT_LICENSE } from "@cafecode/shared/visualizationFontData";
import { GENERATED_VISUALIZATION_FONT_APPENDIX } from "@cafecode/shared/visualizationFonts";
import { exportGeneratedVisualizationHtml } from "./offlineHtml.ts";

// Vitest's pass-through module spies keep real filesystem behavior and allow
// observation of this exact fixture's host-marker reads without mutating Node's
// non-configurable native ESM namespace exports.
vi.mock("node:fs/promises", { spy: true });
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

it("retains the exact native input commitment bytes across JSON codec changes", () => {
  const input = {
    version: 1,
    purpose: "generated-visualization",
    requestId: "00000000-0000-4000-8000-000000000001",
    source: '<p>🌸\n"quoted"</p>',
    title: "Synthetic chart",
    assets: [{ assetId: "plot", attachmentId: "fixture-image" }],
    appearance: "dark",
    viewport: { width: 240, height: 80 },
  };
  // This literal is deliberately independent of the serializer under test:
  // field ordering, UTF-8, newline/quote escaping and the native domain separator
  // are part of the authenticated provider receipt, not cosmetic formatting.
  const canonical = String.raw`{"version":1,"purpose":"generated-visualization","requestId":"00000000-0000-4000-8000-000000000001","source":"<p>🌸\n\"quoted\"</p>","title":"Synthetic chart","assets":[{"assetId":"plot","attachmentId":"fixture-image"}],"appearance":"dark","viewport":{"width":240,"height":80}}`;
  const expected = createHash("sha256")
    .update("cafe-visual-input-v1\0")
    .update(canonical)
    .digest("hex");
  assert.equal(computeGeneratedVisualizationInputSha256(input), expected);
});

function pngChunk(name: string, data: Buffer) {
  const type = Buffer.from(name);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([header, type, data, checksum]);
}
// A real synthetically encoded PNG, not a successful-looking empty image.
function png(width: number, height: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
const fixture = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  const originalConfig = yield* ServerConfig;
  const config = { ...originalConfig, mode: "desktop" as const };
  const token = "a".repeat(64);
  const generation = randomUUID();
  let nativeRequests = 0;
  let captures = 0;
  let lastPreviewPayload: unknown;
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (value: Buffer) => chunks.push(value));
    request.on("end", () => {
      nativeRequests++;
      const input = decodeJson(Buffer.concat(chunks).toString("utf8")) as {
        method?: string;
        payload?: unknown;
      };
      if (input.method === "preview") {
        captures++;
        lastPreviewPayload = input.payload;
      }
      // Historical marker points to a refusal-only trap. A regression may not
      // obtain native preparation/capture success from this current fixture.
      response.writeHead(403);
      response.end();
    });
  });
  yield* Effect.promise(
    () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected fixture address.");
  const hostPath = path.join(config.stateDir, "visualization-host.json");
  yield* Effect.promise(() =>
    fs.writeFile(
      hostPath,
      encodeJson({
        version: 1,
        generation,
        url: `http://127.0.0.1:${address.port}/visualizations`,
        token,
      }),
      { mode: 0o600 },
    ),
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => fs.unlink(hostPath)));
  const bridgeSource = path.join(config.stateDir, `fixture-${randomUUID()}.mjs`);
  yield* Effect.promise(() =>
    fs.writeFile(bridgeSource, "// Isolated fixture; never executed.\n", { mode: 0o600 }),
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => fs.unlink(bridgeSource)));
  const runtime = yield* makeVisualizationSessionRuntime({ bridgeSource, mcpPort: 12345 });
  yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
  const identity = {
    threadId: ThreadId.make(`visual-${randomUUID()}`),
    providerInstanceId: ProviderInstanceId.make("codex_fixture"),
    provider: "codex" as const,
  };
  const occurredAt = DateTime.formatIso(DateTime.nowUnsafe());
  yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,runtime_mode,created_at,updated_at) VALUES(${identity.threadId},NULL,'Isolated visualization fixture','full-access',${occurredAt},${occurredAt})`;
  const binding = yield* Effect.promise(() =>
    runtime.bind({ ...identity, runtimeMode: "full-access" }),
  );
  if (!binding) throw new Error("Expected isolated fixture binding.");
  yield* Effect.promise(binding.activate);
  const service = yield* makeVisualizationArtifactService().pipe(
    Effect.provideService(ServerConfig, config),
    Effect.provideService(ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("isolated-environment")),
      getDescriptor: Effect.die("Descriptor not used in this isolated fixture."),
    }),
  );
  const input = {
    version: 1 as const,
    purpose: "generated-visualization" as const,
    requestId: randomUUID(),
    source: "<!doctype html><title>Synthetic private page</title><p>private-source-marker 🌸</p>",
    title: "Synthetic chart",
    assets: [],
    appearance: "dark" as const,
    viewport: { width: 240, height: 80 },
  };
  const witness: GeneratedVisualizationNativeWitness = {
    ...identity,
    sessionGeneration: binding.authority.sessionGeneration,
    nativeThreadId: "native-fixture-root",
    nativeTurnId: "native-fixture-turn",
    nativeItemId: "native-fixture-item",
    serverName: binding.name,
    toolName: "publish_visualization",
    inputSha256: computeGeneratedVisualizationInputSha256(input)!,
    actor: { type: "root" },
    messageId: MessageId.make("visual-fixture-message"),
    turnId: TurnId.make("canonical-fixture-turn"),
    occurredAt,
  };
  yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_turn_count,checkpoint_files_json) VALUES(${identity.threadId},${witness.turnId},'completed',${witness.occurredAt},1,'[]')`;
  return {
    sql,
    service,
    binding,
    input,
    witness,
    config,
    captures: () => captures,
    lastPreviewPayload: () => lastPreviewPayload,
    hostPath,
    generation,
    nativeRequests: () => nativeRequests,
  };
});
const services = Layer.mergeAll(
  TestSqliteClient.layerMemory(),
  ServerConfig.layerTest(process.cwd(), { prefix: "cafe-visual-store-fixture-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

const ownedVisualization = (context: Effect.Success<typeof fixture>) =>
  Effect.gen(function* () {
    const receipt = yield* context.service.publish(context.binding.authority, context.input);
    yield* Effect.promise(() =>
      context.binding.claimNativeCompletion(context.witness, receipt.proof),
    );
    return {
      threadId: context.witness.threadId,
      artifactId: receipt.reference.artifactId,
      revisionId: receipt.reference.revisionId,
    };
  });
/** External Apps retain their separately witnessed immutable replay tuple,
 * without executing content or admitting a private capture dependency. */
const appPublication = (context: Pick<Effect.Success<typeof fixture>, "input" | "witness">) => {
  const input = {
    source: context.input.source,
    title: context.input.title,
    originalInputJson: '{"fixture":"input"}',
    originalResultJson: '{"fixture":"result"}',
    serverName: "fixture-external-app",
    originCallId: "fixture-app-call",
    resourceUri: "ui://fixture/exact.html",
    resourceMetaJson: '{"ui":true}',
  };
  return {
    input,
    witness: {
      ...context.witness,
      nativeItemId: input.originCallId,
      serverName: input.serverName,
      toolName: "fixture_chart",
    },
  };
};
const fillTicketLedger = (
  context: Effect.Success<typeof fixture>,
  tuple: Effect.Success<ReturnType<typeof ownedVisualization>>,
  count: number,
) =>
  Effect.gen(function* () {
    for (let index = 0; index < count; index++) {
      const digest = createHash("sha256")
        .update(`synthetic-ticket-${tuple.threadId}-${index}`)
        .digest("hex");
      yield* context.sql`INSERT INTO visualization_viewer_tickets(ticket_digest,thread_id,revision_id,host_generation,expires_at)
      VALUES(${digest},${tuple.threadId},${tuple.revisionId},${context.generation},${DateTime.toEpochMillis(DateTime.nowUnsafe()) + 360000})`;
    }
  });

it.layer(services)("immutable private visualization store", (it) => {
  it.effect(
    "publishes without execution and loads owned Full-access history without an active provider",
    () =>
      Effect.gen(function* () {
        const context = yield* fixture;
        const tuple = yield* ownedVisualization(context);
        assert.equal(context.captures(), 0);
        yield* Effect.promise(context.binding.dispose);
        const inline = yield* context.service.inline(tuple);
        assert.equal(inline.fullAccess, true);
        assert.equal(inline.purpose, "generated-visualization");
        assert.ok(inline.html.includes(context.input.source));
        assert.equal(inline.html.match(/@font-face\{/g)?.length, 4);
        assert.ok(inline.html.indexOf("@font-face{") < inline.html.indexOf(context.input.source));
        assert.equal(Object.hasOwn(inline, "rawJson"), false);
        assert.equal(Object.hasOwn(inline, "diagnostics"), false);
        assert.equal(Object.hasOwn(inline, "receipt"), false);
        assert.equal(Object.hasOwn(inline, "poster"), false);
        const grant = { ...tuple, frameId: inline.frameId, ticket: inline.ticket };
        const lookup = { ...grant, leaseId: grant.frameId };
        assert.equal(
          (yield* context.service.readInlineFrame(lookup)).documentGeneration,
          grant.frameId,
        );
        assert.equal(context.service.inlineFrameDeadline(lookup), inline.expiresAtMs);
        for (const patch of [
          { threadId: ThreadId.make("foreign-chat") },
          { artifactId: VisualizationArtifactId.make(randomUUID()) },
          { revisionId: VisualizationRevisionId.make(randomUUID()) },
          { ticket: "0".repeat(64) },
          { frameId: randomUUID() },
        ])
          assert.equal(
            (yield* Effect.exit(context.service.touchInlineFrame({ ...grant, ...patch })))._tag,
            "Failure",
          );
        yield* context.sql`UPDATE projection_threads SET runtime_mode='approval-required' WHERE thread_id=${tuple.threadId}`;
        assert.equal((yield* Effect.exit(context.service.inline(tuple)))._tag, "Failure");
        assert.equal((yield* Effect.exit(context.service.touchInlineFrame(grant)))._tag, "Failure");
        assert.equal((yield* Effect.exit(context.service.readInlineFrame(lookup)))._tag, "Failure");
        assert.equal((yield* context.service.retireInlineFrame(grant)).retired, true);
        assert.equal((yield* context.service.retireInlineFrame(grant)).retired, false);
        assert.equal(context.service.inlineFrameDeadline(lookup), undefined);
      }),
  );
  it.effect(
    "keeps inline grants finite, expiring and exact without deleting replacement frames",
    () =>
      Effect.gen(function* () {
        const context = yield* fixture;
        const tuple = yield* ownedVisualization(context);
        const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
        const first = yield* context.service.inline(tuple);
        const grant = { ...tuple, frameId: first.frameId, ticket: first.ticket };
        for (let index = 1; index < 32; index++) yield* context.service.inline(tuple);
        assert.equal((yield* Effect.exit(context.service.inline(tuple)))._tag, "Failure");
        clock.mockReturnValue(now + 10_000);
        assert.equal((yield* context.service.touchInlineFrame(grant)).expiresAtMs, now + 40_000);
        assert.equal(
          (yield* context.service.retireInlineFrame({ ...grant, ticket: "0".repeat(64) })).retired,
          false,
        );
        assert.equal(
          (yield* context.service.readInlineFrame({ ...grant, leaseId: grant.frameId }))
            .documentGeneration,
          first.frameId,
        );
        clock.mockReturnValue(now + 30_000);
        const replacement = yield* context.service.inline(tuple);
        assert.notEqual(replacement.frameId, first.frameId);
        assert.equal((yield* context.service.retireInlineFrame(grant)).retired, true);
        assert.equal(
          (yield* context.service.readInlineFrame({
            ...tuple,
            leaseId: replacement.frameId,
            ticket: replacement.ticket,
          })).documentGeneration,
          replacement.frameId,
        );
        clock.mockReturnValue(now + 60_000);
        assert.equal(
          (yield* Effect.exit(
            context.service.touchInlineFrame({
              ...tuple,
              frameId: replacement.frameId,
              ticket: replacement.ticket,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          context.service.inlineFrameDeadline({
            ...tuple,
            leaseId: replacement.frameId,
            ticket: replacement.ticket,
          }),
          undefined,
        );
      }),
  );
  it.effect(
    "keeps retired native ticket endpoints opaque, avoids reading host markers, and ignores historical ticket ledgers",
    () =>
      Effect.gen(function* () {
        const context = yield* fixture;
        const tuple = yield* ownedVisualization(context);
        const readFile = vi.spyOn(fs, "readFile");
        readFile.mockClear();
        yield* Effect.addFinalizer(() => Effect.sync(() => readFile.mockRestore()));
        const input = { ...tuple, ticket: "a".repeat(64) };
        for (const candidate of [
          input,
          { ...input, threadId: ThreadId.make("foreign-chat") },
          { ...input, artifactId: VisualizationArtifactId.make(randomUUID()) },
          { ...input, revisionId: VisualizationRevisionId.make(randomUUID()) },
          { ...input, ticket: "invalid-private-ticket-marker" },
        ]) {
          const failures = [
            yield* Effect.exit(context.service.viewerTicket(candidate)),
            yield* Effect.exit(context.service.readViewerTicket(candidate, candidate.ticket)),
            yield* Effect.exit(context.service.discardViewerTicket(candidate)),
          ];
          for (const result of failures) {
            assert.equal(result._tag, "Failure");
            const json = encodeJson(result);
            assert.equal(json.includes("private-source-marker"), false);
            assert.equal(json.includes(candidate.ticket), false);
            assert.equal(json.includes(context.hostPath), false);
          }
        }
        assert.equal(readFile.mock.calls.length, 0);
        yield* fillTicketLedger(context, tuple, 32);
        const inline = yield* context.service.inline(tuple);
        const grant = { ...tuple, frameId: inline.frameId, ticket: inline.ticket };
        assert.equal(
          (yield* context.service.readInlineFrame({ ...grant, leaseId: grant.frameId }))
            .documentGeneration,
          grant.frameId,
        );
        assert.equal(
          (yield* context.sql`SELECT 1 FROM visualization_viewer_tickets WHERE thread_id=${tuple.threadId}`)
            .length,
          32,
        );
        assert.equal(context.nativeRequests(), 0);
        assert.equal((yield* context.service.details(tuple)).source.source, context.input.source);
        assert.equal((yield* context.service.inline(tuple)).fullAccess, true);
        assert.equal((yield* context.service.retireInlineFrame(grant)).retired, true);
      }),
  );
  it.effect(
    "retains the current global inline-frame quota independently from retired ticket state",
    () =>
      Effect.gen(function* () {
        const context = yield* fixture;
        const tuple = yield* ownedVisualization(context);
        const tuples = [tuple];
        for (let index = 1; index < 5; index++) {
          const threadId = ThreadId.make(`inline-quota-${randomUUID()}`);
          const time = DateTime.formatIso(DateTime.nowUnsafe());
          yield* context.sql`INSERT INTO projection_threads(thread_id,project_id,title,runtime_mode,created_at,updated_at) VALUES(${threadId},NULL,'Isolated fork','full-access',${time},${time})`;
          yield* context.sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_turn_count,checkpoint_files_json) VALUES(${threadId},${`copy:${threadId}:${context.witness.turnId}`},'completed',${time},1,'[]')`;
          yield* context.sql.withTransaction(
            copyVisualizationHistory(context.sql, {
              sourceThreadId: tuple.threadId,
              targetThreadId: threadId,
              completeTurnsOnly: true,
            }),
          );
          tuples.push({ ...tuple, threadId });
        }
        const grants = [];
        for (const owned of tuples.slice(0, 4))
          for (let index = 0; index < 32; index++)
            grants.push(yield* context.service.inline(owned));
        assert.equal(grants.length, 128);
        assert.equal((yield* Effect.exit(context.service.inline(tuples[4]!)))._tag, "Failure");
        const first = grants[0]!;
        assert.equal(
          (yield* context.service.retireInlineFrame({
            ...tuple,
            frameId: first.frameId,
            ticket: first.ticket,
          })).retired,
          true,
        );
        const replacement = yield* context.service.inline(tuples[4]!);
        assert.equal(replacement.threadId, tuples[4]!.threadId);
        assert.equal(context.nativeRequests(), 0);
      }),
  );
  it.effect(
    "retains three current inline-load work slots through cancellation without native preparation",
    () =>
      Effect.gen(function* () {
        const context = yield* fixture;
        const tuple = yield* ownedVisualization(context);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let hold = false;
        let arrivals = 0;
        // Hold only this fixture's incoming transaction admission, before the
        // real SQLite writer lock. No SQL behavior, source bytes or native work is
        // stubbed: releasing the gate executes the original owned transaction.
        const controlledSql = new Proxy(context.sql, {
          get(target, property, receiver) {
            if (property !== "withTransaction") return Reflect.get(target, property, receiver);
            return <A, E, R>(work: Effect.Effect<A, E, R>) =>
              Effect.suspend(() => {
                if (!hold) return target.withTransaction(work);
                return Effect.gen(function* () {
                  arrivals++;
                  if (arrivals === 3) yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                  return yield* target.withTransaction(work);
                });
              });
          },
        });
        const service = yield* makeVisualizationArtifactService().pipe(
          Effect.provideService(SqlClient.SqlClient, controlledSql),
          Effect.provideService(ServerConfig, context.config),
        );
        hold = true;
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        const fibers = [];
        for (let index = 0; index < 3; index++)
          fibers.push(yield* service.inline(tuple).pipe(Effect.forkScoped));
        yield* Deferred.await(entered);
        assert.equal((yield* Effect.exit(service.inline(tuple)))._tag, "Failure");
        assert.equal(arrivals, 3);
        for (const fiber of fibers) yield* Fiber.interrupt(fiber);
        hold = false;
        yield* Deferred.succeed(release, undefined);
        const next = yield* service.inline(tuple);
        assert.equal(next.fullAccess, true);
        assert.equal(
          (yield* service.retireInlineFrame({
            ...tuple,
            frameId: next.frameId,
            ticket: next.ticket,
          })).retired,
          true,
        );
        assert.equal(context.nativeRequests(), 0);
      }),
  );
  it.effect(
    "admits four or more concurrent inline heartbeats, reads, and retirements on worker-backed SQLite",
    () =>
      Effect.gen(function* () {
        const baseConfig = yield* ServerConfig;
        const workerSql = yield* Layer.build(
          NodeSqliteClient.layer({
            filename: path.join(baseConfig.stateDir, `concurrent-leases-${randomUUID()}.sqlite`),
          }),
        );
        yield* Effect.gen(function* () {
          const context = yield* fixture;
          const tuple = yield* ownedVisualization(context);
          const frames = [];
          for (let index = 0; index < 7; index++) {
            frames.push(yield* context.service.inline(tuple));
          }
          const heartbeatFrames = frames.slice(0, 6);
          const retireFrame = frames[6]!;
          const results = yield* Effect.all(
            [
              ...heartbeatFrames.map((frame) =>
                context.service.touchInlineFrame({
                  ...tuple,
                  frameId: frame.frameId,
                  ticket: frame.ticket,
                }),
              ),
              context.service.readInlineFrame({
                ...tuple,
                leaseId: heartbeatFrames[0]!.frameId,
                ticket: heartbeatFrames[0]!.ticket,
              }),
              context.service.readInlineFrame({
                ...tuple,
                leaseId: heartbeatFrames[1]!.frameId,
                ticket: heartbeatFrames[1]!.ticket,
              }),
              context.service.retireInlineFrame({
                ...tuple,
                frameId: retireFrame.frameId,
                ticket: retireFrame.ticket,
              }),
            ],
            { concurrency: "unbounded" },
          );
          for (let index = 0; index < heartbeatFrames.length; index++) {
            const touched = results[index] as { frameId: string; expiresAtMs: number };
            assert.equal(touched.frameId, heartbeatFrames[index]!.frameId);
            assert.ok(touched.expiresAtMs >= heartbeatFrames[index]!.expiresAtMs);
          }
          const firstRead = results[6] as { documentGeneration: string };
          const secondRead = results[7] as { documentGeneration: string };
          const retired = results[8] as { retired: boolean };
          assert.equal(firstRead.documentGeneration, heartbeatFrames[0]!.frameId);
          assert.equal(secondRead.documentGeneration, heartbeatFrames[1]!.frameId);
          assert.equal(retired.retired, true);
        }).pipe(Effect.provide(workerSql));
      }),
  );
  it.effect(
    "isolates bounded fair cancelable lease admission from heavy work slots and enforces hard bounds",
    () =>
      Effect.gen(function* () {
        const context = yield* fixture;
        const tuple = yield* ownedVisualization(context);
        let holdGate: Deferred.Deferred<void> | null = null;
        let holdTarget = 0;
        let holdArrivals = 0;
        let holdReached: Deferred.Deferred<void> | null = null;
        const controlledSql = new Proxy(context.sql, {
          get(target, property, receiver) {
            if (property !== "withTransaction") return Reflect.get(target, property, receiver);
            return <A, E, R>(work: Effect.Effect<A, E, R>) =>
              Effect.suspend(() => {
                const gate = holdGate;
                if (!gate) return target.withTransaction(work);
                const reached = holdReached;
                const targetCount = holdTarget;
                return Effect.gen(function* () {
                  holdArrivals += 1;
                  if (reached && holdArrivals === targetCount) {
                    yield* Deferred.succeed(reached, undefined);
                  }
                  yield* Deferred.await(gate);
                  return yield* target.withTransaction(work);
                });
              });
          },
        });
        const service = yield* makeVisualizationArtifactService().pipe(
          Effect.provideService(SqlClient.SqlClient, controlledSql),
          Effect.provideService(ServerConfig, context.config),
        );
        const frames = [];
        for (let index = 0; index < 7; index++) {
          frames.push(yield* service.inline(tuple));
        }

        // Part 1: Hold all 3 heavy work slots with inline loads. A 4th inline load
        // still fails fast, while 4+ heartbeats, MCP reads, and retirement succeed.
        const heavyReached = yield* Deferred.make<void>();
        const heavyRelease = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(heavyRelease, undefined));
        holdArrivals = 0;
        holdTarget = 3;
        holdReached = heavyReached;
        holdGate = heavyRelease;
        const heavyFibers = [];
        for (let index = 0; index < 3; index++) {
          heavyFibers.push(yield* service.inline(tuple).pipe(Effect.forkScoped));
        }
        yield* Deferred.await(heavyReached);
        holdGate = null;
        assert.equal((yield* Effect.exit(service.inline(tuple)))._tag, "Failure");

        const concurrentLeases = yield* Effect.all(
          [
            ...frames.slice(0, 5).map((frame) =>
              service.touchInlineFrame({
                ...tuple,
                frameId: frame.frameId,
                ticket: frame.ticket,
              }),
            ),
            service.readInlineFrame({
              ...tuple,
              leaseId: frames[0]!.frameId,
              ticket: frames[0]!.ticket,
            }),
            service.readInlineFrame({
              ...tuple,
              leaseId: frames[1]!.frameId,
              ticket: frames[1]!.ticket,
            }),
            service.retireInlineFrame({
              ...tuple,
              frameId: frames[6]!.frameId,
              ticket: frames[6]!.ticket,
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(
          (concurrentLeases[concurrentLeases.length - 1] as { retired: boolean }).retired,
          true,
        );
        for (const fiber of heavyFibers) yield* Fiber.interrupt(fiber);
        yield* Deferred.succeed(heavyRelease, undefined);

        // Part 2: Verify bounded fair cancelable lease admission (4 concurrent,
        // 128 max pending), hard bound refusal, mid-queue retirement, and cancellation.
        const leaseReached = yield* Deferred.make<void>();
        const leaseRelease = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(leaseRelease, undefined));
        holdArrivals = 0;
        holdTarget = 4;
        holdReached = leaseReached;
        holdGate = leaseRelease;

        const activeLeaseFibers = [];
        for (let index = 0; index < 4; index++) {
          const frame = frames[index]!;
          activeLeaseFibers.push(
            yield* service
              .touchInlineFrame({
                ...tuple,
                frameId: frame.frameId,
                ticket: frame.ticket,
              })
              .pipe(Effect.forkScoped),
          );
        }
        yield* Deferred.await(leaseReached);

        // Queue 124 more valid lease operations to reach the 128 pending cap.
        const retiredMidQueueFrame = frames[5]!;
        const retiredMidQueueFiber = yield* service
          .touchInlineFrame({
            ...tuple,
            frameId: retiredMidQueueFrame.frameId,
            ticket: retiredMidQueueFrame.ticket,
          })
          .pipe(Effect.forkScoped);
        const queuedFibers = [];
        for (let index = 0; index < 123; index++) {
          const frame = frames[index % 4]!;
          queuedFibers.push(
            yield* service
              .readInlineFrame({
                ...tuple,
                leaseId: frame.frameId,
                ticket: frame.ticket,
              })
              .pipe(Effect.forkScoped),
          );
        }
        // Let forked fibers enter boundedLease and queue behind the semaphore.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // 129th pending lease operation must fail fast (hard bound).
        assert.equal(
          (yield* Effect.exit(
            service.touchInlineFrame({
              ...tuple,
              frameId: frames[0]!.frameId,
              ticket: frames[0]!.ticket,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            service.readInlineFrame({
              ...tuple,
              leaseId: frames[0]!.frameId,
              ticket: frames[0]!.ticket,
            }),
          ))._tag,
          "Failure",
        );

        // Retirement remains immediate even at the pending lease cap.
        assert.equal(
          (yield* service.retireInlineFrame({
            ...tuple,
            frameId: retiredMidQueueFrame.frameId,
            ticket: retiredMidQueueFrame.ticket,
          })).retired,
          true,
        );

        // Canceling a queued waiter releases its pending slot immediately.
        const canceledFiber = queuedFibers.pop()!;
        yield* Fiber.interrupt(canceledFiber);
        const replacementFiber = yield* service
          .touchInlineFrame({
            ...tuple,
            frameId: frames[4]!.frameId,
            ticket: frames[4]!.ticket,
          })
          .pipe(Effect.forkScoped);

        holdGate = null;
        yield* Deferred.succeed(leaseRelease, undefined);

        for (const fiber of activeLeaseFibers) {
          assert.equal((yield* Fiber.await(fiber))._tag, "Success");
        }
        assert.equal((yield* Fiber.await(retiredMidQueueFiber))._tag, "Failure");
        assert.equal((yield* Fiber.await(replacementFiber))._tag, "Success");
        for (const fiber of queuedFibers) {
          assert.equal((yield* Fiber.await(fiber))._tag, "Success");
        }
        // Invalid/forged tickets still fail cleanly.
        assert.equal(
          (yield* Effect.exit(
            service.touchInlineFrame({
              ...tuple,
              frameId: frames[0]!.frameId,
              ticket: "0".repeat(64),
            }),
          ))._tag,
          "Failure",
        );
      }),
  );
  it.effect(
    "deduplicates bytes but mints one proof per native invocation and denies forged completions",
    () =>
      Effect.gen(function* () {
        const { service, binding, input, witness, captures, lastPreviewPayload } = yield* fixture;
        const first = yield* service.publish(binding.authority, input);
        assert.equal(lastPreviewPayload(), undefined);
        const second = yield* service.publish(binding.authority, input);
        assert.deepEqual(first.reference, second.reference);
        assert.notEqual(first.proof, second.proof);
        assert.equal(captures(), 0);
        assert.equal(Object.hasOwn(first.reference, "poster"), false);
        assert.equal((yield* service.list({ threadId: witness.threadId })).entries.length, 0);
        for (const forged of [
          { ...witness, inputSha256: "0".repeat(64) },
          { ...witness, serverName: "foreign-server" },
          { ...witness, providerInstanceId: ProviderInstanceId.make("foreign_account") },
          { ...witness, threadId: ThreadId.make("foreign-chat") },
        ])
          assert.equal(
            yield* Effect.promise(() => binding.claimNativeCompletion(forged, first.proof)),
            undefined,
          );
        assert.equal(
          yield* Effect.promise(() => binding.claimNativeCompletion(witness, "0".repeat(64))),
          undefined,
        );
        const admitted = yield* Effect.promise(() =>
          binding.claimNativeCompletion(witness, first.proof),
        );
        assert.ok(admitted);
        const list = yield* service.list({ threadId: witness.threadId });
        assert.equal(list.entries.length, 1);
        assert.equal(encodeJson(list).includes("private-source-marker"), false);
        assert.equal(encodeJson(list).includes(first.proof), false);
        assert.equal(encodeJson(list).includes(witness.nativeItemId), false);
        assert.equal(
          yield* Effect.promise(() =>
            binding.claimNativeCompletion(
              { ...witness, nativeItemId: "different-native-call" },
              first.proof,
            ),
          ),
          undefined,
        );
        assert.equal(
          (yield* Effect.promise(() => binding.claimNativeCompletion(witness, first.proof)))
            ?.reference.revisionId,
          first.reference.revisionId,
        );
      }),
  );
  it.effect(
    "returns private details only for the claimed exact tuple and refuses immutable replacement",
    () =>
      Effect.gen(function* () {
        const { sql, service, binding, input, witness } = yield* fixture;
        const receipt = yield* service.publish(binding.authority, input);
        const tuple = {
          threadId: witness.threadId,
          artifactId: receipt.reference.artifactId,
          revisionId: receipt.reference.revisionId,
        };
        assert.equal((yield* Effect.exit(service.details(tuple)))._tag, "Failure");
        yield* Effect.promise(() => binding.claimNativeCompletion(witness, receipt.proof));
        assert.equal((yield* service.details(tuple)).source.source, input.source);
        assert.equal((yield* service.details(tuple)).rawJson, encodeJson(input));
        assert.equal(
          (yield* Effect.exit(service.details({ ...tuple, threadId: ThreadId.make("other-chat") })))
            ._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            sql`UPDATE visualization_artifacts SET source = 'replaced' WHERE revision_id = ${tuple.revisionId}`,
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            sql`UPDATE visualization_artifacts SET state='pending' WHERE revision_id=${tuple.revisionId}`,
          ))._tag,
          "Failure",
        );
        const inline = yield* service.inline(tuple);
        assert.ok(/^[a-f0-9]{64}$/.test(inline.ticket));
        const grant = { ...tuple, frameId: inline.frameId, ticket: inline.ticket };
        const frame = yield* service.readInlineFrame({ ...grant, leaseId: grant.frameId });
        assert.equal(frame.expiresAtMs, inline.expiresAtMs);
        assert.equal(
          (yield* Effect.exit(
            service.readInlineFrame({
              ...grant,
              threadId: ThreadId.make("other-chat"),
              leaseId: grant.frameId,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal((yield* Effect.exit(service.poster(tuple)))._tag, "Failure");
        const quota = (yield* sql<{
          bytes: number;
        }>`SELECT bytes FROM visualization_storage_quota WHERE singleton=1`)[0]!;
        const total = (yield* sql<{
          bytes: number;
        }>`SELECT (SELECT SUM(byte_length) FROM visualization_artifacts) + COALESCE((SELECT SUM(byte_length) FROM visualization_history),0) AS bytes`)[0]!;
        assert.equal(quota.bytes, total.bytes);
      }),
  );
  it.effect("a failed first reference rolls back the new revision and its quota", () =>
    Effect.gen(function* () {
      const { sql, service, binding, input } = yield* fixture;
      const quota = sql`SELECT bytes, artifacts, history FROM visualization_storage_quota`;
      const before = yield* quota;
      yield* sql`CREATE TEMP TRIGGER fail_invocation BEFORE INSERT ON visualization_invocations
        BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END`;
      const failed = yield* service
        .publish(binding.authority, input)
        .pipe(Effect.exit, Effect.ensuring(sql`DROP TRIGGER fail_invocation`.pipe(Effect.orDie)));
      assert.equal(failed._tag, "Failure");
      assert.deepEqual(yield* quota, before);
      const receipt = yield* service.publish(binding.authority, input);
      const published = yield* sql`SELECT 1 FROM visualization_artifacts
        WHERE revision_id = ${receipt.reference.revisionId} AND state = 'ready'`;
      assert.equal(published.length, 1);
    }),
  );
  it.effect("deleting another chat leaves an unreferenced ready revision usable by its owner", () =>
    Effect.gen(function* () {
      const { sql, service, binding, input, witness } = yield* fixture;
      const receipt = yield* service.publish(binding.authority, input);
      const revision = receipt.reference.revisionId;
      // Recreate the gap permitted by older publishers and expired invocation records.
      yield* sql`DELETE FROM visualization_invocations WHERE revision_id = ${revision}`;
      const other = ThreadId.make("unrelated-chat");
      yield* sql.withTransaction(reconcileVisualizationHistory(sql, other));
      yield* sql`INSERT INTO hard_deleted_threads(thread_id,deleted_at) VALUES(${other},${witness.occurredAt})`;
      const next = yield* service.publish(binding.authority, input);
      assert.equal(next.reference.revisionId, revision);
      yield* sql`INSERT INTO hard_deleted_threads(thread_id,deleted_at) VALUES(${witness.threadId},${witness.occurredAt})`;
      yield* service.sweep;
      assert.equal(
        (yield* sql`SELECT 1 FROM visualization_artifacts WHERE revision_id=${revision}`).length,
        0,
      );
    }),
  );
  it.effect(
    "retains fork-owned bytes after parent deletion and reclaims only after the last canonical reference",
    () =>
      Effect.gen(function* () {
        const { sql, service, binding, input, witness } = yield* fixture;
        const receipt = yield* service.publish(binding.authority, input);
        yield* Effect.promise(() => binding.claimNativeCompletion(witness, receipt.proof));
        const child = ThreadId.make(`fork-${randomUUID()}`);
        const prefix = `copy:${child}:`;
        yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_turn_count,checkpoint_files_json) VALUES(${child},${prefix + witness.turnId},'completed',${witness.occurredAt},1,'[]')`;
        yield* sql.withTransaction(
          copyVisualizationHistory(sql, {
            sourceThreadId: witness.threadId,
            targetThreadId: child,
            completeTurnsOnly: true,
          }),
        );
        assert.equal((yield* service.list({ threadId: child })).entries.length, 1);
        yield* sql`INSERT INTO hard_deleted_threads(thread_id,deleted_at) VALUES(${witness.threadId},${DateTime.formatIso(DateTime.nowUnsafe())})`;
        assert.equal(
          (yield* Effect.exit(service.list({ threadId: witness.threadId })))._tag,
          "Failure",
        );
        const tuple = {
          threadId: child,
          artifactId: receipt.reference.artifactId,
          revisionId: receipt.reference.revisionId,
        };
        assert.equal((yield* service.details(tuple)).source.source, input.source);
        yield* service.sweep;
        assert.equal((yield* service.details(tuple)).source.source, input.source);
        yield* sql`DELETE FROM projection_turns WHERE thread_id=${child}`;
        yield* sql.withTransaction(reconcileVisualizationHistory(sql, child));
        yield* sql`INSERT INTO hard_deleted_threads(thread_id,deleted_at) VALUES(${child},${DateTime.formatIso(DateTime.nowUnsafe())})`;
        // Producer deletion already removed invocation authority; only the last
        // immutable fork reference prevented the previous bounded reclamation.
        yield* service.sweep;
        assert.equal(
          (yield* sql`SELECT 1 FROM visualization_artifacts WHERE revision_id=${tuple.revisionId}`)
            .length,
          0,
        );
      }),
  );
  it.effect("preserves exact Unicode input commitments and rejects excess selectors", () =>
    Effect.gen(function* () {
      const { service, binding, input } = yield* fixture;
      assert.notEqual(
        computeGeneratedVisualizationInputSha256(input),
        computeGeneratedVisualizationInputSha256({ ...input, source: input.source + " " }),
      );
      assert.equal(
        computeGeneratedVisualizationInputSha256({ ...input, threadId: "chosen-by-model" }),
        undefined,
      );
      assert.equal(
        (yield* Effect.exit(service.publish(binding.authority, { ...input, source: "\ud800" })))
          ._tag,
        "Failure",
      );
      // Internal native-owner operations need fresh generation authority even
      // when an immutable historical snapshot remains readable by its owner.
      yield* service.requireActiveSession(binding.authority);
      assert.equal(
        (yield* Effect.exit(
          service.requireActiveSession({
            ...binding.authority,
            sessionGeneration: VisualizationGenerationId.make(randomUUID()),
          }),
        ))._tag,
        "Failure",
      );
      yield* Effect.promise(binding.dispose);
      assert.equal(
        (yield* Effect.exit(service.requireActiveSession(binding.authority)))._tag,
        "Failure",
      );
      assert.equal((yield* Effect.exit(service.publish(binding.authority, input)))._tag, "Failure");
    }),
  );
  it.effect(
    "publishes external Apps privately without preview capture or foreign action authority",
    () =>
      Effect.gen(function* () {
        const {
          sql,
          service,
          binding,
          input,
          witness,
          captures,
          lastPreviewPayload,
          nativeRequests,
        } = yield* fixture;
        const app = appPublication({ input, witness });
        const entry = yield* service.publishMcpApp(binding.authority, app.input, app.witness);
        const duplicate = yield* service.publishMcpApp(binding.authority, app.input, app.witness);
        assert.equal(duplicate.reference.revisionId, entry.reference.revisionId);
        // A different resource for the same native call must not commit a second,
        // unreachable ready revision when the history key is already occupied.
        const conflict = yield* Effect.exit(
          service.publishMcpApp(
            binding.authority,
            { ...app.input, resourceUri: "ui://fixture/other.html" },
            app.witness,
          ),
        );
        assert.equal(conflict._tag, "Failure");
        assert.equal(captures(), 0);
        assert.equal(lastPreviewPayload(), undefined);
        assert.equal(entry.reference.purpose, "mcp-app");
        assert.equal(Object.hasOwn(entry.reference, "poster"), false);
        const debug = yield* service.debug(witness.threadId);
        assert.equal(debug.pendingCount, 0);
        assert.equal(debug.failedCaptureCount, 0);
        assert.equal(debug.readyCount, 1);
        assert.equal(debug.executionMode, "inline-browser");
        assert.equal(debug.fullAccess, true);
        assert.equal(debug.frameCount, 0);
        assert.equal(debug.frameLimit, 32);
        assert.ok(debug.storedBytes > 0);
        assert.equal(encodeJson(debug).includes("private-source-marker"), false);
        const listed = yield* service.list({ threadId: witness.threadId });
        assert.equal(listed.entries.length, 1);
        assert.equal(encodeJson(listed).includes('fixture-external-app"'), true);
        assert.equal(
          (yield* sql`SELECT 1 FROM visualization_invocations WHERE thread_id=${witness.threadId}`)
            .length,
          0,
        );
        const tuple = {
          threadId: witness.threadId,
          artifactId: entry.reference.artifactId,
          revisionId: entry.reference.revisionId,
        };
        const inline = yield* service.inline(tuple);
        assert.equal(inline.purpose, "mcp-app");
        assert.equal(Object.hasOwn(inline, "previewReplay"), false);
        assert.equal(Object.hasOwn(inline, "rawJson"), false);
        assert.deepEqual(decodeJson((yield* service.readMcpAppSnapshot(tuple)).privateJson), {
          input: app.input,
          witness: app.witness,
        });
        assert.equal((yield* Effect.exit(service.viewerTicket(tuple)))._tag, "Failure");
        assert.equal(nativeRequests(), 0);
        assert.equal(
          (yield* Effect.exit(
            service.readMcpAppSnapshot({ ...tuple, threadId: ThreadId.make("stranger") }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            service.publishMcpApp(binding.authority, app.input, {
              ...app.witness,
              providerInstanceId: ProviderInstanceId.make("foreign_account"),
            }),
          ))._tag,
          "Failure",
        );
        assert.equal((yield* Effect.exit(service.exportHtml(tuple)))._tag, "Failure");
        yield* sql`UPDATE projection_threads SET runtime_mode='approval-required' WHERE thread_id=${witness.threadId}`;
        assert.equal((yield* Effect.exit(service.inline(tuple)))._tag, "Failure");
      }),
  );
  it.effect("refuses external App publication after its exact provider generation retires", () =>
    Effect.gen(function* () {
      const { sql, service, binding, input, witness } = yield* fixture;
      yield* Effect.promise(binding.dispose);
      const app = appPublication({ input, witness });
      assert.equal(
        (yield* Effect.exit(service.publishMcpApp(binding.authority, app.input, app.witness)))._tag,
        "Failure",
      );
      assert.equal((yield* service.list({ threadId: witness.threadId })).entries.length, 0);
      assert.equal(
        (yield* sql`SELECT 1 FROM visualization_invocations WHERE thread_id=${witness.threadId}`)
          .length,
        0,
      );
      assert.equal(
        (yield* sql`SELECT 1 FROM visualization_artifacts WHERE thread_id=${witness.threadId} AND state='ready'`)
          .length,
        0,
      );
    }),
  );
  it.effect(
    "snapshots only exact owned raster commitments and refuses altered or foreign originals",
    () =>
      Effect.gen(function* () {
        const { sql, service, binding, input, witness, config } = yield* fixture;
        const id = createAttachmentId(witness.threadId)!;
        const original = png(8, 8);
        const filename = path.join(config.attachmentsDir, `${id}.png`);
        yield* Effect.promise(() => fs.writeFile(filename, original, { mode: 0o600 }));
        yield* Effect.addFinalizer(() => Effect.promise(() => fs.unlink(filename)));
        yield* sql`INSERT INTO attachment_content_commitments(attachment_id,thread_id,content_sha256,size_bytes) VALUES(${id},${witness.threadId},${createHash("sha256").update(original).digest("hex")},${original.length})`;
        const withAsset = {
          ...input,
          requestId: randomUUID(),
          source: '<img src="asset/chart">',
          assets: [{ assetId: "chart", attachmentId: id }],
        };
        const receipt = yield* service.publish(binding.authority, withAsset);
        yield* Effect.promise(() =>
          binding.claimNativeCompletion(
            {
              ...witness,
              nativeItemId: "asset-call",
              inputSha256: computeGeneratedVisualizationInputSha256(withAsset)!,
            },
            receipt.proof,
          ),
        );
        const tuple = {
          threadId: witness.threadId,
          artifactId: receipt.reference.artifactId,
          revisionId: receipt.reference.revisionId,
        };
        assert.ok(
          (yield* service.exportHtml(tuple)).html.startsWith('<img src="data:image/png;base64,'),
        );
        yield* Effect.promise(() =>
          fs.writeFile(filename, Buffer.alloc(original.length, 1), { mode: 0o600 }),
        );
        assert.equal(
          (yield* Effect.exit(
            service.publish(binding.authority, { ...withAsset, requestId: randomUUID() }),
          ))._tag,
          "Failure",
        );
        assert.ok((yield* service.exportHtml(tuple)).html.includes(original.toString("base64")));
        const foreign = createAttachmentId("foreign-chat")!;
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at) VALUES('foreign-chat',NULL,'Isolated foreign attachment fixture',${witness.occurredAt},${witness.occurredAt})`;
        yield* sql`INSERT INTO attachment_content_commitments(attachment_id,thread_id,content_sha256,size_bytes) VALUES(${foreign},'foreign-chat',${"0".repeat(64)},16)`;
        assert.equal(
          (yield* Effect.exit(
            service.publish(binding.authority, {
              ...withAsset,
              requestId: randomUUID(),
              assets: [{ assetId: "chart", attachmentId: foreign }],
            }),
          ))._tag,
          "Failure",
        );
      }),
  );
  it.effect(
    "refuses malformed and oversized committed raster headers before browser execution",
    () =>
      Effect.gen(function* () {
        const { sql, service, binding, input, witness, config } = yield* fixture;
        for (const width of [0, 4097, 4000]) {
          const id = createAttachmentId(witness.threadId)!;
          const header = Buffer.alloc(33);
          Buffer.from("89504e470d0a1a0a", "hex").copy(header);
          header.writeUInt32BE(13, 8);
          header.write("IHDR", 12, "ascii");
          header.writeUInt32BE(width, 16);
          header.writeUInt32BE(4000, 20);
          const filename = path.join(config.attachmentsDir, `${id}.png`);
          yield* Effect.promise(() => fs.writeFile(filename, header, { mode: 0o600 }));
          yield* Effect.addFinalizer(() => Effect.promise(() => fs.unlink(filename)));
          yield* sql`INSERT INTO attachment_content_commitments(attachment_id,thread_id,content_sha256,size_bytes) VALUES(${id},${witness.threadId},${createHash("sha256").update(header).digest("hex")},${header.length})`;
          assert.equal(
            (yield* Effect.exit(
              service.publish(binding.authority, {
                ...input,
                requestId: randomUUID(),
                assets: [{ assetId: "oversized", attachmentId: id }],
              }),
            ))._tag,
            "Failure",
          );
        }
        assert.equal((yield* service.list({ threadId: witness.threadId })).entries.length, 0);
      }),
  );
  it.effect(
    "derives a licensed fluid export without rewriting authenticated immutable source",
    () =>
      Effect.gen(function* () {
        const { sql, service, binding, input, witness } = yield* fixture;
        const authored = {
          ...input,
          requestId: randomUUID(),
          source:
            '<section style="position:relative"><canvas data-cafe-fluid aria-hidden="true"></canvas><p>Exact colorful chart unit</p></section>',
        };
        const receipt = yield* service.publish(binding.authority, authored);
        yield* Effect.promise(() =>
          binding.claimNativeCompletion(
            {
              ...witness,
              nativeItemId: "fluid-export-call",
              inputSha256: computeGeneratedVisualizationInputSha256(authored)!,
            },
            receipt.proof,
          ),
        );
        const tuple = {
          threadId: witness.threadId,
          artifactId: receipt.reference.artifactId,
          revisionId: receipt.reference.revisionId,
        };
        const before =
          yield* sql`SELECT source,input_sha256,content_sha256,manifest_sha256,assets_json,reference_json,private_json,diagnostics_json,byte_length FROM visualization_artifacts WHERE revision_id=${tuple.revisionId}`;
        const exported = yield* service.exportHtml(tuple);
        assert.deepEqual(exported, {
          ...tuple,
          html: exportGeneratedVisualizationHtml(authored.source, []),
        });
        assert.ok(exported.html.endsWith(visualizationFluidScript("generated")));
        assert.ok(exported.html.includes("Copyright (c) Pavel Dobryakov"));
        assert.ok(exported.html.includes(VISUALIZATION_FONT_LICENSE));
        assert.ok(exported.html.includes(GENERATED_VISUALIZATION_FONT_APPENDIX));
        assert.equal(exported.html.match(/@font-face\{/g)?.length, 4);
        assert.equal((yield* service.details(tuple)).source.source, authored.source);
        assert.deepEqual(
          yield* sql`SELECT source,input_sha256,content_sha256,manifest_sha256,assets_json,reference_json,private_json,diagnostics_json,byte_length FROM visualization_artifacts WHERE revision_id=${tuple.revisionId}`,
          before,
        );
        assert.equal(
          (yield* Effect.exit(
            service.exportHtml({ ...tuple, threadId: ThreadId.make("stranger") }),
          ))._tag,
          "Failure",
        );
      }),
  );
  it.effect(
    "seeks a bounded old viewport through the thread index and preserves exact tie cursors",
    () =>
      Effect.gen(function* () {
        const { sql, service, binding, input, witness } = yield* fixture;
        const receipt = yield* service.publish(binding.authority, input);
        yield* Effect.promise(() => binding.claimNativeCompletion(witness, receipt.proof));
        const oldTime = "2020-01-01T00:00:00.000Z";
        // More than one complete tied page lies far behind the current activity
        // tail. The viewport reads it directly, with the original fifty-row cap.
        yield* sql`WITH RECURSIVE sequence(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM sequence WHERE value<120)
      INSERT INTO visualization_history(id,thread_id,turn_id,message_id,origin_item_id,occurred_at,actor_json,reference_json,revision_id,native_call_key,byte_length)
      SELECT printf('70000000-0000-4000-8000-%012d',value),${witness.threadId},${witness.turnId},${witness.messageId},'viewport-history-'||value,${oldTime},'{"type":"root"}',${encodeJson(receipt.reference)},${receipt.reference.revisionId},'viewport-window-'||value,4096 FROM sequence`;
        const first = yield* service.list({ threadId: witness.threadId, atOrBefore: oldTime });
        assert.equal(first.entries.length, 50);
        assert.ok(first.entries.every((entry) => entry.occurredAt === oldTime));
        assert.equal(first.entries[0]?.originItemId, "viewport-history-120");
        assert.ok(first.nextCursor);
        const second = yield* service.list({
          threadId: witness.threadId,
          cursor: first.nextCursor,
        });
        assert.equal(second.entries.length, 50);
        assert.equal(second.entries[0]?.originItemId, "viewport-history-70");
        assert.equal(
          new Set([...first.entries, ...second.entries].map((entry) => entry.originItemId)).size,
          100,
        );
        assert.equal(
          (yield* Effect.exit(
            service.list({
              threadId: witness.threadId,
              cursor: first.nextCursor,
              atOrBefore: oldTime,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            service.list({
              threadId: ThreadId.make("foreign-viewport-chat"),
              cursor: first.nextCursor,
            }),
          ))._tag,
          "Failure",
        );
        assert.deepEqual(
          yield* service.list({
            threadId: ThreadId.make("foreign-viewport-chat"),
            atOrBefore: oldTime,
          }),
          { entries: [] },
        );
        assert.deepEqual(
          yield* service.list({
            threadId: witness.threadId,
            atOrBefore: "2019-12-31T23:59:59.999Z",
          }),
          { entries: [] },
        );
        yield* sql`INSERT INTO hard_deleted_threads(thread_id,deleted_at) VALUES(${witness.threadId},${DateTime.formatIso(DateTime.nowUnsafe())})`;
        assert.equal(
          (yield* Effect.exit(service.list({ threadId: witness.threadId, atOrBefore: oldTime })))
            ._tag,
          "Failure",
        );
      }),
  );
  it.effect("retains bounded history pages beyond the activity tail", () =>
    Effect.gen(function* () {
      const { sql, service, binding, input, witness } = yield* fixture;
      const receipt = yield* service.publish(binding.authority, input);
      yield* Effect.promise(() => binding.claimNativeCompletion(witness, receipt.proof));
      // This database fixture qualifies history pagination, not native receipts.
      yield* sql`WITH RECURSIVE sequence(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM sequence WHERE value<510)
      INSERT INTO visualization_history(id,thread_id,turn_id,message_id,origin_item_id,occurred_at,actor_json,reference_json,revision_id,native_call_key,byte_length)
      SELECT lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-'||lower(hex(randomblob(2)))||'-'||lower(hex(randomblob(2)))||'-'||lower(hex(randomblob(6))),${witness.threadId},${witness.turnId},${witness.messageId},'synthetic-history-'||value,${witness.occurredAt},'{"type":"root"}',${encodeJson(receipt.reference)},${receipt.reference.revisionId},'synthetic-window-'||value,4096 FROM sequence`;
      let cursor: string | undefined;
      const origins = new Set<string>();
      do {
        const page = yield* service.list({
          threadId: witness.threadId,
          ...(cursor ? { cursor } : {}),
        });
        assert.ok(page.entries.length <= 50);
        for (const entry of page.entries) origins.add(entry.originItemId);
        cursor = page.nextCursor;
      } while (cursor);
      assert.equal(origins.size, 511);
      assert.equal(
        (yield* Effect.exit(service.list({ threadId: witness.threadId, cursor: randomUUID() })))
          ._tag,
        "Failure",
      );
    }),
  );
  it.effect(
    "admits an exact MCP wire publication into durable history and retains private failures",
    () =>
      Effect.gen(function* () {
        const { sql, service, binding, input, witness } = yield* fixture;
        const server = new McpServer({ name: "isolated-visualization-fixture", version: "1" });
        registerVisualizationTools(server, service, binding.authority);
        const client = new Client({ name: "isolated-owner-fixture", version: "1" });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        yield* Effect.promise(() => server.connect(serverTransport));
        yield* Effect.addFinalizer(() => Effect.promise(() => server.close()));
        yield* Effect.promise(() => client.connect(clientTransport));
        yield* Effect.addFinalizer(() => Effect.promise(() => client.close()));
        const tools = yield* Effect.promise(() => client.listTools());
        assert.deepEqual(tools.tools.map((tool) => tool.name).toSorted(), [
          "publish_visualization",
        ]);
        // Keep even the end of the guide within Claude's description budget.
        assert.ok(Buffer.byteLength(GENERATED_VISUALIZATION_INSTRUCTIONS, "utf8") <= 4096);
        assert.deepEqual(
          tools.tools.map((tool) => tool.description),
          [GENERATED_VISUALIZATION_INSTRUCTIONS],
        );
        const preview = yield* Effect.promise(() =>
          client.callTool({ name: "preview_visualization", arguments: input }),
        );
        assert.equal(preview.isError, true);
        assert.equal(encodeJson(preview).includes("private-source-marker"), false);
        const published = yield* Effect.promise(() =>
          client.callTool({ name: "publish_visualization", arguments: input }),
        );
        assert.notEqual(published.isError, true);
        const structured = published.structuredContent as {
          visualizationReceipt: { proof: string; reference: GeneratedVisualizationReference };
        };
        assert.ok(/^[a-f0-9]{64}$/.test(structured.visualizationReceipt.proof));
        assert.equal((yield* service.list({ threadId: witness.threadId })).entries.length, 0);
        // Use the actual SDK return, not a separately manufactured receipt or a
        // spy claim. This crosses the native observer and activated session's
        // transactional SQL admission before the authenticated durable list.
        const completedItem = {
          type: "mcpToolCall",
          id: witness.nativeItemId,
          server: binding.name,
          tool: "publish_visualization",
          arguments: input,
          status: "completed",
          error: null,
          result: {
            content: published.content,
            structuredContent: published.structuredContent,
          },
        };
        yield* Effect.promise(() => claimVisualizationNativeItem(binding, completedItem, witness));
        const admitted = yield* service.list({ threadId: witness.threadId });
        assert.equal(admitted.entries.length, 1);
        const entry = admitted.entries[0]!;
        assert.deepEqual(entry.reference, structured.visualizationReceipt.reference);
        assert.equal(entry.messageId, witness.messageId);
        assert.equal(entry.turnId, witness.turnId);
        assert.equal(entry.occurredAt, witness.occurredAt);
        assert.deepEqual(entry.actor, witness.actor);
        assert.equal(encodeJson(admitted).includes("private-source-marker"), false);
        assert.equal(encodeJson(admitted).includes(structured.visualizationReceipt.proof), false);
        assert.equal(encodeJson(admitted).includes(witness.nativeItemId), false);
        yield* Effect.promise(() => claimVisualizationNativeItem(binding, completedItem, witness));
        assert.deepEqual(yield* service.list({ threadId: witness.threadId }), admitted);
        // The second envelope has a matching item/witness identity, so its
        // refusal exercises the persisted proof-to-native-call fence rather
        // than merely failing the observer's item-ID comparison.
        const copiedItemId = "different-native-wire-item";
        yield* Effect.promise(() =>
          claimVisualizationNativeItem(
            binding,
            { ...completedItem, id: copiedItemId },
            { ...witness, nativeItemId: copiedItemId },
          ),
        );
        assert.deepEqual(yield* service.list({ threadId: witness.threadId }), admitted);
        const history = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
          FROM visualization_history WHERE thread_id = ${witness.threadId}`;
        assert.equal(history[0]?.count, 1);
        // Actual UTF-8 byte admission is independent of a permissive code-unit cap
        // in the JSON schema advertised to the native client.
        const overflow = yield* Effect.promise(() =>
          client.callTool({
            name: "publish_visualization",
            arguments: { ...input, requestId: randomUUID(), source: "🌸".repeat(131073) },
          }),
        );
        assert.equal(overflow.isError, true);
        assert.equal(encodeJson(overflow).includes("🌸"), false);
        const selector = yield* Effect.promise(() =>
          client.callTool({
            name: "publish_visualization",
            arguments: { ...input, threadId: "chosen-chat" },
          }),
        );
        assert.equal(selector.isError, true);
        yield* Effect.promise(binding.dispose);
        const revoked = yield* Effect.promise(() =>
          client.callTool({ name: "publish_visualization", arguments: input }),
        );
        assert.equal(revoked.isError, true);
        assert.equal(encodeJson(revoked).includes("private-source-marker"), false);
      }),
  );
});
