import {
  GLOBAL_MCP_MAX_SERVERS,
  GlobalMcpRemoteAuthMode,
  GlobalMcpServerName,
  isReservedGlobalMcpServerName,
  isValidGlobalMcpRemoteUrl,
  type GlobalMcpEnvEntry,
  type GlobalMcpHeaderEntry,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";

const isGlobalMcpServerName = Schema.is(GlobalMcpServerName);

const SENSITIVE_KEY_PATTERN = /(?:auth|token|secret|key|pass|cookie|credential|bearer|private)/i;

export function looksSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export interface ParsedGlobalMcpDraft {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: ReadonlyArray<GlobalMcpEnvEntry>;
  readonly url: string;
  readonly authMode: GlobalMcpRemoteAuthMode;
  readonly headers: ReadonlyArray<GlobalMcpHeaderEntry>;
  readonly oauthClientId?: string | undefined;
  readonly oauthClientSecret?: string | undefined;
  readonly oauthScope?: string | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function sanitizeDerivedName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 64);
  if (cleaned && isGlobalMcpServerName(cleaned) && !isReservedGlobalMcpServerName(cleaned)) {
    return cleaned;
  }
  return "mcp-server";
}

function deriveNameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const parts = parsed.hostname
      .split(".")
      .filter((part) => part && part !== "mcp" && part !== "api" && part !== "www");
    return sanitizeDerivedName(parts[0] ?? parsed.hostname);
  } catch {
    return "remote-mcp";
  }
}

function parseEntry(
  fallbackName: string | undefined,
  raw: Record<string, unknown>,
): ParsedGlobalMcpDraft | { readonly error: string } {
  const rawUrl =
    typeof raw.url === "string"
      ? raw.url.trim()
      : typeof raw.serverUrl === "string"
        ? raw.serverUrl.trim()
        : typeof raw.httpUrl === "string"
          ? raw.httpUrl.trim()
          : undefined;

  if (rawUrl) {
    if (!isValidGlobalMcpRemoteUrl(rawUrl)) {
      return { error: "Remote URLs must use https:// (or http:// on localhost / 127.0.0.1)." };
    }
    const headersRecord = asRecord(raw.headers) ?? asRecord(raw.http_headers);
    const headers: Array<GlobalMcpHeaderEntry> = [];
    if (headersRecord) {
      for (const [name, value] of Object.entries(headersRecord)) {
        if (typeof value !== "string") continue;
        headers.push({
          name,
          value,
          sensitive: looksSensitiveKey(name),
        });
      }
    }
    const oauthRecord = asRecord(raw.oauth);
    const rawOAuthClientId =
      typeof oauthRecord?.clientId === "string"
        ? oauthRecord.clientId.trim()
        : typeof oauthRecord?.client_id === "string"
          ? oauthRecord.client_id.trim()
          : typeof raw.oauthClientId === "string"
            ? raw.oauthClientId.trim()
            : "";
    const rawOAuthClientSecret =
      typeof oauthRecord?.clientSecret === "string"
        ? oauthRecord.clientSecret.trim()
        : typeof oauthRecord?.client_secret === "string"
          ? oauthRecord.client_secret.trim()
          : typeof raw.oauthClientSecret === "string"
            ? raw.oauthClientSecret.trim()
            : "";
    const rawOAuthScope =
      typeof oauthRecord?.scope === "string"
        ? oauthRecord.scope.trim()
        : Array.isArray(oauthRecord?.scopes)
          ? oauthRecord.scopes
              .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
              .map((item) => item.trim())
              .join(" ")
          : typeof raw.oauthScope === "string"
            ? raw.oauthScope.trim()
            : "";
    const hasOAuthConfig = Boolean(rawOAuthClientId || rawOAuthClientSecret || rawOAuthScope);
    const hasAuthHeader = headers.some(
      (entry) => entry.name.toLowerCase() === "authorization" || entry.sensitive,
    );
    const explicitAuth =
      raw.authMode === "none" || raw.authMode === "headers" || raw.authMode === "oauth"
        ? raw.authMode
        : undefined;
    const authMode: GlobalMcpRemoteAuthMode =
      explicitAuth ?? (hasOAuthConfig ? "oauth" : hasAuthHeader ? "headers" : "oauth");
    return {
      name: sanitizeDerivedName(fallbackName ?? deriveNameFromUrl(rawUrl)),
      transport: "http",
      command: "",
      args: [],
      env: [],
      url: rawUrl,
      authMode,
      headers,
      ...(rawOAuthClientId ? { oauthClientId: rawOAuthClientId } : {}),
      ...(rawOAuthClientSecret ? { oauthClientSecret: rawOAuthClientSecret } : {}),
      ...(rawOAuthScope ? { oauthScope: rawOAuthScope } : {}),
    };
  }

  let command = "";
  let args: Array<string> = [];
  if (typeof raw.command === "string") {
    command = raw.command.trim();
    if (Array.isArray(raw.args)) {
      args = raw.args.filter((item): item is string => typeof item === "string");
    }
  } else if (Array.isArray(raw.command) && typeof raw.command[0] === "string") {
    // OpenCode `type: "local"` style: `command: ["npx", "-y", "..."]`
    command = raw.command[0].trim();
    args = raw.command.slice(1).filter((item): item is string => typeof item === "string");
  }

  if (!command) {
    return { error: 'JSON must include either a "url" (remote HTTP) or "command" (local stdio).' };
  }

  const envRecord = asRecord(raw.env) ?? asRecord(raw.environment);
  const env: Array<GlobalMcpEnvEntry> = [];
  if (envRecord) {
    for (const [name, value] of Object.entries(envRecord)) {
      if (typeof value !== "string") continue;
      env.push({
        name,
        value,
        sensitive: looksSensitiveKey(name),
      });
    }
  }

  return {
    name: sanitizeDerivedName(fallbackName ?? command.split(/[\\/]/).pop() ?? "local-mcp"),
    transport: "stdio",
    command,
    args,
    env,
    url: "",
    authMode: "oauth",
    headers: [],
  };
}

