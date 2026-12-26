// The capabilities probe creates and removes an empty temp directory as its cwd
// so the SDK subprocess never inherits a repository working directory.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFsPromises from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeOS from "node:os";

import {
  type ClaudeSettings,
  type ModelCapabilities,
  type ModelSelection,
  ProviderOptionDescriptor as ProviderOptionDescriptorSchema,
  ProviderDriverKind,
  ServerProviderModel as ServerProviderModelSchema,
  type ServerProviderModel,
  type ServerProviderProbePhaseDiagnostics,
  type ServerProviderSlashCommand,
} from "@cafecode/contracts";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/unstable/process";
import {
  createModelCapabilities,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  resolvePromptInjectedEffort,
} from "@cafecode/shared/model";
import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";
import {
  query as claudeQuery,
  type AccountInfo,
  type SlashCommand as ClaudeSlashCommand,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseGenericCliVersion,
  ProviderCommandExecutionError,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { makeClaudeQueryProcessObserver } from "../claudeQueryProcess.ts";
import {
  makeWindowsSafeCommand,
  WindowsCommandError,
  type WindowsCommandErrorReason,
} from "../windowsCommand.ts";
import { makeClaudeNonChatEnvironment } from "../Drivers/ClaudeHome.ts";
import {
  gateClaudeUltracodeCapabilities,
  normalizeClaudeNativeModels,
  reconcileClaudeModels,
  type ClaudeNativeModel,
} from "../claudeModelMetadata.ts";
import claudeModelCatalog from "./ClaudeModelCatalog.json" with { type: "json" };

const PROVIDER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_PRESENTATION = {
  displayName: "Claude",
} as const;

interface VersionedClaudeModel extends ServerProviderModel {
  readonly minimumClaudeCodeVersion?: string;
}

const decodeServerProviderModel = Schema.decodeUnknownSync(ServerProviderModelSchema);
const decodeProviderOptionDescriptor = Schema.decodeUnknownSync(ProviderOptionDescriptorSchema);

function decodeVersionedClaudeModel(raw: unknown): VersionedClaudeModel {
  const model = decodeServerProviderModel(raw);
  const minimumClaudeCodeVersion =
    raw && typeof raw === "object" && "minimumClaudeCodeVersion" in raw
      ? (raw as { readonly minimumClaudeCodeVersion?: unknown }).minimumClaudeCodeVersion
      : undefined;
  return typeof minimumClaudeCodeVersion === "string" && minimumClaudeCodeVersion.trim().length > 0
    ? { ...model, minimumClaudeCodeVersion: minimumClaudeCodeVersion.trim() }
    : model;
}

function decodeClaudeModelCatalog(raw: unknown) {
  if (!raw || typeof raw !== "object" || !("models" in raw)) {
    throw new Error("Claude model catalog must be an object with a models array.");
  }
  const catalog = raw as {
    readonly schemaVersion?: unknown;
    readonly sharedOptionDescriptors?: unknown;
    readonly models?: unknown;
  };
  if (catalog.schemaVersion !== 2) {
    throw new Error("Claude model catalog schemaVersion must be 2.");
  }
  const models = catalog.models;
  if (!Array.isArray(models)) {
    throw new Error("Claude model catalog models field must be an array.");
  }
  if (!Array.isArray(catalog.sharedOptionDescriptors)) {
    throw new Error("Claude model catalog sharedOptionDescriptors field must be an array.");
  }

  const sharedOptionDescriptors = catalog.sharedOptionDescriptors.map((descriptor) =>
    decodeProviderOptionDescriptor(descriptor),
  );
  const decodedModels = models.map((rawModel) => {
    const model = decodeVersionedClaudeModel(rawModel);
    const modelOptionDescriptors = model.capabilities?.optionDescriptors ?? [];
    // The catalog owns the shared presentation, but standing workflows need
    // xhigh-capable models. The executable version is qualified separately.
    const supportsXhigh = modelOptionDescriptors.some(
      (descriptor) =>
        descriptor.id === "effort" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === "xhigh"),
    );
    const optionDescriptors = [
      ...modelOptionDescriptors,
      ...sharedOptionDescriptors.filter(
        (descriptor) => descriptor.id !== "ultracode" || supportsXhigh,
      ),
    ];
    const optionIds = new Set<string>();
    for (const descriptor of optionDescriptors) {
      if (optionIds.has(descriptor.id)) {
        throw new Error(
          `Claude model catalog contains duplicate option descriptor '${descriptor.id}' for '${model.slug}'.`,
        );
      }
      optionIds.add(descriptor.id);
    }

    // Shared controls are decoded once but cloned into every model capability
    // so downstream selection code cannot mutate one model through another.
    return Object.assign({}, model, {
      capabilities: createModelCapabilities({ optionDescriptors }),
    });
  });
  return {
    sharedOptionDescriptors,
    models: decodedModels,
  };
}

