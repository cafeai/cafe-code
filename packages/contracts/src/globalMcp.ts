import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const GLOBAL_MCP_MAX_SERVERS = 64;
export const GLOBAL_MCP_MAX_ARGS = 128;
export const GLOBAL_MCP_MAX_ENV_ENTRIES = 64;
export const GLOBAL_MCP_MAX_HEADER_ENTRIES = 64;
export const GLOBAL_MCP_MAX_DISCOVERED_TOOLS = 256;

const RESERVED_GLOBAL_MCP_NAME =
  /^(?:cafe[-_]code|cafe[-_]scheduling|cafe[-_]viz|cafe[-_]visualizations|cafe[-_]native|cua[-_]repl)(?:$|[-_])/i;

const FORBIDDEN_MCP_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-connection",
  "proxy-authorization",
]);

export function isReservedGlobalMcpServerName(name: string): boolean {
  return RESERVED_GLOBAL_MCP_NAME.test(name.trim());
}

export function isValidGlobalMcpRemoteUrl(value: string): boolean {
  if (/[\u0000-\u001f\u007f#]/u.test(value)) return false;
  try {
    const url = new URL(value);
    const loopback =
      url.hostname === "localhost" || /^127\./u.test(url.hostname) || url.hostname === "[::1]";
    return (
      (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
      url.hostname.length > 0 &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export const GlobalMcpServerId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/),
);
export type GlobalMcpServerId = typeof GlobalMcpServerId.Type;

export const GlobalMcpServerName = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
  Schema.makeFilter((value) => !isReservedGlobalMcpServerName(value)),
);
export type GlobalMcpServerName = typeof GlobalMcpServerName.Type;

export const GLOBAL_MCP_PROVIDER_KINDS = [
  "claudeAgent",
  "codex",
  "gemini",
  "grok",
  "opencode",
] as const;
export const GlobalMcpProviderKind = Schema.Literals(GLOBAL_MCP_PROVIDER_KINDS);
export type GlobalMcpProviderKind = typeof GlobalMcpProviderKind.Type;

export const GlobalMcpCommand = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) => value.trim().length > 0 && !/[\0\r\n]/.test(value)),
);

export const GlobalMcpArgs = Schema.Array(
  Schema.String.check(
    Schema.isMaxLength(8192),
    Schema.makeFilter((value) => !value.includes("\0")),
  ),
).check(Schema.isMaxLength(GLOBAL_MCP_MAX_ARGS));

export const GlobalMcpEnvName = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/),
);

export const GlobalMcpEnvValue = Schema.String.check(
  Schema.isMaxLength(16_384),
  Schema.makeFilter((value) => !value.includes("\0")),
);

export const GlobalMcpEnvEntry = Schema.Struct({
  name: GlobalMcpEnvName,
  value: GlobalMcpEnvValue,
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optional(Schema.Boolean),
});
export type GlobalMcpEnvEntry = typeof GlobalMcpEnvEntry.Type;

export const GlobalMcpEnvEntries = Schema.Array(GlobalMcpEnvEntry).check(
  Schema.isMaxLength(GLOBAL_MCP_MAX_ENV_ENTRIES),
  Schema.makeFilter((entries) => {
    const names = new Set<string>();
    for (const entry of entries) {
      if (names.has(entry.name)) return false;
      names.add(entry.name);
    }
    return true;
  }),
);

export const GlobalMcpHeaderName = Schema.String.check(
  Schema.isPattern(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/),
  Schema.makeFilter((name) => !FORBIDDEN_MCP_HEADERS.has(name.toLowerCase())),
);

export const GlobalMcpHeaderValue = Schema.String.check(
  Schema.isMaxLength(16_384),
  Schema.makeFilter((value) => !/[\0\r\n]/.test(value)),
);

export const GlobalMcpHeaderEntry = Schema.Struct({
  name: GlobalMcpHeaderName,
  value: GlobalMcpHeaderValue,
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optional(Schema.Boolean),
});
export type GlobalMcpHeaderEntry = typeof GlobalMcpHeaderEntry.Type;

export const GlobalMcpHeaderEntries = Schema.Array(GlobalMcpHeaderEntry).check(
  Schema.isMaxLength(GLOBAL_MCP_MAX_HEADER_ENTRIES),
  Schema.makeFilter((entries) => {
    const names = new Set<string>();
    for (const entry of entries) {
      const normalized = entry.name.toLowerCase();
      if (names.has(normalized)) return false;
      names.add(normalized);
    }
    return true;
  }),
);

