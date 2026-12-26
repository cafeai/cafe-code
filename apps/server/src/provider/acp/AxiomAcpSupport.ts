import * as ProviderDateTime from "effect/DateTime";
import { createHash } from "node:crypto";
// Native provider path boundary: retain host drive, namespace and separator semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { delimiter, isAbsolute } from "node:path";
import { resolveCommandPath } from "@cafecode/shared/shell";
import { readPlatformEnvValue } from "../ProviderInstanceEnvironment.ts";
import {
  ASTREAAI_DISPLAY_NAME,
  AxiomSettings,
  ProviderAttestationEvidence,
  ProviderAttestationStatus,
  ProviderInstanceEnvironment,
  type ModelSelection,
  type ProviderMcpState,
  type ServerProviderAccountRateLimits,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import type * as Cause from "effect/Cause";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as AcpClient from "effect-acp/client";
import * as AcpErrors from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/schema";
import { make as makeSessionRuntime, type AcpSessionRuntimeOptions } from "./AcpSessionRuntime.ts";

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));
const Count = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
export type AxiomFrontend = "cli" | "desktop-chat";
const NativePath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8192),
  Schema.isPattern(/^[^\0]+$/),
);
export const AxiomDesktopBootstrap = Schema.Struct({
  frontend: Schema.Literal("desktop-chat"),
  chatCwd: NativePath,
  permissionProfile: Schema.Literal("web"),
});
export const AxiomDesktopAgent = Schema.Struct({
  enabled: Schema.Boolean,
  permission: Schema.Literals(["approve_commands", "full_access"]),
  workingDirectory: NativePath,
  defaultWorkingDirectory: NativePath,
  usesDefaultDirectory: Schema.Boolean,
  revision: Count,
});
const DesktopThread = Schema.Struct({ threadId: Text, cwd: NativePath });
export const AxiomDesktopThread = Schema.Struct({
  thread: DesktopThread,
  desktopAgent: AxiomDesktopAgent,
});
const DesktopConfigured = Schema.Struct({ thread: DesktopThread, agent: AxiomDesktopAgent });
export const AxiomExtension = Schema.Struct({
  protocolVersion: Text,
  runtimeInstanceId: Schema.String.check(Schema.isUUID()),
  features: Schema.Record(Schema.String, Count),
});
export const AxiomAccount = Schema.Struct({
  status: Schema.Struct({
    revision: Count,
    state: Schema.Literals(["starting", "signed_out", "valid", "expired", "unavailable"]),
    account: Schema.optional(Schema.Struct({ id: Text, displayName: Schema.optional(Text) })),
  }),
});
export const AxiomModels = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Text,
      label: Text,
      shortLabel: Text,
      providerId: Text,
      providerLabel: Text,
      upstreamModel: Text,
      thinkingLevels: Schema.Array(Text).check(Schema.isMaxLength(32)),
      contextWindowTokens: Count,
      maxOutputTokens: Count,
      autoCompactThresholdTokens: Count,
      supportsImages: Schema.Boolean,
      fileMimeTypes: Schema.Array(Text).check(Schema.isMaxLength(128)),
    }),
  ).check(Schema.isMaxLength(2048)),
});
export type AxiomModel = (typeof AxiomModels.Type.models)[number];
/** Match native reconciliation of its default Medium preference. */
export const axiomDefaultThinkingLevel = (model: Pick<AxiomModel, "thinkingLevels">) =>
  ["medium", "enabled"].find((level) => model.thinkingLevels.includes(level)) ??
  model.thinkingLevels[0];
