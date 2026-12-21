import type {
  Agent,
  Event as OpenCodeV1Event,
  OpencodeClient,
  Part,
  PermissionRuleset,
  ProviderListResponse,
  QuestionInfo,
} from "@opencode-ai/sdk/v2";
import { parseSemver } from "@cafecode/shared/semver";

export type OpenCodeProtocolVersion = "v1" | "v2";

export interface OpenCodeV2PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface OpenCodeV2ServerInfo {
  readonly version: string;
  readonly pid?: number | undefined;
  readonly hostname?: string | undefined;
  readonly urls?: ReadonlyArray<string> | undefined;
}

export interface OpenCodeV2ProviderInfo {
  readonly id: string;
  readonly name: string;
  readonly activation?: "auto" | "enabled" | "disabled" | undefined;
}

export interface OpenCodeV2ModelVariant {
  readonly id: string;
}

export interface OpenCodeV2ModelInfo {
  readonly id: string;
  readonly modelID?: string | undefined;
  readonly providerID: string;
  readonly type?: string | undefined;
  readonly name: string;
  readonly variants?: ReadonlyArray<OpenCodeV2ModelVariant> | undefined;
  readonly experimental?:
    | {
        readonly defaultVariant?: string | undefined;
      }
    | undefined;
  readonly enabled?: boolean | undefined;
  readonly limit?:
    | {
        readonly context?: number | undefined;
        readonly input?: number | undefined;
        readonly output?: number | undefined;
      }
    | undefined;
}

export interface OpenCodeV2AgentInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mode: "subagent" | "primary" | "all";
  readonly hidden?: boolean | undefined;
}

export interface OpenCodeV2TokenUsage {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cache: {
    readonly read: number;
    readonly write: number;
  };
}

export interface OpenCodeV2StructuredError {
  readonly type: string;
  readonly message: string;
  readonly status?: number | undefined;
}

export interface OpenCodeV2SessionInfo {
  readonly id: string;
  readonly parentID?: string | undefined;
  readonly title?: string | undefined;
  readonly permissions?: ReadonlyArray<OpenCodeV2PermissionRule> | undefined;
  readonly location: {
    readonly directory: string;
  };
}

export interface OpenCodeV2FormOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
}

export interface OpenCodeV2FormField {
  readonly key: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  readonly options?: ReadonlyArray<OpenCodeV2FormOption> | undefined;
  readonly custom?: boolean | undefined;
  readonly required?: boolean | undefined;
  readonly hidden?: boolean | undefined;
}

export interface OpenCodeV2FormInfo {
  readonly id: string;
  readonly sessionID: string;
  readonly title: string;
  readonly fields: ReadonlyArray<OpenCodeV2FormField>;
}

export interface OpenCodeV2ToolContentItem {
  readonly type: "text" | "file";
  readonly text?: string | undefined;
  readonly uri?: string | undefined;
  readonly name?: string | null | undefined;
}

export interface OpenCodeV2AssistantContentText {
  readonly type: "text";
  readonly text: string;
}

export interface OpenCodeV2AssistantContentReasoning {
  readonly type: "reasoning";
  readonly text: string;
  readonly time?: {
    readonly created: number;
    readonly completed?: number | undefined;
  };
}

export interface OpenCodeV2AssistantContentTool {
  readonly type: "tool";
  readonly id: string;
  readonly name: string;
  readonly state:
    | { readonly status: "streaming"; readonly input: string }
    | {
        readonly status: "running";
        readonly input: Record<string, unknown>;
        readonly metadata?: Record<string, unknown> | undefined;
      }
    | {
        readonly status: "completed";
        readonly input: Record<string, unknown>;
        readonly content: ReadonlyArray<OpenCodeV2ToolContentItem>;
        readonly metadata?: Record<string, unknown> | undefined;
      }
    | {
        readonly status: "error";
        readonly input: Record<string, unknown>;
        readonly error: OpenCodeV2StructuredError;
        readonly metadata?: Record<string, unknown> | undefined;
      };
  readonly time: {
    readonly created: number;
    readonly ran?: number | undefined;
    readonly completed?: number | undefined;
  };
}

export type OpenCodeV2SessionMessage =
  | {
      readonly id: string;
      readonly type: "user";
      readonly time: { readonly created: number };
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly type: "assistant";
      readonly time: {
        readonly created: number;
        readonly completed?: number | undefined;
      };
      readonly agent: string;
      readonly model: {
        readonly id: string;
        readonly providerID: string;
        readonly variant?: string | undefined;
      };
      readonly content: ReadonlyArray<
        | OpenCodeV2AssistantContentText
        | OpenCodeV2AssistantContentReasoning
        | OpenCodeV2AssistantContentTool
      >;
      readonly cost?: number | undefined;
      readonly tokens?: OpenCodeV2TokenUsage | undefined;
      readonly error?: OpenCodeV2StructuredError | undefined;
    }
  | {
      readonly id: string;
      readonly type: string;
      readonly time?: { readonly created: number } | undefined;
    };

export interface OpenCodeV2EventEnvelope {
  readonly id?: string | undefined;
  readonly created?: number | undefined;
  readonly type: string;
  readonly data?: Record<string, unknown> | undefined;
}

export interface OpenCodeV2ClientOptions {
  readonly baseUrl: string;
  readonly directory: string;
  readonly serverPassword?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly bootstrapTimeoutMs?: number | undefined;
}

const MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024;
const MAX_TRACKED_STATE_ENTRIES = 1_024;
const MAX_MESSAGE_PAGES = 50;
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 2_500;
const ZERO_TOKENS: OpenCodeV2TokenUsage = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};

function retainBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_TRACKED_STATE_ENTRIES) {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function parseOpenCodeMajorVersion(version: string | null | undefined): number | null {
  if (typeof version !== "string") return null;
  const parsed = parseSemver(version.trim());
  return parsed ? parsed.major : null;
}

export function resolveOpenCodeProtocolForVersion(
  version: string | null | undefined,
): OpenCodeProtocolVersion {
  const major = parseOpenCodeMajorVersion(version);
  return major !== null && major >= 2 ? "v2" : "v1";
}

function mapV1PermissionActionToV2(action: string): string {
  switch (action) {
    case "bash":
      return "shell";
    case "task":
      return "subagent";
    default:
      return action;
  }
}

function mapV2PermissionActionToV1(action: string): string {
  switch (action) {
    case "shell":
      return "bash";
    case "subagent":
      return "task";
    default:
      return action;
  }
}

export function toOpenCodeV2PermissionRules(
  rules: PermissionRuleset | undefined,
): ReadonlyArray<OpenCodeV2PermissionRule> | undefined {
  if (!rules) return undefined;
  return rules.map((rule) => ({
    action: mapV1PermissionActionToV2(rule.permission),
    resource: rule.pattern,
    effect: rule.action,
  }));
}

export function fromOpenCodeV2PermissionRules(
  rules: ReadonlyArray<OpenCodeV2PermissionRule> | undefined,
): PermissionRuleset | undefined {
  if (!rules) return undefined;
  return rules.map((rule) => ({
    permission: mapV2PermissionActionToV1(rule.action),
    pattern: rule.resource,
    action: rule.effect,
  }));
}

function createAuthHeaders(serverPassword: string | undefined): Record<string, string> {
  if (!serverPassword) return {};
  return {
    Authorization: `Basic ${Buffer.from(`opencode:${serverPassword}`, "utf8").toString("base64")}`,
  };
}

function appendQuery(params: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined) return;
  if (value === null) {
    params.append(key, "null");
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      appendQuery(params, key, item);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      appendQuery(params, `${key}[${childKey}]`, childValue);
    }
    return;
  }
  params.append(key, String(value));
}

