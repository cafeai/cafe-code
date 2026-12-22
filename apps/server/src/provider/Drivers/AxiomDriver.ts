import {
  AxiomSettings,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { historyDigest, makeNativeHistory } from "../nativeHistory.ts";
import { axiomAccountKey } from "../acp/AxiomAcpSupport.ts";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";
import { ServerConfig } from "../../config.ts";
import { makeAxiomTextGeneration } from "../../textGeneration/AxiomTextGeneration.ts";
import {
  axiomAccountRateLimitsFromBilling,
  axiomConfigurationKey,
  axiomDefaultThinkingLevel,
  AxiomBilling,
  AxiomCreditBillingSummaryResponse,
  AxiomAccount,
  AxiomModels,
  decodeAxiom,
  isAdmittedAxiomProvider,
  makeAxiomBackgroundControl,
  type AxiomModel,
} from "../acp/AxiomAcpSupport.ts";
import { makeAxiomAdapter } from "../Layers/AxiomAdapter.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { defaultProviderContinuationIdentity, type ProviderDriver } from "../ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import { axiomAccountHealth } from "../axiomAccount.ts";

export function confirmAxiomHistoryDeletion<E>(
  target: { nativeId: string; account: string },
  request: (method: string, params: Record<string, unknown>) => Effect.Effect<unknown, E>,
) {
  return Effect.gen(function* () {
    const { status } = yield* request("_axiom/account/status", {}).pipe(
      Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)),
    );
    if (
      status.state !== "valid" ||
      !status.account ||
      axiomAccountKey(status.account.id) !== target.account
    )
      return "changed" as const;
    // The native preview token is single use and belongs to this exact control
    // connection. Refuse added or substituted threads even for a valid login.
    const threadIds = [target.nativeId];
    const preview = yield* request("_axiom/thread/delete_preview", { threadIds }).pipe(
      Effect.flatMap((value) =>
        decodeAxiom(
          Schema.Struct({
            confirmationToken: Schema.NonEmptyString,
            threads: Schema.Array(Schema.Struct({ threadId: Schema.String })),
          }),
          value,
        ),
      ),
    );
    if (preview.threads.length !== 1 || preview.threads[0]?.threadId !== target.nativeId)
      return "changed" as const;
    const result = yield* request("_axiom/thread/delete_confirm", {
      threadIds,
      confirmationToken: preview.confirmationToken,
    }).pipe(
      Effect.flatMap((value) => decodeAxiom(Schema.Struct({ deleted: Schema.Number }), value)),
    );
    return result.deleted === 1 ? ("removed" as const) : ("unconfirmed" as const);
  });
}

const DRIVER = ProviderDriverKind.make("axiom");
const decodeSettings = Schema.decodeSync(AxiomSettings);
export const axiomModelToCafe = (model: AxiomModel): ServerProviderModel => ({
  slug: model.id,
  name: model.shortLabel,
  shortName: model.shortLabel,
  isCustom: false,
  capabilities: {
    inputModalities: model.supportsImages ? ["text", "image"] : ["text"],
    supportsAutoMode: false,
    fileMimeTypes: model.fileMimeTypes,
    optionDescriptors: model.thinkingLevels.length
      ? [
          {
            id: "thinkingLevel",
            label: "Thinking",
            type: "select",
            options: model.thinkingLevels.map((id) => ({
              id,
              label: id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1),
              ...(id === axiomDefaultThinkingLevel(model) ? { isDefault: true } : {}),
            })),
          },
        ]
      : [],
  },
});

