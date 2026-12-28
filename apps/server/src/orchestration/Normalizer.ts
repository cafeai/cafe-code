import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  type ChatAttachment,
  type ClientOrchestrationCommand,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ThreadId,
  type ProviderInstanceId,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  isStagedChatImageAttachment,
  type UploadOrPersistedChatAttachment,
} from "@cafecode/contracts";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import {
  computeAttachmentContentSha256,
  insertAttachmentContentCommitment,
} from "../attachmentContentCommitment.ts";
import { ServerConfig } from "../config.ts";
import { readStoredFileAttachment, verifyStoredFileAttachment } from "../fileAttachmentStore.ts";
import { retainFileAttachmentUpload } from "../fileAttachmentLifecycle.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import { WorkspacePaths } from "../workspace/Services/WorkspacePaths.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import {
  cafeSecretReference,
  containsCafeSecrets,
  hasCafeSecretReference,
  redactCafeSecretText,
  serverProviderSupportsCafeSecrets,
  mapCafeSecretAnswerTexts,
  findCafeSecretRanges,
  parseCafeSecrets,
  CAFE_SECRET_ANSWER_TEXT_LIMIT,
} from "@cafecode/shared/cafeSecrets";
import { getThreadSecretsStore } from "../secrets/store.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import {
  astreaAttachmentInstance,
  isAstreaHandle,
  normalizeAstreaAttachments,
} from "../provider/astreaMedia.ts";

const encryptedError = () =>
  new OrchestrationDispatchCommandError({
    message: "An encrypted attachment is unavailable or cannot be verified.",
  });

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const invalidUpload = () =>
  new OrchestrationDispatchCommandError({
    message: "An image upload expired or changed. Attach it again.",
  });

/** Remove/redact any `[sec:...]` spans (including escaped `\]` and truncated tails) and known vault values from titles. */
export function scrubCafeSecretTitle(
  title: string,
  vaultValues: Iterable<readonly [string, string]>,
): string {
  const entries = [...vaultValues].filter(([, value]) => value.length > 0);
  const valueToId = new Map<string, string>();
  for (const [id, value] of entries) {
    if (!valueToId.has(value)) valueToId.set(value, id);
  }
  const ranges = findCafeSecretRanges(title);
  let scrubbed = title;
  if (ranges.length > 0) {
    const parsedSpans = new Map<number, string>();
    for (const span of parseCafeSecrets(title).spans) {
      parsedSpans.set(span.start, span.value);
    }
    let result = "";
    let cursor = 0;
    for (const range of ranges) {
      result += title.slice(cursor, range.start);
      const parsedValue = parsedSpans.get(range.start);
      const matchedId = parsedValue !== undefined ? valueToId.get(parsedValue) : undefined;
      if (matchedId !== undefined) {
        result += cafeSecretReference(matchedId);
      } else if (parsedValue !== undefined) {
        result += "[redacted]";
      }
      cursor = range.end;
    }
    result += title.slice(cursor);
    scrubbed = result;
  }
  const redacted = redactCafeSecretText(scrubbed, entries).trim();
  return redacted.length > 0 ? redacted : "New chat";
}

