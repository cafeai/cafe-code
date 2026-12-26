import {
  MAX_BEHAVIOR_PLUGIN_BYTES,
  hasNativeBehavior,
  type BehaviorCapability,
  type BehaviorEntry,
  type BehaviorRequest,
  type BehaviorResult,
  type BehaviorRevision,
  type BehaviorSnapshot,
  type EnvironmentId,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { encodeBase64 } from "effect/Encoding";
import { FileUpIcon, Trash2Icon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { manageBehaviorPlugins, useBehaviorCatalog } from "../../behaviorPlugins/catalog";
import { useWorkspaceEnvironmentId } from "../../environments/workspace";
import { useUiLocale } from "../../i18n";
import { readLocalApi } from "../../localApi";
import { useServerConfig } from "../../rpc/serverState";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Review = Extract<BehaviorResult, { kind: "review" }> & {
  readonly fileName: string;
  readonly archiveBase64: string;
  readonly observed: BehaviorSnapshot;
};
type Issue = Extract<BehaviorResult, { kind: "error" }>["reason"] | "identical";

function issueText(reason: Issue, locale: UiLocale) {
  switch (reason) {
    case "program":
      return uiText(
        "The plugin could not initialize or migrate its data. Your existing version and data are unchanged.",
        undefined,
        undefined,
        locale,
      );
    case "invalid":
      return uiText(
        "Choose a format 3 server plugin ZIP up to 256 KiB. Check the manifest and referenced files.",
        undefined,
        undefined,
        locale,
      );
    case "identical":
      return uiText("This exact version is already installed.", undefined, undefined, locale);
    case "changed":
      return uiText(
        "Server plugins changed. Review the current version and try again.",
        undefined,
        undefined,
        locale,
      );
    case "full":
      return uiText(
        "Remove a server plugin to make room for this package.",
        undefined,
        undefined,
        locale,
      );
    case "forbidden":
      return uiText(
        "Sign in as the owner on the server machine to manage plugins.",
        undefined,
        undefined,
        locale,
      );
    case "unavailable":
      return uiText(
        "Could not update server plugins. Check your connection and try again.",
        undefined,
        undefined,
        locale,
      );
  }
}

function capabilityText(capability: BehaviorCapability, locale: UiLocale) {
  switch (capability) {
    case "prompts.admit":
      return uiText("Block prompts", undefined, undefined, locale);
    case "usage.read":
      return uiText("Check reported quota", undefined, undefined, locale);
    case "commands.register":
      return uiText("Add palette commands", undefined, undefined, locale);
    case "panels.open":
      return uiText("Show panels", undefined, undefined, locale);
    case "turns.observe":
      return uiText("Track finished and reopened turns", undefined, undefined, locale);
    case "program.run":
      return uiText("Run isolated WebAssembly and save shared data", undefined, undefined, locale);
    case "terminal.open":
      return uiText("Offer a local terminal", undefined, undefined, locale);
    case "providers.register":
      return uiText("Run local ACP providers", undefined, undefined, locale);
  }
}

function nativeRisk(revision: BehaviorRevision, locale: UiLocale) {
  const { plugin } = revision;
  const risks: string[] = [];
  if (plugin.capabilities.includes("terminal.open"))
    risks.push(
      uiText(
        "The owner can start a shell with local account permissions in the chat workspace. Only the owner can type into it.",
        undefined,
        undefined,
        locale,
      ),
    );
  if (plugin.drivers)
    risks.push(
      uiText(
        "Provider programs run with your local account permissions. They receive assigned prompts and workspace paths. An installed executable can change independently of this ZIP.",
        undefined,
        undefined,
        locale,
      ),
    );
  return risks.join("\n\n");
}

function RevisionTitle({ revision }: { revision: BehaviorRevision }) {
  const { plugin } = revision;
  return (
    <span className="min-w-0 wrap-anywhere">
      <bdi>{plugin.name}</bdi>
      <span className="ms-2 text-xs font-normal text-muted-foreground tabular-nums">
        {plugin.version}
      </span>
      <span className="ms-2 font-mono text-2xs font-normal text-subtle-foreground">
        {plugin.id}
      </span>
    </span>
  );
}

function RevisionDetails({
  revision,
  review = false,
}: {
  revision: BehaviorRevision;
  review?: boolean;
}) {
  const locale = useUiLocale();
  const { plugin, digest } = revision;
  const [expanded, setExpanded] = useState(review);
  return (
    <div className="mt-2 min-w-0 space-y-2 text-xs wrap-anywhere text-muted-foreground">
      {plugin.description && (
        <p>
          <bdi>{plugin.description}</bdi>
        </p>
      )}
      <ul className="flex flex-wrap gap-1.5">
        {plugin.capabilities.map((capability) => (
          <li key={capability} className="rounded-md border px-2 py-1">
            {capabilityText(capability, locale)}
          </li>
        ))}
      </ul>
      {plugin.capabilities.includes("turns.observe") && (
        <p>
          {uiText(
            "The server shares results across connected clients. Turn events exclude prompts, titles and tool output.",
            undefined,
            undefined,
            locale,
          )}
        </p>
      )}
      {hasNativeBehavior(plugin) && (
        <div className="space-y-2 rounded-lg border border-destructive/40 p-3 text-foreground">
          <p className="font-medium">{uiText("Native access", undefined, undefined, locale)}</p>
          <p className="whitespace-pre-line">{nativeRisk(revision, locale)}</p>
          {plugin.drivers?.map((driver) => (
            <div key={driver.id}>
              <p>
                <bdi>{driver.name}</bdi>
              </p>
              <pre dir="ltr" className="font-mono text-2xs whitespace-pre-wrap select-text">
                {JSON.stringify([driver.executable, ...driver.args], null, 2)}
              </pre>
            </div>
          ))}
        </div>
      )}
      {plugin.policies.length > 0 && (
        <p>
          {uiText(
            "Rules run before Cafe accepts a start or steer request. They can also block queued and scheduled prompts.",
            undefined,
            undefined,
            locale,
          )}
        </p>
      )}
      {plugin.policies.some(
        (policy) =>
          policy.onUnknown === "deny" && policy.when.some((test) => test.fact === "quota"),
      ) && (
        <p>
          {uiText(
            "Missing or outdated quota readings can block prompts.",
            undefined,
            undefined,
            locale,
          )}
        </p>
      )}
      <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer font-medium text-foreground">
          {uiText("Package details", undefined, undefined, locale)}
        </summary>
        <p className="my-2 font-mono text-2xs select-text">
          {uiText("SHA-256 {digest}", { digest }, undefined, locale)}
        </p>
        {expanded && (
          <pre
            className="max-h-52 overflow-auto rounded-lg bg-muted p-3 font-mono text-2xs whitespace-pre-wrap select-text"
            dir="ltr"
          >
            {JSON.stringify(
              {
                policies: plugin.policies,
                commands: plugin.commands,
                panels: plugin.panels,
                collections: plugin.collections,
                program: plugin.program,
                drivers: plugin.drivers,
              },
              null,
              2,
            )}
          </pre>
        )}
      </details>
    </div>
  );
}

export function BehaviorPluginSettings() {
  const environmentId = useWorkspaceEnvironmentId();
  const snapshot = useBehaviorCatalog(environmentId);
  const config = useServerConfig(environmentId);
  if (!environmentId || !snapshot || config?.environment.environmentId !== environmentId)
    return null;
  return (
    <ServerPlugins
      key={`${environmentId}:${snapshot.canManage ? "owner" : "viewer"}`}
      environmentId={environmentId}
      label={config.environment.label}
      snapshot={snapshot}
    />
  );
}

function ServerPlugins({
  environmentId,
  label,
  snapshot,
}: {
  environmentId: EnvironmentId;
  label: string;
  snapshot: BehaviorSnapshot;
}) {
  const locale = useUiLocale();
  const { catalog, canManage } = snapshot;
  const { generation, entries } = catalog;
  const suspended = canManage ? (catalog.suspended ?? []) : [];
  const input = useRef<HTMLInputElement>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [issue, setIssue] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const stale = review && review.observed !== snapshot;
  const existing = review?.observed.catalog.entries.find(
    (entry) => entry.plugin.id === review.revision.plugin.id,
  );
  // An older server treats install as an immediate revocation of the active
  // grant. Only servers that issue activation IDs support an atomic update.
  const blocked =
    review && suspended.some(({ id }) => id === review.revision.plugin.id)
      ? uiText(
          "Remove the suspended plugin {id} before installing this version.",
          { id: review.revision.plugin.id },
          undefined,
          locale,
        )
      : existing?.enabled && !existing.activationId
        ? uiText(
            "Update the server to replace an enabled plugin without disabling it first.",
            undefined,
            undefined,
            locale,
          )
        : null;
  const error = stale ? "changed" : issue;

  async function run(action: () => Promise<void>) {
    if (busy || !canManage) return;
    setBusy(true);
    setIssue(null);
    try {
      await action();
    } catch {
      setIssue("unavailable");
    } finally {
      setBusy(false);
    }
  }

  async function read(file: File) {
    setReview(null);
    if (!file.size || file.size > MAX_BEHAVIOR_PLUGIN_BYTES) return setIssue("invalid");
    const archiveBase64 = encodeBase64(new Uint8Array(await file.arrayBuffer()));
    if (!active.current) return;
    const result = await manageBehaviorPlugins(environmentId, snapshot, {
      kind: "review",
      archiveBase64,
    });
    if (result.kind === "error") return setIssue(result.reason);
    if (result.kind !== "review" || result.generation !== generation) return setIssue("changed");
    if (entries.some((e) => e.digest === result.revision.digest)) return setIssue("identical");
    setReview({ ...result, fileName: file.name, archiveBase64, observed: snapshot });
  }

  async function save(
    request: BehaviorRequest,
    confirmation?: string,
    revision?: BehaviorRevision,
  ) {
    if (confirmation && !(await readLocalApi()?.dialogs.confirm(confirmation))) return;
    if (!active.current) return;
    if (
      revision &&
      hasNativeBehavior(revision.plugin) &&
      (request.kind === "enable" || request.kind === "replaceActive")
    ) {
      const confirmed = await readLocalApi()?.dialogs.confirm(
        uiText(
          "Allow native access for {id}?\n\n{risk}\n\nApprove only if you trust this publisher and have checked the package details.\n\nSHA-256 {digest}",
          { id: revision.plugin.id, risk: nativeRisk(revision, locale), digest: revision.digest },
          undefined,
          locale,
        ),
      );
      if (!confirmed || !active.current) return;
      request = { ...request, nativeApproval: revision.digest };
    }
    const result = await manageBehaviorPlugins(environmentId, snapshot, request);
    if (result.kind === "saved") setReview(null);
    else if (result.kind === "error") setIssue(result.reason);
  }

  function approval({ plugin, digest }: BehaviorRevision, previousVersion?: string) {
    const { id, version } = plugin;
    const capabilities = plugin.capabilities.map((cap) => capabilityText(cap, locale)).join("\n");
    return previousVersion
      ? uiText(
          "Replace {id} {previousVersion} with {version} and enable it on {server} for everyone?\n\n{capabilities}\n\nSHA-256 {digest}",
          { id, previousVersion, version, server: label, capabilities, digest },
          undefined,
          locale,
        )
      : uiText(
          "Enable {id} {version} on {server} for everyone?\n\n{capabilities}\n\nSHA-256 {digest}",
          { id, version, server: label, capabilities, digest },
          undefined,
          locale,
        );
  }

  function install(candidate: Review) {
    if (blocked || candidate.observed !== snapshot) return;
    const { revision, archiveBase64 } = candidate;
    const request = { archiveBase64, generation, digest: revision.digest };
    void run(() =>
      existing?.enabled
        ? save(
            { kind: "replaceActive", previousDigest: existing.digest, ...request },
            approval(revision, existing.plugin.version),
            revision,
          )
        : save({ kind: "install", ...request }),
    );
  }

  function toggle(entry: BehaviorEntry) {
    const { plugin, digest, enabled } = entry;
    void run(() =>
      save(
        { kind: enabled ? "disable" : "enable", id: plugin.id, digest, generation },
        enabled ? undefined : approval(entry),
        entry,
      ),
    );
  }

  function remove(id: string, digest: string) {
    void run(() =>
      save(
        { kind: "remove", id, digest, generation },
        uiText("Remove {id} from {server} for everyone?", { id, server: label }, undefined, locale),
      ),
    );
  }

  return (
    <SettingsSection
      title={uiText("On this server", undefined, undefined, locale)}
      searchId="plugins.server"
    >
      <SettingsRow
        title={<bdi className="min-w-0 wrap-anywhere">{label}</bdi>}
        description={
          catalog.recovery
            ? uiText(
                "Server plugins are in recovery mode. No plugins are active.",
                undefined,
                undefined,
                locale,
              )
            : canManage
              ? uiText(
                  "Server plugins affect everyone connected to this server.",
                  undefined,
                  undefined,
                  locale,
                )
              : uiText(
                  "Only the owner on the server machine can manage these plugins.",
                  undefined,
                  undefined,
                  locale,
                )
        }
        control={
          canManage && (
            <div className="flex flex-wrap gap-2">
              <input
                type="file"
                ref={input}
                className="sr-only"
                tabIndex={-1}
                accept=".zip,application/zip,application/x-zip-compressed"
                aria-label={uiText("Server plugin file", undefined, undefined, locale)}
                disabled={busy}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void run(() => read(file));
                }}
              />
              {(entries.some((entry) => entry.enabled) ||
                suspended.some((item) => item.granted)) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run(() => save({ kind: "disableAll", generation }))}
                >
                  {uiText("Disable all", undefined, undefined, locale)}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => input.current?.click()}
              >
                <FileUpIcon aria-hidden />
                {uiText("Import server ZIP", undefined, undefined, locale)}
              </Button>
            </div>
          )
        }
      >
        {suspended.length > 0 && (
          <p role="alert" className="mt-2 text-xs font-medium text-destructive-foreground">
            {uiText(
              "Suspended plugins are inactive. Their rules cannot block prompts.",
              undefined,
              undefined,
              locale,
            )}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive-foreground">
            {issueText(error, locale)}
          </p>
        )}
      </SettingsRow>
      {canManage && review && (
        <SettingsRow
          title={<RevisionTitle revision={review.revision} />}
          description={<bdi className="wrap-anywhere">{review.fileName}</bdi>}
        >
          <RevisionDetails revision={review.revision} review />
          {stale ? null : blocked ? (
            <p role="alert" className="my-3 text-xs wrap-anywhere text-destructive-foreground">
              {blocked}
            </p>
          ) : (
            <p className="my-3 text-xs wrap-anywhere">
              {existing?.enabled
                ? uiText(
                    "Version {version} stays enabled until you approve this update.",
                    { version: existing.plugin.version },
                    undefined,
                    locale,
                  )
                : uiText(
                    "Installed plugins stay disabled until you enable them.",
                    undefined,
                    undefined,
                    locale,
                  )}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || !!stale || !!blocked}
              onClick={() => install(review)}
            >
              {existing?.enabled
                ? uiText("Update and enable", undefined, undefined, locale)
                : existing
                  ? uiText("Replace plugin", undefined, undefined, locale)
                  : uiText("Install plugin", undefined, undefined, locale)}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              variant="outline"
              onClick={() => {
                setReview(null);
                setIssue(null);
              }}
            >
              {uiText("Cancel", undefined, undefined, locale)}
            </Button>
          </div>
        </SettingsRow>
      )}
      {suspended.map(({ id, digest, reason, granted }) => (
        <SettingsRow
          key={id}
          title={<bdi className="min-w-0 wrap-anywhere">{id}</bdi>}
          description={
            reason === "corrupt"
              ? uiText(
                  "Remove this damaged plugin and import a fresh copy.",
                  undefined,
                  undefined,
                  locale,
                )
              : granted
                ? uiText(
                    "Unsupported here. A compatible server version will enable this plugin again.",
                    undefined,
                    undefined,
                    locale,
                  )
                : uiText(
                    "This server version does not support this plugin.",
                    undefined,
                    undefined,
                    locale,
                  )
          }
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              aria-label={uiText("Remove {name}", { name: id }, undefined, locale)}
              onClick={() => remove(id, digest)}
            >
              <Trash2Icon aria-hidden />
              {uiText("Remove", undefined, undefined, locale)}
            </Button>
          }
        />
      ))}
      {entries.map((entry) => (
        <SettingsRow
          key={entry.digest}
          title={<RevisionTitle revision={entry} />}
          description={
            entry.enabled
              ? uiText("Enabled", undefined, undefined, locale)
              : uiText("Disabled", undefined, undefined, locale)
          }
          control={
            canManage && (
              <>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => toggle(entry)}>
                  {entry.enabled
                    ? uiText("Disable", undefined, undefined, locale)
                    : uiText("Enable", undefined, undefined, locale)}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy}
                  aria-label={uiText(
                    "Remove {name}",
                    { name: entry.plugin.name },
                    undefined,
                    locale,
                  )}
                  onClick={() => remove(entry.plugin.id, entry.digest)}
                >
                  <Trash2Icon aria-hidden />
                </Button>
              </>
            )
          }
        >
          <RevisionDetails revision={entry} />
        </SettingsRow>
      ))}
    </SettingsSection>
  );
}