export type AxiomDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | ServerConfig;
export const AxiomDriver: ProviderDriver<AxiomSettings, AxiomDriverEnv> = {
  driverKind: DRIVER,
  metadata: { displayName: "Axiom", supportsMultipleInstances: true },
  configSchema: AxiomSettings,
  defaultConfig: () => decodeSettings({}),
  create: ({
    instanceId,
    displayName,
    accentColor,
    environment,
    processEnvironment: admittedEnvironment,
    enabled,
    config,
  }) =>
    Effect.gen(function* () {
      const server = yield* ServerConfig;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const processEnvironment =
        admittedEnvironment ?? mergeProviderInstanceEnvironment(environment);
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER,
        instanceId,
      });
      const timestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));
      const initial = (checkedAt: string): ServerProvider => ({
        instanceId,
        driver: DRIVER,
        displayName: displayName ?? "Axiom",
        ...(accentColor ? { accentColor } : {}),
        continuation: { groupKey: continuationIdentity.continuationKey },
        enabled,
        installed: false,
        version: null,
        status: enabled ? "warning" : "disabled",
        auth: { status: "unknown" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
        message: "Checking the configured native AxiomCLI.",
      });
      const readAxiomAccountRateLimits = (
        client: Effect.Success<ReturnType<typeof makeAxiomBackgroundControl>>["client"],
        extension: Effect.Success<ReturnType<typeof makeAxiomBackgroundControl>>["extension"],
        checkedAt: string,
      ) =>
        Effect.gen(function* () {
          const billingFeature = extension.features.billing ?? 0;
          const creditSummary =
            billingFeature >= 7
              ? yield* client.raw
                  .request("_axiom/billing/credits", { action: { kind: "summary" } })
                  .pipe(
                    Effect.flatMap((value) =>
                      decodeAxiom(AxiomCreditBillingSummaryResponse, value),
                    ),
                    Effect.map((response) => response.result.value),
                    Effect.catch(() => Effect.succeed(undefined)),
                  )
              : undefined;
          const billingStatus =
            !creditSummary && billingFeature >= 2
              ? yield* client.raw.request("_axiom/billing/status", {}).pipe(
                  Effect.flatMap((value) => decodeAxiom(AxiomBilling, value)),
                  Effect.catch(() => Effect.succeed(undefined)),
                )
              : undefined;
          return axiomAccountRateLimitsFromBilling({
            checkedAt,
            creditSummary,
            billingStatus,
          });
        });
      let lastAuthenticatedAccountId: string | null = null;
      const checkProvider = Effect.gen(function* () {
        const base = initial(yield* timestamp);
        if (!enabled) {
          lastAuthenticatedAccountId = null;
          return { ...base, message: "Axiom is disabled." };
        }
        return yield* Effect.gen(function* () {
          const { client, initialized, extension } = yield* makeAxiomBackgroundControl(
            config,
            server.cwd,
            processEnvironment,
          );
          const { status } = yield* client.raw
            .request("_axiom/account/status", {})
            .pipe(Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)));
          const authenticated = status.state === "valid" && status.account !== undefined;
          const models = authenticated
            ? (yield* client.raw
                .request("_axiom/models/list", {})
                .pipe(Effect.flatMap((value) => decodeAxiom(AxiomModels, value)))).models
                .filter((model) => isAdmittedAxiomProvider(model.providerId))
                .map(axiomModelToCafe)
            : [];
          const accountRateLimits = authenticated
            ? yield* readAxiomAccountRateLimits(client, extension, base.checkedAt)
            : undefined;
          const after = yield* client.raw
            .request("_axiom/account/status", {})
            .pipe(Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)));
          if (
            after.status.state !== status.state ||
            after.status.account?.id !== status.account?.id
          ) {
            lastAuthenticatedAccountId = null;
            return {
              ...base,
              installed: true,
              message: "Axiom's native account changed; refresh this provider.",
            };
          }
          lastAuthenticatedAccountId = authenticated ? status.account.id : null;
          return {
            ...base,
            installed: true,
            version: initialized.agentInfo?.version ?? null,
            ...axiomAccountHealth(status),
            authActions: { login: true },
            models,
            ...(accountRateLimits ? { accountRateLimits } : {}),
          };
        }).pipe(
          Effect.timeout(15_000),
          Effect.scoped,
          Effect.catchCause((cause) =>
            Effect.succeed({
              ...base,
              installed: !cause.reasons.some(
                (reason) =>
                  reason._tag === "Fail" &&
                  typeof reason.error === "object" &&
                  reason.error !== null &&
                  "_tag" in reason.error &&
                  reason.error._tag === "AcpSpawnError",
              ),
              status: "error" as const,
              message:
                "Could not qualify AxiomCLI. Check the configured executable, compatible version and native sign-in.",
            }),
          ),
        );
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const snapshot = yield* makeManagedServerProvider({
        maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
          provider: DRIVER,
          packageName: null,
        }),
        getSettings: Effect.succeed(config),
        streamSettings: Stream.never,
        haveSettingsChanged: () => false,
        initialSnapshot: () => timestamp.pipe(Effect.map(initial)),
        checkProvider,
        refreshAccountUsage: ({ snapshot }) => {
          if (!enabled || snapshot.auth.status === "unauthenticated") {
            lastAuthenticatedAccountId = null;
            return Effect.succeed(null);
          }
          if (snapshot.auth.status !== "authenticated") {
            return Effect.succeed(undefined);
          }
          return Effect.gen(function* () {
            const checkedAt = yield* timestamp;
            const { client, extension } = yield* makeAxiomBackgroundControl(
              config,
              server.cwd,
              processEnvironment,
            );
            const { status } = yield* client.raw
              .request("_axiom/account/status", {})
              .pipe(Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)));
            if (status.state !== "valid" || !status.account) {
              lastAuthenticatedAccountId = null;
              return null;
            }
            if (
              lastAuthenticatedAccountId !== null &&
              lastAuthenticatedAccountId !== status.account.id
            ) {
              lastAuthenticatedAccountId = null;
              return null;
            }
            const rateLimits = yield* readAxiomAccountRateLimits(client, extension, checkedAt);
            const after = yield* client.raw
              .request("_axiom/account/status", {})
              .pipe(Effect.flatMap((value) => decodeAxiom(AxiomAccount, value)));
            if (
              after.status.state !== status.state ||
              after.status.account?.id !== status.account.id
            ) {
              lastAuthenticatedAccountId = null;
              return null;
            }
            lastAuthenticatedAccountId = status.account.id;
            return rateLimits;
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.timeout(15_000),
            Effect.scoped,
            Effect.catchCause(() => Effect.succeed(undefined)),
          );
        },
        refreshModels: () =>
          Effect.gen(function* () {
            const { client } = yield* makeAxiomBackgroundControl(
              config,
              server.cwd,
              processEnvironment,
            );
            return (yield* client.raw
              .request("_axiom/models/list", {})
              .pipe(Effect.flatMap((value) => decodeAxiom(AxiomModels, value)))).models
              .filter((model) => isAdmittedAxiomProvider(model.providerId))
              .map(axiomModelToCafe);
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.timeout(15_000),
            Effect.scoped,
            Effect.catchCause(() => Effect.succeed(undefined)),
          ),
        // Only the registry may start the initial CLI account and model probe.
        probePolicy: { initialRefresh: "external" },
        refreshInterval: Duration.minutes(5),
      }).pipe(
        Effect.mapError(
          () =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Could not initialize Axiom provider discovery.",
            }),
        ),
      );
      const nativeHistory = yield* makeNativeHistory({
        driver: DRIVER,
        instanceId,
        descendants: false,
        validId: (id) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/.test(id),
        scope: Effect.succeed(
          historyDigest([
            axiomConfigurationKey(config, environment),
            processEnvironment.HOME,
            processEnvironment.USERPROFILE,
            processEnvironment.AXIOM_HOME,
          ]),
        ),
        remove: (target) =>
          Effect.scoped(
            Effect.gen(function* () {
              const { client, extension } = yield* makeAxiomBackgroundControl(
                config,
                server.stateDir,
                processEnvironment,
              );
              if (extension.features.threadCatalog !== 1) return "unavailable" as const;
              return yield* confirmAxiomHistoryDeletion(target, (method, params) =>
                client.raw.request(method, params),
              );
            }),
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      });
      const adapter = yield* makeAxiomAdapter(config, {
        nativeHistory,
        instanceId,
        environment: processEnvironment,
        onAccountChanged: (snapshot.refreshAfterAccountChange ?? snapshot.refresh).pipe(
          Effect.asVoid,
        ),
        configurationKey: axiomConfigurationKey(config, environment),
      });
      const textGeneration = yield* makeAxiomTextGeneration(config, processEnvironment);
      return {
        instanceId,
        driverKind: DRIVER,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        nativeHistory,
        adapter,
        textGeneration,
      };
    }),
};