const CreditInteger = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d{0,15})$/u));
export const AxiomBilling = Schema.Struct({
  status: Schema.Struct({
    availableMicrousd: Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(-Number.MAX_SAFE_INTEGER),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
    currency: Schema.Literals(["USD", "microUSD"]),
  }),
});
export type AxiomBilling = typeof AxiomBilling.Type;
export const AxiomCreditSummary = Schema.Struct({
  format: Schema.Literal("credits@3"),
  enabled: Schema.Boolean,
  scale: Schema.Literal("1000000"),
  payment_review_required: Schema.Boolean,
  purchased: Schema.Struct({
    currency: Schema.Literal("usd"),
    scale: Schema.Literal("100000000"),
    available_units: CreditInteger,
  }),
  allowance: Schema.Struct({
    limit_units: CreditInteger,
    remaining_units: CreditInteger,
    held_units: CreditInteger,
    resets_at: Schema.NullOr(Schema.String),
    effective_until: Schema.NullOr(Schema.String),
  }),
  subscription: Schema.NullOr(
    Schema.Struct({
      plan_key: Text,
      state: Text,
    }),
  ),
});
export type AxiomCreditSummary = typeof AxiomCreditSummary.Type;
export const AxiomCreditBillingSummaryResponse = Schema.Struct({
  result: Schema.Struct({
    kind: Schema.Literal("summary"),
    value: Schema.NullOr(AxiomCreditSummary),
  }),
});
export type AxiomCreditBillingSummaryResponse = typeof AxiomCreditBillingSummaryResponse.Type;
/** Format a scaled integer USD amount to whole cents without overstating spendable credit. */
export const axiomUsdCreditBalance = (units: bigint, scale: bigint): string => {
  const centScale = scale / 100n;
  if (units > 0n && units < centScale) return "<$0.01";
  const sign = units < 0n ? "-" : "";
  const magnitude = units < 0n ? -units : units;
  const dollars = magnitude / scale;
  const cents = (magnitude % scale) / centScale;
  return `${sign}$${dollars.toString()}.${cents.toString().padStart(2, "0")}`;
};

function parseAxiomResetEpochSeconds(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const instant = Option.getOrUndefined(ProviderDateTime.make(value));
  if (!instant) return undefined;
  const seconds = Math.floor(ProviderDateTime.toEpochMillis(instant) / 1_000);
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
}

function formatAxiomPlanLabel(planKey: string | null | undefined): string | undefined {
  const trimmed = planKey?.trim();
  if (!trimmed || !/^[a-z0-9][a-z0-9_-]{0,31}$/iu.test(trimmed)) return undefined;
  return trimmed
    .split(/[-_]+/u)
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : ""))
    .filter(Boolean)
    .join(" ");
}

/** Project AstreaAI credit billing (weekly subscription allowance + USD pay-per-use
 * credits) or legacy microUSD billing status into Cafe's account quota snapshot. */
export function axiomAccountRateLimitsFromBilling(input: {
  readonly checkedAt: string;
  readonly creditSummary?: AxiomCreditSummary | null | undefined;
  readonly billingStatus?: AxiomBilling | undefined;
}): ServerProviderAccountRateLimits | undefined {
  const summary = input.creditSummary;
  if (summary) {
    const purchasedUnits = BigInt(summary.purchased.available_units);
    const limitUnits = BigInt(summary.allowance.limit_units);
    const remainingUnits = BigInt(summary.allowance.remaining_units);
    const heldUnits = BigInt(summary.allowance.held_units);
    const hasValidWeeklyAllowance =
      summary.enabled &&
      limitUnits > 0n &&
      remainingUnits >= 0n &&
      heldUnits >= 0n &&
      remainingUnits + heldUnits <= limitUnits;
    const usedPercent = hasValidWeeklyAllowance
      ? Math.max(
          0,
          Math.min(100, Number(((limitUnits - remainingUnits) * 100_000n) / limitUnits) / 1_000),
        )
      : undefined;
    const resetsAt = hasValidWeeklyAllowance
      ? parseAxiomResetEpochSeconds(summary.allowance.resets_at)
      : undefined;
    const planLabel = formatAxiomPlanLabel(summary.subscription?.plan_key);
    return {
      checkedAt: input.checkedAt,
      rateLimits: {
        limitId: "axiom-credit",
        limitName: planLabel ? `${ASTREAAI_DISPLAY_NAME} · ${planLabel}` : ASTREAAI_DISPLAY_NAME,
        ...(summary.subscription?.plan_key ? { planType: summary.subscription.plan_key } : {}),
        ...(summary.payment_review_required ? { spendControlReached: true } : {}),
        ...(hasValidWeeklyAllowance && usedPercent !== undefined
          ? {
              primary: {
                usedPercent,
                windowDurationMins: 10_080,
                ...(resetsAt !== undefined ? { resetsAt } : {}),
              },
            }
          : {}),
        credits: {
          hasCredits: purchasedUnits > 0n,
          unlimited: false,
          balance: axiomUsdCreditBalance(purchasedUnits, 100_000_000n),
        },
      },
    };
  }
  const status = input.billingStatus?.status;
  if (!status) return undefined;
  const microusd = BigInt(status.availableMicrousd);
  return {
    checkedAt: input.checkedAt,
    rateLimits: {
      limitId: "axiom-credit",
      limitName: ASTREAAI_DISPLAY_NAME,
      credits: {
        hasCredits: microusd > 0n,
        unlimited: false,
        balance: axiomUsdCreditBalance(microusd, 1_000_000n),
      },
    },
  };
}
export const AxiomVerification = Schema.Struct({
  status: ProviderAttestationStatus,
  evidence: Schema.NullOr(ProviderAttestationEvidence),
});