// Catalog provenance for Opus 5.5: Claude Code's official model-config and
// fast-mode guides, verified 2026-09-23, require CLI 2.1.280, list low through
// max effort with Medium default, and specify native 1M context plus Fast.
// https://code.claude.com/docs/en/model-config
// Live initialization metadata still takes precedence over these fallbacks.
// Sonnet 5.5 requires CLI 2.1.284 and defaults to Medium in Claude Code
// (the direct API defaults to High). It supports all five concrete efforts,
// with native 1M context and no Fast mode or selectable 200K/[1m] variant.
// Leave its context selector absent, as for Sonnet 5: the CLI owns native
// context/compaction resolution and its live usage supplies the actual window.
// Haiku 5.5 (verified 2026-10-11 against the same official model-config guide)
// requires CLI 2.1.293 and also supports five efforts with Medium default.
// Its 1M window is native, not an optional [1m] variant, so it likewise has no
// context selector or legacy thinking Boolean. The API's 128K output ceiling
// is independent of the user's native CLI response budget and is not a reason
// to silently raise that budget. Live discovery still controls availability
// and can narrow these fallback options for an account or deployment.
// Fable 5.2 (verified 2026-11-10) requires CLI 2.1.321. Claude Code uses
// Medium effort by default, distinct from the direct API's High default:
// https://code.claude.com/docs/en/model-config
// Its five concrete efforts, always-on adaptive thinking and fixed native 1M
// window do not introduce a thinking-off control or legacy Ultrathink prefix.
// https://code.claude.com/docs/en/fast-mode also qualifies Fast; its catalog
// Boolean defaults Off so ordinary composer dispatch explicitly preserves
// Standard instead of inheriting an unrelated native Fast setting. Explicit
// user choices and live native capability narrowing remain authoritative.
// Opus 5.6 and Sonnet 5.6 (verified 2026-12-21) require CLI 2.1.354 and
// default to Medium with all five concrete efforts and native 1M context:
// https://code.claude.com/docs/en/model-config
// Opus 5.6's Fast Boolean defaults Off, as for Fable 5.2, so ordinary dispatch
// sends an explicit Standard. On the Anthropic API, including subscriptions,
// Fast is not generally available for Opus 5.6, and with Fast on Claude Code
// runs Opus 5.5 instead (https://code.claude.com/docs/en/fast-mode); omitting
// the setting would let a persisted native Fast choice swap the model. Native
// supportsFastMode=false still removes the toggle where it is unavailable.
// Sonnet 5.6 has no Fast mode and, like Sonnet 5.5, no context selector. Opus 5.6 is listed after
// Opus 5.5 so it does not become the first built-in fallback: it requires
// 30-day data retention, and Enterprise keeps Opus 5.5 as its default.
const DECODED_CLAUDE_MODEL_CATALOG = decodeClaudeModelCatalog(claudeModelCatalog);
const VERSIONED_BUILT_IN_MODELS = DECODED_CLAUDE_MODEL_CATALOG.models;
const BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = VERSIONED_BUILT_IN_MODELS.map(
  ({ minimumClaudeCodeVersion: _minimumClaudeCodeVersion, ...model }) => model,
);
const DEFAULT_CLAUDE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  // Output style and SDK progress policy are provider-wide controls, so keep
  // them available even when a user enters a custom Claude model slug.
  optionDescriptors: DECODED_CLAUDE_MODEL_CATALOG.sharedOptionDescriptors.filter(
    (descriptor) => descriptor.id !== "ultracode",
  ),
});

