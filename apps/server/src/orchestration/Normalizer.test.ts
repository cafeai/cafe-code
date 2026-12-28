import { Buffer } from "node:buffer";

import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  FollowUpQueueItemId,
  MessageId,
  ThreadId,
  ProviderInstanceId,
  ProviderDriverKind,
  ApprovalRequestId,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { computeAttachmentContentSha256 } from "../attachmentContentCommitment.ts";
import { ServerConfig } from "../config.ts";
import { storeFileAttachment } from "../fileAttachmentStore.ts";
import {
  cleanupFileAttachmentUploads,
  FILE_ATTACHMENT_PROVISIONAL_TTL_MS,
  publishFileAttachmentUpload,
  registerFileAttachmentUpload,
} from "../fileAttachmentLifecycle.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import { WorkspacePathsLive } from "../workspace/Layers/WorkspacePaths.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { normalizeDispatchCommand } from "./Normalizer.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { getThreadSecretsStore } from "../secrets/store.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

const layer = it.layer(
  Layer.mergeAll(
    WorkspacePathsLive,
    OrchestrationProjectionSnapshotQueryLive.pipe(Layer.provide(RepositoryIdentityResolverLive)),
    ServerConfig.layerTest(process.cwd(), { prefix: "cafe-normalizer-test-" }),
  ).pipe(Layer.provideMerge(SqlitePersistenceTest), Layer.provideMerge(NodeServices.layer)),
);