function buildApiUrl(baseUrl: string, path: string, query?: Record<string, unknown>): URL {
  const base = new URL(baseUrl);
  if (!base.pathname.endsWith("/")) {
    base.pathname += "/";
  }
  const normalizedPath = path.startsWith("/") ? path.slice(1) : path;
  const url = new URL(normalizedPath, base);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      appendQuery(url.searchParams, key, value);
    }
  }
  return url;
}

function isJsonContentType(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return contentType === "application/json" || Boolean(contentType?.endsWith("+json"));
}

function isSseContentType(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return contentType === "text/event-stream";
}

function makeHttpStatusError(
  status: number,
): Error & { readonly response: { readonly status: number } } {
  return Object.assign(new Error(`OpenCode HTTP ${status}`), {
    response: { status },
  });
}

function mapV2StructuredErrorToV1(error: OpenCodeV2StructuredError | undefined): {
  readonly name: string;
  readonly data: { readonly message: string };
} {
  const message =
    typeof error?.message === "string" && error.message.trim().length > 0
      ? error.message.trim()
      : "OpenCode session failed.";
  const type = typeof error?.type === "string" ? error.type : "";
  switch (type) {
    case "provider.auth":
    case "ProviderAuthError":
      return { name: "ProviderAuthError", data: { message } };
    case "provider.content-filter":
    case "ContentFilterError":
      return { name: "ContentFilterError", data: { message } };
    case "provider.context-overflow":
    case "context-overflow":
    case "ContextOverflowError":
      return { name: "ContextOverflowError", data: { message } };
    case "provider.output-length":
    case "message.output-length":
    case "MessageOutputLengthError":
      return { name: "MessageOutputLengthError", data: { message } };
    case "provider.invalid-output":
    case "StructuredOutputError":
      return { name: "StructuredOutputError", data: { message } };
    case "session.interrupted":
    case "MessageAbortedError":
      return { name: "MessageAbortedError", data: { message } };
    default:
      return { name: type || "UnknownError", data: { message } };
  }
}

function extractToolOutputText(
  content: ReadonlyArray<OpenCodeV2ToolContentItem> | undefined,
): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((item) => {
      if (item.type === "text" && typeof item.text === "string") return [item.text];
      if (item.type === "file") {
        const label = item.name || item.uri;
        return label ? [`[file: ${label}]`] : [];
      }
      return [];
    })
    .join("\n");
}

function mapV2FormFieldsToQuestions(
  fields: ReadonlyArray<OpenCodeV2FormField>,
): Array<QuestionInfo> {
  const result: Array<QuestionInfo> = [];
  for (const field of fields) {
    if (field.hidden || field.type === "external") continue;
    const question: QuestionInfo = {
      header: field.title?.trim() || field.key,
      question: field.description?.trim() || field.title?.trim() || field.key,
      options: (field.options ?? []).map((option) => ({
        label: option.label,
        description: option.description ?? "",
      })),
    };
    if (field.type === "multiselect") {
      question.multiple = true;
    }
    if (field.custom !== undefined) {
      question.custom = field.custom;
    }
    result.push(question);
  }
  return result;
}

function mapQuestionAnswersToV2FormAnswer(
  fields: ReadonlyArray<OpenCodeV2FormField>,
  answers: ReadonlyArray<ReadonlyArray<string>>,
): Record<string, string | number | boolean | ReadonlyArray<string>> {
  const visibleFields = fields.filter((field) => !field.hidden && field.type !== "external");
  const result: Record<string, string | number | boolean | ReadonlyArray<string>> = {};
  for (let index = 0; index < visibleFields.length; index += 1) {
    const field = visibleFields[index]!;
    const rawValues = answers[index] ?? [];
    const resolveOptionValue = (labelOrValue: string): string => {
      const matched = field.options?.find(
        (option) => option.value === labelOrValue || option.label === labelOrValue,
      );
      return matched ? matched.value : labelOrValue;
    };
    switch (field.type) {
      case "multiselect":
        result[field.key] = rawValues.map(resolveOptionValue);
        break;
      case "boolean": {
        const first = rawValues[0]?.trim().toLowerCase() ?? "";
        result[field.key] = first === "true" || first === "yes" || first === "1";
        break;
      }
      case "integer":
      case "number": {
        const parsed = Number(rawValues[0] ?? "");
        result[field.key] = Number.isFinite(parsed) ? parsed : 0;
        break;
      }
      case "string":
      default: {
        const first = rawValues[0];
        result[field.key] = first !== undefined ? resolveOptionValue(first) : "";
        break;
      }
    }
  }
  return result;
}

function mapV2FormAnswerToQuestionAnswers(
  fields: ReadonlyArray<OpenCodeV2FormField>,
  answer: Record<string, unknown> | undefined,
): Array<Array<string>> {
  const visibleFields = fields.filter((field) => !field.hidden && field.type !== "external");
  return visibleFields.map((field) => {
    const raw = answer?.[field.key];
    const resolveLabel = (value: string): string => {
      const matched = field.options?.find(
        (option) => option.value === value || option.label === value,
      );
      return matched ? matched.label : value;
    };
    if (Array.isArray(raw)) {
      return raw.filter((item): item is string => typeof item === "string").map(resolveLabel);
    }
    if (typeof raw === "string") {
      return raw.length > 0 ? [resolveLabel(raw)] : [];
    }
    if (typeof raw === "number" || typeof raw === "boolean") {
      return [String(raw)];
    }
    return [];
  });
}