function isClaudeModelSupportedByVersion(
  model: VersionedClaudeModel,
  version: string | null | undefined,
): boolean {
  if (!model.minimumClaudeCodeVersion) return true;
  // A generic semver sort deliberately orders malformed strings lexically.
  // That is not native capability evidence: "unknown" sorts above a release,
  // and a later prerelease has not qualified the published model's control
  // contract. Admit only bounded canonical stable versions observed by the
  // existing executable probe; imported SDK versions never fill this gap.
  if (
    typeof version !== "string" ||
    version.length > 64 ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
  )
    return false;
  const parsed = parseSemver(version);
  return (
    parsed !== null &&
    [parsed.major, parsed.minor, parsed.patch].every(Number.isSafeInteger) &&
    compareSemverVersions(version, model.minimumClaudeCodeVersion) >= 0
  );
}

export function getBuiltInClaudeModelsForVersion(
  version: string | null | undefined,
): ReadonlyArray<ServerProviderModel> {
  return VERSIONED_BUILT_IN_MODELS.filter((model) =>
    isClaudeModelSupportedByVersion(model, version),
  ).map(({ minimumClaudeCodeVersion: _minimumClaudeCodeVersion, ...model }) => ({
    ...model,
    capabilities: model.capabilities
      ? gateClaudeUltracodeCapabilities(model.capabilities, version)
      : model.capabilities,
  }));
}

export function formatClaudeModelUpgradeMessage(version: string | null): string | undefined {
  const unavailableModel = VERSIONED_BUILT_IN_MODELS.find(
    (model) => !isClaudeModelSupportedByVersion(model, version),
  );
  if (!unavailableModel?.minimumClaudeCodeVersion) {
    return undefined;
  }
  const versionLabel = version ? `v${version}` : "the installed version";
  return `Claude Code ${versionLabel} is too old for ${unavailableModel.name}. Upgrade to v${unavailableModel.minimumClaudeCodeVersion} or newer to access it.`;
}

export function getClaudeModelCapabilities(model: string | null | undefined): ModelCapabilities {
  const slug = model?.trim();
  return (
    BUILT_IN_MODELS.find((candidate) => candidate.slug === slug)?.capabilities ??
    DEFAULT_CLAUDE_MODEL_CAPABILITIES
  );
}

export function resolveClaudeEffort(
  caps: ModelCapabilities,
  raw: string | null | undefined,
): string | undefined {
  const descriptors = getProviderOptionDescriptors({
    caps,
    ...(raw ? { selections: [{ id: "effort", value: raw }] } : {}),
  });
  const effortDescriptor = descriptors.find((descriptor) => descriptor.id === "effort");
  const value = getProviderOptionCurrentValue(effortDescriptor);
  return typeof value === "string" ? value : undefined;
}

export function resolveClaudeContextWindowOption(
  modelSelection: ModelSelection | null | undefined,
): "200k" | "1m" | undefined {
  const caps = getClaudeModelCapabilities(modelSelection?.model);
  const descriptors = getProviderOptionDescriptors({
    caps,
    selections: modelSelection?.options,
  });
  const contextWindowDescriptor = descriptors.find(
    (descriptor) => descriptor.id === "contextWindow",
  );
  const value = getProviderOptionCurrentValue(contextWindowDescriptor);
  return value === "200k" || value === "1m" ? value : undefined;
}

export function resolveClaudeSelectedContextWindowTokens(
  modelSelection: ModelSelection | null | undefined,
): number | undefined {
  switch (resolveClaudeContextWindowOption(modelSelection)) {
    case "200k":
      return 200_000;
    case "1m":
      return 1_000_000;
    default:
      return undefined;
  }
}

