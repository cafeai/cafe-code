import {
  type GrokSettings,
  type ModelCapabilities,
  ProviderDriverKind,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ServerProviderModel,
} from "@cafecode/contracts";
import { createModelCapabilities } from "@cafecode/shared/model";
import { compareSemverVersions } from "@cafecode/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as EffectAcpErrors from "effect-acp/errors";
import * as EffectAcpSchema from "effect-acp/schema";
import { collectUint8StreamText } from "../../stream/collectUint8StreamText.ts";

import {
  buildServerProvider,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { parseGrokAccountRateLimitsPayload } from "../grokAccountUsage.ts";
import {
  GrokPermissionMode,
  GrokSandboxProfile,
  GrokSandboxStartupError,
  makeGrokAcpRuntime,
  readGrokAcpModelMetadata,
  readGrokAuthenticateMetadata,
  requestGrokExtension,
  resolveGrokAcpBaseModelId,
  resolveGrokHome,
} from "../acp/GrokAcpSupport.ts";

const PROVIDER = ProviderDriverKind.make("grok");
const GROK_PRESENTATION = {
  displayName: "Grok Build",
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const MINIMUM_GROK_VERSION = "1.0.4";
const VERSION_PROBE_TIMEOUT_MS = 4_000;
const GROK_ACP_PROBE_TIMEOUT_MS = 15_000;
// Optional catalog discovery shares the normal probe deadline. Leave room for
// the one-second native session close and for the event stream to drain.
const GROK_CATALOG_TIMEOUT_MS = 3_000;
const GROK_PROBE_CLEANUP_RESERVE_MS = 1_500;
const GROK_WINDOWS_INITIALIZE_TIMEOUT_MS = 60_000;
const GROK_INSPECT_TIMEOUT_MS = 8_000;
const GROK_INSPECT_MAX_BYTES = 2 * 1024 * 1024;

const GROK_OWNERSHIP_COMMANDS = new Set([
  "always-approve",
  "auto",
  "effort",
  "exit",
  "goal",
  "load",
  "model",
  "new",
  "plan",
  "quit",
  "resume",
  "rewind",
]);

// Grok 1.0.116 also advertises commands in initialize._meta. This is a
// fallback for discovery only. Keep interactive/session controls out of the
// composer and admit only known prompt commands from the pre-auth catalogue.
// Validated session updates still use the ordinary ACP command pipeline.
const GROK_INITIAL_COMMANDS = new Set([
  "compact",
  "context",
  "session-info",
  "deep-research",
  "workflow",
]);
const isAvailableCommand = Schema.is(EffectAcpSchema.AvailableCommand);

function initialGrokCommands(response: EffectAcpSchema.InitializeResponse) {
  const commands = response._meta?.availableCommands;
  if (!Array.isArray(commands) || commands.length > 256) return [];
  return commands.flatMap((command) => {
    if (!isAvailableCommand(command) || !GROK_INITIAL_COMMANDS.has(command.name)) return [];
    return [
      {
        name: command.name,
        description: command.description,
        ...(command.input ? { input: { hint: command.input.hint } } : {}),
      },
    ];
  });
}

export function grokSlashCommandsFromAcp(
  commands: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly input?: { readonly hint: string };
  }>,
  excludedSkillNames?: ReadonlySet<string>,
): ReadonlyArray<ServerProviderSlashCommand> {
  // A live catalogue supersedes initialization, including an empty update.
  // Apply the same display limits to both. Only an admitted entry reserves
  // its name, so a malformed hint cannot shadow a later valid command.
  if (commands.length > 256) return [];
  const seen = new Set<string>();
  return commands.flatMap((command) => {
    if (
      command.name.length > 128 ||
      (command.description?.length ?? 0) > 512 ||
      (command.input?.hint.length ?? 0) > 256
    )
      return [];
    const name = command.name.trim().replace(/^\/+/, "");
    const lower = name.toLowerCase();
    const description = command.description?.trim();
    const hint = command.input?.hint.trim();
    if (
      !name ||
      /[\s/\\\p{Cc}\p{Cf}]/u.test(name) ||
      /[\p{Cc}\p{Bidi_Control}]/u.test((description ?? "") + (hint ?? "")) ||
      seen.has(lower) ||
      GROK_OWNERSHIP_COMMANDS.has(lower) ||
      excludedSkillNames?.has(lower)
    ) {
      return [];
    }
    seen.add(lower);
    return [
      {
        name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseGrokInspectSkills(
  rawJson: string,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson) as unknown;
  } catch {
    return [];
  }
  if (!isRecord(decoded) || !Array.isArray(decoded.skills)) return [];
  const seen = new Set<string>();
  return decoded.skills.flatMap((candidate) => {
    if (!isRecord(candidate) || candidate.userInvocable !== true) return [];
    const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
    const description =
      typeof candidate.description === "string" ? candidate.description.trim() : "";
    const source = isRecord(candidate.source) ? candidate.source : undefined;
    const skillPath = typeof source?.path === "string" ? source.path.trim() : "";
    if (!name || !skillPath || seen.has(name)) return [];
    seen.add(name);
    return [
      {
        name,
        ...(description ? { description, shortDescription: description } : {}),
        path: skillPath,
        scope: skillPath.startsWith(cwd) ? "project" : "user",
        enabled: true,
        displayName: name,
      },
    ];
  });
}

const discoverGrokSkills = (settings: GrokSettings, cwd: string, environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = settings.binaryPath || "grok";
    const { envOverride } = resolveGrokHome({
      homePath: settings.homePath,
      environment,
    });
    const child = yield* spawner.spawn(
      ChildProcess.make(command, ["--no-auto-update", "inspect", "--json"], {
        cwd,
        env: {
          ...environment,
          ...(envOverride ? { GROK_HOME: envOverride } : {}),
        },
        extendEnv: true,
        shell: false,
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: GROK_INSPECT_MAX_BYTES }),
        child.exitCode.pipe(Effect.map(Number)),
        // Always drain stderr, but never retain or log it because provider
        // diagnostics can contain paths and user configuration.
        Stream.runDrain(child.stderr),
      ],
      { concurrency: "unbounded" },
    );
    return exitCode === 0 && !stdout.truncated ? parseGrokInspectSkills(stdout.text, cwd) : [];
  }).pipe(Effect.scoped);

function buildGrokModelCapabilities(
  model: EffectAcpSchema.ModelInfo,
  promptCapabilities?: EffectAcpSchema.PromptCapabilities | null,
): ModelCapabilities {
  const metadata = readGrokAcpModelMetadata(model);
  return createModelCapabilities({
    inputModalities: promptCapabilities?.image === true ? ["text", "image"] : ["text"],
    supportsAutoMode: true,
    optionDescriptors:
      metadata.reasoningEfforts.length > 0
        ? [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              options: metadata.reasoningEfforts.map((effort) => ({
                id: effort.value,
                label: effort.label,
                ...(effort.description ? { description: effort.description } : {}),
                ...(effort.isDefault ? { isDefault: true } : {}),
              })),
              ...(metadata.reasoningEffort ? { currentValue: metadata.reasoningEffort } : {}),
            },
          ]
        : [],
  });
}

const GROK_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "grok-build",
    name: "Grok Build",
    isCustom: false,
    capabilities: EMPTY_CAPABILITIES,
  },
];