export const normalizeDispatchCommand = (command: ClientOrchestrationCommand) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;
    const workspacePaths = yield* WorkspacePaths;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const sql = yield* SqlClient.SqlClient;

    const assertThreadNotHardDeleted = Effect.fn(function* (threadId: ThreadId) {
      const retired = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present FROM hard_deleted_threads WHERE thread_id = ${threadId} LIMIT 1
      `.pipe(
        Effect.mapError(
          () =>
            new OrchestrationDispatchCommandError({
              message: "Cafe Secrets chat ownership is unavailable.",
            }),
        ),
      );
      if (retired.length > 0) {
        return yield* new OrchestrationDispatchCommandError({
          message: "This chat has been permanently deleted.",
        });
      }
    });

    const cafeSecretsStore = Effect.fn(function* (
      threadId: ThreadId,
      instanceOverride?: ProviderInstanceId,
      nativeAnswer = false,
    ) {
      yield* assertThreadNotHardDeleted(threadId);
      const registry = yield* Effect.serviceOption(ProviderRegistry);
      const existing = yield* projectionSnapshotQuery.getThreadShellById(threadId).pipe(
        Effect.mapError(
          () =>
            new OrchestrationDispatchCommandError({
              message: "Cafe Secrets chat ownership is unavailable.",
            }),
        ),
      );
      if (Option.isNone(existing)) {
        return yield* new OrchestrationDispatchCommandError({
          message: "This chat is no longer available.",
        });
      }
      const instanceId =
        instanceOverride ??
        (nativeAnswer ? existing.value.session?.providerInstanceId : undefined) ??
        existing.value.modelSelection.instanceId;
      const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
      const provider = providers.find(
        (provider) =>
          provider.instanceId === instanceId && serverProviderSupportsCafeSecrets(provider),
      );
      if (!provider)
        return yield* new OrchestrationDispatchCommandError({
          message:
            "Cafe Secrets are not supported by the current provider. Escape literal text with a backslash: \\[sec:VALUE].",
        });
      const session = existing.value.session;
      return {
        store: getThreadSecretsStore(serverConfig.secretsDir),
        owner: {
          instanceId,
          driver: provider.driver,
          runtimeId: nativeAnswer ? session?.subagentRuntimeId : undefined,
          providerName: nativeAnswer ? session?.providerName : undefined,
        },
      };
    });

    if (command.type === "thread.user-input.respond") {
      const texts = new Set<string>();
      yield* Effect.try({
        try: () =>
          mapCafeSecretAnswerTexts(command.answers, (text) => {
            if (containsCafeSecrets(text) || hasCafeSecretReference(text)) {
              const { spans } = parseCafeSecrets(text);
              if (
                spans.length !== findCafeSecretRanges(text).length ||
                spans.some(
                  (span) => !span.value || new TextEncoder().encode(span.value).length > 16_384,
                )
              )
                throw new Error("Invalid secret syntax.");
              texts.add(text);
              if (texts.size > CAFE_SECRET_ANSWER_TEXT_LIMIT)
                throw new Error("Too many secret answer fields.");
            }
            return text;
          }),
        catch: () =>
          new OrchestrationDispatchCommandError({
            message:
              "Question answers could not be prepared. Complete [sec:VALUE] or escape literal text with a backslash.",
          }),
      });
      if (texts.size === 0) return command as OrchestrationCommand;
      const captured = yield* cafeSecretsStore(command.threadId, undefined, true);
      const replacements = new Map<string, string>();
      for (const text of texts) {
        const result = yield* Effect.tryPromise({
          try: () => captured.store.prepare(command.threadId, text),
          catch: () =>
            new OrchestrationDispatchCommandError({
              message: "Cafe Secrets could not be prepared for these question answers.",
            }),
        });
        replacements.set(text, result.text);
      }
      const current = yield* cafeSecretsStore(command.threadId, undefined, true);
      if (
        current.owner.instanceId !== captured.owner.instanceId ||
        current.owner.driver !== captured.owner.driver ||
        current.owner.runtimeId !== captured.owner.runtimeId ||
        current.owner.providerName !== captured.owner.providerName
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "The question's provider changed before its answers could be prepared.",
        });
      return {
        ...command,
        answers: mapCafeSecretAnswerTexts(
          command.answers,
          (text) => replacements.get(text) ?? text,
        ),
      } satisfies OrchestrationCommand;
    }

    const normalizeProjectWorkspaceRoot = (workspaceRoot: string) =>
      workspacePaths.normalizeWorkspaceRoot(workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationDispatchCommandError({
              message: cause.message,
            }),
        ),
      );

    const normalizeProjectWorkspaceRootForCreate = (
      workspaceRoot: string,
      createIfMissing: boolean | undefined,
    ) =>
      workspacePaths
        .normalizeWorkspaceRoot(workspaceRoot, {
          createIfMissing: createIfMissing === true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationDispatchCommandError({
                message: cause.message,
              }),
          ),
        );

    const isSamePath = (left: string, right: string) => {
      const relative = path.relative(left, right);
      return relative.length === 0;
    };

    const normalizeAdditionalWorkspaceRoots = (
      roots: ReadonlyArray<string> | undefined,
      primaryWorkspaceRoot: string | undefined,
    ) =>
      Effect.gen(function* () {
        if (roots === undefined) {
          return undefined;
        }

        const normalizedRoots = yield* Effect.forEach(roots, normalizeProjectWorkspaceRoot, {
          concurrency: 4,
        });
        const uniqueRoots: string[] = [];
        for (const normalizedRoot of normalizedRoots) {
          if (
            primaryWorkspaceRoot !== undefined &&
            isSamePath(normalizedRoot, primaryWorkspaceRoot)
          ) {
            continue;
          }
          if (!uniqueRoots.some((existingRoot) => isSamePath(existingRoot, normalizedRoot))) {
            uniqueRoots.push(normalizedRoot);
          }
        }
        return uniqueRoots;
      });

    if (command.type === "project.create") {
      const workspaceRoot = yield* normalizeProjectWorkspaceRootForCreate(
        command.workspaceRoot,
        command.createWorkspaceRootIfMissing,
      );
      return {
        ...command,
        workspaceRoot,
        ...(command.additionalWorkspaceRoots !== undefined
          ? {
              additionalWorkspaceRoots: yield* normalizeAdditionalWorkspaceRoots(
                command.additionalWorkspaceRoots,
                workspaceRoot,
              ),
            }
          : {}),
        createWorkspaceRootIfMissing: command.createWorkspaceRootIfMissing === true,
      } satisfies OrchestrationCommand;
    }

    if (
      command.type === "project.meta.update" &&
      (command.workspaceRoot !== undefined || command.additionalWorkspaceRoots !== undefined)
    ) {
      const workspaceRoot =
        command.workspaceRoot !== undefined
          ? yield* normalizeProjectWorkspaceRoot(command.workspaceRoot)
          : Option.match(
              yield* projectionSnapshotQuery.getProjectShellById(command.projectId).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationDispatchCommandError({
                      message: "Failed to load project before updating additional directories.",
                      cause,
                    }),
                ),
              ),
              {
                onNone: () => undefined,
                onSome: (project) => project.workspaceRoot,
              },
            );
      return {
        ...command,
        ...(command.workspaceRoot !== undefined && workspaceRoot !== undefined
          ? { workspaceRoot }
          : {}),
        ...(command.additionalWorkspaceRoots !== undefined
          ? {
              additionalWorkspaceRoots: yield* normalizeAdditionalWorkspaceRoots(
                command.additionalWorkspaceRoots,
                workspaceRoot,
              ),
            }
          : {}),
      } satisfies OrchestrationCommand;
    }

    if (command.type === "thread.create") {
      let title = command.title;
      if (containsCafeSecrets(title)) {
        yield* assertThreadNotHardDeleted(command.threadId);
        title = scrubCafeSecretTitle(title, []);
      }
      // Provenance is server-resolved: whatever the client sent is replaced by
      // the one creation path this authenticated owner transport can attest.
      // "cafe-ui" is a recorded default (browser automation can drive the UI);
      // people may correct the editable label, never this record.
      return {
        ...command,
        title,
        provenance: { creationPath: "cafe-ui", recordedAt: command.createdAt },
      } satisfies OrchestrationCommand;
    }

    if (command.type === "thread.meta.update") {
      if (command.title === undefined || !containsCafeSecrets(command.title)) {
        return command as OrchestrationCommand;
      }
      yield* assertThreadNotHardDeleted(command.threadId);
      const existing = yield* projectionSnapshotQuery.getThreadShellById(command.threadId).pipe(
        Effect.mapError(
          () =>
            new OrchestrationDispatchCommandError({
              message: "Cafe Secrets chat ownership is unavailable.",
            }),
        ),
      );
      if (Option.isNone(existing)) {
        return yield* new OrchestrationDispatchCommandError({
          message: "This chat is no longer available.",
        });
      }
      const vaultValues = yield* Effect.tryPromise({
        try: () => getThreadSecretsStore(serverConfig.secretsDir).snapshot(command.threadId),
        catch: () =>
          new OrchestrationDispatchCommandError({
            message: "Cafe Secrets could not be prepared.",
          }),
      });
      return {
        ...command,
        title: scrubCafeSecretTitle(command.title, vaultValues),
      } satisfies OrchestrationCommand;
    }

    const normalizeAttachmentsForThread = Effect.fn(function* (
      threadId: ThreadId,
      attachments: readonly UploadOrPersistedChatAttachment[],
      options?: {
        readonly allowExistingImageHandles?: boolean;
        readonly instanceId?: ProviderInstanceId | undefined;
      },
    ): Effect.fn.Return<ReadonlyArray<ChatAttachment>, OrchestrationDispatchCommandError> {
      if (!attachments.length) return [];
      // Also protect direct callers before starting any storage work.
      if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        return yield* new OrchestrationDispatchCommandError({
          message: `Messages accept at most ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} attachments.`,
        });
      }
      const astrea = yield* astreaAttachmentInstance(sql, threadId, options?.instanceId).pipe(
        Effect.mapError(encryptedError),
      );
      if (astrea)
        return yield* normalizeAstreaAttachments(
          sql,
          threadId,
          astrea,
          attachments,
          options?.allowExistingImageHandles === true,
        ).pipe(Effect.mapError(encryptedError));
      if (attachments.some((a) => "id" in a && isAstreaHandle(a.id)))
        return yield* encryptedError();
      if (
        attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0) >
        PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES
      ) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Attachments must total 250 MiB or less.",
        });
      }
      // Image sizes come from client metadata until decoded. Recheck the actual
      // byte total while normalizing, so forged size fields cannot evade the cap.
      let actualTotalBytes = 0;
      const countBytes = (length: number) =>
        Effect.suspend(() => {
          actualTotalBytes += length;
          return actualTotalBytes > PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES
            ? Effect.fail(
                new OrchestrationDispatchCommandError({
                  message: "Attachments must total 250 MiB or less.",
                }),
              )
            : Effect.void;
        });

      return yield* Effect.forEach(
        attachments,
        (attachment) =>
          Effect.gen(function* () {
            if (attachment.type === "file") {
              // Promote before the first byte read. Cleanup and normalization
              // share an atomic SQL state fence, so an expired upload cannot be
              // deleted between verification and its immutable commitment.
              yield* retainFileAttachmentUpload(sql, {
                attachmentId: attachment.id,
                threadId,
              }).pipe(
                Effect.mapError(
                  () =>
                    new OrchestrationDispatchCommandError({
                      message: "A file attachment expired before sending. Attach it again.",
                    }),
                ),
              );
              // Uploads can precede thread creation, but dispatch binds the exact
              // immutable bytes to the now-materialized thread. Retrying the same
              // handle is idempotent; altered metadata/content never is.
              const stored = yield* Effect.tryPromise({
                try: () =>
                  verifyStoredFileAttachment({
                    attachmentsDir: serverConfig.attachmentsDir,
                    attachment,
                    threadId,
                  }),
                catch: () =>
                  new OrchestrationDispatchCommandError({
                    message: "A file attachment is unavailable or changed. Attach it again.",
                  }),
              });
              // Verification consumes exactly the declared size and checks EOF.
              // Reuse its SHA-256 instead of allocating the entire upload again.
              yield* countBytes(attachment.sizeBytes);
              const digest = stored.digest.toString("hex");
              yield* sql`INSERT INTO attachment_content_commitments (attachment_id, thread_id, content_sha256, size_bytes)
                VALUES (${attachment.id}, ${threadId}, ${digest}, ${attachment.sizeBytes})
                ON CONFLICT (attachment_id) DO NOTHING`;
              const commitments = yield* sql<{ threadId: string; digest: string; size: number }>`
                SELECT thread_id AS "threadId", content_sha256 AS digest, size_bytes AS size
                FROM attachment_content_commitments WHERE attachment_id = ${attachment.id}`;
              const commitment = commitments[0];
              if (
                !commitment ||
                commitment.threadId !== threadId ||
                commitment.digest !== digest ||
                commitment.size !== attachment.sizeBytes
              ) {
                return yield* new OrchestrationDispatchCommandError({
                  message: "The file attachment does not match its original upload.",
                });
              }
              return attachment;
            }

            if (attachment.type === "image" && !("dataUrl" in attachment)) {
              if (!options?.allowExistingImageHandles) {
                return yield* new OrchestrationDispatchCommandError({
                  message: "Image attachment payload is missing.",
                });
              }
              if (
                attachment.sizeBytes <= 0 ||
                attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
              ) {
                return yield* new OrchestrationDispatchCommandError({
                  message: `Image attachment '${attachment.name}' is unavailable or invalid.`,
                });
              }
              const commitments = yield* sql<{ threadId: string; size: number }>`
                SELECT thread_id AS "threadId", size_bytes AS size
                FROM attachment_content_commitments
                WHERE attachment_id = ${attachment.id}`;
              const commitment = commitments[0];
              if (
                !commitment ||
                commitment.threadId !== threadId ||
                commitment.size !== attachment.sizeBytes
              ) {
                return yield* new OrchestrationDispatchCommandError({
                  message: `Queued image attachment '${attachment.name}' could not be verified.`,
                });
              }
              const existingPath = resolveAttachmentPath({
                attachmentsDir: serverConfig.attachmentsDir,
                attachment,
              });
              const stat = existingPath
                ? yield* fileSystem
                    .stat(existingPath)
                    .pipe(Effect.catch(() => Effect.succeed(null)))
                : null;
              if (!stat || stat.type !== "File" || Number(stat.size) !== attachment.sizeBytes) {
                return yield* new OrchestrationDispatchCommandError({
                  message: `Queued image attachment '${attachment.name}' is no longer available on disk.`,
                });
              }
              yield* countBytes(attachment.sizeBytes);
              return attachment;
            }

            let bytes: Buffer;
            let mimeType: string;
            if (attachment.type === "image-upload") {
              // Only live provisional uploads for this thread qualify. Verify
              // the metadata, exact length, EOF and digest before committing a
              // separate image. A cleanup race fails closed, and abandoned
              // uploads keep their normal expiry instead of becoming files.
              if (!isStagedChatImageAttachment(attachment)) return yield* invalidUpload();
              const now = yield* Clock.currentTimeMillis;
              const provisional = yield* sql`SELECT 1 FROM file_attachment_uploads
                WHERE attachment_id = ${attachment.id} AND thread_id = ${threadId}
                  AND state = 'provisional' AND expires_at > ${now}`;
              if (provisional.length !== 1) return yield* invalidUpload();
              const stored = yield* Effect.tryPromise({
                try: () =>
                  readStoredFileAttachment({
                    attachmentsDir: serverConfig.attachmentsDir,
                    attachment: { ...attachment, type: "file" },
                    threadId,
                  }),
                catch: invalidUpload,
              });
              bytes = stored.bytes;
              mimeType = attachment.mimeType;
            } else {
              const parsed = parseBase64DataUrl(attachment.dataUrl);
              if (!parsed || !parsed.mimeType.startsWith("image/")) {
                return yield* new OrchestrationDispatchCommandError({
                  message: `Invalid image attachment payload for '${attachment.name}'.`,
                });
              }
              bytes = Buffer.from(parsed.base64, "base64");
              mimeType = parsed.mimeType.toLowerCase();
            }
            if (bytes.byteLength === 0 || bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
              return yield* new OrchestrationDispatchCommandError({
                message: `Image attachment '${attachment.name}' is empty or too large.`,
              });
            }

            const attachmentId = createAttachmentId(threadId);
            yield* countBytes(bytes.byteLength);
            if (!attachmentId) {
              return yield* new OrchestrationDispatchCommandError({
                message: "Failed to create a safe attachment id.",
              });
            }

            const persistedAttachment = {
              type: "image" as const,
              id: attachmentId,
              name: attachment.name,
              mimeType,
              sizeBytes: bytes.byteLength,
            };

            const attachmentPath = resolveAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment: persistedAttachment,
            });
            if (!attachmentPath) {
              return yield* new OrchestrationDispatchCommandError({
                message: `Failed to resolve persisted path for '${attachment.name}'.`,
              });
            }

            yield* fileSystem.makeDirectory(path.dirname(attachmentPath), { recursive: true }).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationDispatchCommandError({
                    message: `Failed to create attachment directory for '${attachment.name}'.`,
                  }),
              ),
            );
            // `wx` keeps Cafe's random storage identity immutable even under an
            // impossible-in-practice UUID collision. The private commitment is
            // inserted only after the exact bytes reach disk; if that insert
            // fails, remove this newly-created file so no uncommitted upload can
            // later be mistaken for a canonical attachment.
            yield* fileSystem.writeFile(attachmentPath, bytes, { flag: "wx", mode: 0o600 }).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationDispatchCommandError({
                    message: `Failed to persist attachment '${attachment.name}'.`,
                  }),
              ),
            );
            const commitmentResult = yield* insertAttachmentContentCommitment({
              sql,
              attachmentId,
              threadId,
              contentSha256: computeAttachmentContentSha256(bytes),
              sizeBytes: bytes.byteLength,
            }).pipe(Effect.result);
            if (commitmentResult._tag === "Failure") {
              yield* fileSystem.remove(attachmentPath, { force: true }).pipe(Effect.ignore);
              return yield* new OrchestrationDispatchCommandError({
                message: `Failed to secure attachment '${attachment.name}'.`,
              });
            }

            return persistedAttachment;
          }),
        { concurrency: 1 },
      ).pipe(
        Effect.catchIf(
          (error) => !isOrchestrationDispatchCommandError(error),
          () =>
            Effect.fail(
              new OrchestrationDispatchCommandError({
                message: "Failed to validate attachments.",
              }),
            ),
        ),
      );
    });

    if (command.type === "thread.follow-up.enqueue" || command.type === "thread.follow-up.update") {
      yield* assertThreadNotHardDeleted(command.threadId);
      if (command.interactionMode !== DEFAULT_PROVIDER_INTERACTION_MODE) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Full access is the single workflow for current Cafe chats.",
        });
      }
      if (command.promptText.trim().length === 0 && command.attachments.length === 0) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Enter a message or attach a file before queueing.",
        });
      }
      if (/^\/compact(?:\s+[\s\S]*)?$/i.test(command.promptText.trim())) {
        const registry = yield* Effect.serviceOption(ProviderRegistry);
        const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
        const matchedDriver =
          providers.find((provider) => provider.instanceId === command.modelSelection.instanceId)
            ?.driver ?? command.modelSelection.instanceId;
        if (
          matchedDriver === "codex" ||
          matchedDriver === "opencode" ||
          matchedDriver === "gemini"
        ) {
          return yield* new OrchestrationDispatchCommandError({
            message: "Compaction commands cannot be queued; run /compact directly when idle.",
          });
        }
      }

      let promptText = command.promptText;
      if (containsCafeSecrets(promptText) || hasCafeSecretReference(promptText)) {
        const { store } = yield* cafeSecretsStore(
          command.threadId,
          command.modelSelection.instanceId,
        );
        promptText = (yield* Effect.tryPromise({
          try: () => store.prepare(command.threadId, promptText),
          catch: () =>
            new OrchestrationDispatchCommandError({
              message:
                "Cafe Secrets could not be prepared. Complete [sec:VALUE] or escape literal text with a backslash.",
            }),
        })).text;
      }

      const normalizedAttachments = yield* normalizeAttachmentsForThread(
        command.threadId,
        command.attachments,
        {
          instanceId: command.modelSelection.instanceId,
          allowExistingImageHandles: command.type === "thread.follow-up.update",
        },
      );

      return {
        ...command,
        promptText,
        attachments: [...normalizedAttachments],
      } satisfies OrchestrationCommand;
    }

    if (
      command.type === "thread.follow-up.remove" ||
      command.type === "thread.follow-up.clear" ||
      command.type === "thread.follow-up.send-now" ||
      command.type === "thread.follow-up.resume"
    ) {
      yield* assertThreadNotHardDeleted(command.threadId);
      return command satisfies OrchestrationCommand;
    }

    if (command.type !== "thread.turn.start" && command.type !== "thread.turn.steer") {
      return command as OrchestrationCommand;
    }

    // Capture before attachment IO, command receipts or event persistence. A
    // direct RPC/MCP sender receives the same admission as the composer.
    let messageText = command.message.text;
    let titleSeed = command.type === "thread.turn.start" ? command.titleSeed : undefined;
    let vaultValues: ReadonlyMap<string, string> | undefined;
    if (containsCafeSecrets(messageText) || hasCafeSecretReference(messageText)) {
      const { store } = yield* cafeSecretsStore(
        command.threadId,
        command.type === "thread.turn.start" ? command.modelSelection?.instanceId : undefined,
      );
      messageText = (yield* Effect.tryPromise({
        try: () => store.prepare(command.threadId, messageText),
        catch: () =>
          new OrchestrationDispatchCommandError({
            message:
              "Cafe Secrets could not be prepared. Complete [sec:VALUE] or escape literal text with a backslash.",
          }),
      })).text;
      if (titleSeed !== undefined) {
        vaultValues = yield* Effect.tryPromise({
          try: () => store.snapshot(command.threadId),
          catch: () =>
            new OrchestrationDispatchCommandError({
              message: "Cafe Secrets could not be prepared.",
            }),
        });
      }
    }
    if (titleSeed !== undefined && (vaultValues !== undefined || containsCafeSecrets(titleSeed))) {
      if (vaultValues === undefined) {
        const { store } = yield* cafeSecretsStore(
          command.threadId,
          command.type === "thread.turn.start" ? command.modelSelection?.instanceId : undefined,
        );
        vaultValues = yield* Effect.tryPromise({
          try: () => store.snapshot(command.threadId),
          catch: () =>
            new OrchestrationDispatchCommandError({
              message: "Cafe Secrets could not be prepared.",
            }),
        });
      }
      titleSeed = scrubCafeSecretTitle(titleSeed, vaultValues);
    }

    const normalizedAttachments = yield* normalizeAttachmentsForThread(
      command.threadId,
      command.message.attachments,
      {
        instanceId:
          command.type === "thread.turn.start" ? command.modelSelection?.instanceId : undefined,
      },
    );

    return {
      ...command,
      ...(command.type === "thread.turn.start" && titleSeed !== undefined ? { titleSeed } : {}),
      message: {
        ...command.message,
        text: messageText,
        attachments: [...normalizedAttachments],
      },
    } satisfies OrchestrationCommand;
  });
