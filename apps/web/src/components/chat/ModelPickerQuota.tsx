import type { EnvironmentId, ProviderInstanceId } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { useEffect, useRef, useState } from "react";
import { useStore, type StoreApi } from "zustand";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime/catalog";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { useSettings } from "../../hooks/useSettings";
import { shouldSurfaceProviderAccountRateLimits } from "../../lib/codexRateLimits";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { modelQuotaSummary } from "./modelQuotaSummary";
import { providerSkillsScopeRevision } from "./providerSkillsScope";
import { geminiQuotaTarget, useGeminiQuotaRefresh } from "./useGeminiQuotaRefresh";
import { useProviderQuota } from "./useProviderQuota";

export interface PickerQuotaEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}

const PRESENTATION = { modelQuotaSummary };

/** A single account footer, including in search and favorites where adjacent
 * options may use different provider accounts. Ignore a previous highlight
 * that has left the filtered list. Never probe every account in the menu. */
export function ModelPickerQuota(props: {
  environment: PickerQuotaEnvironment;
  highlight: StoreApi<string | null>;
  models: ReadonlyMap<string, { instanceId: ProviderInstanceId; slug: string }>;
  entries: ReadonlyMap<ProviderInstanceId, ProviderInstanceEntry>;
  activeKey: string;
}) {
  const highlighted = useStore(props.highlight);
  const choice =
    (highlighted ? props.models.get(highlighted) : null) ??
    props.models.get(props.activeKey) ??
    props.models.values().next().value;
  const entry = choice && props.entries.get(choice.instanceId);
  const denied = useSavedEnvironmentRuntimeStore((store) => {
    const runtime = store.byId[props.environment.environmentId];
    return runtime?.role === "client" || runtime?.authState === "requires-auth";
  });
  if (
    denied ||
    !entry?.enabled ||
    !choice ||
    entry.snapshot.instanceId !== choice.instanceId ||
    entry.snapshot.driver !== entry.driverKind ||
    !shouldSurfaceProviderAccountRateLimits(entry.snapshot)
  )
    return null;
  return (
    <AccountQuota
      key={JSON.stringify([props.environment.environmentId, entry.instanceId])}
      environment={props.environment}
      entry={entry}
      model={choice.slug}
    />
  );
}

function AccountQuota({
  environment,
  entry,
  model,
}: {
  environment: PickerQuotaEnvironment;
  entry: ProviderInstanceEntry;
  model: string;
}) {
  const locale = useUiLocale();
  const presentation = useUiPresentation(PRESENTATION);
  const settings = useSettings();
  const { connected, environmentId } = environment;
  const { snapshot, instanceId, driverKind } = entry;
  const claude = driverKind === "claudeAgent";
  const container = useRef<HTMLDivElement>(null);
  // A quick sweep across a search list should not start a series of reads.
  // Switching models on the same account only changes the displayed window.
  const settled = useDelayedFlag(claude || driverKind === "gemini");
  const session = useProviderQuota(
    claude
      ? {
          environmentId,
          connected,
          nativeOnly: true,
          input: { instanceId },
          scopeRevision: providerSkillsScopeRevision({ cwd: null, instanceId, snapshot, settings }),
        }
      : undefined,
    settled,
  );
  useGeminiQuotaRefresh(
    container,
    connected && settled ? geminiQuotaTarget(environmentId, snapshot) : undefined,
  );
  const summary = presentation.modelQuotaSummary(snapshot, model, session, {
    connected,
    now: Date.now(),
    locale,
  });
  const nextUpdate = summary?.nextUpdate;
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (nextUpdate === undefined) return;
    // Only the display ages at this boundary. The provider owns replenishment.
    const timer = window.setTimeout(
      () => setClock((tick) => tick + 1),
      Math.max(1, nextUpdate - Date.now() + 1),
    );
    return () => window.clearTimeout(timer);
  }, [nextUpdate, clock]);
  if (!summary && !claude && driverKind !== "gemini" && driverKind !== "muse") return null;
  const fallback = !connected
    ? uiText("Offline", undefined, undefined, locale)
    : driverKind === "muse"
      ? uiText("Usage unavailable", undefined, undefined, locale)
      : !settled || session?.status === "loading"
        ? uiText("Checking usage…", undefined, undefined, locale)
        : claude
          ? uiText("Claude limits are unavailable.", undefined, undefined, locale)
          : uiText("Antigravity quota is unavailable.", undefined, undefined, locale);
  const low =
    summary &&
    !summary.stale &&
    summary.remainingPercent !== null &&
    summary.remainingPercent <= 10;
  return (
    <div
      ref={container}
      data-model-picker-quota={instanceId}
      aria-label={uiText("Account usage", undefined, undefined, locale)}
      role="group"
      className="min-w-0 shrink-0 space-y-0.5 border-t border-border-subtle bg-muted/20 px-3 py-2 text-2xs leading-snug text-muted-foreground tabular-nums"
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span
          className="min-w-0 flex-1 truncate font-medium text-foreground"
          title={entry.displayName}
        >
          {entry.displayName}
        </span>
        {summary ? (
          <>
            <span className="truncate" title={summary.label}>
              {summary.label}
            </span>
            <span
              className={cn(
                "min-w-0 truncate font-medium",
                low ? "text-warning-foreground" : !summary.stale && "text-foreground",
              )}
              title={summary.value}
            >
              {summary.value}
            </span>
          </>
        ) : null}
      </div>
      {summary ? (
        <div className="flex flex-wrap justify-between gap-x-2">
          {summary.reset && <span>{summary.reset}</span>}
          <span className={cn(summary.stale && "text-warning-foreground")}>{summary.asOf}</span>
        </div>
      ) : (
        <span>{fallback}</span>
      )}
    </div>
  );
}