function parseSseStream(
  response: Response,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly isClosing?: (() => boolean) | undefined;
  },
): AsyncIterable<OpenCodeV2EventEnvelope> {
  return {
    async *[Symbol.asyncIterator]() {
      if (!isSseContentType(response) || response.body === null) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancellation errors on malformed responses.
        }
        throw new Error("OpenCode event stream did not return text/event-stream.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const signal = options?.signal;
      const onAbort = () => {
        void reader.cancel().catch(() => undefined);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
      try {
        while (true) {
          let next: Awaited<ReturnType<typeof reader.read>>;
          try {
            next = await reader.read();
          } catch (cause) {
            if (options?.isClosing?.()) {
              break;
            }
            throw cause;
          }
          buffer += decoder.decode(next.value, { stream: !next.done });
          if (buffer.length > MAX_SSE_EVENT_BYTES) {
            throw new Error("OpenCode event stream exceeded maximum event size.");
          }
          const trailingCr = !next.done && buffer.endsWith("\r");
          if (trailingCr) buffer = buffer.slice(0, -1);
          buffer = buffer.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
          if (trailingCr) buffer += "\r";
          if (next.done && buffer !== "") {
            buffer += "\n\n";
          }
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = block
              .split("\n")
              .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trimStart()] : []))
              .join("\n");
            if (data !== "") {
              const parsed: unknown = JSON.parse(data);
              if (typeof parsed === "object" && parsed !== null && "type" in parsed) {
                yield parsed as OpenCodeV2EventEnvelope;
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
          if (next.done) break;
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cleanup failures after abort/completion.
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release failures.
        }
      }
    },
  };
}

export async function probeOpenCodeServerProtocol(input: {
  readonly baseUrl: string;
  readonly serverPassword?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<
  | { readonly protocol: "v2"; readonly version: string }
  | { readonly protocol: "v1"; readonly version: null }
> {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const url = buildApiUrl(input.baseUrl, "/api/info");
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      accept: "application/json",
      ...createAuthHeaders(input.serverPassword),
    },
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (response.status === 401 || response.status === 403) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancel failures.
    }
    throw makeHttpStatusError(response.status);
  }
  if (response.status !== 200 || !isJsonContentType(response)) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancel failures.
    }
    return { protocol: "v1", version: null };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { protocol: "v1", version: null };
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "version" in parsed &&
    typeof (parsed as { version?: unknown }).version === "string"
  ) {
    const version = (parsed as { version: string }).version.trim();
    const major = parseOpenCodeMajorVersion(version);
    if (major !== null && major >= 2) {
      return { protocol: "v2", version };
    }
  }
  return { protocol: "v1", version: null };
}

function mapV2ProvidersAndModelsToV1(input: {
  readonly providers: ReadonlyArray<OpenCodeV2ProviderInfo>;
  readonly models: ReadonlyArray<OpenCodeV2ModelInfo>;
}): ProviderListResponse {
  const providerNameById = new Map<string, string>();
  const disabledProviders = new Set<string>();
  const connected = new Set<string>();

  for (const provider of input.providers) {
    providerNameById.set(provider.id, provider.name);
    if (provider.activation === "disabled") {
      disabledProviders.add(provider.id);
    } else if (provider.activation === "enabled") {
      connected.add(provider.id);
    }
  }

  const modelsByProvider = new Map<
    string,
    Record<
      string,
      {
        readonly id: string;
        readonly name: string;
        readonly variants?: Record<string, Record<string, unknown>> | undefined;
        readonly defaultVariant?: string | undefined;
        readonly limit?: { readonly context: number; readonly output: number } | undefined;
      }
    >
  >();

  for (const model of input.models) {
    if (model.enabled === false || disabledProviders.has(model.providerID)) {
      continue;
    }
    if (model.type !== undefined && model.type !== "chat") {
      continue;
    }
    connected.add(model.providerID);
    let bucket = modelsByProvider.get(model.providerID);
    if (!bucket) {
      bucket = {};
      modelsByProvider.set(model.providerID, bucket);
    }
    const variants: Record<string, Record<string, unknown>> = {};
    for (const variant of model.variants ?? []) {
      if (variant.id.trim().length > 0) {
        variants[variant.id] = {};
      }
    }
    const contextLimit = model.limit?.context;
    const outputLimit = model.limit?.output;
    bucket[model.id] = {
      id: model.id,
      name: model.name,
      ...(Object.keys(variants).length > 0 ? { variants } : {}),
      ...(model.experimental?.defaultVariant
        ? { defaultVariant: model.experimental.defaultVariant }
        : {}),
      ...(typeof contextLimit === "number" && Number.isFinite(contextLimit)
        ? {
            limit: {
              context: contextLimit,
              output:
                typeof outputLimit === "number" && Number.isFinite(outputLimit) ? outputLimit : 0,
            },
          }
        : {}),
    };
  }

  const allProviderIds = new Set<string>([...providerNameById.keys(), ...modelsByProvider.keys()]);
  const all = [...allProviderIds]
    .filter((id) => !disabledProviders.has(id))
    .map((id) => ({
      id,
      name: providerNameById.get(id) ?? id,
      models: modelsByProvider.get(id) ?? {},
    }));

  return {
    all,
    connected: [...connected],
    default: {},
  } as unknown as ProviderListResponse;
}

function mapV2AgentsToV1(agents: ReadonlyArray<OpenCodeV2AgentInfo>): Array<Agent> {
  return agents.map(
    (agent) =>
      ({
        // OpenCode V1 uses `agent.name` as the machine identifier (`build`, `plan`),
        // whereas V2 splits `agent.id` (machine id) and `agent.name` (display label).
        name: agent.id,
        description: agent.description,
        mode: agent.mode,
        hidden: agent.hidden === true,
      }) as unknown as Agent,
  );
}

function mapV2SessionToV1(session: OpenCodeV2SessionInfo) {
  return {
    id: session.id,
    directory: session.location.directory,
    ...(session.parentID !== undefined ? { parentID: session.parentID } : {}),
    ...(session.title !== undefined ? { title: session.title } : {}),
    ...(session.permissions !== undefined
      ? { permission: fromOpenCodeV2PermissionRules(session.permissions) }
      : {}),
  };
}

function mapV2SessionMessageToV1(sessionID: string, message: OpenCodeV2SessionMessage) {
  if (message.type === "user" && "text" in message) {
    return {
      info: {
        id: message.id,
        sessionID,
        role: "user" as const,
        time: message.time,
      },
      parts: [
        {
          id: `${message.id}:text:0`,
          sessionID,
          messageID: message.id,
          type: "text" as const,
          text: message.text,
        },
      ],
    };
  }
  if (message.type === "assistant" && "content" in message) {
    const parts: Array<Record<string, unknown>> = [];
    for (let index = 0; index < message.content.length; index += 1) {
      const item = message.content[index]!;
      if (item.type === "text") {
        parts.push({
          id: `${message.id}:text:${index}`,
          sessionID,
          messageID: message.id,
          type: "text",
          text: item.text,
          time: {
            start: message.time.created,
            ...(message.time.completed !== undefined ? { end: message.time.completed } : {}),
          },
        });
      } else if (item.type === "reasoning") {
        parts.push({
          id: `${message.id}:reasoning:${index}`,
          sessionID,
          messageID: message.id,
          type: "reasoning",
          text: item.text,
          time: {
            start: item.time?.created ?? message.time.created,
            ...(item.time?.completed !== undefined ? { end: item.time.completed } : {}),
          },
        });
      } else if (item.type === "tool") {
        const start = item.time.ran ?? item.time.created;
        const end = item.time.completed ?? start;
        const state =
          item.state.status === "completed"
            ? {
                status: "completed",
                input: item.state.input,
                output: extractToolOutputText(item.state.content),
                title:
                  typeof item.state.metadata?.title === "string"
                    ? item.state.metadata.title
                    : item.name,
                metadata: item.state.metadata ?? {},
                time: { start, end },
              }
            : item.state.status === "error"
              ? {
                  status: "error",
                  input: item.state.input,
                  error: item.state.error.message,
                  metadata: item.state.metadata ?? {},
                  time: { start, end },
                }
              : item.state.status === "running"
                ? {
                    status: "running",
                    input: item.state.input,
                    ...(typeof item.state.metadata?.title === "string"
                      ? { title: item.state.metadata.title }
                      : {}),
                    metadata: item.state.metadata ?? {},
                    time: { start },
                  }
                : {
                    status: "pending",
                    input: {},
                    raw: item.state.input,
                  };
        parts.push({
          id: item.id,
          sessionID,
          messageID: message.id,
          callID: item.id,
          type: "tool",
          tool: item.name,
          state,
        });
      }
    }
    return {
      info: {
        id: message.id,
        sessionID,
        role: "assistant" as const,
        providerID: message.model.providerID,
        modelID: message.model.id,
        time: message.time,
        ...(message.tokens ? { tokens: message.tokens } : {}),
        ...(message.cost !== undefined ? { cost: message.cost } : {}),
        ...(message.error ? { error: mapV2StructuredErrorToV1(message.error) } : {}),
      },
      parts,
    };
  }
  return null;
}