/**
 * Resolve the CLI effort for a live Claude session.
 *
 * Prompt-injected effort selections (`ultrathink`) are a keyword nudge
 * layered on top of the CLI's real effort scale — upstream Claude Code
 * detects `\bultrathink\b` in the prompt and injects a deeper-reasoning
 * reminder without touching `--effort`. Cafe presents Ultrathink as the top
 * tier, so a session started with it runs at the model's highest concrete
 * effort (catalog options are ordered lowest → highest: `max` where the
 * model has it, otherwise its top option) in addition to the prompt prefix,
 * instead of silently falling back to the default. Background text
 * generation keeps using {@link resolveClaudeEffort} so titles and commit
 * messages don't pay max-effort latency.
 */
export function resolveClaudeSessionEffort(
  caps: ModelCapabilities,
  raw: string | null | undefined,
): string | undefined {
  const promptInjected = resolvePromptInjectedEffort(caps, raw);
  if (!promptInjected) {
    return resolveClaudeEffort(caps, raw);
  }
  const descriptors = getProviderOptionDescriptors({ caps });
  const effortDescriptor = descriptors.find((descriptor) => descriptor.id === "effort");
  if (effortDescriptor?.type === "select") {
    const highestConcreteEffort = effortDescriptor.options.findLast(
      (option) => !effortDescriptor.promptInjectedValues?.includes(option.id),
    )?.id;
    if (highestConcreteEffort) {
      return highestConcreteEffort;
    }
  }
  return resolveClaudeEffort(caps, raw);
}

/**
 * Normalize a resolved Claude effort value into one suitable for the Claude
 * CLI's `--effort` flag.
 *
 * Mirrors the mapping used when invoking the Claude Agent SDK
 * ({@link getEffectiveClaudeAgentEffort} in ClaudeAdapter): `xhigh` is passed
 * through for Claude Code versions that expose it, and `"ultrathink"` is
 * filtered out because it is a prompt-prefix mode rather than a CLI-effort
 * value. Returns `undefined` when no flag should be passed.
 */
export function normalizeClaudeCliEffort(effort: string | null | undefined): string | undefined {
  if (!effort || effort === "ultrathink") {
    return undefined;
  }
  return effort;
}

export function resolveClaudeApiModelId(modelSelection: ModelSelection): string {
  switch (resolveClaudeContextWindowOption(modelSelection)) {
    case "1m":
      return `${modelSelection.model}[1m]`;
    default:
      return modelSelection.model;
  }
}