function grokModelsFromSettings(
  customModels: ReadonlyArray<string> | undefined,
  builtInModels: ReadonlyArray<ServerProviderModel> = GROK_BUILT_IN_MODELS,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    builtInModels,
    PROVIDER,
    customModels ?? [],
    EMPTY_CAPABILITIES,
  );
}

const isSessionModelState = Schema.is(EffectAcpSchema.SessionModelState);

/**
 * The same authenticated child that opened the probe can finish fetching its
 * account catalog after session/new. Grok's own `models` command waits for it
 * through x.ai/models/list. The extension has a second result/error envelope
 * inside JSON-RPC. An error must win even if a result accompanies it.
 */
function parseGrokModelCatalog(payload: unknown): EffectAcpSchema.SessionModelState | undefined {
  if (
    typeof payload !== "object" ||
    payload === null ||
    ("error" in payload && payload.error != null) ||
    !("result" in payload)
  )
    return undefined;
  const state = payload.result;
  // Bound the untyped extension before walking its entries. Never synthesize
  // an entitlement from the subscription label or a model's display name.
  if (
    typeof state !== "object" ||
    state === null ||
    !("availableModels" in state) ||
    !Array.isArray(state.availableModels) ||
    state.availableModels.length > 256 ||
    !isSessionModelState(state)
  )
    return undefined;
  return state;
}