/**
 * Parse pasted MCP configuration JSON into one or more editable drafts.
 * Supports `{ "mcpServers": { ... } }`, `{ "mcp": { ... } }`, `{ "name": { ... } }`,
 * and single server objects (`{ "url": ... }` or `{ "command": ... }`).
 */
export function parseGlobalMcpJsonSnippet(
  input: string,
):
  | { readonly ok: true; readonly drafts: ReadonlyArray<ParsedGlobalMcpDraft> }
  | { readonly ok: false; readonly error: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: "Paste a JSON snippet to import." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "Invalid JSON syntax." };
  }
  const root = asRecord(parsed);
  if (!root) {
    return { ok: false, error: "Expected a JSON object." };
  }

  // Single server object directly (`{ "url": "..." }` or `{ "command": "..." }`).
  if ("url" in root || "serverUrl" in root || "httpUrl" in root || "command" in root) {
    const entry = parseEntry(typeof root.name === "string" ? root.name : undefined, root);
    if ("error" in entry) return { ok: false, error: entry.error };
    return { ok: true, drafts: [entry] };
  }

  const container =
    asRecord(root.mcpServers) ?? asRecord(root.mcp_servers) ?? asRecord(root.mcp) ?? root;
  const entries = Object.entries(container);
  if (entries.length === 0) {
    return { ok: false, error: "No MCP servers were found in this JSON." };
  }

  if (entries.length > GLOBAL_MCP_MAX_SERVERS)
    return { ok: false, error: "Too many MCP servers in one import." };
  const names = new Set<string>();
  const drafts: Array<ParsedGlobalMcpDraft> = [];
  for (const [key, value] of entries) {
    const record = asRecord(value);
    if (!record) return { ok: false, error: "Each MCP server must be a configuration object." };
    const entry = parseEntry(key, record);
    if ("error" in entry) {
      return { ok: false, error: `${key}: ${entry.error}` };
    }
    if (names.has(entry.name.toLowerCase()))
      return { ok: false, error: "Two servers have the same name. Rename one before importing." };
    names.add(entry.name.toLowerCase());
    drafts.push(entry);
  }

  if (drafts.length === 0) {
    return { ok: false, error: "No valid MCP server definitions were found in this JSON." };
  }
  return { ok: true, drafts };
}