function toTitleCaseWords(value: string): string {
  return value
    .split(/[\s_-]+/g)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function claudeSubscriptionLabel(subscriptionType: string | undefined): string | undefined {
  const normalized = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;

  switch (normalized) {
    case "claudemaxsubscription":
      return "Max";
    case "claudemax5xsubscription":
      return "Max 5x";
    case "claudemax20xsubscription":
      return "Max 20x";
    case "claudeenterprisesubscription":
      return "Enterprise";
    case "claudeteamsubscription":
      return "Team";
    case "claudeprosubscription":
      return "Pro";
    case "claudefreesubscription":
      return "Free";
    case "max":
    case "maxplan":
      return "Max";
    case "max5":
      return "Max 5x";
    case "max20":
      return "Max 20x";
    case "enterprise":
      return "Enterprise";
    case "team":
      return "Team";
    case "pro":
      return "Pro";
    case "free":
      return "Free";
    default:
      return toTitleCaseWords(subscriptionType!);
  }
}

function normalizeClaudeAuthMethod(authMethod: string | undefined): string | undefined {
  const normalized = authMethod?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;
  if (
    normalized === "apikey" ||
    normalized === "anthropicapikey" ||
    normalized === "anthropicauthtoken"
  ) {
    return "apiKey";
  }
  return undefined;
}

export function formatClaudeSubscriptionAuthLabel(subscriptionType: string): string {
  const subscriptionLabel =
    claudeSubscriptionLabel(subscriptionType) ?? toTitleCaseWords(subscriptionType);
  const normalized = subscriptionLabel.toLowerCase().replace(/[\s_-]+/g, "");

  if (normalized.startsWith("claude") && normalized.endsWith("subscription")) {
    return subscriptionLabel;
  }
  if (normalized.startsWith("claude")) {
    return `${subscriptionLabel} Subscription`;
  }
  if (normalized.endsWith("subscription")) {
    return `Claude ${subscriptionLabel}`;
  }
  return `Claude ${subscriptionLabel} Subscription`;
}

function claudeAuthMetadata(input: {
  readonly subscriptionType: string | undefined;
  readonly authMethod: string | undefined;
}): { readonly type: string; readonly label: string } | undefined {
  if (normalizeClaudeAuthMethod(input.authMethod) === "apiKey") {
    return {
      type: "apiKey",
      label: "Claude API Key",
    };
  }

  if (input.subscriptionType) {
    return {
      type: input.subscriptionType,
      label: formatClaudeSubscriptionAuthLabel(input.subscriptionType),
    };
  }

  return undefined;
}

// ── SDK capability probe ────────────────────────────────────────────

const CAPABILITIES_PROBE_TIMEOUT_MS = 8_000;

function nonEmptyProbeString(value: string): string | undefined {
  const candidate = value.trim();
  return candidate ? candidate : undefined;
}

type ClaudeCapabilitiesProbe = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource?: string | undefined;
  readonly apiProvider?: AccountInfo["apiProvider"];
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly models?: ReadonlyArray<ClaudeNativeModel> | undefined;
};

export type ClaudeCapabilitiesResult =
  | { readonly kind: "success"; readonly capabilities: ClaudeCapabilitiesProbe }
  | { readonly kind: "timeout" }
  | { readonly kind: "error" };

function parseClaudeInitializationCommands(
  commands: ReadonlyArray<ClaudeSlashCommand> | undefined,
): ReadonlyArray<ServerProviderSlashCommand> {
  return dedupeSlashCommands(
    (commands ?? []).flatMap((command) => {
      const name = nonEmptyProbeString(command.name);
      if (!name) {
        return [];
      }

      const description = nonEmptyProbeString(command.description);
      const argumentHint = nonEmptyProbeString(command.argumentHint);

      return [
        {
          name,
          ...(description ? { description } : {}),
          ...(argumentHint ? { input: { hint: argumentHint } } : {}),
        } satisfies ServerProviderSlashCommand,
      ];
    }),
  );
}

function dedupeSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commandsByName = new Map<string, ServerProviderSlashCommand>();

  for (const command of commands) {
    const name = nonEmptyProbeString(command.name);
    if (!name) {
      continue;
    }

    const key = name.toLowerCase();
    const existing = commandsByName.get(key);
    if (!existing) {
      commandsByName.set(key, {
        ...command,
        name,
      });
      continue;
    }

    commandsByName.set(key, {
      ...existing,
      ...(existing.description
        ? {}
        : command.description
          ? { description: command.description }
          : {}),
      ...(existing.input?.hint
        ? {}
        : command.input?.hint
          ? { input: { hint: command.input.hint } }
          : {}),
    });
  }

  return [...commandsByName.values()];
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

const CAPABILITIES_PROBE_RETIREMENT_TIMEOUT_MS = 1_000;

class ClaudeCommandPreparationError extends Data.TaggedError("ClaudeCommandPreparationError")<{
  readonly message: string;
  readonly reason: WindowsCommandErrorReason;
}> {}

/**
 * Probe account information by spawning a lightweight Claude Agent SDK
 * session and reading the initialization result.
 *
 * We pass a never-yielding AsyncIterable as the prompt so that no user
 * message is ever written to the subprocess stdin. This means the Claude
 * Code subprocess completes its local initialization IPC (returning
 * account info and slash commands) but never starts an API request to
 * Anthropic. We read the init data and then abort the subprocess.
 *
 * Keep the deadline separate from SDK errors and a completed handshake
 * with no account data. Only the deadline permits bounded status retention.
 */