function extractPromptParts(
  parts: ReadonlyArray<{
    readonly type: string;
    readonly text?: string | undefined;
    readonly url?: string | undefined;
    readonly filename?: string | undefined;
  }>,
): {
  readonly text: string;
  readonly files: ReadonlyArray<{ readonly uri: string; readonly name?: string | undefined }>;
} {
  const texts: string[] = [];
  const files: Array<{ readonly uri: string; readonly name?: string | undefined }> = [];
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "file" && typeof part.url === "string" && part.url.length > 0) {
      files.push({
        uri: part.url,
        ...(part.filename ? { name: part.filename } : {}),
      });
    }
  }
  return { text: texts.join("\n"), files };
}

/**
 * Create a V2 HTTP/SSE client presenting the narrow `OpencodeClient` surface
 * consumed by Cafe Code (`OpenCodeProvider`, `OpenCodeAdapter`, and
 * `OpenCodeTextGeneration`).
 */
export function createOpenCodeV2Client(options: OpenCodeV2ClientOptions): OpencodeClient {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const authHeaders = createAuthHeaders(options.serverPassword);
  const defaultDirectory = options.directory;
  const bootstrapTimeoutMs = options.bootstrapTimeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS;

  const permissionSessionById = new Map<string, string>();
  const formMetaById = new Map<
    string,
    { readonly sessionID: string; readonly fields: ReadonlyArray<OpenCodeV2FormField> }
  >();
  const sessionModelState = new Map<
    string,
    { readonly modelKey?: string | undefined; readonly agent?: string | undefined }
  >();
  let generatedMessageSeq = 0;

  async function requestJson<T>(input: {
    readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    readonly path: string;
    readonly query?: Record<string, unknown> | undefined;
    readonly body?: unknown;
    readonly empty?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<T> {
    const url = buildApiUrl(options.baseUrl, input.path, input.query);
    const headers: Record<string, string> = {
      accept: "application/json",
      ...authHeaders,
    };
    if (input.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await fetchImpl(url, {
      method: input.method,
      headers,
      ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (response.status < 200 || response.status >= 300) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation errors.
      }
      throw makeHttpStatusError(response.status);
    }
    if (input.empty || response.status === 204) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation errors.
      }
      return undefined as T;
    }
    if (!isJsonContentType(response)) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation errors.
      }
      throw new Error("OpenCode returned an unexpected non-JSON response.");
    }
    return (await response.json()) as T;
  }

  async function openEventResponse(
    types?: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = buildApiUrl(
      options.baseUrl,
      "/api/event",
      types && types.length > 0 ? { types } : undefined,
    );
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        ...authHeaders,
      },
      ...(signal ? { signal } : {}),
    });
    if (response.status < 200 || response.status >= 300) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation failures.
      }
      throw makeHttpStatusError(response.status);
    }
    return response;
  }

  async function waitForLocationBootstrap(directory: string, signal?: AbortSignal): Promise<void> {
    if (bootstrapTimeoutMs <= 0) return;
    const waitController = new AbortController();
    const onOuterAbort = () => waitController.abort();
    if (signal) {
      if (signal.aborted) return;
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    // Native abort boundary timer: caps cold-boot location discovery wait and clears deterministically in finally.
    // @effect-diagnostics-next-line globalTimers:off
    const timer = setTimeout(() => waitController.abort(), bootstrapTimeoutMs);
    try {
      const response = await openEventResponse(
        ["model.updated", "provider.updated"],
        waitController.signal,
      );
      const stream = parseSseStream(response, { signal: waitController.signal });
      // Trigger location boot after opening SSE so bootstrap events cannot race.
      await requestJson<unknown>({
        method: "GET",
        path: "/api/location",
        query: { location: { directory } },
        signal: waitController.signal,
      }).catch(() => undefined);
      for await (const event of stream) {
        if (event.type === "model.updated") {
          break;
        }
      }
    } catch {
      // Bounded timeout or unavailable SSE falls back to whatever the API returns.
    } finally {
      clearTimeout(timer);
      waitController.abort();
      signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  async function syncSessionSelection(input: {
    readonly sessionID: string;
    readonly model?: { readonly providerID: string; readonly modelID: string } | undefined;
    readonly variant?: string | undefined;
    readonly agent?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const current = sessionModelState.get(input.sessionID);
    if (input.agent !== undefined && input.agent !== current?.agent) {
      await requestJson<void>({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/agent`,
        body: { agent: input.agent },
        empty: true,
        signal: input.signal,
      });
    } else if (
      input.agent === undefined &&
      current?.agent !== undefined &&
      current.agent !== "build"
    ) {
      await requestJson<void>({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/agent`,
        body: { agent: "build" },
        empty: true,
        signal: input.signal,
      });
    }
    const nextModelKey = input.model
      ? `${input.model.providerID}/${input.model.modelID}@${input.variant ?? ""}`
      : current?.modelKey;
    if (input.model && nextModelKey !== current?.modelKey) {
      await requestJson<void>({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/model`,
        body: {
          model: {
            providerID: input.model.providerID,
            id: input.model.modelID,
            ...(input.variant ? { variant: input.variant } : {}),
          },
        },
        empty: true,
        signal: input.signal,
      });
    }
    retainBounded(sessionModelState, input.sessionID, {
      modelKey: nextModelKey,
      agent:
        input.agent ?? (current?.agent && current.agent !== "build" ? "build" : current?.agent),
    });
  }

  async function fetchAllAscendingMessages(
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<Array<OpenCodeV2SessionMessage>> {
    const collected: Array<OpenCodeV2SessionMessage> = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MESSAGE_PAGES; page += 1) {
      const response = await requestJson<{
        readonly data?: ReadonlyArray<OpenCodeV2SessionMessage> | undefined;
        readonly cursor?: { readonly next?: string | null | undefined } | undefined;
      }>({
        method: "GET",
        path: `/api/session/${encodeURIComponent(sessionID)}/message`,
        query: cursor ? { cursor, limit: 200 } : { order: "asc", limit: 200 },
        signal,
      });
      const items = response.data ?? [];
      collected.push(...items);
      const nextCursor = response.cursor?.next;
      if (!nextCursor || items.length === 0) break;
      cursor = nextCursor;
    }
    return collected;
  }

  async function* translateEventStream(
    source: AsyncIterable<OpenCodeV2EventEnvelope>,
  ): AsyncGenerator<OpenCodeV1Event> {
    const stepMetaByMessageId = new Map<
      string,
      {
        readonly sessionID: string;
        readonly providerID: string;
        readonly modelID: string;
        readonly created: number;
      }
    >();
    const partStartedAt = new Map<string, number>();
    const toolMetaByCallId = new Map<
      string,
      {
        readonly name: string;
        input: Record<string, unknown>;
        startedAt: number;
      }
    >();

    for await (const event of source) {
      const data = event.data ?? {};
      // Non-Effect OpencodeClient SSE adapter boundary: fallback timestamp only when V2 event omits `created`.
      // @effect-diagnostics-next-line globalDate:off
      const created = typeof event.created === "number" ? event.created : Date.now();
      switch (event.type) {
        case "session.execution.started": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (!sessionID) break;
          yield {
            type: "session.status",
            properties: { sessionID, status: { type: "busy" } },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.execution.succeeded": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (!sessionID) break;
          yield {
            type: "session.status",
            properties: { sessionID, status: { type: "idle" } },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.execution.interrupted": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (!sessionID) break;
          yield {
            type: "session.error",
            properties: {
              sessionID,
              error: {
                name: "MessageAbortedError",
                data: { message: "OpenCode generation was interrupted." },
              },
            },
          } as unknown as OpenCodeV1Event;
          yield {
            type: "session.status",
            properties: { sessionID, status: { type: "idle" } },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.execution.failed": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (!sessionID) break;
          yield {
            type: "session.error",
            properties: {
              sessionID,
              error: mapV2StructuredErrorToV1(data.error as OpenCodeV2StructuredError | undefined),
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.retry.scheduled": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (!sessionID) break;
          yield {
            type: "session.status",
            properties: { sessionID, status: { type: "retry" } },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.step.started": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const model =
            typeof data.model === "object" && data.model !== null
              ? (data.model as { readonly providerID?: unknown; readonly id?: unknown })
              : undefined;
          if (!sessionID || !messageID) break;
          const providerID = typeof model?.providerID === "string" ? model.providerID : "";
          const modelID = typeof model?.id === "string" ? model.id : "";
          const started = typeof data.started === "number" ? data.started : created;
          retainBounded(stepMetaByMessageId, messageID, {
            sessionID,
            providerID,
            modelID,
            created: started,
          });
          yield {
            type: "message.updated",
            properties: {
              sessionID,
              info: {
                id: messageID,
                sessionID,
                role: "assistant",
                ...(providerID ? { providerID } : {}),
                ...(modelID ? { modelID } : {}),
                time: { created: started },
                tokens: ZERO_TOKENS,
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.step.ended":
        case "session.step.failed": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const tokens =
            typeof data.tokens === "object" && data.tokens !== null
              ? (data.tokens as OpenCodeV2TokenUsage)
              : undefined;
          if (!sessionID || !messageID || !tokens) break;
          const meta = stepMetaByMessageId.get(messageID);
          yield {
            type: "message.updated",
            properties: {
              sessionID,
              info: {
                id: messageID,
                sessionID,
                role: "assistant",
                ...(meta?.providerID ? { providerID: meta.providerID } : {}),
                ...(meta?.modelID ? { modelID: meta.modelID } : {}),
                time: { created: meta?.created ?? created },
                tokens,
              },
            },
          } as unknown as OpenCodeV1Event;
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: `${messageID}:step-finish`,
                messageID,
                sessionID,
                type: "step-finish",
                tokens,
                ...(typeof data.cost === "number" ? { cost: data.cost } : {}),
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.text.started":
        case "session.reasoning.started": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
          if (!sessionID || !messageID) break;
          const kind = event.type === "session.reasoning.started" ? "reasoning" : "text";
          const partId = `${messageID}:${kind}:${ordinal}`;
          retainBounded(partStartedAt, partId, created);
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: partId,
                sessionID,
                messageID,
                type: kind,
                text: "",
                time: { start: created },
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.text.delta":
        case "session.reasoning.delta": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
          const delta = typeof data.delta === "string" ? data.delta : "";
          if (!sessionID || !messageID || delta.length === 0) break;
          const kind = event.type === "session.reasoning.delta" ? "reasoning" : "text";
          const partId = `${messageID}:${kind}:${ordinal}`;
          if (!partStartedAt.has(partId)) {
            retainBounded(partStartedAt, partId, created);
            yield {
              type: "message.part.updated",
              properties: {
                sessionID,
                part: {
                  id: partId,
                  sessionID,
                  messageID,
                  type: kind,
                  text: "",
                  time: { start: created },
                },
              },
            } as unknown as OpenCodeV1Event;
          }
          yield {
            type: "message.part.delta",
            properties: {
              sessionID,
              messageID,
              partID: partId,
              field: "text",
              delta,
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.text.ended":
        case "session.reasoning.ended": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
          const text = typeof data.text === "string" ? data.text : "";
          if (!sessionID || !messageID) break;
          const kind = event.type === "session.reasoning.ended" ? "reasoning" : "text";
          const partId = `${messageID}:${kind}:${ordinal}`;
          const start = partStartedAt.get(partId) ?? created;
          partStartedAt.delete(partId);
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: partId,
                sessionID,
                messageID,
                type: kind,
                text,
                time: { start, end: created },
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.tool.input.started": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const callID = typeof data.id === "string" ? data.id : undefined;
          const toolName = typeof data.name === "string" ? data.name : "tool";
          if (!sessionID || !messageID || !callID) break;
          retainBounded(toolMetaByCallId, callID, {
            name: toolName,
            input: {},
            startedAt: created,
          });
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: callID,
                sessionID,
                messageID,
                callID,
                type: "tool",
                tool: toolName,
                state: { status: "pending", input: {}, raw: "" },
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.tool.called": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const callID = typeof data.id === "string" ? data.id : undefined;
          if (!sessionID || !messageID || !callID) break;
          const existing = toolMetaByCallId.get(callID);
          const input =
            typeof data.input === "object" && data.input !== null && !Array.isArray(data.input)
              ? (data.input as Record<string, unknown>)
              : {};
          const toolName = existing?.name ?? "tool";
          retainBounded(toolMetaByCallId, callID, {
            name: toolName,
            input,
            startedAt: existing?.startedAt ?? created,
          });
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: callID,
                sessionID,
                messageID,
                callID,
                type: "tool",
                tool: toolName,
                state: {
                  status: "running",
                  input,
                  time: { start: existing?.startedAt ?? created },
                },
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.tool.progress": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const callID = typeof data.id === "string" ? data.id : undefined;
          if (!sessionID || !messageID || !callID) break;
          const existing = toolMetaByCallId.get(callID);
          const metadata =
            typeof data.metadata === "object" && data.metadata !== null
              ? (data.metadata as Record<string, unknown>)
              : {};
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: callID,
                sessionID,
                messageID,
                callID,
                type: "tool",
                tool: existing?.name ?? "tool",
                state: {
                  status: "running",
                  input: existing?.input ?? {},
                  ...(typeof metadata.title === "string" ? { title: metadata.title } : {}),
                  metadata,
                  time: { start: existing?.startedAt ?? created },
                },
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.tool.success": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const callID = typeof data.id === "string" ? data.id : undefined;
          if (!sessionID || !messageID || !callID) break;
          const existing = toolMetaByCallId.get(callID);
          toolMetaByCallId.delete(callID);
          const metadata =
            typeof data.metadata === "object" && data.metadata !== null
              ? (data.metadata as Record<string, unknown>)
              : {};
          const toolName = existing?.name ?? "tool";
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: callID,
                sessionID,
                messageID,
                callID,
                type: "tool",
                tool: toolName,
                state: {
                  status: "completed",
                  input: existing?.input ?? {},
                  output: extractToolOutputText(
                    data.content as ReadonlyArray<OpenCodeV2ToolContentItem> | undefined,
                  ),
                  title: typeof metadata.title === "string" ? metadata.title : toolName,
                  metadata,
                  time: { start: existing?.startedAt ?? created, end: created },
                },
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "session.tool.failed": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const messageID =
            typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined;
          const callID = typeof data.id === "string" ? data.id : undefined;
          if (!sessionID || !messageID || !callID) break;
          const existing = toolMetaByCallId.get(callID);
          toolMetaByCallId.delete(callID);
          const metadata =
            typeof data.metadata === "object" && data.metadata !== null
              ? (data.metadata as Record<string, unknown>)
              : {};
          const errorObj = data.error as OpenCodeV2StructuredError | undefined;
          yield {
            type: "message.part.updated",
            properties: {
              sessionID,
              part: {
                id: callID,
                sessionID,
                messageID,
                callID,
                type: "tool",
                tool: existing?.name ?? "tool",
                state: {
                  status: "error",
                  input: existing?.input ?? {},
                  error:
                    typeof errorObj?.message === "string" && errorObj.message.trim().length > 0
                      ? errorObj.message
                      : "Tool execution failed.",
                  metadata,
                  time: { start: existing?.startedAt ?? created, end: created },
                },
              },
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "permission.asked": {
          const id = typeof data.id === "string" ? data.id : undefined;
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const action = typeof data.action === "string" ? data.action : undefined;
          if (!id || !sessionID || !action) break;
          retainBounded(permissionSessionById, id, sessionID);
          const resources = Array.isArray(data.resources)
            ? data.resources.filter((value): value is string => typeof value === "string")
            : [];
          const save = Array.isArray(data.save)
            ? data.save.filter((value): value is string => typeof value === "string")
            : [];
          const metadata =
            typeof data.metadata === "object" && data.metadata !== null
              ? (data.metadata as Record<string, unknown>)
              : {};
          yield {
            type: "permission.asked",
            properties: {
              id,
              sessionID,
              permission: mapV2PermissionActionToV1(action),
              patterns: resources,
              always: save,
              metadata,
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "permission.replied": {
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          const requestID = typeof data.requestID === "string" ? data.requestID : undefined;
          const reply = data.reply;
          if (!sessionID || !requestID) break;
          permissionSessionById.delete(requestID);
          if (reply !== "once" && reply !== "always" && reply !== "reject") break;
          yield {
            type: "permission.replied",
            properties: { sessionID, requestID, reply },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "form.created": {
          const form =
            typeof data.form === "object" && data.form !== null
              ? (data.form as OpenCodeV2FormInfo)
              : undefined;
          if (!form?.id || !form.sessionID || !Array.isArray(form.fields)) break;
          const questions = mapV2FormFieldsToQuestions(form.fields);
          if (questions.length === 0) break;
          retainBounded(formMetaById, form.id, {
            sessionID: form.sessionID,
            fields: form.fields,
          });
          yield {
            type: "question.asked",
            properties: {
              id: form.id,
              sessionID: form.sessionID,
              questions,
            },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "form.replied": {
          const id = typeof data.id === "string" ? data.id : undefined;
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (!id || !sessionID) break;
          const meta = formMetaById.get(id);
          formMetaById.delete(id);
          const answerRecord =
            typeof data.answer === "object" && data.answer !== null
              ? (data.answer as Record<string, unknown>)
              : undefined;
          const answers = meta ? mapV2FormAnswerToQuestionAnswers(meta.fields, answerRecord) : [];
          yield {
            type: "question.replied",
            properties: { sessionID, requestID: id, answers },
          } as unknown as OpenCodeV1Event;
          break;
        }

        case "form.cancelled": {
          const id = typeof data.id === "string" ? data.id : undefined;
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (!id || !sessionID) break;
          formMetaById.delete(id);
          yield {
            type: "question.rejected",
            properties: { sessionID, requestID: id },
          } as unknown as OpenCodeV1Event;
          break;
        }

        default:
          break;
      }
    }
  }

  return {
    provider: {
      list: async (
        params?: { readonly directory?: string },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        const directory = params?.directory ?? defaultDirectory;
        const fetchInventory = async () =>
          Promise.all([
            requestJson<{ readonly data?: ReadonlyArray<OpenCodeV2ProviderInfo> }>({
              method: "GET",
              path: "/api/provider",
              query: { location: { directory } },
              signal: reqOptions?.signal,
            }),
            requestJson<{ readonly data?: ReadonlyArray<OpenCodeV2ModelInfo> }>({
              method: "GET",
              path: "/api/model",
              query: { location: { directory }, types: ["chat"] },
              signal: reqOptions?.signal,
            }),
          ]);
        let [providersRes, modelsRes] = await fetchInventory();
        if (
          (providersRes.data?.length ?? 0) === 0 &&
          (modelsRes.data?.length ?? 0) === 0 &&
          bootstrapTimeoutMs > 0
        ) {
          await waitForLocationBootstrap(directory, reqOptions?.signal);
          [providersRes, modelsRes] = await fetchInventory();
        }
        return {
          data: mapV2ProvidersAndModelsToV1({
            providers: providersRes.data ?? [],
            models: modelsRes.data ?? [],
          }),
        };
      },
    },
    app: {
      agents: async (
        params?: { readonly directory?: string },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        const directory = params?.directory ?? defaultDirectory;
        const res = await requestJson<{ readonly data?: ReadonlyArray<OpenCodeV2AgentInfo> }>({
          method: "GET",
          path: "/api/agent",
          query: { location: { directory } },
          signal: reqOptions?.signal,
        });
        return { data: mapV2AgentsToV1(res.data ?? []) };
      },
    },
    session: {
      // Include archived children. A fork can have another owner even if
      // it is hidden in the ordinary active-session listing.
      children: async (input: { sessionID: string }, options?: { signal?: AbortSignal }) => {
        const res = await requestJson<{ data: OpenCodeV2SessionInfo[] }>({
          method: "GET",
          path: "/api/session",
          query: { parentID: input.sessionID, limit: 1 },
          signal: options?.signal,
        });
        return { data: res.data.map(mapV2SessionToV1) };
      },
      delete: async (input: { sessionID: string }, options?: { signal?: AbortSignal }) => {
        await requestJson<void>({
          method: "DELETE",
          path: "/api/session/" + encodeURIComponent(input.sessionID),
          empty: true,
          signal: options?.signal,
        });
        return { data: true };
      },
      create: async (
        input?: {
          readonly title?: string;
          readonly permission?: PermissionRuleset;
        },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        const res = await requestJson<{ readonly data: OpenCodeV2SessionInfo }>({
          method: "POST",
          path: "/api/session",
          body: {
            ...(input?.title ? { title: input.title } : {}),
            location: { directory: defaultDirectory },
            ...(input?.permission
              ? { permissions: toOpenCodeV2PermissionRules(input.permission) }
              : {}),
          },
          signal: reqOptions?.signal,
        });
        return { data: mapV2SessionToV1(res.data) };
      },
      get: async (
        input: { readonly sessionID: string; readonly directory?: string },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        const res = await requestJson<{ readonly data: OpenCodeV2SessionInfo }>({
          method: "GET",
          path: `/api/session/${encodeURIComponent(input.sessionID)}`,
          signal: reqOptions?.signal,
        });
        return { data: mapV2SessionToV1(res.data) };
      },
      status: async (
        _input?: { readonly directory?: string },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        const res = await requestJson<{
          readonly data?: Record<string, { readonly type: string }>;
        }>({
          method: "GET",
          path: "/api/session/active",
          signal: reqOptions?.signal,
        });
        const mapped: Record<string, { readonly type: "busy" | "idle" | "retry" }> = {};
        for (const [sessionID, state] of Object.entries(res.data ?? {})) {
          if (state?.type === "running") {
            mapped[sessionID] = { type: "busy" };
          }
        }
        return { data: mapped };
      },
      update: async (
        input: {
          readonly sessionID: string;
          readonly directory?: string;
          readonly title?: string;
          readonly permission?: PermissionRuleset;
        },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        await requestJson<void>({
          method: "PATCH",
          path: `/api/session/${encodeURIComponent(input.sessionID)}`,
          body: {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.permission !== undefined
              ? { permissions: toOpenCodeV2PermissionRules(input.permission) }
              : {}),
          },
          empty: true,
          signal: reqOptions?.signal,
        });
        const refreshed = await requestJson<{ readonly data: OpenCodeV2SessionInfo }>({
          method: "GET",
          path: `/api/session/${encodeURIComponent(input.sessionID)}`,
          signal: reqOptions?.signal,
        });
        return { data: mapV2SessionToV1(refreshed.data) };
      },
      promptAsync: async (
        input: {
          readonly sessionID: string;
          readonly model?: { readonly providerID: string; readonly modelID: string };
          readonly agent?: string;
          readonly variant?: string;
          readonly parts: ReadonlyArray<{
            readonly type: string;
            readonly text?: string;
            readonly url?: string;
            readonly filename?: string;
          }>;
        },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        await syncSessionSelection({
          sessionID: input.sessionID,
          model: input.model,
          variant: input.variant,
          agent: input.agent,
          signal: reqOptions?.signal,
        });
        const { text, files } = extractPromptParts(input.parts);
        await requestJson<unknown>({
          method: "POST",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/prompt`,
          body: {
            text,
            ...(files.length > 0 ? { files } : {}),
          },
          signal: reqOptions?.signal,
        });
        return { data: undefined };
      },
      prompt: async (
        input: {
          readonly sessionID: string;
          readonly model?: { readonly providerID: string; readonly modelID: string };
          readonly agent?: string;
          readonly variant?: string;
          readonly parts: ReadonlyArray<{
            readonly type: string;
            readonly text?: string;
            readonly url?: string;
            readonly filename?: string;
          }>;
        },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        await syncSessionSelection({
          sessionID: input.sessionID,
          model: input.model,
          variant: input.variant,
          agent: input.agent,
          signal: reqOptions?.signal,
        });
        const { text, files } = extractPromptParts(input.parts);
        const generated = await requestJson<{
          readonly data?: {
            readonly text?: string | undefined;
            readonly tokens?: OpenCodeV2TokenUsage | undefined;
            readonly cost?: number | undefined;
          };
        }>({
          method: "POST",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/generate`,
          body: {
            prompt: text,
            ...(files.length > 0 ? { files } : {}),
          },
          signal: reqOptions?.signal,
        });
        // Non-Effect OpencodeClient Promise boundary: synthetic timestamp for synchronous /generate response.
        // @effect-diagnostics-next-line globalDate:off
        const created = Date.now();
        generatedMessageSeq += 1;
        const messageId = `v2-gen-${created}-${generatedMessageSeq}`;
        const outText = generated.data?.text ?? "";
        const tokens = generated.data?.tokens;
        const cost = generated.data?.cost;
        const resultParts: Array<Record<string, unknown>> = [];
        if (tokens) {
          resultParts.push({
            id: `${messageId}:step-finish`,
            messageID: messageId,
            sessionID: input.sessionID,
            type: "step-finish",
            tokens,
            ...(typeof cost === "number" ? { cost } : {}),
          });
        }
        if (outText.length > 0) {
          resultParts.push({ type: "text", text: outText });
        }
        return {
          data: {
            info: {
              id: messageId,
              sessionID: input.sessionID,
              role: "assistant",
              ...(input.model
                ? { providerID: input.model.providerID, modelID: input.model.modelID }
                : {}),
              time: { created },
              ...(tokens ? { tokens } : {}),
              ...(typeof cost === "number" ? { cost } : {}),
            },
            parts: resultParts as unknown as Array<Part>,
          },
        };
      },
      abort: async (
        input: { readonly sessionID: string },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        await requestJson<unknown>({
          method: "POST",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/interrupt`,
          signal: reqOptions?.signal,
        });
        return { data: true };
      },
      summarize: async (
        input: {
          readonly sessionID: string;
          readonly directory?: string;
          readonly providerID?: string;
          readonly modelID?: string;
        },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        if (input.providerID && input.modelID) {
          await syncSessionSelection({
            sessionID: input.sessionID,
            model: { providerID: input.providerID, modelID: input.modelID },
            signal: reqOptions?.signal,
          });
        }
        const sseController = new AbortController();
        const onOuterAbort = () => sseController.abort();
        if (reqOptions?.signal) {
          if (reqOptions.signal.aborted) {
            return { data: false };
          }
          reqOptions.signal.addEventListener("abort", onOuterAbort, { once: true });
        }
        try {
          const response = await openEventResponse(
            [
              "session.compaction.ended",
              "session.compaction.failed",
              "session.execution.interrupted",
              "session.execution.failed",
            ],
            sseController.signal,
          );
          try {
            await requestJson<unknown>({
              method: "POST",
              path: `/api/session/${encodeURIComponent(input.sessionID)}/compact`,
              body: {},
              signal: sseController.signal,
            });
          } catch (cause) {
            try {
              await response.body?.cancel();
            } catch {
              // Ignore body cancellation failures during error cleanup.
            }
            throw cause;
          }
          for await (const event of parseSseStream(response, { signal: sseController.signal })) {
            const eventSessionId =
              typeof event.data?.sessionID === "string" ? event.data.sessionID : undefined;
            if (eventSessionId === input.sessionID) {
              if (event.type === "session.compaction.ended") {
                return { data: true };
              }
              if (
                event.type === "session.compaction.failed" ||
                event.type === "session.execution.failed" ||
                event.type === "session.execution.interrupted"
              ) {
                return { data: false };
              }
            }
          }
          return { data: false };
        } finally {
          sseController.abort();
          reqOptions?.signal?.removeEventListener("abort", onOuterAbort);
        }
      },
      messages: async (
        input: { readonly sessionID: string },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        const messages = await fetchAllAscendingMessages(input.sessionID, reqOptions?.signal);
        const mapped = messages
          .map((message) => mapV2SessionMessageToV1(input.sessionID, message))
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        return { data: mapped };
      },
      revert: async (
        input: { readonly sessionID: string; readonly messageID?: string },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        const messages = await fetchAllAscendingMessages(input.sessionID, reqOptions?.signal);
        let stageMessageId: string | undefined;
        if (input.messageID === undefined) {
          stageMessageId = messages.find(
            (entry) => entry.type === "user" || entry.type === "assistant",
          )?.id;
        } else {
          const keptIndex = messages.findIndex((entry) => entry.id === input.messageID);
          if (keptIndex >= 0) {
            stageMessageId = messages
              .slice(keptIndex + 1)
              .find((entry) => entry.type === "user" || entry.type === "assistant")?.id;
          }
        }
        if (stageMessageId) {
          await requestJson<unknown>({
            method: "POST",
            path: `/api/session/${encodeURIComponent(input.sessionID)}/revert/stage`,
            body: { messageID: stageMessageId },
            signal: reqOptions?.signal,
          });
          await requestJson<void>({
            method: "POST",
            path: `/api/session/${encodeURIComponent(input.sessionID)}/revert/commit`,
            empty: true,
            signal: reqOptions?.signal,
          });
        }
        return { data: undefined };
      },
    },
    permission: {
      reply: async (
        input: { readonly requestID: string; readonly reply: "once" | "always" | "reject" },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        let sessionID = permissionSessionById.get(input.requestID);
        if (!sessionID) {
          const pending = await requestJson<{
            readonly data?: ReadonlyArray<{ readonly id: string; readonly sessionID: string }>;
          }>({
            method: "GET",
            path: "/api/permission/request",
            query: { location: { directory: defaultDirectory } },
            signal: reqOptions?.signal,
          });
          sessionID = pending.data?.find((entry) => entry.id === input.requestID)?.sessionID;
        }
        if (!sessionID) {
          throw makeHttpStatusError(404);
        }
        await requestJson<void>({
          method: "POST",
          path: `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(input.requestID)}/reply`,
          body: { decision: input.reply },
          empty: true,
          signal: reqOptions?.signal,
        });
        return { data: true };
      },
    },
    question: {
      reply: async (
        input: {
          readonly requestID: string;
          readonly answers: ReadonlyArray<ReadonlyArray<string>>;
        },
        reqOptions?: { readonly signal?: AbortSignal },
      ) => {
        let meta = formMetaById.get(input.requestID);
        if (!meta) {
          const pending = await requestJson<{
            readonly data?: ReadonlyArray<OpenCodeV2FormInfo>;
          }>({
            method: "GET",
            path: "/api/form",
            query: { location: { directory: defaultDirectory } },
            signal: reqOptions?.signal,
          });
          const found = pending.data?.find((entry) => entry.id === input.requestID);
          if (found) {
            meta = { sessionID: found.sessionID, fields: found.fields };
          }
        }
        if (!meta) {
          throw makeHttpStatusError(404);
        }
        const answer = mapQuestionAnswersToV2FormAnswer(meta.fields, input.answers);
        await requestJson<void>({
          method: "POST",
          path: `/api/session/${encodeURIComponent(meta.sessionID)}/form/${encodeURIComponent(input.requestID)}/reply`,
          body: { answer },
          empty: true,
          signal: reqOptions?.signal,
        });
        return { data: true };
      },
    },
    event: {
      subscribe: async (_params?: unknown, reqOptions?: { readonly signal?: AbortSignal }) => {
        const streamAbort = new AbortController();
        const outerSignal = reqOptions?.signal;
        const onOuterAbort = () => streamAbort.abort();
        if (outerSignal) {
          if (outerSignal.aborted) {
            streamAbort.abort();
          } else {
            outerSignal.addEventListener("abort", onOuterAbort, { once: true });
          }
        }
        let closing = false;
        let response: Response;
        try {
          response = await openEventResponse(undefined, streamAbort.signal);
        } catch (cause) {
          outerSignal?.removeEventListener("abort", onOuterAbort);
          throw cause;
        }
        const inner = translateEventStream(
          parseSseStream(response, {
            signal: streamAbort.signal,
            isClosing: () => closing,
          }),
        );
        const cleanup = () => {
          outerSignal?.removeEventListener("abort", onOuterAbort);
        };
        const stream: AsyncIterable<OpenCodeV1Event> = {
          [Symbol.asyncIterator]() {
            const innerIterator = inner[Symbol.asyncIterator]();
            return {
              next: async () => {
                try {
                  const result = await innerIterator.next();
                  if (result.done) cleanup();
                  return result;
                } catch (cause) {
                  cleanup();
                  throw cause;
                }
              },
              return: async () => {
                closing = true;
                streamAbort.abort();
                cleanup();
                if (typeof innerIterator.return === "function") {
                  await innerIterator.return(undefined);
                }
                return { value: undefined, done: true };
              },
              throw: async (error?: unknown) => {
                closing = true;
                streamAbort.abort();
                cleanup();
                if (typeof innerIterator.throw === "function") {
                  return await innerIterator.throw(error);
                }
                throw error;
              },
            };
          },
        };
        return { stream };
      },
    },
  } as unknown as OpencodeClient;
}
