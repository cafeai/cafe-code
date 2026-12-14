import {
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
    const hasAuthHeader = headers.some(
      (entry) => entry.name.toLowerCase() === "authorization" || entry.sensitive,
    );
    const explicitAuth =
      raw.authMode === "none" || raw.authMode === "headers" || raw.authMode === "oauth"
        ? raw.authMode
        : undefined;
    const authMode: GlobalMcpRemoteAuthMode = explicitAuth ?? (hasAuthHeader ? "headers" : "oauth");
    return {
      name: sanitizeDerivedName(fallbackName ?? deriveNameFromUrl(rawUrl)),
      transport: "http",
      command: "",
      args: [],
      env: [],
      url: rawUrl,
      authMode,
      headers,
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

  const drafts: Array<ParsedGlobalMcpDraft> = [];
  for (const [key, value] of entries) {
    const record = asRecord(value);
    if (!record) continue;
    const entry = parseEntry(key, record);
    if ("error" in entry) {
      return { ok: false, error: `${key}: ${entry.error}` };
    }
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

function splitCommandLine(raw: string): Array<string> {
  const tokens: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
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

  const tokens = splitCommandLine(trimmed);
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
  const args = tokens.slice(index + 1);
  return {
    kind: "stdio",
    command,
    args,
    env,
    suggestedName: deriveNameFromCommand(command, args),
  };
}