layer("normalizeDispatchCommand attachment commitments", (it) => {
  const secretCommand = (text: string) => ({
    type: "thread.turn.start" as const,
    commandId: CommandId.make("secret-command"),
    threadId: ThreadId.make("secret-chat"),
    message: {
      messageId: MessageId.make("secret-message"),
      role: "user" as const,
      text,
      attachments: [],
    },
    modelSelection: { instanceId: ProviderInstanceId.make("company_account"), model: "test-model" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    createdAt: "2026-11-10T00:00:00.000Z",
  });
  const registry = (
    driver: string | (() => string),
    runtimeCapabilities?: ServerProvider["runtimeCapabilities"],
  ) => {
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("company_account"),
      driver: ProviderDriverKind.make(typeof driver === "string" ? driver : "codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-10T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(runtimeCapabilities ? { runtimeCapabilities } : {}),
    };
    return Layer.mock(ProviderRegistry)({
      getProviders: Effect.sync(() => [
        {
          ...provider,
          driver: ProviderDriverKind.make(typeof driver === "string" ? driver : driver()),
        },
      ]),
    });
  };
  const questionCommand = (answers: Record<string, unknown>) => ({
    type: "thread.user-input.respond" as const,
    commandId: CommandId.make("secret-question-command"),
    threadId: ThreadId.make("secret-question-chat"),
    requestId: ApprovalRequestId.make("secret-question"),
    answers,
    createdAt: "2026-11-14T00:00:00.000Z",
  });
  // Only canonical ownership fields are read by this reply boundary. The real
  // private test vault remains in use; this fixture never opens a provider.
  const questionOwner = Layer.mock(ProjectionSnapshotQuery)({
    getThreadShellById: (threadId) =>
      Effect.succeed(
        Option.some({
          id: threadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("future_account"),
            model: "test-model",
          },
          session: {
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("company_account"),
            subagentRuntimeId: "question-runtime",
          },
        } as OrchestrationThreadShell),
      ),
  });

  it.effect(
    "prepares native question answers for their actual session instance before durable dispatch",
    () =>
      Effect.gen(function* () {
        const command = questionCommand({
          password: "[sec:synthetic-question-value]",
          selections: ["[sec:synthetic-question-value]", "\\[sec:literal]"],
          nested: { enabled: true },
        });
        const normalized = yield* normalizeDispatchCommand(command).pipe(
          Effect.provide(Layer.merge(registry("codex"), questionOwner)),
        );
        assert.equal(normalized.type, "thread.user-input.respond");
        if (normalized.type !== "thread.user-input.respond")
          return assert.fail("Expected a question reply.");
        assert.notInclude(normalized.answers.password as string, "synthetic-question-value");
        assert.match(normalized.answers.password as string, /^\[CAFE_SECRET_[a-f0-9]{32}\]$/);
        assert.deepEqual(normalized.answers.selections, [
          normalized.answers.password,
          "\\[sec:literal]",
        ]);
        assert.deepEqual(normalized.answers.nested, { enabled: true });
        const config = yield* ServerConfig;
        assert.lengthOf(
          (yield* Effect.promise(() =>
            getThreadSecretsStore(config.secretsDir).list(command.threadId),
          )).secrets,
          1,
        );
      }),
  );

  it.effect("blocks unsupported native question providers before capturing a raw value", () =>
    Effect.gen(function* () {
      const command = {
        ...questionCommand({ password: "[sec:synthetic-unsupported-question]" }),
        threadId: ThreadId.make("unsupported-secret-question"),
      };
      const error = yield* normalizeDispatchCommand(command).pipe(
        Effect.provide(Layer.merge(registry("openCode"), questionOwner)),
        Effect.flip,
      );
      assert.include(error.message, "not supported");
      assert.notInclude(error.message, "synthetic-unsupported-question");
      const config = yield* ServerConfig;
      assert.deepEqual(
        yield* Effect.promise(() =>
          getThreadSecretsStore(config.secretsDir).list(command.threadId),
        ),
        { secrets: [] },
      );
    }),
  );

  it.effect("rechecks the configured question owner after private vault preparation", () =>
    Effect.gen(function* () {
      let reads = 0;
      const error = yield* normalizeDispatchCommand(
        questionCommand({ password: "[sec:synthetic-replaced-question-owner]" }),
      ).pipe(
        Effect.provide(
          Layer.merge(
            registry(() => (++reads === 1 ? "codex" : "openCode")),
            questionOwner,
          ),
        ),
        Effect.flip,
      );
      assert.equal(reads, 2);
      assert.include(error.message, "not supported");
      assert.notInclude(error.message, "synthetic-replaced-question-owner");
    }),
  );

  it.effect("preflights all question fields before storing any incomplete answer", () =>
    Effect.gen(function* () {
      const command = {
        ...questionCommand({
          first: "[sec:synthetic-valid-before-incomplete]",
          last: "[sec:unfinished",
        }),
        threadId: ThreadId.make("incomplete-secret-question"),
      };
      const error = yield* normalizeDispatchCommand(command).pipe(
        Effect.provide(Layer.merge(registry("codex"), questionOwner)),
        Effect.flip,
      );
      assert.include(error.message, "could not be prepared");
      const config = yield* ServerConfig;
      assert.deepEqual(
        yield* Effect.promise(() =>
          getThreadSecretsStore(config.secretsDir).list(command.threadId),
        ),
        { secrets: [] },
      );
    }),
  );

  it.effect(
    "gates Gemini Cafe Secrets on runtimeCapabilities.cafeSecrets across turns and native questions",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const supportedThreadId = ThreadId.make("gemini-supported-secret-chat");
        yield* seedThread(supportedThreadId);

        const supportedTurn = yield* normalizeDispatchCommand({
          ...secretCommand("Use [sec:synthetic-gemini-turn]"),
          threadId: supportedThreadId,
        }).pipe(
          Effect.provide(
            registry("gemini", {
              liveSteer: "supported",
              threadGoals: "unsupported",
              cafeSecrets: true,
            }),
          ),
        );
        assert.equal(supportedTurn.type, "thread.turn.start");
        if (supportedTurn.type !== "thread.turn.start")
          return assert.fail("Expected a turn start.");
        assert.notInclude(supportedTurn.message.text, "synthetic-gemini-turn");
        assert.match(supportedTurn.message.text, /^Use \[CAFE_SECRET_[a-f0-9]{32}\]$/);

        const supportedQuestion = yield* normalizeDispatchCommand(
          questionCommand({ q1: "[sec:synthetic-gemini-answer]" }),
        ).pipe(
          Effect.provide(
            Layer.merge(
              registry("gemini", {
                liveSteer: "supported",
                threadGoals: "unsupported",
                cafeSecrets: true,
              }),
              questionOwner,
            ),
          ),
        );
        assert.equal(supportedQuestion.type, "thread.user-input.respond");
        if (supportedQuestion.type !== "thread.user-input.respond")
          return assert.fail("Expected a question reply.");
        assert.match(supportedQuestion.answers.q1 as string, /^\[CAFE_SECRET_[a-f0-9]{32}\]$/);

        for (const runtimeCapabilities of [
          {
            liveSteer: "supported" as const,
            threadGoals: "unsupported" as const,
            cafeSecrets: false,
          },
          { liveSteer: "supported" as const, threadGoals: "unsupported" as const },
        ]) {
          const blockedTurnThreadId = ThreadId.make("gemini-blocked-turn-secret");
          yield* seedThread(blockedTurnThreadId);
          const turnError = yield* normalizeDispatchCommand({
            ...secretCommand("Use [sec:blocked-gemini-turn]"),
            threadId: blockedTurnThreadId,
          }).pipe(Effect.provide(registry("gemini", runtimeCapabilities)), Effect.flip);
          assert.include(turnError.message, "not supported");
          assert.deepEqual(
            yield* Effect.promise(() =>
              getThreadSecretsStore(config.secretsDir).list(blockedTurnThreadId),
            ),
            { secrets: [] },
          );

          const blockedQuestionThreadId = ThreadId.make("gemini-blocked-question-secret");
          const questionError = yield* normalizeDispatchCommand({
            ...questionCommand({ q1: "[sec:blocked-gemini-answer]" }),
            threadId: blockedQuestionThreadId,
          }).pipe(
            Effect.provide(Layer.merge(registry("gemini", runtimeCapabilities), questionOwner)),
            Effect.flip,
          );
          assert.include(questionError.message, "not supported");
          assert.deepEqual(
            yield* Effect.promise(() =>
              getThreadSecretsStore(config.secretsDir).list(blockedQuestionThreadId),
            ),
            { secrets: [] },
          );
        }
      }),
  );

  it.effect(
    "does not require vault/provider availability for reference-free question replies",
    () =>
      Effect.gen(function* () {
        const command = questionCommand({
          ordinary: "yes",
          literal: "\\[sec:literal]",
          choice: ["one", "two"],
        });
        const normalized = yield* normalizeDispatchCommand(command);
        assert.deepEqual(normalized, command);
      }),
  );
  const seedThread = (
    threadId: ThreadId,
    options?: { readonly title?: string; readonly deletedAt?: string },
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT OR IGNORE INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at
        ) VALUES (
          'project-secret-normalizer',
          'Secret normalizer',
          '/tmp/project-secret-normalizer',
          NULL,
          '[]',
          '2026-11-10T00:00:00.000Z',
          '2026-11-10T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT OR IGNORE INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at
        ) VALUES (
          ${threadId},
          'project-secret-normalizer',
          ${options?.title ?? "Secret chat"},
          '{"instanceId":"company_account","model":"test-model"}',
          NULL,
          NULL,
          NULL,
          '2026-11-10T00:00:00.000Z',
          '2026-11-10T00:00:00.000Z'
        )
      `;
      if (options?.deletedAt) {
        yield* sql`
          INSERT OR IGNORE INTO hard_deleted_threads (thread_id, deleted_at)
          VALUES (${threadId}, ${options.deletedAt})
        `;
      }
    });

  it.effect("captures secrets for a configured provider alias before durable dispatch", () =>
    Effect.gen(function* () {
      const command = secretCommand("Use [sec:synthetic-normalizer-value] and \\[sec:literal].");
      yield* seedThread(command.threadId);
      const result = yield* normalizeDispatchCommand(command).pipe(
        Effect.provide(registry("codex")),
      );
      assert.equal(result.type, "thread.turn.start");
      if (result.type !== "thread.turn.start") return assert.fail("Expected a turn start.");
      assert.notInclude(result.message.text, "synthetic-normalizer-value");
      assert.include(result.message.text, "[CAFE_SECRET_");
      assert.include(result.message.text, "\\[sec:literal]");
      const config = yield* ServerConfig;
      const stored = yield* Effect.promise(() =>
        getThreadSecretsStore(config.secretsDir).list(command.threadId),
      );
      assert.lengthOf(stored.secrets, 1);
      assert.notProperty(stored.secrets[0], "value");
    }),
  );
  it.effect("refuses unimplemented providers without capturing or forwarding a value", () =>
    Effect.gen(function* () {
      const command = {
        ...secretCommand("[sec:never-forward-this]"),
        threadId: ThreadId.make("unsupported-secret-chat"),
      };
      yield* seedThread(command.threadId);
      const error = yield* normalizeDispatchCommand(command).pipe(
        Effect.provide(registry("openCode")),
        Effect.flip,
      );
      assert.include(error.message, "not supported");
      assert.notInclude(error.message, "never-forward-this");
      const config = yield* ServerConfig;
      assert.deepEqual(
        yield* Effect.promise(() =>
          getThreadSecretsStore(config.secretsDir).list(command.threadId),
        ),
        { secrets: [] },
      );
    }),
  );
  it.effect(
    "rejects Cafe Secret capture for nonexistent or hard-deleted threads even with allowDraft/existing owner checks",
    () =>
      Effect.gen(function* () {
        const missingThreadId = ThreadId.make("missing-secret-chat");
        const missingError = yield* normalizeDispatchCommand({
          type: "thread.turn.steer",
          commandId: CommandId.make("missing-secret-steer"),
          threadId: missingThreadId,
          message: {
            messageId: MessageId.make("missing-secret-msg"),
            role: "user",
            text: "[sec:must-not-create-vault]",
            attachments: [],
          },
          createdAt: "2026-11-10T00:00:00.000Z",
        }).pipe(Effect.provide(registry("codex")), Effect.flip);
        assert.include(missingError.message, "no longer available");

        const deletedThreadId = ThreadId.make("deleted-secret-chat");
        yield* seedThread(deletedThreadId, { deletedAt: "2026-11-10T00:00:00.000Z" });
        const deletedDraftError = yield* normalizeDispatchCommand({
          type: "thread.create",
          commandId: CommandId.make("deleted-secret-create"),
          threadId: deletedThreadId,
          projectId: null,
          title: "[sec:must-not-create-deleted-vault]",
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: "2026-11-10T00:00:00.000Z",
        }).pipe(Effect.provide(registry("codex")), Effect.flip);
        assert.include(deletedDraftError.message, "deleted");

        const config = yield* ServerConfig;
        for (const tid of [missingThreadId, deletedThreadId]) {
          assert.deepEqual(
            yield* Effect.promise(() => getThreadSecretsStore(config.secretsDir).list(tid)),
            { secrets: [] },
          );
        }
      }),
  );
  it.effect(
    "scrubs Cafe Secret markers from titleSeed, thread.create.title, and thread.meta.update.title independently of message text",
    () =>
      Effect.gen(function* () {
        const startThreadId = ThreadId.make("title-seed-secret-chat");
        yield* seedThread(startThreadId);
        const normalizedStart = yield* normalizeDispatchCommand({
          ...secretCommand("ordinary message without secret"),
          commandId: CommandId.make("title-seed-secret-cmd"),
          threadId: startThreadId,
          titleSeed: "Use [sec:title-seed-secret] and \\[sec:literal] [sec:truncated",
        }).pipe(Effect.provide(registry("codex")));
        assert.equal(normalizedStart.type, "thread.turn.start");
        if (normalizedStart.type !== "thread.turn.start")
          return assert.fail("Expected a turn start.");
        assert.notInclude(normalizedStart.titleSeed ?? "", "title-seed-secret");
        assert.notInclude(normalizedStart.titleSeed ?? "", "[sec:truncated");
        assert.notInclude(normalizedStart.titleSeed ?? "", "[sec:[CAFE_SECRET_");
        assert.equal(normalizedStart.titleSeed, "Use [redacted] and \\[sec:literal]");

        const matchedStart = yield* normalizeDispatchCommand({
          ...secretCommand("Use [sec:shared-title-secret]"),
          commandId: CommandId.make("title-seed-matched-cmd"),
          threadId: startThreadId,
          titleSeed: "Use [sec:shared-title-secret]",
        }).pipe(Effect.provide(registry("codex")));
        assert.equal(matchedStart.type, "thread.turn.start");
        if (matchedStart.type === "thread.turn.start") {
          assert.notInclude(matchedStart.titleSeed ?? "", "shared-title-secret");
          assert.notInclude(matchedStart.titleSeed ?? "", "[sec:[CAFE_SECRET_");
          assert.include(matchedStart.titleSeed ?? "", "[CAFE_SECRET_");
        }

        const fallbackStart = yield* normalizeDispatchCommand({
          ...secretCommand("ordinary message without secret"),
          commandId: CommandId.make("title-seed-fallback-cmd"),
          threadId: startThreadId,
          titleSeed: "[sec:only-unclosed",
        }).pipe(Effect.provide(registry("codex")));
        assert.equal(fallbackStart.type, "thread.turn.start");
        if (fallbackStart.type === "thread.turn.start") {
          assert.equal(fallbackStart.titleSeed, "New chat");
        }

        const draftThreadId = ThreadId.make("create-title-secret-chat");
        const normalizedCreate = yield* normalizeDispatchCommand({
          type: "thread.create",
          commandId: CommandId.make("create-title-secret-cmd"),
          threadId: draftThreadId,
          projectId: null,
          title: "Project [sec:create-title-secret]",
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: "2026-11-10T00:00:00.000Z",
        }).pipe(Effect.provide(registry("codex")));
        assert.equal(normalizedCreate.type, "thread.create");
        if (normalizedCreate.type === "thread.create") {
          assert.notInclude(normalizedCreate.title, "create-title-secret");
          assert.equal(normalizedCreate.title, "Project [redacted]");
        }

        const metaThreadId = ThreadId.make("meta-title-secret-chat");
        const normalizedMeta = yield* normalizeDispatchCommand({
          type: "thread.meta.update",
          commandId: CommandId.make("meta-title-secret-cmd"),
          threadId: metaThreadId,
          title: "Renamed [sec:meta-title-secret]",
        }).pipe(Effect.provide(Layer.merge(registry("codex"), questionOwner)));
        assert.equal(normalizedMeta.type, "thread.meta.update");
        if (normalizedMeta.type === "thread.meta.update") {
          assert.notInclude(normalizedMeta.title ?? "", "meta-title-secret");
          assert.equal(normalizedMeta.title, "Renamed [redacted]");
        }
      }),
  );
  it.effect("records exact upload bytes privately without adding a wire field", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-normalizer-commitment");
      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at
        ) VALUES (
          'project-normalizer-commitment',
          'Normalizer commitment',
          '/tmp/project-normalizer-commitment',
          NULL,
          '[]',
          '2026-08-31T00:00:00.000Z',
          '2026-08-31T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at
        ) VALUES (
          ${threadId},
          'project-normalizer-commitment',
          'Normalizer commitment',
          NULL,
          NULL,
          NULL,
          '2026-08-31T00:00:00.000Z',
          '2026-08-31T00:00:00.000Z'
        )
      `;

      const bytes = Buffer.from("private image bytes", "utf8");
      const normalized = yield* normalizeDispatchCommand({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-normalizer-commitment"),
        threadId,
        message: {
          messageId: MessageId.make("message-normalizer-commitment"),
          role: "user",
          text: "same image",
          attachments: [
            {
              type: "image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: bytes.byteLength,
              dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
            },
          ],
        },
        createdAt: "2026-08-31T00:00:01.000Z",
      });
      assert.equal(normalized.type, "thread.turn.steer");
      if (normalized.type !== "thread.turn.steer") {
        return assert.fail("expected a normalized thread.turn.steer command");
      }
      const attachment = normalized.message.attachments[0];
      assert.isDefined(attachment);
      assert.notProperty(attachment, "contentSha256");

      const rows = yield* sql<{
        readonly attachmentId: string;
        readonly threadId: string;
        readonly contentSha256: string;
        readonly sizeBytes: number;
      }>`
        SELECT
          attachment_id AS "attachmentId",
          thread_id AS "threadId",
          content_sha256 AS "contentSha256",
          size_bytes AS "sizeBytes"
        FROM attachment_content_commitments
      `;
      assert.deepEqual(rows, [
        {
          attachmentId: attachment?.id,
          threadId,
          contentSha256: computeAttachmentContentSha256(bytes),
          sizeBytes: bytes.byteLength,
        },
      ]);

      const config = yield* ServerConfig;
      const file = yield* Effect.promise(() =>
        storeFileAttachment({
          attachmentsDir: config.attachmentsDir,
          threadId,
          name: "document.tex",
          mimeType: "text/plain",
          bytes: Buffer.from("\\section{private}"),
          onAllocated: (attachment) =>
            Effect.runPromise(
              registerFileAttachmentUpload(sql, {
                attachmentId: attachment.id,
                threadId,
                nowMs: 0,
              }).pipe(Effect.asVoid),
            ),
        }),
      );
      yield* publishFileAttachmentUpload(sql, file.id, 0);
      const fileCommand = {
        type: "thread.turn.steer" as const,
        commandId: CommandId.make("cmd-normalizer-file"),
        threadId,
        message: {
          messageId: MessageId.make("message-file"),
          role: "user" as const,
          text: "",
          attachments: [file],
        },
        createdAt: "2026-08-31T00:00:02.000Z",
      };
      // Exercise the aggregate preflight independently of the UI and storage.
      // Each individual declaration fits. One byte over must fail before I/O.
      const mib = 1024 * 1024;
      const overBudget = yield* normalizeDispatchCommand({
        ...fileCommand,
        message: {
          ...fileCommand.message,
          attachments: [
            { ...file, id: "part-one", sizeBytes: 100 * mib },
            { ...file, id: "part-two", sizeBytes: 100 * mib },
            { ...file, id: "part-three", sizeBytes: 50 * mib + 1 },
          ],
        },
      }).pipe(Effect.flip);
      assert.include(overBudget.message, "250 MiB");
      const tooMany = yield* normalizeDispatchCommand({
        ...fileCommand,
        message: { ...fileCommand.message, attachments: Array.from({ length: 33 }, () => file) },
      }).pipe(Effect.flip);
      assert.include(tooMany.message, "32 attachments");
      const normalizedFile = yield* normalizeDispatchCommand(fileCommand);
      assert.deepEqual(
        yield* sql`SELECT * FROM file_attachment_uploads WHERE attachment_id = ${file.id}`,
        [],
      );
      assert.equal(
        yield* cleanupFileAttachmentUploads(sql, {
          attachmentsDir: config.attachmentsDir,
          nowMs: FILE_ATTACHMENT_PROVISIONAL_TTL_MS + 1,
        }),
        0,
      );
      const repeatedFile = yield* normalizeDispatchCommand(fileCommand);
      assert.deepEqual(normalizedFile, repeatedFile);
      assert.equal(normalizedFile.type, "thread.turn.steer");
      if (normalizedFile.type === "thread.turn.steer")
        assert.deepEqual(normalizedFile.message.attachments, [file]);
      const crossThread = yield* normalizeDispatchCommand({
        ...fileCommand,
        threadId: ThreadId.make("other-thread"),
      }).pipe(Effect.result);
      assert.equal(crossThread._tag, "Failure");
      const renamed = yield* normalizeDispatchCommand({
        ...fileCommand,
        message: { ...fileCommand.message, attachments: [{ ...file, name: "forged" }] },
      }).pipe(Effect.result);
      assert.equal(renamed._tag, "Failure");
      const fileRows =
        yield* sql`SELECT attachment_id FROM attachment_content_commitments WHERE attachment_id = ${file.id}`;
      assert.equal(fileRows.length, 1);

      // A large batch uses ordinary provisional streams, but the durable
      // command must contain only new image ids bound to the verified bytes.
      const nowMs = yield* Clock.currentTimeMillis;
      const upload = yield* Effect.promise(() =>
        storeFileAttachment({
          attachmentsDir: config.attachmentsDir,
          threadId,
          bytes,
          name: "stage.png",
          mimeType: "image/png",
          onAllocated: ({ id }) =>
            Effect.runPromise(
              registerFileAttachmentUpload(sql, {
                attachmentId: id,
                threadId,
                nowMs,
              }).pipe(Effect.asVoid),
            ),
        }),
      );
      yield* publishFileAttachmentUpload(sql, upload.id, nowMs);
      const staged = { ...upload, type: "image-upload" as const, mimeType: "image/png" as const };
      const stagedCommand = {
        ...fileCommand,
        message: { ...fileCommand.message, attachments: [staged] },
      };
      const wrongThread = yield* normalizeDispatchCommand({
        ...stagedCommand,
        threadId: ThreadId.make("other-thread"),
      }).pipe(Effect.result);
      assert.equal(wrongThread._tag, "Failure");
      const wrongMetadata = yield* normalizeDispatchCommand({
        ...stagedCommand,
        message: { ...fileCommand.message, attachments: [{ ...staged, name: "renamed.png" }] },
      }).pipe(Effect.result);
      assert.equal(wrongMetadata._tag, "Failure");
      const sent = yield* normalizeDispatchCommand(stagedCommand);
      if (sent.type !== "thread.turn.steer") return assert.fail("expected steer");
      const stored = sent.message.attachments[0]!;
      assert.equal(stored.type, "image");
      assert.notEqual(stored.id, upload.id);
      assert.equal(
        yield* cleanupFileAttachmentUploads(sql, {
          attachmentsDir: config.attachmentsDir,
          nowMs: nowMs + FILE_ATTACHMENT_PROVISIONAL_TTL_MS + 1,
        }),
        1,
      );
      assert.deepEqual(
        yield* sql`SELECT content_sha256 AS digest FROM attachment_content_commitments
        WHERE thread_id = ${threadId} AND attachment_id = ${stored.id}`,
        [{ digest: computeAttachmentContentSha256(bytes) }],
      );
      const expired = yield* normalizeDispatchCommand(stagedCommand).pipe(Effect.result);
      assert.equal(expired._tag, "Failure");
    }),
  );

  it.effect(
    "prepares Cafe Secrets, rejects queued compaction on idle-only providers, and validates follow-up image handles on enqueue vs update",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig;
        const threadId = ThreadId.make("thread-normalizer-follow-up");
        yield* sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            workspace_root,
            default_model_selection_json,
            scripts_json,
            created_at,
            updated_at
          ) VALUES (
            'project-normalizer-follow-up',
            'Normalizer Follow-Up',
            '/tmp/project-normalizer-follow-up',
            NULL,
            '[]',
            '2026-11-10T00:00:00.000Z',
            '2026-11-10T00:00:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id,
            project_id,
            title,
            model_selection_json,
            branch,
            worktree_path,
            latest_turn_id,
            created_at,
            updated_at
          ) VALUES (
            ${threadId},
            'project-normalizer-follow-up',
            'Normalizer Follow-Up',
            '{"instanceId":"company_account","model":"test-model"}',
            NULL,
            NULL,
            NULL,
            '2026-11-10T00:00:00.000Z',
            '2026-11-10T00:00:00.000Z'
          )
        `;

        // An idle-only operation cannot be stored as an ordinary follow-up.
        for (const driver of ["codex", "opencode", "gemini"] as const) {
          const compactRejected = yield* normalizeDispatchCommand({
            type: "thread.follow-up.enqueue",
            commandId: CommandId.make(`cmd-compact-reject-${driver}`),
            threadId,
            itemId: FollowUpQueueItemId.make(`compact-reject-${driver}`),
            promptText: "/compact focus on tests",
            attachments: [],
            modelSelection: {
              instanceId: ProviderInstanceId.make("company_account"),
              model: "test-model",
            },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: "2026-11-10T00:00:01.000Z",
          }).pipe(Effect.provide(registry(driver)), Effect.flip);
          assert.include(compactRejected.message, "Compaction commands cannot be queued");
        }

        const claudeCompact = yield* normalizeDispatchCommand({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-compact-claude"),
          threadId,
          itemId: FollowUpQueueItemId.make("compact-claude"),
          promptText: "/compact keep summary",
          attachments: [],
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "claude-sonnet-4-5",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:02.000Z",
        }).pipe(Effect.provide(registry("claudeAgent")));
        assert.equal(claudeCompact.type, "thread.follow-up.enqueue");

        // 2. Prepares Cafe Secrets & commits uploaded image attachments on enqueue.
        const bytes = Buffer.from("follow-up image bytes", "utf8");
        const enqueued = yield* normalizeDispatchCommand({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-follow-up-enqueue-secret"),
          threadId,
          itemId: FollowUpQueueItemId.make("follow-up-1"),
          promptText: "Use [sec:synthetic-enqueue-secret] cleanly",
          attachments: [
            {
              type: "image",
              name: "preview.png",
              mimeType: "image/png",
              sizeBytes: bytes.byteLength,
              dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
            },
          ],
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:03.000Z",
        }).pipe(Effect.provide(registry("codex")));
        assert.equal(enqueued.type, "thread.follow-up.enqueue");
        if (enqueued.type !== "thread.follow-up.enqueue") {
          return assert.fail("expected thread.follow-up.enqueue");
        }
        assert.notInclude(enqueued.promptText, "synthetic-enqueue-secret");
        assert.match(enqueued.promptText, /^Use \[CAFE_SECRET_[a-f0-9]{32}\] cleanly$/);
        const committedImage = enqueued.attachments[0];
        assert.isDefined(committedImage);
        if (!committedImage || committedImage.type !== "image") {
          return assert.fail("expected normalized image attachment");
        }

        // 3. Rejects raw existing image handle on enqueue, allows committed handle on update.
        const enqueueExistingHandleErr = yield* normalizeDispatchCommand({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-follow-up-enqueue-existing-handle"),
          threadId,
          itemId: FollowUpQueueItemId.make("follow-up-handle-disallowed"),
          promptText: "reuse handle",
          attachments: [committedImage as never],
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:04.000Z",
        }).pipe(Effect.flip);
        assert.match(enqueueExistingHandleErr.message, /Image/i);

        const updated = yield* normalizeDispatchCommand({
          type: "thread.follow-up.update",
          commandId: CommandId.make("cmd-follow-up-update-existing-handle"),
          threadId,
          itemId: FollowUpQueueItemId.make("follow-up-1"),
          expectedRevision: 1,
          promptText: "Updated [sec:synthetic-update-secret]",
          attachments: [committedImage],
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          updatedAt: "2026-11-10T00:00:05.000Z",
        }).pipe(Effect.provide(registry("codex")));
        assert.equal(updated.type, "thread.follow-up.update");
        if (updated.type !== "thread.follow-up.update") {
          return assert.fail("expected thread.follow-up.update");
        }
        assert.notInclude(updated.promptText, "synthetic-update-secret");
        assert.match(updated.promptText, /^Updated \[CAFE_SECRET_[a-f0-9]{32}\]$/);
        assert.deepEqual(updated.attachments, [committedImage]);

        const storedSecrets = yield* Effect.promise(() =>
          getThreadSecretsStore(config.secretsDir).list(threadId),
        );
        assert.lengthOf(storedSecrets.secrets, 2);

        // 4. Rejects forged, uncommitted, or cross-thread image handles on update.
        const forgedErr = yield* normalizeDispatchCommand({
          type: "thread.follow-up.update",
          commandId: CommandId.make("cmd-follow-up-update-forged"),
          threadId,
          itemId: FollowUpQueueItemId.make("follow-up-1"),
          expectedRevision: 2,
          promptText: "forged",
          attachments: [{ ...committedImage, sizeBytes: committedImage.sizeBytes + 1 }],
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          updatedAt: "2026-11-10T00:00:06.000Z",
        }).pipe(Effect.flip);
        assert.include(forgedErr.message, "could not be verified");

        const missingHandleErr = yield* normalizeDispatchCommand({
          type: "thread.follow-up.update",
          commandId: CommandId.make("cmd-follow-up-update-missing"),
          threadId,
          itemId: FollowUpQueueItemId.make("follow-up-1"),
          expectedRevision: 2,
          promptText: "missing",
          attachments: [
            {
              type: "image",
              id: `${threadId}-00000000-0000-4000-8000-000000000999`,
              name: "missing.png",
              mimeType: "image/png",
              sizeBytes: 10,
            },
          ],
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          updatedAt: "2026-11-10T00:00:07.000Z",
        }).pipe(Effect.flip);
        assert.include(missingHandleErr.message, "could not be verified");

        const crossThreadId = ThreadId.make("other-follow-up-thread");
        yield* sql`
          INSERT INTO projection_threads (
            thread_id,
            project_id,
            title,
            branch,
            worktree_path,
            latest_turn_id,
            created_at,
            updated_at
          ) VALUES (
            ${crossThreadId},
            'project-normalizer-follow-up',
            'Other Follow-Up Thread',
            NULL,
            NULL,
            NULL,
            '2026-11-10T00:00:00.000Z',
            '2026-11-10T00:00:00.000Z'
          )
        `;
        const crossThreadErr = yield* normalizeDispatchCommand({
          type: "thread.follow-up.update",
          commandId: CommandId.make("cmd-follow-up-update-cross-thread"),
          threadId: crossThreadId,
          itemId: FollowUpQueueItemId.make("follow-up-other"),
          expectedRevision: 1,
          promptText: "cross-thread",
          attachments: [committedImage],
          modelSelection: {
            instanceId: ProviderInstanceId.make("company_account"),
            model: "test-model",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          updatedAt: "2026-11-10T00:00:08.000Z",
        }).pipe(Effect.flip);
        assert.include(crossThreadErr.message, "could not be verified");
      }),
  );
});