export type SmartGlobalMcpInputResult =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid"; readonly error: string }
  | {
      readonly kind: "http";
      readonly url: string;
      readonly suggestedName: string;
    }
  | {
      readonly kind: "stdio";
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: ReadonlyArray<GlobalMcpEnvEntry>;
      readonly suggestedName: string;
    }
  | {
      readonly kind: "json";
      readonly drafts: ReadonlyArray<ParsedGlobalMcpDraft>;
    };

const RUNNER_COMMANDS = new Set([
  "npx",
  "pnpx",
  "bunx",
  "uvx",
  "uv",
  "npm",
  "pnpm",
  "yarn",
  "node",
  "deno",
  "python",
  "python3",
  "docker",
]);

const RUNNER_SUBCOMMANDS = new Set(["exec", "dlx", "run", "tool", "x", "-y", "--yes"]);
const ENV_ASSIGNMENT_PATTERN = /^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/;

function splitCommandLine(raw: string): Array<string> | null {
  const tokens: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      // A quoted Windows path can contain spaces and literal backslashes.
      // Only consume a slash when it escapes the delimiter or another slash.
      if (ch === "\\" && quote === '"' && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        current += raw[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length && /\s/.test(raw[i + 1]!)) {
      current += raw[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) return null;
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function cleanPackageOrBinaryName(raw: string): string {
  const lastSegment = raw.split(/[\\/]/).pop() ?? raw;
  const withoutVersion = lastSegment.replace(/@[^@]+$/, "");
  const withoutExt = withoutVersion.replace(/\.(?:m?js|cjs|ts|py|sh|exe)$/i, "");
  const trimmedPrefix = withoutExt
    .replace(/^mcp[-_]server[-_]/i, "")
    .replace(/^server[-_]/i, "")
    .replace(/[-_]mcp[-_]server$/i, "")
    .replace(/[-_]mcp$/i, "");
  return trimmedPrefix || withoutExt || lastSegment;
}

function deriveNameFromCommand(command: string, args: ReadonlyArray<string>): string {
  const baseCommand = (command.split(/[\\/]/).pop() ?? command).toLowerCase();
  if (RUNNER_COMMANDS.has(baseCommand)) {
    for (const arg of args) {
      if (!arg || arg.startsWith("-") || RUNNER_SUBCOMMANDS.has(arg.toLowerCase())) continue;
      return sanitizeDerivedName(cleanPackageOrBinaryName(arg));
    }
  }
  return sanitizeDerivedName(cleanPackageOrBinaryName(command));
}

/**
 * Read common Claude and Codex installation snippets as data. Stop parsing
 * options at the explicit -- boundary so flags belonging to the inner
 * program are preserved. Scope and auth indirection cannot be copied
 * faithfully across hosts, so require a direct URL or command in those cases.
 */
function parseMcpSetup(tokens: string[]): SmartGlobalMcpInputResult {
  const invalid = (error: string): SmartGlobalMcpInputResult => ({ kind: "invalid", error });
  if (tokens[2] !== "add") return invalid("Paste an MCP add command, server URL or JSON.");
  const boundary = tokens.indexOf("--", 3);
  const options = tokens.slice(3, boundary < 0 ? undefined : boundary);
  const local = boundary < 0 ? [] : tokens.slice(boundary + 1);
  const positional: string[] = [];
  let transport: string | undefined;
  let url: string | undefined;
  const headers: Record<string, string> = Object.create(null);
  const env: Record<string, string> = Object.create(null);
  for (let i = 0; i < options.length; i++) {
    const flag = options[i]!;
    if (!flag.startsWith("-")) {
      positional.push(flag);
      continue;
    }
    const value = options[++i];
    if (!value || value.startsWith("-"))
      return invalid("Check the setup options or paste the server URL directly.");
    if (
      (flag === "--transport" || flag === "-t") &&
      !transport &&
      (value === "http" || value === "stdio")
    )
      transport = value;
    else if (flag === "--url" && !url) url = value;
    else if (flag === "--env" || flag === "-e") {
      const pair = ENV_ASSIGNMENT_PATTERN.exec(value);
      if (!pair || Object.hasOwn(env, pair[1]!))
        return invalid("Use one NAME=value per environment variable.");
      env[pair[1]!] = pair[2]!;
    } else if (flag === "--header" || flag === "-H") {
      const split = value.indexOf(":");
      const key = value.slice(0, split).trim();
      if (
        split < 1 ||
        !key ||
        Object.keys(headers).some((k) => k.toLowerCase() === key.toLowerCase())
      )
        return invalid("Check the header names before importing.");
      headers[key] = value.slice(split + 1).trim();
    } else
      return invalid(
        "Unsupported setup option. Paste the server URL or command and choose access in Cafe Code.",
      );
  }
  const [name, endpoint] = positional;
  if (!name || !isGlobalMcpServerName(name))
    return invalid("Choose a valid, non-reserved MCP server name.");
  if (positional.length > 2 || (endpoint && url))
    return invalid("Use -- before a local server command.");
  url ??= endpoint;
  const remote = Boolean(url);
  if (
    (remote && (boundary >= 0 || transport === "stdio" || Object.keys(env).length)) ||
    (!remote && (!local[0] || transport === "http" || Object.keys(headers).length))
  )
    return invalid("Check the MCP transport and its options.");
  const entry = parseEntry(
    name,
    remote
      ? { url, headers, ...(Object.keys(headers).length ? { authMode: "headers" } : {}) }
      : { command: local[0], args: local.slice(1), env },
  );
  if ("error" in entry) return invalid(entry.error);
  return { kind: "json", drafts: [entry] };
}

/**
 * Auto-detect whether a single pasted/typed input is a remote MCP URL, a local
 * stdio command (with optional leading `KEY=VALUE` env vars), or a JSON snippet.
 */
export function parseSmartGlobalMcpInput(input: string): SmartGlobalMcpInputResult {
  const trimmed = input.trim();
  if (!trimmed) return { kind: "empty" };

  if (trimmed.startsWith("{")) {
    const parsed = parseGlobalMcpJsonSnippet(trimmed);
    if (!parsed.ok) return { kind: "invalid", error: parsed.error };
    return { kind: "json", drafts: parsed.drafts };
  }

  if (/^https?:\/\//i.test(trimmed) && !/\s/.test(trimmed)) {
    if (!isValidGlobalMcpRemoteUrl(trimmed)) {
      return {
        kind: "invalid",
        error: "Remote URLs must use https:// (or http:// on localhost / 127.0.0.1).",
      };
    }
    return {
      kind: "http",
      url: trimmed,
      suggestedName: deriveNameFromUrl(trimmed),
    };
  }

  const tokens = splitCommandLine(trimmed.replace(/\\\r?\n/g, " "));
  if (!tokens) return { kind: "invalid", error: "Close the quoted value before continuing." };
  // Setup instructions belong to the importer. Running the outer CLI as an
  // MCP server would mutate another application's configuration on startup.
  const launcher = tokens[0]
    ?.split(/[\\/]/)
    .pop()
    ?.replace(/\.(exe|cmd)$/i, "")
    .toLowerCase();
  if ((launcher === "claude" || launcher === "codex") && tokens[1]?.toLowerCase() === "mcp") {
    return parseMcpSetup(tokens);
  }
  const env: Array<GlobalMcpEnvEntry> = [];
  const seenEnv = new Set<string>();
  let index = 0;
  while (index < tokens.length) {
    const match = ENV_ASSIGNMENT_PATTERN.exec(tokens[index]!);
    if (!match) break;
    const name = match[1]!;
    const value = match[2] ?? "";
    if (!seenEnv.has(name)) {
      seenEnv.add(name);
      env.push({ name, value, sensitive: looksSensitiveKey(name) });
    }
    index += 1;
  }

  const command = tokens[index]?.trim() ?? "";
  if (!command) {
    return {
      kind: "invalid",
      error: "Enter a remote https:// URL, a local command, or paste MCP JSON.",
    };
  }
  if (
    tokens[index + 1]?.toLowerCase() === "mcp" &&
    /^(claude|codex)(\.exe|\.cmd)?$/i.test(command.split(/[\\/]/).pop() ?? "")
  ) {
    return { kind: "invalid", error: "Paste the MCP setup command without a launcher prefix." };
  }
  const args = tokens.slice(index + 1);
  return {
    kind: "stdio",
    command,
    args,
    env,
    suggestedName: deriveNameFromCommand(command, args),
  };
}
