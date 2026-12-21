import * as Schema from "effect/Schema";

export const VcsDriverKind = Schema.Literals(["git", "unknown"]);
export type VcsDriverKind = typeof VcsDriverKind.Type;

export interface VcsProcessErrorContext {
  readonly operation: string;
  readonly command: string;
  readonly cwd: string;
}

export interface VcsProcessSpawnFailure {
  readonly cause: unknown;
}

export interface VcsProcessStdinFailure {
  readonly cause: unknown;
}

export interface VcsProcessReadFailure {
  readonly stream: "stdout" | "stderr" | "exitCode";
  readonly cause: unknown;
}

export interface VcsProcessOutputLimitFailure {
  readonly stream: "stdout" | "stderr";
  readonly maxBytes: number;
}

export interface VcsProcessTimeoutFailure {
  readonly timeoutMs: number;
}

export class VcsProcessSpawnError extends Schema.TaggedErrorClass<VcsProcessSpawnError>()(
  "VcsProcessSpawnError",
  {
    operation: Schema.String,
    command: Schema.String,
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `VCS process failed to spawn in ${this.operation}: ${this.command} (${this.cwd})`;
  }

  static fromProcessSpawnError(context: VcsProcessErrorContext, error: VcsProcessSpawnFailure) {
    return new VcsProcessSpawnError({
      ...context,
      cause: error.cause,
    });
  }
}

export class VcsProcessExitError extends Schema.TaggedErrorClass<VcsProcessExitError>()(
  "VcsProcessExitError",
  {
    operation: Schema.String,
    command: Schema.String,
    cwd: Schema.String,
    exitCode: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `VCS process failed in ${this.operation}: ${this.command} (${this.cwd}) exited with ${this.exitCode} - ${this.detail}`;
  }
}

export class VcsProcessTimeoutError extends Schema.TaggedErrorClass<VcsProcessTimeoutError>()(
  "VcsProcessTimeoutError",
  {
    operation: Schema.String,
    command: Schema.String,
    cwd: Schema.String,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `VCS process timed out in ${this.operation}: ${this.command} (${this.cwd}) after ${this.timeoutMs}ms`;
  }

  static fromProcessTimeoutError(context: VcsProcessErrorContext, error: VcsProcessTimeoutFailure) {
    return new VcsProcessTimeoutError({
      ...context,
      timeoutMs: error.timeoutMs,
    });
  }
}

export class VcsOutputDecodeError extends Schema.TaggedErrorClass<VcsOutputDecodeError>()(
  "VcsOutputDecodeError",
  {
    operation: Schema.String,
    command: Schema.String,
    cwd: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `VCS output decode failed in ${this.operation}: ${this.command} (${this.cwd}) - ${this.detail}`;
  }

  static fromProcessStdinError(context: VcsProcessErrorContext, error: VcsProcessStdinFailure) {
    return new VcsOutputDecodeError({
      ...context,
      detail: "failed to write process stdin",
      cause: error.cause,
    });
  }

  static fromProcessReadError(context: VcsProcessErrorContext, error: VcsProcessReadFailure) {
    return new VcsOutputDecodeError({
      ...context,
      detail:
        error.stream === "exitCode"
          ? "failed to read process exit code"
          : `failed to read process ${error.stream}`,
      cause: error.cause,
    });
  }

  static fromProcessOutputLimitError(
    context: VcsProcessErrorContext,
    error: VcsProcessOutputLimitFailure,
  ) {
    return new VcsOutputDecodeError({
      ...context,
      detail: `process ${error.stream} exceeded ${error.maxBytes} bytes`,
    });
  }

  static missingExitCode(context: VcsProcessErrorContext) {
    return new VcsOutputDecodeError({
      ...context,
      detail: "process completed without an exit code",
    });
  }
}

export const VcsError = Schema.Union([
  VcsProcessSpawnError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsOutputDecodeError,
]);
export type VcsError = typeof VcsError.Type;