/** Reviewed against AstreaAI CLI 0.2.4 (axiom-desktop 54bcd139) FeatureVersions
 * and ExtensionState::negotiate in crates/axiom-acp-extension/src/lib.rs and
 * apps/axiomcli/src/acp/sessions.rs.
 * Native advertises its maximum versions, independently of Cafe's request.
 * Request desktopChat v1 so the v2 temporary-store path remains disabled.
 * Request MCP v2 for reviewed remote connections and flat tool selection.
 * MCP v3-only actions and paginated selection are not enabled by this client.
 * Activity v2 adds optional drafting notifications;
 * billing v9 is advertised natively while Cafe continues using billing v7
 * (`credits@3` summary). Only these reviewed contracts are admitted; the native
 * product version alone never grants compatibility. Command invocation is
 * required so ordinary prompt text stays literal instead of reaching an older
 * native implicit slash-command parser. */
export const AXIOM_CLIENT_CAPABILITIES = {
  elicitation: { form: {} },
  _meta: {
    axiom: {
      protocolVersion: "0.2",
      features: {
        desktopChat: 1,
        desktopAgent: 1,
        desktopMcp: 2,
        threadBinding: 1,
        cafeContent: 1,
        mediaRanges: 1,
        imageResources: 2,
        imageGeneration: 4,
        videoResources: 1,
        localPayload: 2,
        webConsent: 1,
        account: 2,
        modelCatalog: 1,
        securityEvidence: 4,
        activity: 2,
        timeline: 2,
        threadCatalog: 1,
        attachments: 2,
        steering: 1,
        compaction: 1,
        commandInvocation: 1,
        billing: 7,
      },
    },
  },
} satisfies AcpSchema.InitializeRequest["clientCapabilities"];
export const AXIOM_CLI_CLIENT_CAPABILITIES = {
  ...AXIOM_CLIENT_CAPABILITIES,
  _meta: {
    axiom: {
      ...AXIOM_CLIENT_CAPABILITIES._meta.axiom,
      features: {
        ...AXIOM_CLIENT_CAPABILITIES._meta.axiom.features,
        desktopChat: 0,
        desktopAgent: 0,
        desktopMcp: 0,
        threadBinding: 0,
        cafeContent: 0,
        mediaRanges: 0,
        imageResources: 0,
        imageGeneration: 0,
        videoResources: 0,
        localPayload: 0,
        webConsent: 0,
      },
    },
  },
} satisfies AcpSchema.InitializeRequest["clientCapabilities"];

export const decodeAxiom = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: unknown,
) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(() =>
      AcpErrors.AcpRequestError.invalidParams(
        "AstreaAI returned an invalid public protocol response.",
      ),
    ),
  );

const NativeMcpCatalog = Schema.Struct({
  servers: Schema.Array(
    Schema.Struct({
      toolCount: Schema.optional(Count),
      supportsResources: Schema.optional(Schema.Boolean),
    }),
  ).check(Schema.isMaxLength(32)),
  serverSelections: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        Schema.Struct({ mode: Schema.Literal("all") }),
        Schema.Struct({
          mode: Schema.Literals(["include", "exclude"]),
          tools: Schema.Array(Text).check(Schema.isMaxLength(2048)),
        }),
      ]),
    ),
  ),
});
const decodeMcpCatalog = Schema.decodeUnknownOption(NativeMcpCatalog);

/** A v3 peer may flatten a saved server rule into a *partial* selectedTools
 * list, even when Cafe only requests v2. Verify the exact flat projection
 * before granting a prompt the revision. Never publish the native DTO with
 * credential references, diagnostics or headers to clients. */
