import * as Schema from "effect/Schema";
import { SubagentRuntimeId, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const ComputerUsePlatform = Schema.Literals(["macos", "windows"]);
// Installation only. A signed helper on disk cannot attest macOS permissions
// or that a particular live Codex thread has connected to it.
export const CodexComputerUseInstallation = Schema.Literals([
  "installed",
  "missing-app",
  "missing-helper",
  "incompatible",
]);
export type CodexComputerUseInstallation = typeof CodexComputerUseInstallation.Type;
export const CafeMcpStatus = Schema.Struct({
  enabled: Schema.Boolean,
  canManage: Schema.Boolean,
  computerUse: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.Boolean,
      installation: CodexComputerUseInstallation,
      // Older servers could only return an installation on macOS.
      platform: Schema.optionalKey(ComputerUsePlatform),
    }),
  ),
});
export type CafeMcpStatus = typeof CafeMcpStatus.Type;

// These are live observations for one Cafe-managed Codex runtime. No native
// thread, app, tool arguments, window contents or saved permission crosses RPC.
export const ComputerUseInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
  runtimeId: SubagentRuntimeId,
});
export type ComputerUseInput = typeof ComputerUseInput.Type;
const ComputerUseRevision = Schema.String.check(Schema.isUUID());
export const ComputerUseClearInput = Schema.Struct({
  ...ComputerUseInput.fields,
  revision: ComputerUseRevision,
});
export type ComputerUseClearInput = typeof ComputerUseClearInput.Type;
export const ComputerUseOperation = Schema.Union([
  Schema.Struct({ ...ComputerUseInput.fields, action: Schema.Literal("read") }),
  Schema.Struct({ ...ComputerUseClearInput.fields, action: Schema.Literal("clear") }),
]);
export type ComputerUseOperation = typeof ComputerUseOperation.Type;
export const ComputerUseReport = Schema.Struct({
  platform: ComputerUsePlatform,
  state: Schema.Literals(["idle", "active", "pending", "cleaning", "failed"]),
  revision: ComputerUseRevision,
  canClear: Schema.Boolean,
});
export type ComputerUseReport = typeof ComputerUseReport.Type;
export const ComputerUseResult = Schema.Struct({ report: Schema.NullOr(ComputerUseReport) });
export type ComputerUseResult = typeof ComputerUseResult.Type;

export class CafeMcpError extends Schema.TaggedErrorClass<CafeMcpError>()("CafeMcpError", {
  code: Schema.Literals(["configuration", "bridge_missing", "not_authorized", "unavailable"]),
  message: Schema.String.check(Schema.isMaxLength(512)),
}) {}