function buildDiscoveredModels(
  modelState: EffectAcpSchema.SessionModelState | null | undefined,
  promptCapabilities?: EffectAcpSchema.PromptCapabilities | null,
): ReadonlyArray<ServerProviderModel> {
  if (!modelState || modelState.availableModels.length === 0) return [];
  const seen = new Set<string>();
  const currentModelId = modelState.currentModelId?.trim();
  const discovered = modelState.availableModels.flatMap((model) => {
    // An empty ID would otherwise normalize to the generic Grok Build alias.
    if (
      !model.modelId.trim() ||
      model.modelId.length > 256 ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(model.modelId)
    )
      return [];
    const slug = resolveGrokAcpBaseModelId(model.modelId);
    if (!slug || seen.has(slug)) return [];
    seen.add(slug);
    const label =
      model.name.length <= 256 && !/[\p{Cc}\p{Bidi_Control}]/u.test(model.name)
        ? model.name.trim()
        : "";
    const fallbackName = slug === "grok-5-beta" ? "Grok 5 Beta" : slug;
    return [
      {
        slug,
        name: label && label !== slug ? label : fallbackName,
        isCustom: false,
        capabilities: buildGrokModelCapabilities(model, promptCapabilities),
      },
    ];
  });
  if (!currentModelId) return discovered;
  const normalizedCurrent = resolveGrokAcpBaseModelId(currentModelId);
  const currentIndex = discovered.findIndex((model) => model.slug === normalizedCurrent);
  if (currentIndex <= 0) return discovered;
  return [
    discovered[currentIndex]!,
    ...discovered.slice(0, currentIndex),
    ...discovered.slice(currentIndex + 1),
  ];
}

export const buildInitialGrokProviderSnapshot = (
  settings: GrokSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const models = grokModelsFromSettings(settings.customModels);
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: settings.enabled,
      checkedAt,
      models,
      runtimeCapabilities: { liveSteer: "unsupported", threadGoals: "supported" },
      probe: settings.enabled
        ? {
            installed: true,
            version: null,
            status: "warning",
            auth: { status: "unknown" },
            sandbox: { status: "not-checked" },
            message: "Checking Grok CLI availability...",
          }
        : {
            installed: false,
            version: null,
            status: "warning",
            auth: { status: "unknown" },
            sandbox: { status: "not-checked" },
            message: "Grok is disabled in Cafe Code settings.",
          },
    });
  });

export const makePendingGrokProvider = buildInitialGrokProviderSnapshot;

const runVersionProbe = (settings: GrokSettings, environment: NodeJS.ProcessEnv) => {
  const command = settings.binaryPath || "grok";
  const { envOverride } = resolveGrokHome({
    homePath: settings.homePath,
    environment,
  });
  return spawnAndCollect(
    command,
    ChildProcess.make(command, ["--version"], {
      env: {
        ...environment,
        ...(envOverride ? { GROK_HOME: envOverride } : {}),
      },
      extendEnv: true,
      shell: false,
    }),
  );
};