export const GlobalMcpRemoteUrl = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.makeFilter(isValidGlobalMcpRemoteUrl),
);

export const GlobalMcpRemoteAuthMode = Schema.Literals(["none", "headers", "oauth"]);
export type GlobalMcpRemoteAuthMode = typeof GlobalMcpRemoteAuthMode.Type;

export const GlobalMcpOAuthStatus = Schema.Literals([
  "not_required",
  "signed_out",
  "pending",
  "connected",
  "expired",
  "error",
]);
export type GlobalMcpOAuthStatus = typeof GlobalMcpOAuthStatus.Type;

const GlobalMcpOAuthClientId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  Schema.isPattern(/^[^\u0000-\u001f\u007f]+$/u),
);

const GlobalMcpOAuthClientSecret = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.isPattern(/^[^\u0000-\u001f\u007f]+$/u),
);

const GlobalMcpOAuthScope = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  Schema.isPattern(/^[^\u0000-\u001f\u007f]+$/u),
);

const GlobalMcpDisabledProviders = Schema.Array(GlobalMcpProviderKind).check(
  Schema.isMaxLength(GLOBAL_MCP_PROVIDER_KINDS.length),
);

const GlobalMcpBaseSummaryFields = {
  id: GlobalMcpServerId,
  name: GlobalMcpServerName,
  enabled: Schema.Boolean,
  disabledProviders: GlobalMcpDisabledProviders,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
};

export const GlobalMcpStdioServerSummary = Schema.Struct({
  ...GlobalMcpBaseSummaryFields,
  transport: Schema.Literal("stdio"),
  command: GlobalMcpCommand,
  args: GlobalMcpArgs,
  env: GlobalMcpEnvEntries,
});
export type GlobalMcpStdioServerSummary = typeof GlobalMcpStdioServerSummary.Type;

export const GlobalMcpHttpServerSummary = Schema.Struct({
  ...GlobalMcpBaseSummaryFields,
  transport: Schema.Literal("http"),
  url: GlobalMcpRemoteUrl,
  authMode: GlobalMcpRemoteAuthMode,
  headers: GlobalMcpHeaderEntries,
  oauthClientId: Schema.optional(GlobalMcpOAuthClientId),
  oauthClientSecretConfigured: Schema.optional(Schema.Boolean),
  oauthScope: Schema.optional(GlobalMcpOAuthScope),
  oauthStatus: GlobalMcpOAuthStatus,
  oauthExpiresAt: Schema.NullOr(IsoDateTime),
  oauthHasRefreshToken: Schema.Boolean,
  oauthLastError: Schema.NullOr(Schema.String.check(Schema.isMaxLength(240))),
});
export type GlobalMcpHttpServerSummary = typeof GlobalMcpHttpServerSummary.Type;

export const GlobalMcpServerSummary = Schema.Union([
  GlobalMcpStdioServerSummary,
  GlobalMcpHttpServerSummary,
]);
export type GlobalMcpServerSummary = typeof GlobalMcpServerSummary.Type;

// Report only the identities and revisions offered at session opening. This
// never carries provider launch configuration or claims an upstream test.
export const GlobalMcpSessionSelection = Schema.Array(
  Schema.Struct({
    id: GlobalMcpServerId,
    updatedAt: IsoDateTime,
  }),
).check(Schema.isMaxLength(GLOBAL_MCP_MAX_SERVERS));
export type GlobalMcpSessionSelection = typeof GlobalMcpSessionSelection.Type;

export const GlobalMcpListResult = Schema.Struct({
  sessionSelection: Schema.optional(GlobalMcpSessionSelection),
  canManage: Schema.Boolean,
  servers: Schema.Array(GlobalMcpServerSummary).check(Schema.isMaxLength(GLOBAL_MCP_MAX_SERVERS)),
});
export type GlobalMcpListResult = typeof GlobalMcpListResult.Type;

const GlobalMcpBaseSaveFields = {
  id: Schema.optional(GlobalMcpServerId),
  name: GlobalMcpServerName,
  enabled: Schema.Boolean,
  disabledProviders: Schema.optional(GlobalMcpDisabledProviders),
};

export const GlobalMcpSaveStdioInput = Schema.Struct({
  ...GlobalMcpBaseSaveFields,
  transport: Schema.Literal("stdio"),
  command: GlobalMcpCommand,
  args: GlobalMcpArgs,
  env: GlobalMcpEnvEntries,
});