export function axiomMcpSelectionIsReviewable(value: unknown, state: ProviderMcpState) {
  const decoded = decodeMcpCatalog(value);
  if (Option.isNone(decoded)) return false;
  const selected = new Set(state.selectedTools);
  const unresolved = new Set(selected);
  const rules = new Map(Object.entries(decoded.value.serverSelections ?? {}));
  for (const [index, server] of state.servers.entries()) {
    const rule = rules.get(server.name);
    rules.delete(server.name);
    const info = decoded.value.servers[index];
    const active = server.tools.some((tool) => selected.has(tool.name));
    if (!active && !rule) continue;
    // A selected resource-capable server also grants implicit resource tools
    // that cannot be approved through the flat Cafe tool picker.
    if (
      !server.enabled ||
      !info ||
      info.supportsResources ||
      (server.remote && state.remoteSupported !== true)
    )
      return false;
    if (rule && info.toolCount !== server.tools.length) return false;
    const names = new Set(rule && rule.mode !== "all" ? rule.tools : []);
    for (const { name } of server.tools) {
      if (rule) {
        const included =
          rule.mode === "all" || (rule.mode === "include" ? names.has(name) : !names.has(name));
        if (selected.has(name) !== included) return false;
      }
      unresolved.delete(name);
    }
  }
  return unresolved.size === 0 && rules.size === 0;
}

class UnsupportedContract extends AcpErrors.AcpRequestError {
  constructor(message: string) {
    super({ code: -32602, errorMessage: message });
  }
}

// Only messages built by our own negotiation code may reach provider health.
// Remote JSON-RPC errors can use the same status and arbitrary error text.
export function axiomCompatibilityMessage(cause: Cause.Cause<unknown>) {
  for (const reason of cause.reasons) {
    // @effect-diagnostics-next-line instanceOfSchema:off
    if (reason._tag === "Fail" && reason.error instanceof UnsupportedContract)
      return reason.error.message;
  }
  return undefined;
}

export function negotiateAxiom(
  result: AcpSchema.InitializeResponse,
  frontend: AxiomFrontend = "desktop-chat",
) {
  return Effect.gen(function* () {
    const extension = yield* decodeAxiom(AxiomExtension, result.agentCapabilities?._meta?.axiom);
    if (result.protocolVersion !== 1 || extension.protocolVersion.split(".")[0] !== "0") {
      return yield* new UnsupportedContract(
        "AstreaAI CLI must support ACP v1 and extension family 0. Update the configured executable.",
      );
    }
    const required: Readonly<Record<string, readonly number[]>> = {
      ...(frontend === "desktop-chat"
        ? { desktopChat: [1, 2], desktopAgent: [1], desktopMcp: [1, 2, 3], webConsent: [1] }
        : {}),
      account: [2],
      modelCatalog: [1],
      securityEvidence: [4],
      activity: [1, 2],
      timeline: [2],
      attachments: [2],
      steering: [1],
      compaction: [1],
      threadCatalog: [1],
      commandInvocation: [1],
    };
    for (const [name, supported] of Object.entries(required)) {
      const actual = extension.features[name] ?? 0;
      if (!supported.includes(actual)) {
        // Names and accepted versions are local constants; only a decoded finite
        // integer enters this diagnostic. Never copy native error prose/metadata.
        return yield* new UnsupportedContract(
          `Unsupported AstreaAI ${name} contract ${actual}. Cafe Code supports ${supported.join(", ")}. Update AstreaAI CLI or Cafe Code to a compatible version.`,
        );
      }
    }
    return extension;
  });
}

const decodeAxiomSettings = Schema.decodeUnknownSync(AxiomSettings);
const decodeEnvironment = Schema.decodeUnknownSync(ProviderInstanceEnvironment);
export const axiomConfigurationKey = (config: unknown, environment: unknown = []) => {
  const settings = decodeAxiomSettings(config);
  const pairs = new Map(
    decodeEnvironment(environment).map(({ name, value }) => [name, value] as const),
  );
  return createHash("sha256")
    .update(
      JSON.stringify([
        // Keep automatic discovery in the original default profile across
        // executable alias changes. Explicit overrides keep distinct scopes.
        settings.binaryPath || "axiomcli",
        "desktop-chat-v2",
        [...pairs].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ]),
    )
    .digest("hex");
};
export const axiomAccountKey = (id: string) => createHash("sha256").update(id).digest("hex");
function discoverAxiomExecutable(environment: NodeJS.ProcessEnv = process.env) {
  // An empty or relative PATH entry may denote the untrusted chat workspace.
  // Resolve once per launch and pass an absolute native executable to spawn.
  const searchPath = readPlatformEnvValue(environment, "PATH") ?? process.env.PATH ?? "";
  const PATH = searchPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
    .filter(isAbsolute)
    .join(delimiter);
  for (const alias of ["astreaai", "astrea", "axiomcli"]) {
    const executable = resolveCommandPath(alias, { env: { PATH, PATHEXT: ".EXE" } });
    if (executable) return executable;
  }
  return null;
}
const missingAxiomExecutable = () =>
  new AcpErrors.AcpSpawnError({ cause: new Error("AstreaAI CLI was not found on PATH.") });