const probeClaudeCapabilities = (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.Effect<ClaudeCapabilitiesResult, never, Path.Path> => {
  const abort = new AbortController();
  const processObserver = makeClaudeQueryProcessObserver(() => {});
  let activeQuery: ReturnType<typeof claudeQuery> | undefined;
  return Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeEnvironment = yield* makeClaudeNonChatEnvironment(claudeSettings, environment);
      const probeCwd = yield* Effect.acquireRelease(
        Effect.tryPromise(() =>
          NodeFsPromises.mkdtemp(path.join(NodeOS.tmpdir(), "cafecode-claude-probe-")),
        ),
        (dir) =>
          Effect.tryPromise(() => NodeFsPromises.rm(dir, { recursive: true, force: true })).pipe(
            Effect.ignore,
          ),
      );
      return yield* Effect.tryPromise(async () => {
        const q = claudeQuery({
          // Never yield — we only need initialization data, not a conversation.
          // This prevents any prompt from reaching the Anthropic API.
          // oxlint-disable-next-line require-yield
          prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
            await waitForAbortSignal(abort.signal);
          })(),
          options: {
            persistSession: false,
            pathToClaudeCodeExecutable: claudeSettings.binaryPath,
            abortController: abort,
            cwd: probeCwd,
            // Keep "user" so user-level auth (env / apiKeyHelper) and model
            // settings remain active while never loading project/local settings.
            settingSources: ["user"],
            settings: { disableAllHooks: true },
            settingsDelivery: "argv",
            strictMcpConfig: true,
            mcpServers: {},
            allowedTools: [],
            env: claudeEnvironment,
            stderr: () => {},
            spawnClaudeCodeProcess: processObserver.spawnClaudeCodeProcess,
          },
        });
        activeQuery = q;
        const init = await q.initializationResult();
        const account = init.account;
        return {
          email: account?.email,
          subscriptionType: account?.subscriptionType,
          tokenSource: account?.tokenSource,
          apiKeySource: account?.apiKeySource,
          apiProvider: account?.apiProvider,
          slashCommands: parseClaudeInitializationCommands(init.commands),
          models: normalizeClaudeNativeModels(init.models),
        } satisfies ClaudeCapabilitiesProbe;
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            if (!abort.signal.aborted) abort.abort();
            yield* Effect.sync(() => {
              activeQuery?.close();
            }).pipe(Effect.ignore);
            yield* Effect.tryPromise(() => processObserver.waitForSpawnedHandleExit()).pipe(
              Effect.timeoutOption(CAPABILITIES_PROBE_RETIREMENT_TIMEOUT_MS),
              Effect.ignore,
            );
          }),
        ),
      );
    }),
  ).pipe(
    Effect.timeoutOption(CAPABILITIES_PROBE_TIMEOUT_MS),
    Effect.result,
    Effect.map((result): ClaudeCapabilitiesResult => {
      if (Result.isFailure(result)) return { kind: "error" };
      return Option.isSome(result.success)
        ? { kind: "success", capabilities: result.success.value }
        : { kind: "timeout" };
    }),
  );
};

const runClaudeCommand = Effect.fn("runClaudeCommand")(function* (
  claudeSettings: ClaudeSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  const claudeEnvironment = yield* makeClaudeNonChatEnvironment(claudeSettings, environment);
  const command = yield* Effect.try({
    try: () =>
      makeWindowsSafeCommand(
        claudeSettings.binaryPath,
        [...args],
        {
          env: claudeEnvironment,
        },
        platform,
      ),
    catch: (cause) =>
      cause instanceof WindowsCommandError
        ? new ClaudeCommandPreparationError({
            reason: cause.reason,
            message:
              cause.reason === "not-found"
                ? `spawn ${claudeSettings.binaryPath} ENOENT`
                : cause.message,
          })
        : new ProviderCommandExecutionError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
  });
  return yield* spawnAndCollect(claudeSettings.binaryPath, command);
});