const discoverViaAcp = (
  settings: GrokSettings,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  checkedAt: string,
  observePhase: (phase: GrokAcpProbePhase) => void,
  initialized: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    let budgetStart = yield* Clock.currentTimeMillis;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtime = yield* makeGrokAcpRuntime({
      grokSettings: settings,
      environment,
      childProcessSpawner,
      cwd,
      // Only explicit persisted consent qualifies Full access without a
      // sandbox. This probe never submits a model prompt or changes the
      // session adapter's access mapping, and it retains native permission
      // callbacks even when protection is intentionally disabled. A failed
      // protected probe must never retry through this path automatically.
      sandboxProfile:
        settings.allowUnsandboxedProbe === true
          ? GrokSandboxProfile.Off
          : GrokSandboxProfile.ReadOnly,
      permissionMode: GrokPermissionMode.Ask,
      clientInfo: { name: "cafe-code-provider-probe", version: "0.0.0" },
      initialCommands: initialGrokCommands,
      // Track only Cafe-owned phase names. Never retain payloads, provider
      // results, error bodies, or authentication arguments from this callback.
      requestLogger: (event) => {
        if (event.method === "initialize" && event.status === "succeeded") {
          // Windows has a separate handshake budget. Match runGrokAcpProbe
          // when calculating how much time remains for optional discovery.
          if (process.platform !== "win32") return initialized;
          return Effect.gen(function* () {
            budgetStart = yield* Clock.currentTimeMillis;
            yield* initialized;
          });
        }
        return Effect.sync(() => {
          if (event.status !== "started") return;
          switch (event.method) {
            case "initialize":
            case "authenticate":
            case "session/new":
              observePhase(event.method);
              break;
          }
        });
      },
    });
    const eventFiber = yield* runtime.getEvents().pipe(
      Stream.runForEach((event) =>
        event._tag === "EventStreamBarrier"
          ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
          : Effect.void,
      ),
      Effect.forkScoped,
    );
    const started = yield* runtime.start();
    observePhase("capabilities");
    const catalogBudget = Math.min(
      GROK_CATALOG_TIMEOUT_MS,
      budgetStart +
        GROK_ACP_PROBE_TIMEOUT_MS -
        GROK_PROBE_CLEANUP_RESERVE_MS -
        (yield* Clock.currentTimeMillis),
    );
    const [liveSteer, accountRateLimits, catalog] = yield* Effect.all(
      [
        requestGrokExtension(runtime, "interject", {
          sessionId: "cafe-code-capability-probe-no-session",
          text: "",
          interjectionId: "cafe-code-capability-probe",
        }).pipe(
          Effect.as(true),
          // Preserve nominal local error classification here; structural wire lookalikes must not acquire this control/recovery outcome.
          // @effect-diagnostics-next-line instanceOfSchema:off
          Effect.catch((error) =>
            error instanceof EffectAcpErrors.AcpRequestError
              ? Effect.succeed(error.code !== -32601)
              : Effect.fail(error),
          ),
        ),
        // Feature-detect Grok's native ACP billing extension (preferring
        // `_x.ai/billing` with fallback to `x.ai/billing`) before the
        // auth-file/CLI-proxy fallback.
        requestGrokExtension(runtime, "billing", {}).pipe(
          Effect.map((payload) => parseGrokAccountRateLimitsPayload(payload, checkedAt)),
          Effect.catch(() => Effect.succeed(undefined)),
        ),
        // This is a read on the probe only. Older CLIs can reject it or
        // ignore it entirely. Neither failure should invalidate a good login.
        catalogBudget > 0
          ? requestGrokExtension(runtime, "models/list", {}).pipe(
              Effect.map(parseGrokModelCatalog),
              Effect.timeoutOption(catalogBudget),
              Effect.map(Option.getOrUndefined),
              Effect.catch(() => Effect.succeed(undefined)),
            )
          : Effect.succeed(undefined),
      ],
      { concurrency: "unbounded" },
    );
    const availableCommands = yield* runtime.getAvailableCommands;
    if (started.initializeResult.agentCapabilities?.sessionCapabilities?.close != null) {
      yield* runtime
        .request("session/close", { sessionId: started.sessionId })
        .pipe(Effect.timeoutOption("1 second"), Effect.ignore);
    }
    yield* runtime.drainEvents;
    yield* Fiber.interrupt(eventFiber);
    return {
      // A fresh list replaces the startup snapshot, including any removals.
      // Unioning the two would keep models withdrawn by the account.
      models: buildDiscoveredModels(
        catalog ?? started.sessionSetupResult.models,
        started.initializeResult.agentCapabilities?.promptCapabilities,
      ),
      authenticateMetadata: readGrokAuthenticateMetadata(started.authenticateResult),
      liveSteer,
      availableCommands,
      ...(accountRateLimits ? { accountRateLimits } : {}),
    };
  }).pipe(Effect.scoped);

type GrokAcpProbePhase = "spawn" | "initialize" | "authenticate" | "session/new" | "capabilities";

/**
 * A cold Windows Grok process can still be answering initialize when the
 * ordinary 15s qualification budget expires. Keep that same child alive
 * through the handshake. Only a decoded initialize reply starts the second
 * budget, so neither log activity nor repeated messages extend the deadline.
 * The losing branch is interrupted and joined, including ACP scope cleanup.
 */