export const axiomSpawnInput = (
  settings: AxiomSettings,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
  frontend: AxiomFrontend = "desktop-chat",
  keychainUi: "interactive" | "forbidden" = "interactive",
) => {
  const command = settings.binaryPath || discoverAxiomExecutable(environment);
  if (!command) return null;
  return {
    command,
    args: [
      "acp",
      "--frontend",
      frontend,
      ...(keychainUi === "forbidden" ? ["--no-keychain-ui"] : []),
    ],
    cwd,
    ...(environment ? { env: environment } : {}),
  };
};

/** Control-only connection never creates history or runs a prompt. Its scope
 * owns the exact child; stderr is drained and discarded, never diagnostics. */
export const makeAxiomControl = (
  settings: AxiomSettings,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
  options: { readonly keychainUi?: "interactive" | "forbidden" } = {},
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawn = axiomSpawnInput(settings, cwd, environment, "desktop-chat", options.keychainUi);
    if (!spawn) return yield* missingAxiomExecutable();
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawn.command, spawn.args, {
          cwd,
          shell: false,
          ...(environment ? { env: environment, extendEnv: true } : {}),
        }),
      )
      .pipe(Effect.mapError((cause) => new AcpErrors.AcpSpawnError({ cause })));
    yield* Stream.runDrain(child.stderr).pipe(Effect.forkScoped());
    const context = yield* Layer.build(
      AcpClient.layerChildProcess(child, {
        logIncoming: false,
        logOutgoing: false,
      }),
    );
    const client = yield* Effect.service(AcpClient.AcpClient).pipe(Effect.provide(context));
    const initialized = yield* client.agent.initialize({
      protocolVersion: 1,
      clientInfo: { name: "cafe-code", version: "0.2.0" },
      clientCapabilities: AXIOM_CLIENT_CAPABILITIES,
    });
    const extension = yield* negotiateAxiom(initialized);
    return { client, initialized, extension };
  });

/** Periodic health/catalog checks must never open an OS credential dialog.
 * Older native clients reject the flag before credential initialization. Do
 * not retry without it: the timed-out helper's dialog can otherwise outlive
 * its owner and reappear on every backend/daemon refresh. Explicit Log In and
 * interactive conversation owners keep their ordinary interactive policy. */
export const makeAxiomBackgroundControl = (
  settings: AxiomSettings,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
) =>
  makeAxiomControl(settings, cwd, environment, {
    keychainUi: platform === "darwin" ? "forbidden" : "interactive",
  });

export const ADMITTED_AXIOM_PROVIDER_IDS = ["near", "tinfoil", "axiom-direct"] as const;

export const isAdmittedAxiomProvider = (providerId: string): boolean =>
  (ADMITTED_AXIOM_PROVIDER_IDS as readonly string[]).includes(providerId);

// SessionId::new emits UUIDv4. desktopChat@2 reserves UUIDv8 for volatile
// sessions, whose history disappears when the owning native process exits.
export const AxiomSavedSessionId = Schema.String.check(Schema.isUUID(4));
const isSavedSession = Schema.is(AxiomSavedSessionId);
const invalidSession = () =>
  AcpErrors.AcpRequestError.invalidParams(
    "This AstreaAI conversation requires a durable native session.",
  );

export interface AxiomSessionIdentity {
  runtimeId: string;
  accountKey: string;
  frontend: AxiomFrontend;
  // Only retained by the authenticated process. Resume cursors keep the
  // account commitment and never serialize this binding or the raw account ID.
  binding?: {
    readonly nativeId: string;
    readonly accountId: string;
    readonly features: Readonly<Record<string, number>>;
  };
}

/** Available only on the authenticated desktop connection, before session/load. */
export interface AstreaBindingInput {
  readonly request: (method: string, params: unknown) => Effect.Effect<unknown, AcpErrors.AcpError>;
  readonly features: Readonly<Record<string, number>>;
  readonly accountId: string;
  readonly chatCwd: string;
}

