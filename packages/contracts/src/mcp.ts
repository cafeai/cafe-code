import * as Schema from "effect/Schema";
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
    Schema.Struct({ enabled: Schema.Boolean, installation: CodexComputerUseInstallation }),
  ),
});
export type CafeMcpStatus = typeof CafeMcpStatus.Type;
export class CafeMcpError extends Schema.TaggedErrorClass<CafeMcpError>()("CafeMcpError", {
  code: Schema.Literals(["configuration", "bridge_missing", "not_authorized", "unavailable"]),
  message: Schema.String.check(Schema.isMaxLength(512)),
}) {}