export const checkClaudeProviderStatus = Effect.fn("checkClaudeProviderStatus")(function* (
  claudeSettings: ClaudeSettings,
  resolveCapabilities?: (
    claudeSettings: ClaudeSettings,
    version: string | null,
  ) => Effect.Effect<ClaudeCapabilitiesResult>,
  environment: NodeJS.ProcessEnv = process.env,
  // Neither the capabilities probe (never sends an authenticated request) nor
  // `claude auth status` (reads local credential material only) can detect an
  // expired/revoked credential — both can report a logged-in state while real
  // turns fail authentication. The owning driver observes typed auth failures
  // at turn time through the adapter and feeds the result back here.
  resolveAuthFailure?: Effect.Effect<boolean>,
  platform: NodeJS.Platform = process.platform,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const allModels = providerModelsFromSettings(
    BUILT_IN_MODELS,
    PROVIDER,
    claudeSettings.customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  );

  if (!claudeSettings.enabled) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: false,
      checkedAt,
      models: allModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude is disabled in Cafe Code settings.",
      },
    });
  }

  const [versionDuration, versionProbe] = yield* runClaudeCommand(
    claudeSettings,
    ["--version"],
    environment,
    platform,
  ).pipe(Effect.timeoutOption(DEFAULT_TIMEOUT_MS), Effect.result, Effect.timed);
  const phases: ServerProviderProbePhaseDiagnostics[] = [
    {
      phase: "version",
      outcome: Result.isFailure(versionProbe)
        ? "error"
        : Option.isNone(versionProbe.success)
          ? "timeout"
          : versionProbe.success.value.code === 0
            ? "success"
            : "error",
      durationMs: Math.max(0, Math.floor(Duration.toMillis(versionDuration))),
    },
  ];

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    const preparationRefused =
      error._tag === "ClaudeCommandPreparationError" && error.reason === "invalid";
    const missing =
      (error._tag === "ClaudeCommandPreparationError" && error.reason === "not-found") ||
      isCommandMissingCause(error);
    const missingMessage =
      claudeSettings.runtimeSource === "bundled"
        ? "Cafe Code bundled Claude runtime is not installed or not configured."
        : "Claude Agent CLI (`claude`) is not installed or not on PATH.";
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: !preparationRefused && !missing,
        phases,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        // Spawn errors can contain the executable path or launcher output.
        message: missing
          ? missingMessage
          : "Claude Agent CLI command availability could not be verified. Check the binary selected in provider settings.",
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        phases,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Claude Agent CLI is installed but failed to run. Timed out while running command.",
      },
    });
  }

  const version = versionProbe.success.value;
  if (version.code !== 0) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        phases,
        // A failed launcher can print dependency versions or private output.
        // Only a successful --version result can establish native capability
        // evidence; keep failed output out of both status and repair guidance.
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Claude Agent CLI is installed but failed to run. Check its installation and the binary selected in provider settings.",
      },
    });
  }
  const parsedVersion = parseGenericCliVersion(`${version.stdout}\n${version.stderr}`);

  const models = providerModelsFromSettings(
    getBuiltInClaudeModelsForVersion(parsedVersion),
    PROVIDER,
    claudeSettings.customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  );
  const modelUpgradeMessage = formatClaudeModelUpgradeMessage(parsedVersion);

  const authFailureSeen = resolveAuthFailure !== undefined && (yield* resolveAuthFailure);
  const [loginDuration, result] = yield* Effect.timed(
    !authFailureSeen && resolveCapabilities
      ? resolveCapabilities(claudeSettings, parsedVersion)
      : Effect.succeed(undefined),
  );
  phases.push({
    phase: "login-status",
    outcome: result?.kind ?? "skipped",
    durationMs: Math.max(0, Math.floor(Duration.toMillis(loginDuration))),
  });
  // A shared snapshot refresh may already be awaiting initialization when a
  // real turn fails. Recheck before publication so that local metadata cannot
  // overwrite that newer authentication failure.
  if (authFailureSeen || (resolveAuthFailure !== undefined && (yield* resolveAuthFailure))) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        phases,
        auth: { status: "unauthenticated" },
        message:
          "Claude reported an authentication failure. Sign in from Settings or run `claude auth login` in a terminal, then refresh Claude.",
      },
    });
  }

  if (result?.kind !== "success") {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      probe: {
        installed: true,
        version: parsedVersion,
        phases,
        status: "warning",
        auth: { status: "unknown" },
        message:
          result?.kind === "timeout"
            ? "The Claude sign-in check timed out."
            : "Could not complete the Claude sign-in check.",
      },
    });
  }

  // Initialization is local IPC and also succeeds while signed out. Only
  // reported login material can establish local authentication; a first-party
  // `none` token source overrides old account labels. External backends own
  // their authentication independently of Claude's OAuth login.
  const { capabilities } = result;
  const tokenSource = capabilities.tokenSource?.trim();
  const apiKeySource = capabilities.apiKeySource?.trim();
  const hasApiKey = Boolean(apiKeySource && apiKeySource !== "none");
  const externalAuth =
    capabilities.apiProvider !== undefined && capabilities.apiProvider !== "firstParty";
  let authStatus: "authenticated" | "unauthenticated" | "unknown" = "unknown";
  if (!externalAuth) {
    if (hasApiKey) {
      authStatus = "authenticated";
    } else if (tokenSource === "none") {
      if (capabilities.apiProvider === "firstParty") authStatus = "unauthenticated";
    } else if (tokenSource || capabilities.email?.trim() || capabilities.subscriptionType?.trim()) {
      authStatus = "authenticated";
    }
  }
  const authMetadata = claudeAuthMetadata({
    subscriptionType: capabilities.subscriptionType,
    authMethod: hasApiKey ? "apiKey" : capabilities.tokenSource,
  });
  return buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: claudeSettings.enabled,
    checkedAt,
    models: reconcileClaudeModels(
      models,
      capabilities.models,
      DEFAULT_CLAUDE_MODEL_CAPABILITIES,
    ).map((model) => ({
      ...model,
      capabilities: model.capabilities
        ? gateClaudeUltracodeCapabilities(model.capabilities, parsedVersion)
        : model.capabilities,
    })),
    slashCommands: dedupeSlashCommands(capabilities.slashCommands),
    probe: {
      installed: true,
      version: parsedVersion,
      phases,
      status:
        authStatus === "unauthenticated"
          ? "error"
          : authStatus === "unknown" && !externalAuth
            ? "warning"
            : "ready",
      auth: {
        status: authStatus,
        ...(authStatus === "authenticated"
          ? {
              ...(capabilities.email ? { email: capabilities.email } : {}),
              ...(authMetadata ? authMetadata : {}),
            }
          : {}),
      },
      ...(authStatus === "unauthenticated"
        ? {
            message:
              "Claude is not signed in. Sign in from Settings or run `claude auth login` in a terminal, then refresh Claude.",
          }
        : authStatus === "unknown" && !externalAuth
          ? { message: "Could not verify Claude authentication status from initialization result." }
          : modelUpgradeMessage
            ? { message: modelUpgradeMessage }
            : {}),
    },
  });
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const makePendingClaudeProvider = (
  claudeSettings: ClaudeSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* nowIso;
    const models = providerModelsFromSettings(
      BUILT_IN_MODELS,
      PROVIDER,
      claudeSettings.customModels,
      DEFAULT_CLAUDE_MODEL_CAPABILITIES,
    );

    if (!claudeSettings.enabled) {
      return buildServerProvider({
        presentation: CLAUDE_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Claude is disabled in Cafe Code settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude provider status has not been checked in this session yet.",
      },
    });
  });

export { probeClaudeCapabilities };