export const makeAxiomRuntime = (
  settings: AxiomSettings,
  options: Omit<
    AcpSessionRuntimeOptions,
    | "spawn"
    | "clientInfo"
    | "clientCapabilities"
    | "authMethodId"
    | "beforeSession"
    | "requestLogger"
    | "protocolLogging"
  > & {
    readonly frontend?: AxiomFrontend;
    readonly nativeResumeCwd?: string;
    readonly bindThread?: (
      input: AstreaBindingInput,
    ) => Effect.Effect<string | undefined, AcpErrors.AcpError>;
  },
  identity: (value: AxiomSessionIdentity) => void,
  environment?: NodeJS.ProcessEnv,
  expectedAccountKey?: string,
) => {
  const frontend = options.frontend ?? "desktop-chat";
  let boundId: string | undefined;
  const spawn = axiomSpawnInput(settings, options.cwd, environment, frontend);
  if (!spawn) return Effect.fail(missingAxiomExecutable());
  return makeSessionRuntime({
    ...options,
    // ACP contains plaintext prompts, generated outputs and native attachments.
    // A generic driver option spread must never enable either transcript writer.
    requestLogger: () => Effect.void,
    protocolLogging: { logIncoming: false, logOutgoing: false },
    cancelPromptLocally: false,
    resumeSessionPolicy: "acknowledged",
    // A bound conversation uses session/load even on its first opening.
    // The local_restore config snapshot contains only the prior model.
    get validateConfigOptionValues() {
      return !(frontend === "desktop-chat" && (options.resumeSessionId || boundId));
    },
    retainCompletedToolCallUpdates: true,
    shouldEmitRawToolOutput: (output) =>
      typeof output === "object" &&
      output !== null &&
      ("imageResource" in output || "videoResource" in output),
    ...(frontend === "desktop-chat"
      ? {
          sessionMeta: (initialized) =>
            options.resumeSessionId || boundId
              ? { axiom: { skipHistoryReplay: true } }
              : options.sessionMeta?.(initialized),
        }
      : {}),
    spawn,
    clientInfo: { name: "cafe-code", version: "0.2.0" },
    clientCapabilities:
      frontend === "desktop-chat" ? AXIOM_CLIENT_CAPABILITIES : AXIOM_CLI_CLIENT_CAPABILITIES,
    // Axiom's initialize response intentionally offers no standard auth method.
    // Admission instead requires its negotiated native account status before
    // loading any history. Existing ACP drivers retain their explicit auth call.
    authMethodId: () => Effect.succeed(undefined),
    beforeSession: (initialized, request) =>
      Effect.gen(function* () {
        const extension = yield* negotiateAxiom(initialized, frontend);
        const { status } = yield* request("_axiom/account/status", {}).pipe(
          Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)),
        );
        if (status.state !== "valid" || !status.account)
          return yield* AcpErrors.AcpRequestError.authRequired(
            "Sign in to AstreaAI before starting a conversation.",
          );
        const accountKey = axiomAccountKey(status.account.id);
        if (expectedAccountKey !== undefined && expectedAccountKey !== accountKey)
          return yield* AcpErrors.AcpRequestError.authRequired(
            "This conversation belongs to another AstreaAI account.",
          );
        let cwd = options.nativeResumeCwd ?? options.cwd;
        if (frontend === "desktop-chat") {
          if (options.resumeSessionId !== undefined && !isSavedSession(options.resumeSessionId))
            return yield* invalidSession();
          const bootstrap = yield* request("_axiom/desktop/bootstrap", {}).pipe(
            Effect.flatMap((value) => decodeAxiom(AxiomDesktopBootstrap, value)),
          );
          if (!isAbsolute(bootstrap.chatCwd))
            return yield* AcpErrors.AcpRequestError.invalidParams(
              "AstreaAI returned an invalid desktop workspace.",
            );
          if (!options.resumeSessionId) cwd = bootstrap.chatCwd;
          else if (!options.nativeResumeCwd || !isAbsolute(options.nativeResumeCwd))
            return yield* AcpErrors.AcpRequestError.invalidParams(
              "The saved AstreaAI desktop workspace is invalid.",
            );
          if (options.bindThread) {
            boundId = yield* options.bindThread({
              request,
              features: extension.features,
              accountId: status.account.id,
              chatCwd: bootstrap.chatCwd,
            });
            if (boundId) {
              if (!isSavedSession(boundId)) return yield* invalidSession();
              // Desktop gives a new thread a per-thread directory. After
              // configuration it uses the canonical project directory instead.
              const { thread, desktopAgent } = yield* request("_axiom/thread/timeline", {
                threadId: boundId,
                afterSequence: 0,
                limit: 1,
              }).pipe(Effect.flatMap((value) => decodeAxiom(AxiomDesktopThread, value)));
              if (
                thread.threadId !== boundId ||
                thread.cwd !== desktopAgent.workingDirectory ||
                !isAbsolute(thread.cwd) ||
                (options.nativeResumeCwd && thread.cwd !== options.nativeResumeCwd)
              )
                return yield* AcpErrors.AcpRequestError.invalidParams(
                  "The saved AstreaAI workspace changed.",
                );
              cwd = thread.cwd;
            }
          }
        }
        identity({
          runtimeId: extension.runtimeInstanceId,
          accountKey,
          frontend,
          ...(boundId
            ? {
                binding: {
                  nativeId: boundId,
                  accountId: status.account.id,
                  features: extension.features,
                },
              }
            : {}),
        });
        return { cwd, ...(boundId ? { resumeSessionId: boundId } : {}) };
      }),
  });
};

