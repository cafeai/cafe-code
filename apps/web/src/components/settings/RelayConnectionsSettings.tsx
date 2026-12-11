import { ChevronRightIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as Schema from "effect/Schema";
import { RelayNetworkSettings } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { CAFE_RELAY_NETWORK } from "@cafecode/relay/cafeNetwork";
import { Id16, Id32 } from "@cafecode/relay/protocol";
import {
  fetchAppResource,
  readPrimaryRelay,
  readSavedRelay,
  type RelayTransportMode,
} from "../../environments/relay/active";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { readPrimaryEnvironmentDescriptor } from "../../environments/primary";
import {
  getSavedEnvironmentRecord,
  readSavedEnvironmentBearerToken,
} from "../../environments/runtime/catalog";
import { useWorkspaceEnvironmentId } from "../../environments/workspace";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import { useUiLocale } from "~/i18n";
import { SettingsNested, SettingsNestedRow, SettingsRow } from "./settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Checkbox } from "../ui/checkbox";
import { QRCodeSvg } from "../ui/qr-code";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { InfoTip } from "../ui/info-tip";
import { Input } from "../ui/input";

const Status = Schema.Struct({
  enabled: Schema.Boolean,
  p2pEnabled: Schema.optionalKey(Schema.Boolean),
  p2pAvailable: Schema.optionalKey(Schema.Boolean),
  phase: Schema.optionalKey(Schema.String),
  networkSettings: Schema.optionalKey(Schema.Array(RelayNetworkSettings)),
  networks: Schema.Array(Schema.Struct({ networkId: Id32, serving: Schema.Number })),
});
const Invitation = Schema.Struct({
  id: Id16,
  url: Schema.String.check(Schema.isMaxLength(2304)),
  expiresAt: Schema.Number,
});
const Networks = Schema.Array(RelayNetworkSettings).check(Schema.isMaxLength(4));
export type RelaySettingsRequest = (path: string, init: RequestInit) => Promise<unknown>;

/**
 * Finite failure kinds. Relay responses and thrown errors are never shown:
 * the request helper discards response bodies, and only the operation that
 * failed selects the Cafe-authored message.
 */
type RelayErrorKind = "load" | "status" | "invite" | "revoke" | "networks" | "networks-invalid";

function relayErrorMessage(kind: RelayErrorKind, locale: ReturnType<typeof useUiLocale>): string {
  switch (kind) {
    case "load":
      return uiText(
        "Relay status is unavailable. Check that this server is reachable.",
        undefined,
        undefined,
        locale,
      );
    case "status":
      return uiText(
        "Relay settings could not be updated. Owner access and a reachable Cafe server are required.",
        undefined,
        undefined,
        locale,
      );
    case "invite":
      return uiText(
        "Could not create a relay invitation. Try again.",
        undefined,
        undefined,
        locale,
      );
    case "revoke":
      return uiText(
        "Could not revoke the relay invitation. Try again.",
        undefined,
        undefined,
        locale,
      );
    case "networks":
      return uiText("Could not save the relay network. Try again.", undefined, undefined, locale);
    case "networks-invalid":
      return uiText(
        "That network configuration is not valid. Paste the JSON from the network operator.",
        undefined,
        undefined,
        locale,
      );
  }
}

export function RelayConnectionsSettings({
  request,
}: { readonly request?: RelaySettingsRequest } = {}) {
  const uiLocale = useUiLocale();
  const environmentId = useWorkspaceEnvironmentId();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [status, setStatus] = useState<typeof Status.Type>();
  const [transportMode, setTransportMode] = useState<RelayTransportMode>();
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<string>();
  const [showQr, setShowQr] = useState(false);
  const [error, setErrorKind] = useState<RelayErrorKind | null>(null);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const copyAttempt = useRef<object | undefined>(undefined);
  const [grantOwner, setGrantOwner] = useState(false);
  const [networksText, setNetworksText] = useState("");
  const networkEdited = useRef(false);
  const invitationId = useRef<string | undefined>(undefined);
  const owner = useRef<
    { controller: AbortController; revision: number; request: RelaySettingsRequest } | undefined
  >(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const send: RelaySettingsRequest =
      request ??
      (async (path, init) => {
        const isRemote =
          environmentId && environmentId !== readPrimaryEnvironmentDescriptor()?.environmentId;
        const remote = isRemote ? getSavedEnvironmentRecord(environmentId) : null;
        if (isRemote && !remote) throw Error("relay-management-unavailable");
        const bearer = remote ? await readSavedEnvironmentBearerToken(remote.environmentId) : null;
        if (remote && !bearer) throw Error("relay-management-unavailable");
        const response = await fetchAppResource(
          remote ? new URL(path, remote.httpBaseUrl).href : resolvePrimaryEnvironmentHttpUrl(path),
          {
            ...init,
            credentials: remote ? "omit" : "include",
            redirect: "error",
            signal: controller.signal,
            headers: {
              "content-type": "application/json",
              ...(bearer ? { authorization: "Bearer " + bearer } : {}),
            },
          },
        );
        if (!response.ok) throw Error("relay-management-unavailable");
        return response.status === 204 ? {} : response.json();
      });
    const held = { controller, revision: 0, request: send };
    owner.current = held;
    invitationId.current = undefined;
    networkEdited.current = false;
    setStatus(undefined);
    setLink(undefined);
    setShowQr(false);
    setErrorKind(null);
    copyAttempt.current = undefined;
    setCopyStatus(null);
    setBusy(false);
    let polling = false;
    const refresh = async () => {
      if (polling || controller.signal.aborted) return;
      polling = true;
      const revision = held.revision;
      try {
        const value = Schema.decodeUnknownSync(Status)(await send("/api/relay", {}));
        if (owner.current !== held || held.revision !== revision || controller.signal.aborted)
          return;
        setStatus(value);
        // A successful poll retires only an earlier poll failure; a failed
        // change stays visible until the owner acts again.
        setErrorKind((current) => (current === "load" ? null : current));
        if (!networkEdited.current)
          setNetworksText(
            value.networkSettings?.length ? JSON.stringify(value.networkSettings, null, 2) : "",
          );
      } catch {
        if (owner.current === held && held.revision === revision && !controller.signal.aborted)
          setErrorKind((current) => current ?? "load");
      } finally {
        polling = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 5_000);
    return () => {
      clearInterval(timer);
      controller.abort();
      if (owner.current === held) owner.current = undefined;
    };
  }, [environmentId, request]);

  useEffect(() => {
    const primaryRelay = readPrimaryRelay();
    const matchedPrimary =
      primaryRelay && (!environmentId || primaryRelay.environmentId === environmentId)
        ? primaryRelay
        : undefined;
    const isRemote =
      environmentId && environmentId !== readPrimaryEnvironmentDescriptor()?.environmentId;
    const remote = isRemote ? getSavedEnvironmentRecord(environmentId) : null;
    const savedRelay = remote?.httpBaseUrl ? readSavedRelay(remote.httpBaseUrl) : undefined;
    const activeRelay = matchedPrimary ?? savedRelay;
    if (!activeRelay?.transportMode) {
      setTransportMode(undefined);
      return;
    }
    setTransportMode(activeRelay.transportMode);
    return activeRelay.onTransportChange?.((mode) => setTransportMode(mode));
  }, [environmentId, status]);

  const mutate = async (
    path: string,
    body: unknown,
    action: "status" | "p2p" | "invite" | "revoke",
    failure: RelayErrorKind = action === "p2p" ? "status" : action,
  ) => {
    const held = owner.current;
    if (!held || busy) return;
    const revision = ++held.revision;
    copyAttempt.current = undefined;
    setCopyStatus(null);
    setBusy(true);
    setErrorKind(null);
    if (action === "status") {
      setLink(undefined);
      setShowQr(false);
      invitationId.current = undefined;
    }
    try {
      const result = await held.request(path, { method: "POST", body: JSON.stringify(body) });
      if (owner.current !== held || held.controller.signal.aborted || held.revision !== revision)
        return;
      if (action === "invite") {
        const invitation = Schema.decodeUnknownSync(Invitation)(result);
        invitationId.current = invitation.id;
        setShowQr(false);
        setLink(invitation.url);
      } else if (action === "revoke") {
        invitationId.current = undefined;
        setShowQr(false);
        setLink(undefined);
      } else setStatus(Schema.decodeUnknownSync(Status)(result));
    } catch {
      if (owner.current === held && !held.controller.signal.aborted) setErrorKind(failure);
    } finally {
      if (owner.current === held && !held.controller.signal.aborted && held.revision === revision)
        setBusy(false);
    }
  };
  const copyInvitation = async () => {
    const held = owner.current;
    const id = invitationId.current;
    if (!held || held.controller.signal.aborted || busy || !id || !link) return;
    const attempt = {};
    copyAttempt.current = attempt;
    const revision = held.revision;
    const isCurrent = () =>
      owner.current === held &&
      !held.controller.signal.aborted &&
      held.revision === revision &&
      invitationId.current === id &&
      copyAttempt.current === attempt;
    setCopyStatus(null);
    try {
      await copyTextToClipboard(link);
      if (isCurrent()) setCopyStatus("copied");
    } catch {
      if (isCurrent()) setCopyStatus("failed");
    }
  };
  const enabled = status?.enabled === true;
  const p2pAvailable = status?.p2pAvailable !== false;
  const p2pEnabled = status?.p2pEnabled ?? true;
  const connected = enabled && status.networks.some((network) => network.serving > 0);
  const servingNetworkId = status?.networks.find((network) => network.serving > 0)?.networkId;
  const phase = !enabled
    ? null
    : connected
      ? uiText("Connected", undefined, undefined, uiLocale)
      : status.phase === "unavailable" || status.phase === "reconnecting"
        ? uiText("Reconnecting", undefined, undefined, uiLocale)
        : uiText("Connecting", undefined, undefined, uiLocale);
  return (
    <SettingsRow
      searchId="connections.relay"
      className="pb-3.5"
      title={uiText("Relay", undefined, undefined, uiLocale)}
      description={uiText(
        "Reach this server from anywhere, without a tunnel.",
        undefined,
        undefined,
        uiLocale,
      )}
      status={
        error ? (
          <span role="alert" data-slot="relay-error" className="block text-destructive-foreground">
            {relayErrorMessage(error, uiLocale)}
          </span>
        ) : null
      }
      control={
        <>
          {phase ? <Badge variant={connected ? "success" : "secondary"}>{phase}</Badge> : null}
          {transportMode ? (
            <Badge variant={transportMode === "direct" ? "success" : "secondary"}>
              {transportMode === "direct"
                ? uiText("Direct", undefined, undefined, uiLocale)
                : uiText("Relayed", undefined, undefined, uiLocale)}
            </Badge>
          ) : null}
          <Switch
            aria-label={uiText("Relay", undefined, undefined, uiLocale)}
            checked={enabled}
            disabled={!status || busy}
            onCheckedChange={(next) => void mutate("/api/relay", { enabled: next }, "status")}
          />
        </>
      }
    >
      <SettingsNested open={enabled} className="mb-0">
        {enabled ? (
          <>
            <SettingsNestedRow
              title={uiText("Direct peer-to-peer", undefined, undefined, uiLocale)}
              description={
                p2pAvailable
                  ? uiText(
                      "Upgrade compatible sessions to direct encrypted WebRTC connections.",
                      undefined,
                      undefined,
                      uiLocale,
                    )
                  : uiText(
                      "Direct WebRTC upgrade is unavailable in this build. Connections use the encrypted relay.",
                      undefined,
                      undefined,
                      uiLocale,
                    )
              }
              control={
                <Switch
                  aria-label={uiText("Direct peer-to-peer", undefined, undefined, uiLocale)}
                  checked={p2pAvailable && p2pEnabled}
                  disabled={!status || busy || !p2pAvailable}
                  onCheckedChange={(next) =>
                    void mutate("/api/relay", { p2pEnabled: next }, "p2p", "status")
                  }
                />
              }
            />
            <SettingsNestedRow
              title={uiText("Invite a device", undefined, undefined, uiLocale)}
              description={
                connected
                  ? undefined
                  : uiText(
                      "Cafe will keep trying to connect automatically.",
                      undefined,
                      undefined,
                      uiLocale,
                    )
              }
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !servingNetworkId}
                  onClick={() =>
                    servingNetworkId
                      ? void mutate(
                          "/api/relay/invitations",
                          { networkId: servingNetworkId, role: grantOwner ? "owner" : "client" },
                          "invite",
                        )
                      : undefined
                  }
                >
                  {uiText("Create relay invitation", undefined, undefined, uiLocale)}
                </Button>
              }
            >
              <div className="space-y-3 pt-2 pb-1">
                <label className="flex items-start gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={grantOwner}
                    onCheckedChange={setGrantOwner}
                    disabled={busy}
                    className="mt-px"
                  />
                  <span className="space-y-0.5">
                    <span className="block">
                      {uiText("Grant owner access to this device", undefined, undefined, uiLocale)}
                    </span>
                    {grantOwner ? (
                      <span className="block text-muted-foreground">
                        {uiText(
                          "Owner devices can manage server settings, issue pairing links, and manage other devices.",
                          undefined,
                          undefined,
                          uiLocale,
                        )}
                      </span>
                    ) : null}
                  </span>
                </label>
                {link ? (
                  <div className="space-y-2 rounded-xl border border-border-subtle bg-muted/30 p-3">
                    <Input
                      aria-label={uiText("Relay invitation link", undefined, undefined, uiLocale)}
                      readOnly
                      value={link}
                      className="w-full font-mono text-xs"
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <p className="text-xs text-muted-foreground">
                      {uiText(
                        "On the other device, add a server and choose Relay host. This one-use link expires within five minutes.",
                        undefined,
                        undefined,
                        uiLocale,
                      )}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void copyInvitation()}
                      >
                        {copyStatus === "copied"
                          ? uiText("Copied", undefined, undefined, uiLocale)
                          : uiText("Copy invitation", undefined, undefined, uiLocale)}
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        aria-expanded={showQr}
                        onClick={() => setShowQr((current) => !current)}
                      >
                        {showQr
                          ? uiText("Hide QR code", undefined, undefined, uiLocale)
                          : uiText("Show QR code", undefined, undefined, uiLocale)}
                      </Button>
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        disabled={busy}
                        onClick={() =>
                          void mutate(
                            "/api/relay/invitations/revoke",
                            { id: invitationId.current },
                            "revoke",
                          )
                        }
                      >
                        {uiText("Revoke invitation", undefined, undefined, uiLocale)}
                      </Button>
                    </div>
                    {showQr ? (
                      <div className="inline-flex rounded-lg bg-white p-3">
                        <QRCodeSvg
                          value={link}
                          size={200}
                          level="L"
                          foregroundColor="#111111"
                          backgroundColor="#ffffff"
                          title={uiText("Relay invitation QR code", undefined, undefined, uiLocale)}
                        />
                      </div>
                    ) : null}
                    {copyStatus === "failed" ? (
                      <p role="status" className="text-xs text-destructive-foreground">
                        {uiText(
                          "Could not copy the relay invitation. Select the link and copy it manually.",
                          undefined,
                          undefined,
                          uiLocale,
                        )}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </SettingsNestedRow>
          </>
        ) : null}
      </SettingsNested>
      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="pt-2">
        <CollapsibleTrigger className="group focus-ring -mx-1 flex items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-xs font-medium text-muted-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground">
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 transition-transform duration-(--duration-fast) ease-out group-data-[panel-open]:rotate-90 motion-reduce:transition-none"
          />
          {uiText("Advanced relay settings", undefined, undefined, uiLocale)}
        </CollapsibleTrigger>
        <CollapsiblePanel keepMounted className="-mx-1 px-1">
          <div className="space-y-3 pt-3 pb-1">
            <p className="text-xs text-muted-foreground">
              {uiText(
                "Cafe relays are set up automatically. Use a custom network only if you trust its operator.",
                undefined,
                undefined,
                uiLocale,
              )}
            </p>
            <ul
              aria-label={uiText("Cafe relay hosts", undefined, undefined, uiLocale)}
              className="flex flex-wrap gap-1.5"
            >
              {CAFE_RELAY_NETWORK.bootstrapUrls.map((url) => (
                <li
                  key={url}
                  className="rounded-md border border-border-subtle bg-muted/40 px-2 py-0.5 font-mono text-2xs text-muted-foreground"
                >
                  {new URL(url).hostname}
                </li>
              ))}
            </ul>
            <label className="block space-y-1.5">
              <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                {uiText("Custom relay networks", undefined, undefined, uiLocale)}
                <InfoTip label={uiText("About custom networks", undefined, undefined, uiLocale)}>
                  {uiText(
                    "Paste a public network configuration, or leave empty to use Cafe relays. Host keys and invitations do not belong here.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                </InfoTip>
              </span>
              <Textarea
                aria-label={uiText("Custom relay networks", undefined, undefined, uiLocale)}
                value={networksText}
                onChange={(event) => {
                  networkEdited.current = true;
                  setNetworksText(event.target.value);
                }}
                className="min-h-28 font-mono text-xs"
              />
            </label>
            <div className="flex justify-end">
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !status}
                onClick={() => {
                  let networks: typeof Networks.Type;
                  try {
                    networks = Schema.decodeUnknownSync(Networks)(
                      networksText.trim() ? JSON.parse(networksText) : [],
                    );
                  } catch {
                    setErrorKind("networks-invalid");
                    return;
                  }
                  void mutate("/api/relay/networks", { networks }, "status", "networks");
                }}
              >
                {uiText("Save relay network", undefined, undefined, uiLocale)}
              </Button>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </SettingsRow>
  );
}