export function runGrokAcpProbe<A, E, R>(
  platform: NodeJS.Platform,
  probe: (initialized: Effect.Effect<void>) => Effect.Effect<A, E, R>,
) {
  if (platform !== "win32") {
    return probe(Effect.void).pipe(Effect.timeoutOption(GROK_ACP_PROBE_TIMEOUT_MS));
  }
  return Effect.gen(function* () {
    const initialized = yield* Deferred.make<void>();
    const deadline = Deferred.await(initialized).pipe(
      Effect.timeoutOption(GROK_WINDOWS_INITIALIZE_TIMEOUT_MS),
      Effect.flatMap((reply) =>
        Option.isSome(reply) ? Effect.sleep(GROK_ACP_PROBE_TIMEOUT_MS) : Effect.void,
      ),
      Effect.as(Option.none<A>()),
    );
    return yield* Effect.raceFirst(
      probe(Deferred.succeed(initialized, undefined).pipe(Effect.asVoid)).pipe(
        Effect.map(Option.some),
      ),
      deadline,
    );
  });
}

function causeTag(cause: Cause.Cause<unknown>): string {
  const reason = cause.reasons[0];
  if (reason === undefined) return "Unknown";
  if (Cause.isFailReason(reason)) {
    const error = reason.error;
    return typeof error === "object" && error !== null && "_tag" in error
      ? String(error._tag)
      : "Failure";
  }
  return Cause.isDieReason(reason) ? "Die" : "Interrupt";
}