/** Bind only this native thread to Cafe's admitted tool workspace. Native
 * configuration revisions protect both prompts and later policy changes. */
export const configureAxiomDesktopSession = (
  runtime: {
    request: (method: string, payload: unknown) => Effect.Effect<unknown, AcpErrors.AcpError>;
  },
  sessionId: string,
  input: {
    readonly cwd: string;
    readonly enabled: boolean;
    readonly permission: "approve_commands" | "full_access";
    readonly expectedRevision?: number;
  },
) =>
  Effect.gen(function* () {
    if (!isSavedSession(sessionId)) return yield* invalidSession();
    const fs = yield* FileSystem.FileSystem;
    const canonical = yield* fs
      .realPath(input.cwd)
      .pipe(
        Effect.mapError(() =>
          AcpErrors.AcpRequestError.invalidParams("Cafe's AstreaAI workspace is unavailable."),
        ),
      );
    const current = yield* runtime
      .request("_axiom/thread/timeline", { threadId: sessionId, afterSequence: 0, limit: 1 })
      .pipe(Effect.flatMap((value) => decodeAxiom(AxiomDesktopThread, value)));
    if (
      current.thread.threadId !== sessionId ||
      current.thread.cwd !== current.desktopAgent.workingDirectory ||
      (input.expectedRevision !== undefined &&
        current.desktopAgent.revision !== input.expectedRevision)
    )
      return yield* AcpErrors.AcpRequestError.invalidParams(
        "The owned AstreaAI Agent configuration changed. Re-establish the conversation before sending.",
      );
    const currentCanonical = yield* fs
      .realPath(current.desktopAgent.workingDirectory)
      .pipe(
        Effect.mapError(() =>
          AcpErrors.AcpRequestError.invalidParams("The native AstreaAI workspace is unavailable."),
        ),
      );
    if (input.expectedRevision !== undefined && currentCanonical !== canonical)
      return yield* AcpErrors.AcpRequestError.invalidParams(
        "The native AstreaAI workspace no longer matches Cafe's conversation.",
      );
    if (
      currentCanonical === canonical &&
      current.desktopAgent.enabled === input.enabled &&
      current.desktopAgent.permission === input.permission
    )
      return current.desktopAgent;
    const result = yield* runtime
      .request("_axiom/desktop/agent/configure", {
        threadId: sessionId,
        expectedRevision: current.desktopAgent.revision,
        enabled: input.enabled,
        permission: input.permission,
        workingDirectory: canonical,
      })
      .pipe(Effect.flatMap((value) => decodeAxiom(DesktopConfigured, value)));
    const resolved = yield* fs
      .realPath(result.agent.workingDirectory)
      .pipe(
        Effect.mapError(() =>
          AcpErrors.AcpRequestError.invalidParams(
            "The configured AstreaAI workspace is unavailable.",
          ),
        ),
      );
    if (
      result.thread.threadId !== sessionId ||
      result.thread.cwd !== result.agent.workingDirectory ||
      resolved !== canonical ||
      result.agent.enabled !== input.enabled ||
      result.agent.permission !== input.permission ||
      result.agent.revision !== current.desktopAgent.revision + 1
    )
      return yield* AcpErrors.AcpRequestError.invalidParams(
        "AstreaAI did not confirm the exact requested workspace and Agent policy.",
      );
    return result.agent;
  });