export const GlobalMcpSaveHttpInput = Schema.Struct({
  ...GlobalMcpBaseSaveFields,
  transport: Schema.Literal("http"),
  url: GlobalMcpRemoteUrl,
  authMode: GlobalMcpRemoteAuthMode,
  headers: GlobalMcpHeaderEntries,
  oauthClientId: Schema.optional(Schema.NullOr(GlobalMcpOAuthClientId)),
  oauthClientSecret: Schema.optional(Schema.NullOr(GlobalMcpOAuthClientSecret)),
  oauthScope: Schema.optional(Schema.NullOr(GlobalMcpOAuthScope)),
});

export const GlobalMcpSaveInput = Schema.Union([GlobalMcpSaveStdioInput, GlobalMcpSaveHttpInput]);
export type GlobalMcpSaveInput = typeof GlobalMcpSaveInput.Type;

export const GlobalMcpDeleteInput = Schema.Struct({
  id: GlobalMcpServerId,
});
export type GlobalMcpDeleteInput = typeof GlobalMcpDeleteInput.Type;

export const GlobalMcpDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type GlobalMcpDeleteResult = typeof GlobalMcpDeleteResult.Type;

export const GlobalMcpSetEnabledInput = Schema.Struct({
  id: GlobalMcpServerId,
  enabled: Schema.Boolean,
});
export type GlobalMcpSetEnabledInput = typeof GlobalMcpSetEnabledInput.Type;

export const GlobalMcpTestInput = Schema.Struct({
  id: GlobalMcpServerId,
});
export type GlobalMcpTestInput = typeof GlobalMcpTestInput.Type;

export const GlobalMcpProbeInput = Schema.Struct({
  url: GlobalMcpRemoteUrl,
});
export type GlobalMcpProbeInput = typeof GlobalMcpProbeInput.Type;

export const GlobalMcpProbeResult = Schema.Struct({
  reachable: Schema.Boolean,
  authMode: GlobalMcpRemoteAuthMode,
  oauthDetected: Schema.Boolean,
  oauthDynamicRegistrationSupported: Schema.optional(Schema.Boolean),
  suggestedName: Schema.NullOr(GlobalMcpServerName),
});
export type GlobalMcpProbeResult = typeof GlobalMcpProbeResult.Type;

export const GlobalMcpDiscoveredTool = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  description: Schema.String.check(Schema.isMaxLength(1024)),
});
export type GlobalMcpDiscoveredTool = typeof GlobalMcpDiscoveredTool.Type;

export const GlobalMcpTestResult = Schema.Struct({
  status: Schema.Literals(["connected", "needs_auth", "failed"]),
  tools: Schema.Array(GlobalMcpDiscoveredTool).check(
    Schema.isMaxLength(GLOBAL_MCP_MAX_DISCOVERED_TOOLS),
  ),
  toolsTruncated: Schema.Boolean,
  oauthDetected: Schema.Boolean,
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(240))),
  server: GlobalMcpServerSummary,
});
export type GlobalMcpTestResult = typeof GlobalMcpTestResult.Type;

export const GlobalMcpStartOAuthInput = Schema.Struct({
  id: GlobalMcpServerId,
  callbackOrigin: Schema.optional(GlobalMcpRemoteUrl),
});
export type GlobalMcpStartOAuthInput = typeof GlobalMcpStartOAuthInput.Type;

export const GlobalMcpStartOAuthResult = Schema.Struct({
  authorizationUrl: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  callbackUrl: GlobalMcpRemoteUrl,
  state: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type GlobalMcpStartOAuthResult = typeof GlobalMcpStartOAuthResult.Type;

export const GlobalMcpCompleteOAuthInput = Schema.Struct({
  id: GlobalMcpServerId,
  callbackInput: TrimmedNonEmptyString.check(Schema.isMaxLength(8192)),
});
export type GlobalMcpCompleteOAuthInput = typeof GlobalMcpCompleteOAuthInput.Type;

export const GlobalMcpDisconnectOAuthInput = Schema.Struct({
  id: GlobalMcpServerId,
});
export type GlobalMcpDisconnectOAuthInput = typeof GlobalMcpDisconnectOAuthInput.Type;

export const GlobalMcpErrorCode = Schema.Literals([
  "not_authorized",
  "invalid_input",
  "not_found",
  "conflict",
  "limit_exceeded",
  "oauth_failed",
  "connection_failed",
  "storage_unavailable",
]);
export type GlobalMcpErrorCode = typeof GlobalMcpErrorCode.Type;

export class GlobalMcpError extends Schema.TaggedErrorClass<GlobalMcpError>()("GlobalMcpError", {
  code: GlobalMcpErrorCode,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
}) {}