export const checkGrokProviderStatus = Effect.fn("checkGrokProviderStatus")(function* (
  settings: GrokSettings,
  cwd: string = process.cwd(),
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = grokModelsFromSettings(settings.customModels);
  const build = (
    probe: Parameters<typeof buildServerProvider>[0]["probe"],
    models = fallbackModels,
    liveSteer = false,
    slashCommands: ReadonlyArray<ServerProviderSlashCommand> = [],
    skills: ReadonlyArray<ServerProviderSkill> = [],
  ) =>
    buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: settings.enabled,
      checkedAt,
      models,
      slashCommands,
      skills,
      runtimeCapabilities: {
        liveSteer: liveSteer ? "supported" : "unsupported",
        threadGoals: "supported",
      },
      // A fresh failed/pending qualification must not inherit evidence of
      // sandbox availability from an earlier probe or a revoked opt-in.
      probe: { sandbox: { status: "not-checked" }, ...probe },
    });

  if (!settings.enabled) {
    return build({
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Grok is disabled in Cafe Code settings.",
    });
  }

  const versionExit = yield* runVersionProbe(settings, environment).pipe(
    Effect.timeoutOption(VERSION_PROBE_TIMEOUT_MS),
    Effect.exit,
  );
  if (Exit.isFailure(versionExit)) {
    const squashed = Cause.squash(versionExit.cause);
    const message = squashed instanceof Error ? squashed.message : String(squashed);
    yield* Effect.logWarning("Grok CLI health check failed.", {
      errorTag: causeTag(versionExit.cause),
    });
    return build({
      installed: !isCommandMissingCause({ message }),
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: isCommandMissingCause({ message })
        ? "Grok CLI (`grok`) is not installed or not on PATH."
        : "Failed to execute Grok CLI health check.",
    });
  }
  if (Option.isNone(versionExit.value)) {
    return build({
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Grok CLI timed out while running `grok --version`.",
    });
  }

  const versionResult = versionExit.value.value;
  const version = parseGenericCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
  if (versionResult.code !== 0) {
    yield* Effect.logWarning("Grok CLI version probe exited with a non-zero status.", {
      exitCode: versionResult.code,
      stdoutLength: versionResult.stdout.length,
      stderrLength: versionResult.stderr.length,
    });
    return build({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Grok CLI is installed but failed to run.",
    });
  }
  if (!version || compareSemverVersions(version, MINIMUM_GROK_VERSION) < 0) {
    return build({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: version
        ? `Grok v${version} is too old. Upgrade to v${MINIMUM_GROK_VERSION} or newer.`
        : `Unable to determine the Grok version. Cafe Code requires v${MINIMUM_GROK_VERSION} or newer.`,
    });
  }

  let acpPhase: GrokAcpProbePhase = "spawn";
  const acpExit = yield* runGrokAcpProbe(process.platform, (initialized) =>
    discoverViaAcp(
      settings,
      cwd,
      environment,
      checkedAt,
      (phase) => {
        acpPhase = phase;
      },
      initialized,
    ),
  ).pipe(Effect.exit);
  if (Exit.isFailure(acpExit)) {
    const error = Cause.squash(acpExit.cause);
    // Preserve nominal local error classification here; structural wire lookalikes must not acquire this control/recovery outcome.
    // @effect-diagnostics-next-line instanceOfSchema:off
    const unauthenticated =
      error instanceof EffectAcpErrors.AcpRequestError && error.code === -32000;
    // Preserve nominal local error classification here; structural wire lookalikes must not acquire this control/recovery outcome.
    // @effect-diagnostics-next-line instanceOfSchema:off
    const sandboxFailure = error instanceof GrokSandboxStartupError ? error : undefined;
    // Preserve nominal local error classification here; structural wire lookalikes must not acquire this control/recovery outcome.
    // @effect-diagnostics-next-line instanceOfSchema:off
    yield* Effect.logWarning("Grok ACP qualification probe failed.", {
      errorTag: causeTag(acpExit.cause),
      unauthenticated,
      phase: sandboxFailure ? "sandbox" : acpPhase,
      ...(sandboxFailure ? { sandboxFailureReason: sandboxFailure.reason } : {}),
      ...(error instanceof EffectAcpErrors.AcpRequestError ? { rpcCode: error.code } : {}),
    });
    return build({
      installed: true,
      version,
      status: unauthenticated ? "warning" : "error",
      auth: { status: unauthenticated ? "unauthenticated" : "unknown" },
      authActions: { login: true, deviceCodeLogin: true },
      ...(sandboxFailure
        ? { sandbox: { status: "unavailable" as const, reason: sandboxFailure.reason } }
        : {}),
      message: sandboxFailure
        ? sandboxFailure.message
        : unauthenticated
          ? "Grok Build is not authenticated. Sign in from Settings or run `grok login` in a terminal."
          : `Grok CLI is installed but ACP startup failed during ${acpPhase}. Check server logs for details.`,
    });
  }
  if (Option.isNone(acpExit.value)) {
    return build({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      authActions: { login: true, deviceCodeLogin: true },
      message: `Grok CLI is installed but ACP startup timed out during ${acpPhase}. Refresh the connection to check sign-in again.`,
    });
  }

  const discovered = acpExit.value.value;
  const skills = yield* discoverGrokSkills(settings, cwd, environment).pipe(
    Effect.timeoutOption(GROK_INSPECT_TIMEOUT_MS),
    Effect.map(Option.getOrElse(() => [] as ReadonlyArray<ServerProviderSkill>)),
    Effect.catch(() => Effect.succeed([] as ReadonlyArray<ServerProviderSkill>)),
  );
  const skillNames = new Set(skills.map((skill) => skill.name.toLowerCase()));
  const slashCommands = grokSlashCommandsFromAcp(discovered.availableCommands, skillNames);
  const authLabel =
    discovered.authenticateMetadata.subscriptionTier ??
    discovered.accountRateLimits?.rateLimits.planType ??
    (discovered.authenticateMetadata.authMode?.toLowerCase().includes("api")
      ? "API key"
      : undefined);
  return build(
    {
      installed: true,
      version,
      status: "ready",
      auth: {
        status: "authenticated",
        type: "cached-token",
        ...(authLabel ? { label: authLabel } : {}),
        ...(discovered.authenticateMetadata.email
          ? { email: discovered.authenticateMetadata.email }
          : {}),
      },
      authActions: { login: true, deviceCodeLogin: true },
      sandbox: {
        status: settings.allowUnsandboxedProbe === true ? "not-checked" : "available",
      },
      ...(settings.allowUnsandboxedProbe === true
        ? {
            message:
              "Grok is ready for Full access without a sandbox. Text generation helpers still require a working sandbox.",
          }
        : {}),
      ...(discovered.accountRateLimits ? { accountRateLimits: discovered.accountRateLimits } : {}),
    },
    discovered.models.length > 0
      ? grokModelsFromSettings(settings.customModels, discovered.models)
      : fallbackModels,
    discovered.liveSteer,
    slashCommands,
    skills,
  );
});