export const applyAxiomSelection = (
  runtime: {
    setModel: (model: string) => Effect.Effect<void, AcpErrors.AcpError>;
    setConfigOption: (
      id: string,
      value: string | boolean,
    ) => Effect.Effect<unknown, AcpErrors.AcpError>;
  },
  selection?: ModelSelection,
  model?: Pick<AxiomModel, "thinkingLevels">,
) =>
  Effect.gen(function* () {
    if (selection?.model) yield* runtime.setModel(selection.model);
    const thinking =
      selection?.options?.find((option) => option.id === "thinkingLevel")?.value ??
      (model ? axiomDefaultThinkingLevel(model) : undefined);
    if (typeof thinking === "string") yield* runtime.setConfigOption("thinking", thinking);
  });

const NEAR_ATTESTATION_PROTOCOLS = new Set([
  "near-tdx-nvidia-v2",
  "near-tdx-nvidia-gateway-v1",
  "near-tdx-nvidia-gateway-v2",
]);

function isAcceptedNearOutdatedCheck(
  attestationProtocol: string,
  check: { readonly name: string; readonly detail: string; readonly passed: boolean },
): boolean {
  if (check.passed || check.detail !== "OutOfDate") return false;
  if (check.name === "Intel TDX") return true;
  if (
    attestationProtocol.startsWith("near-tdx-nvidia-gateway-") &&
    check.name === "NEAR gateway (Intel TDX)"
  )
    return true;
  return (
    attestationProtocol === "near-tdx-nvidia-gateway-v2" &&
    /^Worker (?:[2-9]|1[0-6]) \(Intel TDX\)$/u.test(check.name)
  );
}

/** Contract validation is separate from the native cryptographic verifier.
 * Preserve provider-specific scope and the explicitly consented NEAR TDX
 * OutOfDate failures. Every other failed check makes a report inadmissible. */
export function validateAxiomEvidence(
  value: typeof AxiomVerification.Type,
  modelId: string,
  providerId: string,
  nowSeconds = Math.floor(ProviderDateTime.toEpochMillis(ProviderDateTime.nowUnsafe()) / 1000),
) {
  const evidence = value.evidence;
  if (value.status.state !== "verified" && value.status.state !== "degraded") return null;
  const tinfoil =
    evidence?.providerId === "tinfoil" &&
    evidence.attestationProtocol === "tinfoil-snp-sigstore-v1" &&
    evidence.e2eeProtocol === "tinfoil-ehbp-v1" &&
    evidence.e2eeEncryptionVersion === 1;
  const near =
    evidence?.providerId === "near" &&
    NEAR_ATTESTATION_PROTOCOLS.has(evidence.attestationProtocol) &&
    evidence.e2eeProtocol === "near-v3" &&
    evidence.e2eeEncryptionVersion === 2;
  const axiomDirect =
    evidence?.providerId === "axiom-direct" &&
    evidence.attestationProtocol === "axiom-snp-nvidia-v1" &&
    evidence.e2eeProtocol === "axiom-pool-e2ee-v1" &&
    evidence.e2eeEncryptionVersion === 1;
  const degraded = value.status.state === "degraded";
  if (
    !evidence ||
    (!tinfoil && !near && !axiomDirect) ||
    evidence.modelId !== modelId ||
    evidence.providerId !== providerId ||
    evidence.status.state !== value.status.state ||
    evidence.verifiedAtUnixSeconds > nowSeconds + 60 ||
    evidence.hardExpiresAtUnixSeconds <= nowSeconds ||
    evidence.hardExpiresAtUnixSeconds <= evidence.verifiedAtUnixSeconds ||
    ((near || axiomDirect) &&
      (!evidence.attestationGeneration || evidence.attestationGeneration <= 0)) ||
    (degraded &&
      (!near ||
        !evidence.checks.some((check) =>
          isAcceptedNearOutdatedCheck(evidence.attestationProtocol, check),
        ))) ||
    (evidence.workloadManifest != null &&
      new TextEncoder().encode(evidence.workloadManifest).byteLength > 1024 * 1024) ||
    evidence.checks.some((check) => new TextEncoder().encode(check.detail).byteLength > 8192) ||
    evidence.providerClaims.some(
      (claim) => new TextEncoder().encode(claim.value).byteLength > 8192,
    ) ||
    evidence.checks.some(
      (check) =>
        !check.passed &&
        !(degraded && near && isAcceptedNearOutdatedCheck(evidence.attestationProtocol, check)),
    )
  ) {
    throw new Error(
      "AstreaAI verification evidence does not match the admitted model and provider contract.",
    );
  }
  return evidence;
}
