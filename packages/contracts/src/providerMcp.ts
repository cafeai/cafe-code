import * as Schema from "effect/Schema";
import { ProviderSecurityInput, ProviderSecurityReadInput } from "./providerSecurity.ts";

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));
const Text = Schema.String.check(Schema.isMaxLength(8192));
const ServerName = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9_]{0,46}[a-z0-9])?$/));
const Command = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) => value.trim().length > 0 && !/[\0\r\n]/.test(value)),
);
const Arguments = Schema.Array(
  Text.check(Schema.makeFilter((value) => !value.includes("\0"))),
).check(Schema.isMaxLength(128));
const EnvironmentName = Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/));
const EnvironmentValue = Schema.String.check(
  Schema.isMaxLength(16384),
  Schema.makeFilter((value) => !value.includes("\0")),
);
const Revision = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
/** Native desktopMcp@2 exposes public HTTP transport identity, never its bearer
 * or OAuth credentials. Keep the same endpoint policy as Axiom's reviewed
 * desktop_mcp/remote.rs so remote entries cannot smuggle credentials into UI. */
const RemoteEndpoint = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) => {
    if (/[\u0000-\u001f\u007f?#]/u.test(value)) return false;
    try {
      const url = new URL(value);
      const loopback =
        url.hostname === "localhost" || /^127\./u.test(url.hostname) || url.hostname === "[::1]";
      return (
        (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
        url.hostname.length > 0 &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }),
);
export const ProviderMcpRemoteConnection = Schema.Struct({
  url: RemoteEndpoint,
  auth: Schema.Literals(["none", "bearer", "oauth"]),
  clientId: Schema.optional(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(2048),
      Schema.isPattern(/^[^\u0000-\u001f\u007f]+$/u),
    ),
  ),
  clientMetadataUrl: Schema.optional(
    RemoteEndpoint.check(
      Schema.makeFilter((value) => {
        try {
          const url = new URL(value);
          return url.protocol === "https:" && url.pathname !== "/";
        } catch {
          return false;
        }
      }),
    ),
  ),
}).check(
  Schema.makeFilter(
    (value) =>
      value.auth === "oauth" ||
      (value.clientId === undefined && value.clientMetadataUrl === undefined),
  ),
);
export const ProviderMcpServerInput = Schema.Struct({
  name: ServerName,
  command: Command,
  args: Arguments,
  enabled: Schema.Boolean,
  // Omission preserves native credentials. Empty clears them. Values are never returned.
  env: Schema.optional(
    // A constrained Record key silently omits non-matching variables. Reject
    // the entire setup instead of launching with a different environment.
    Schema.Record(Schema.String, EnvironmentValue).check(
      Schema.makeFilter((value) => {
        const keys = Object.keys(value);
        return keys.length <= 64 && keys.every(Schema.is(EnvironmentName));
      }),
    ),
  ),
});
export const ProviderMcpAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("list") }),
  Schema.Struct({ kind: Schema.Literal("save"), server: ProviderMcpServerInput }),
  Schema.Struct({ kind: Schema.Literal("delete"), name: ServerName }),
  Schema.Struct({ kind: Schema.Literal("test"), name: ServerName }),
  Schema.Struct({
    kind: Schema.Literal("select"),
    tools: Schema.Array(Name).check(Schema.isMaxLength(2048)),
  }),
]);
export const ProviderMcpInput = Schema.Struct({
  ...ProviderSecurityInput.fields,
  expectedRevision: Schema.optional(Revision),
  action: ProviderMcpAction,
});
export type ProviderMcpInput = typeof ProviderMcpInput.Type;
export const ProviderMcpNativeInput = Schema.Struct({
  ...ProviderMcpInput.fields,
  configurationKey: ProviderSecurityReadInput.fields.configurationKey,
});
export type ProviderMcpNativeInput = typeof ProviderMcpNativeInput.Type;
export const ProviderMcpState = Schema.Struct({
  revision: Revision,
  remoteSupported: Schema.optional(Schema.Boolean),
  servers: Schema.Array(
    Schema.Struct({
      name: ServerName,
      displayName: Schema.optional(Schema.NullOr(Name)),
      command: Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\0\r\n]*$/u)),
      args: Arguments,
      remote: Schema.optional(Schema.NullOr(ProviderMcpRemoteConnection)),
      enabled: Schema.Boolean,
      environmentKeys: Schema.Array(EnvironmentName).check(Schema.isMaxLength(64)),
      tools: Schema.Array(Schema.Struct({ name: Name, description: Text, schemaHash: Name })).check(
        Schema.isMaxLength(2048),
      ),
      status: Name,
      error: Schema.optional(Schema.NullOr(Text)),
    }).check(
      Schema.makeFilter((server) =>
        server.remote
          ? server.command === "" && server.args.length === 0 && server.environmentKeys.length === 0
          : server.command.trim().length > 0,
      ),
    ),
  ).check(Schema.isMaxLength(32)),
  selectedTools: Schema.Array(Name).check(Schema.isMaxLength(2048)),
});
export type ProviderMcpState = typeof ProviderMcpState.Type;
export const ProviderMcpResult = Schema.Struct({ state: Schema.NullOr(ProviderMcpState) });
export type ProviderMcpResult = typeof ProviderMcpResult.Type;
