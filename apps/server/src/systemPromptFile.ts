import {
  MAX_SYSTEM_PROMPT_BYTES,
  ServerSystemPromptFileError,
  type ServerGetSystemPromptResult,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";

function isNotFoundError(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "NotFound";
}

function toSystemPromptFileError(operation: string, error: PlatformError.PlatformError) {
  return new ServerSystemPromptFileError({
    message: `Unable to ${operation} system prompt file.`,
    cause: error,
  });
}

export function composeSystemPromptProviderInput(input: {
  readonly systemPrompt: string;
  readonly userMessage: string | undefined;
}): string | undefined {
  const systemPrompt = input.systemPrompt.trim();
  if (systemPrompt.length === 0) {
    return input.userMessage;
  }

  const userMessage = input.userMessage?.trim();
  const userRequest = userMessage && userMessage.length > 0 ? userMessage : "";
  return `System prompt:\n${systemPrompt}\n\nUser request:\n${userRequest}`;
}

export const readSystemPromptFileForInjection = Effect.fn(function* (systemPromptPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(systemPromptPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return undefined;
  }

  const contents = yield* fs
    .readFileString(systemPromptPath)
    .pipe(
      Effect.catch((error) =>
        isNotFoundError(error)
          ? Effect.succeed("")
          : Effect.fail(toSystemPromptFileError("read", error)),
      ),
    );
  const trimmed = contents.trim();
  return trimmed.length > 0 ? trimmed : undefined;
});

export const ensureSystemPromptFile = Effect.fn(function* (systemPromptPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* fs
    .makeDirectory(path.dirname(systemPromptPath), { recursive: true })
    .pipe(Effect.mapError((error) => toSystemPromptFileError("create", error)));

  const exists = yield* fs.exists(systemPromptPath).pipe(Effect.orElseSucceed(() => false));
  if (exists) {
    return;
  }

  yield* fs
    .writeFileString(systemPromptPath, "")
    .pipe(Effect.mapError((error) => toSystemPromptFileError("create", error)));
});

export const readSystemPromptFile = Effect.fn(function* (
  systemPromptPath: string,
): Effect.fn.Return<
  ServerGetSystemPromptResult,
  ServerSystemPromptFileError,
  FileSystem.FileSystem
> {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(systemPromptPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return { content: "", exists: false };
  }
  const contents = yield* fs
    .readFileString(systemPromptPath)
    .pipe(
      Effect.catch((error) =>
        isNotFoundError(error)
          ? Effect.succeed("")
          : Effect.fail(toSystemPromptFileError("read", error)),
      ),
    );
  if (Buffer.byteLength(contents, "utf8") > MAX_SYSTEM_PROMPT_BYTES) {
    return yield* new ServerSystemPromptFileError({
      message: "System prompt file exceeds the maximum allowed size.",
    });
  }
  return { content: contents, exists: true };
});

export const writeSystemPromptFile = Effect.fn(function* (
  systemPromptPath: string,
  content: string,
): Effect.fn.Return<
  ServerGetSystemPromptResult,
  ServerSystemPromptFileError,
  FileSystem.FileSystem | Path.Path
> {
  if (Buffer.byteLength(content, "utf8") > MAX_SYSTEM_PROMPT_BYTES) {
    return yield* new ServerSystemPromptFileError({
      message: "System prompt exceeds the maximum allowed size.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs
    .makeDirectory(path.dirname(systemPromptPath), { recursive: true })
    .pipe(Effect.mapError((error) => toSystemPromptFileError("write", error)));

  const suffix = (yield* nextUUIDv4).replace(/-/g, "");
  const tempPath = `${systemPromptPath}.${process.pid}.${suffix}.tmp`;
  yield* fs
    .writeFileString(tempPath, content)
    .pipe(Effect.mapError((error) => toSystemPromptFileError("write", error)));
  yield* fs.rename(tempPath, systemPromptPath).pipe(
    Effect.tapError(() => fs.remove(tempPath).pipe(Effect.ignore)),
    Effect.mapError((error) => toSystemPromptFileError("write", error)),
  );
  return { content, exists: true };
});
