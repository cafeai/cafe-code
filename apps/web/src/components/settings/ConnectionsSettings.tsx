import { useUiLocale, useUiPresentation } from "~/i18n";
import { AndroidRelayConnectionSettings } from "./AndroidRelayConnectionSettings";
import { RelayConnectionsSettings } from "./RelayConnectionsSettings";
import { uiFormatDateTime, uiText, type UiLocale } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import {
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  MonitorIcon,
  MonitorSmartphoneIcon,
  PlusIcon,
  SmartphoneIcon,
  TabletIcon,
  TriangleAlertIcon,
} from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type AuthClientSession,
  type AuthPairingLink,
  type AuthSessionRole,
  type AdvertisedEndpoint,
  type DesktopServerExposureState,
} from "@cafecode/contracts";
import { CAFE_CODE_HTTPS_CERTIFICATE_PATH } from "@cafecode/shared/environmentEndpoint";
import * as DateTime from "effect/DateTime";

import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import { cn } from "../../lib/utils";
import {
  formatElapsedDurationLabel,
  formatExpiresInLabel,
  formatRelativeTimeLabel,
} from "../../timestampFormat";
import { resolveDesktopPairingUrl } from "./pairingUrls";
import {
  BusyButtonLabel,
  SettingsNested,
  SettingsNestedRow,
  SettingsPageContainer,
  SettingsReveal,
  SettingsRow,
  SettingsSavedIndicator,
  SettingsSection,
  useRelativeTimeTick,
  useSavedFlash,
} from "./settingsLayout";
import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { InfoTip } from "../ui/info-tip";
import { Input } from "../ui/input";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { Group, GroupSeparator } from "../ui/group";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { setPairingTokenOnUrl } from "../../pairingUrl";
import {
  getPrimarySessionRole,
  isLoopbackHostname,
  readPrimaryEnvironmentDescriptor,
  subscribePrimarySessionRole,
  type ServerClientSessionRecord,
  type ServerPairingLinkRecord,
} from "~/environments/primary";
import type { WsRpcClient } from "~/rpc/wsRpcClient";
import {
  getEnvironmentHttpBaseUrl,
  getPrimaryEnvironmentConnection,
  readEnvironmentConnection,
} from "~/environments/runtime";
import { isRemoteEnvironmentAuthHttpError } from "~/environments/remote/api";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { createWorkspaceAuthApi } from "~/environments/workspaceAuth";
import { TwoFactorManagementRow } from "./TwoFactorManagementRow";
import { useUiStateStore } from "~/uiStateStore";
import { resolveServerConfigVersionMismatch } from "~/versionSkew";
import { useServerConfig } from "~/rpc/serverState";
import { SavedEnvironmentsSettings } from "./SavedEnvironmentsSettings";
import { HttpsCertificateNamesRow } from "./HttpsCertificateNamesRow";

type ConnectionFeedbackCode =
  | "password-empty"
  | "password-short"
  | "password-mismatch"
  | "password-update-failed"
  | "password-disable-failed"
  | "password-load-failed"
  | "exposure-update-failed"
  | "https-update-failed"
  | "pairing-create-failed"
  | "pairing-revoke-failed"
  | "client-revoke-failed"
  | "client-role-update-failed"
  | "other-clients-revoke-failed"
  | "exposure-load-failed"
  | "endpoints-load-failed";

/**
 * Failure kinds the page can tell apart from typed errors alone. Server and
 * desktop failures arrive as `Error`s whose message may be a received response
 * body (or a JSON parse failure of one); that text is never displayed or
 * retained. Only the error's type/status selects one of these finite kinds.
 */
type ConnectionFailureKind = "failed" | "denied" | "busy";

type ConnectionFeedback = {
  readonly code: ConnectionFeedbackCode;
  readonly kind: ConnectionFailureKind;
};

function connectionFailureKind(error: unknown): ConnectionFailureKind {
  if (isRemoteEnvironmentAuthHttpError(error)) {
    if (error.status === 401 || error.status === 403) return "denied";
    if (error.status === 429) return "busy";
  }
  return "failed";
}

/**
 * Retain a finite Cafe code plus the failure kind, never the error message. A
 * language change can reformat these codes without repeating any password,
 * network or authentication operation.
 */
function connectionFeedback(error: unknown, code: ConnectionFeedbackCode): ConnectionFeedback {
  return { code, kind: connectionFailureKind(error) };
}

function validationFeedback(code: ConnectionFeedbackCode): ConnectionFeedback {
  return { code, kind: "failed" };
}

function formatConnectionFeedback(feedback: ConnectionFeedback, locale: UiLocale): string {
  if (feedback.kind === "denied") {
    return uiText(
      "This server refused the request. Sign in again as an owner.",
      undefined,
      undefined,
      locale,
    );
  }
  if (feedback.kind === "busy") {
    return uiText(
      "Too many requests. Wait a moment, then try again.",
      undefined,
      undefined,
      locale,
    );
  }
  switch (feedback.code) {
    case "password-empty":
      return uiText("Enter an admin password.", undefined, undefined, locale);
    case "password-short":
      return uiText("Admin password must be at least 8 characters.", undefined, undefined, locale);
    case "password-mismatch":
      return uiText("Passwords do not match.", undefined, undefined, locale);
    case "password-update-failed":
      return uiText("Failed to update admin password.", undefined, undefined, locale);
    case "password-disable-failed":
      return uiText("Failed to disable admin password.", undefined, undefined, locale);
    case "password-load-failed":
      return uiText("Failed to load admin password status.", undefined, undefined, locale);
    case "exposure-update-failed":
      return uiText("Failed to update network exposure.", undefined, undefined, locale);
    case "https-update-failed":
      return uiText("Failed to update HTTPS.", undefined, undefined, locale);
    case "pairing-create-failed":
      return uiText("Failed to create pairing URL.", undefined, undefined, locale);
    case "pairing-revoke-failed":
      return uiText("Failed to revoke pairing link.", undefined, undefined, locale);
    case "client-revoke-failed":
      return uiText("Failed to revoke client access.", undefined, undefined, locale);
    case "client-role-update-failed":
      return uiText("Failed to update device role.", undefined, undefined, locale);
    case "other-clients-revoke-failed":
      return uiText("Failed to revoke other clients.", undefined, undefined, locale);
    case "exposure-load-failed":
      return uiText("Failed to load network exposure state.", undefined, undefined, locale);
    case "endpoints-load-failed":
      return uiText("Failed to load reachable endpoints.", undefined, undefined, locale);
  }
}

function formatAccessTimestamp(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return uiFormatDateTime(parsed, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Inline copy feedback for one group of copy buttons. Each attempt carries its
 * own token, so a late clipboard result (after a newer copy or unmount) cannot
 * overwrite the current "Copied"/failure state. Failures never show the
 * clipboard error text.
 */
function useInlineCopy() {
  const [state, setState] = useState<{
    readonly key: string;
    readonly outcome: "copied" | "failed";
  } | null>(null);
  const attempt = useRef<object | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      attempt.current = null;
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const copy = useCallback((key: string, value: string) => {
    const token = {};
    attempt.current = token;
    if (timer.current) clearTimeout(timer.current);
    setState(null);
    copyTextToClipboard(value).then(
      () => {
        if (attempt.current !== token) return;
        setState({ key, outcome: "copied" });
        timer.current = setTimeout(() => {
          if (attempt.current === token) setState(null);
        }, 1_600);
      },
      () => {
        if (attempt.current === token) setState({ key, outcome: "failed" });
      },
    );
  }, []);
  return {
    copy,
    copiedKey: state?.outcome === "copied" ? state.key : null,
    failedKey: state?.outcome === "failed" ? state.key : null,
  } as const;
}

function sortDesktopPairingLinks(links: ReadonlyArray<ServerPairingLinkRecord>) {
  return [...links].toSorted(
    (left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime(),
  );
}

function sortDesktopClientSessions(sessions: ReadonlyArray<ServerClientSessionRecord>) {
  return [...sessions].toSorted((left, right) => {
    if (left.current !== right.current) {
      return left.current ? -1 : 1;
    }
    if (left.connected !== right.connected) {
      return left.connected ? -1 : 1;
    }
    return new Date(right.issuedAt).getTime() - new Date(left.issuedAt).getTime();
  });
}

function toDesktopPairingLinkRecord(pairingLink: AuthPairingLink): ServerPairingLinkRecord {
  return {
    ...pairingLink,
    createdAt: DateTime.formatIso(pairingLink.createdAt),
    expiresAt: DateTime.formatIso(pairingLink.expiresAt),
  };
}

function toDesktopClientSessionRecord(clientSession: AuthClientSession): ServerClientSessionRecord {
  return {
    ...clientSession,
    issuedAt: DateTime.formatIso(clientSession.issuedAt),
    expiresAt: DateTime.formatIso(clientSession.expiresAt),
    lastConnectedAt:
      clientSession.lastConnectedAt === null
        ? null
        : DateTime.formatIso(clientSession.lastConnectedAt),
  };
}

function upsertDesktopPairingLink(
  current: ReadonlyArray<ServerPairingLinkRecord>,
  next: ServerPairingLinkRecord,
) {
  const existingIndex = current.findIndex((pairingLink) => pairingLink.id === next.id);
  if (existingIndex === -1) {
    return sortDesktopPairingLinks([...current, next]);
  }
  const updated = [...current];
  updated[existingIndex] = next;
  return sortDesktopPairingLinks(updated);
}

function removeDesktopPairingLink(current: ReadonlyArray<ServerPairingLinkRecord>, id: string) {
  return current.filter((pairingLink) => pairingLink.id !== id);
}

function upsertDesktopClientSession(
  current: ReadonlyArray<ServerClientSessionRecord>,
  next: ServerClientSessionRecord,
) {
  const existingIndex = current.findIndex(
    (clientSession) => clientSession.sessionId === next.sessionId,
  );
  if (existingIndex === -1) {
    return sortDesktopClientSessions([...current, next]);
  }
  const updated = [...current];
  updated[existingIndex] = next;
  return sortDesktopClientSessions(updated);
}

function removeDesktopClientSession(
  current: ReadonlyArray<ServerClientSessionRecord>,
  sessionId: ServerClientSessionRecord["sessionId"],
) {
  return current.filter((clientSession) => clientSession.sessionId !== sessionId);
}

function selectPairingEndpoint(
  endpoints: ReadonlyArray<AdvertisedEndpoint>,
  defaultEndpointKey?: string | null,
): AdvertisedEndpoint | null {
  const availableEndpoints = endpoints.filter((endpoint) => endpoint.status !== "unavailable");
  if (defaultEndpointKey) {
    const selectedEndpoint = availableEndpoints.find(
      (endpoint) => endpointDefaultPreferenceKey(endpoint) === defaultEndpointKey,
    );
    if (selectedEndpoint) {
      return selectedEndpoint;
    }
  }
  return (
    availableEndpoints.find((endpoint) => endpoint.isDefault) ??
    availableEndpoints.find((endpoint) => endpoint.reachability !== "loopback") ??
    null
  );
}

function endpointDefaultPreferenceKey(endpoint: AdvertisedEndpoint): string {
  // Native source-owned display labels may change language. A supplied stable
  // preference receipt preserves their earlier selection independently of
  // translated copy; legacy/addon/user endpoint labels remain opaque below.
  if (endpoint.defaultPreferenceKey) return endpoint.defaultPreferenceKey;
  if (endpoint.id.startsWith("desktop-loopback:")) {
    return "desktop-core:loopback:http";
  }
  if (endpoint.id.startsWith("desktop-lan:")) {
    return "desktop-core:lan:http";
  }

  let scheme = "unknown";
  try {
    scheme = new URL(endpoint.httpBaseUrl).protocol.replace(/:$/u, "");
  } catch {
    // Keep the stored preference stable even if a custom endpoint is malformed.
  }

  return `${endpoint.provider.id}:${endpoint.reachability}:${scheme}:${endpoint.label}`;
}

function resolveAdvertisedEndpointPairingUrl(
  endpoint: AdvertisedEndpoint,
  credential: string,
): string {
  return resolveDesktopPairingUrl(endpoint.httpBaseUrl, credential);
}

function resolveCurrentOriginPairingUrl(credential: string): string {
  const url = new URL("/pair", window.location.href);
  return setPairingTokenOnUrl(url, credential).toString();
}

/**
 * The addresses other devices can use, as copyable chips. The chip that
 * pairing links use is marked "Default"; nodes are keyed by the stable
 * canonical endpoint id, so a translated label never becomes an identity.
 */
function ReachableAddressChips({
  endpoints,
  defaultEndpointKey,
  fallbackUrl,
}: {
  endpoints: ReadonlyArray<AdvertisedEndpoint>;
  defaultEndpointKey: string | null;
  fallbackUrl: string | null;
}) {
  const uiLocale = useUiLocale();
  const { copy, copiedKey, failedKey } = useInlineCopy();
  const items =
    endpoints.length > 0
      ? endpoints.map((endpoint) => ({
          key: endpoint.id,
          label: endpoint.label as string | null,
          url: endpoint.httpBaseUrl,
          isDefault: endpointDefaultPreferenceKey(endpoint) === defaultEndpointKey,
          isAvailable: endpoint.status !== "unavailable",
        }))
      : fallbackUrl
        ? [
            {
              key: "fallback",
              label: null as string | null,
              url: fallbackUrl,
              isDefault: false,
              isAvailable: true,
            },
          ]
        : [];
  if (items.length === 0) return null;
  return (
    <div className="space-y-1.5 pt-1 pb-2">
      <ul
        aria-label={uiText("Addresses", undefined, undefined, uiLocale)}
        className="flex flex-wrap gap-2"
      >
        {items.map((item) => (
          <li
            key={item.key}
            data-endpoint-id={item.key}
            className={cn(
              "inline-flex h-7 min-w-0 max-w-full items-center gap-2 rounded-md border bg-muted/40 pr-0.5 pl-2.5 text-xs",
              item.isDefault ? "border-primary/40" : "border-border-subtle",
              !item.isAvailable && "opacity-60",
            )}
          >
            {item.label ? (
              <span data-slot="endpoint-label" className="shrink-0 text-muted-foreground">
                {item.label}
              </span>
            ) : null}
            <span data-slot="endpoint-url" className="min-w-0 truncate font-mono select-all">
              {item.url}
            </span>
            {item.isDefault ? (
              <span className="shrink-0 text-2xs font-medium text-primary">
                {uiText("Default", undefined, undefined, uiLocale)}
              </span>
            ) : null}
            {!item.isAvailable ? (
              <span className="shrink-0 text-2xs text-muted-foreground">
                {uiText("Unavailable", undefined, undefined, uiLocale)}
              </span>
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-6 shrink-0 sm:size-6"
              aria-label={uiText("Copy {address}", { address: item.url }, undefined, uiLocale)}
              onClick={() => copy(item.key, item.url)}
            >
              {copiedKey === item.key ? (
                <CheckIcon aria-hidden className="size-3 text-success-foreground" />
              ) : (
                <CopyIcon aria-hidden className="size-3" />
              )}
            </Button>
          </li>
        ))}
      </ul>
      {failedKey ? (
        <p role="status" className="text-2xs text-destructive-foreground">
          {uiText(
            "Couldn't copy. Select the address and copy it manually.",
            undefined,
            undefined,
            uiLocale,
          )}
        </p>
      ) : null}
    </div>
  );
}

type PendingPairingCodeProps = {
  pairingLink: ServerPairingLinkRecord;
  endpointUrl: string | null | undefined;
  endpoints: ReadonlyArray<AdvertisedEndpoint>;
  defaultEndpointKey: string | null;
  revealed: boolean;
  onRevealedChange: (id: string, revealed: boolean) => void;
  revokingPairingLinkId: string | null;
  onRevoke: (id: string) => void;
};

/**
 * One outstanding one-time pairing credential. The code and its QR code are
 * shown only while the owner reveals them (a freshly created code starts
 * revealed); hidden codes are not rendered at all. The link expires on the
 * server; the row disappears at its expiry instant.
 */
const PendingPairingCode = memo(function PendingPairingCode({
  pairingLink,
  endpointUrl,
  endpoints,
  defaultEndpointKey,
  revealed,
  onRevealedChange,
  revokingPairingLinkId,
  onRevoke,
}: PendingPairingCodeProps) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const nowMs = useRelativeTimeTick(1_000);
  const expiresAtMs = useMemo(
    () => new Date(pairingLink.expiresAt).getTime(),
    [pairingLink.expiresAt],
  );
  const { copy, copiedKey, failedKey } = useInlineCopy();

  const currentOriginPairingUrl = useMemo(
    () => resolveCurrentOriginPairingUrl(pairingLink.credential),
    [pairingLink.credential],
  );
  const endpointPairingUrl = useMemo(() => {
    const endpoint = selectPairingEndpoint(endpoints, defaultEndpointKey);
    return endpoint ? resolveAdvertisedEndpointPairingUrl(endpoint, pairingLink.credential) : null;
  }, [defaultEndpointKey, endpoints, pairingLink.credential]);
  const endpointCopyOptions = useMemo(
    () =>
      endpoints
        .filter((endpoint) => endpoint.status !== "unavailable")
        .map((endpoint) => ({
          key: endpointDefaultPreferenceKey(endpoint),
          label: endpoint.label,
          url: resolveAdvertisedEndpointPairingUrl(endpoint, pairingLink.credential),
        })),
    [endpoints, pairingLink.credential],
  );
  const shareablePairingUrl =
    endpointPairingUrl ??
    (endpointUrl != null && endpointUrl !== ""
      ? resolveDesktopPairingUrl(endpointUrl, pairingLink.credential)
      : isLoopbackHostname(window.location.hostname)
        ? null
        : currentOriginPairingUrl);

  if (expiresAtMs <= nowMs) {
    return null;
  }

  const isRevoking = revokingPairingLinkId === pairingLink.id;
  const roleLabel =
    pairingLink.role === "owner"
      ? uiText("Owner", undefined, undefined, uiLocale)
      : uiText("Client", undefined, undefined, uiLocale);
  const primaryLabel =
    pairingLink.label ??
    uiText(
      "{role, select, owner {Owner link} other {Client link}}",
      { role: pairingLink.role },
      undefined,
      uiLocale,
    );
  const failedValue =
    failedKey === "code"
      ? pairingLink.credential
      : failedKey !== null
        ? (endpointCopyOptions.find((option) => option.key === failedKey)?.url ??
          shareablePairingUrl)
        : null;

  return (
    <div
      data-pairing-link-id={pairingLink.id}
      className="rounded-xl border border-border-subtle bg-muted/30 p-3"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <h4 className="truncate text-ui font-medium text-foreground">{primaryLabel}</h4>
          <Tooltip>
            <TooltipTrigger
              delay={500}
              render={<p className="w-fit text-xs text-muted-foreground tabular-nums" />}
            >
              {[roleLabel, uiPresentation.formatExpiresInLabel(pairingLink.expiresAt, nowMs)].join(
                " · ",
              )}
            </TooltipTrigger>
            <TooltipPopup side="top">
              <UiMessage
                message="Expires <slot1></slot1>"
                slots={{ slot1: formatAccessTimestamp(pairingLink.expiresAt) }}
              />
            </TooltipPopup>
          </Tooltip>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            aria-expanded={revealed}
            onClick={() => onRevealedChange(pairingLink.id, !revealed)}
          >
            {revealed
              ? uiText("Hide code", undefined, undefined, uiLocale)
              : uiText("Show code", undefined, undefined, uiLocale)}
          </Button>
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={isRevoking}
            aria-busy={isRevoking || undefined}
            onClick={() => void onRevoke(pairingLink.id)}
          >
            <BusyButtonLabel busy={isRevoking}>
              {uiText("Revoke", undefined, undefined, uiLocale)}
            </BusyButtonLabel>
          </Button>
        </div>
      </div>
      <SettingsReveal open={revealed}>
        {revealed ? (
          <div className="flex flex-col gap-4 pt-3 sm:flex-row sm:items-center">
            {shareablePairingUrl ? (
              <QRCodeSvg
                value={shareablePairingUrl}
                size={112}
                level="M"
                marginSize={2}
                className="shrink-0 self-start rounded-lg"
                title={uiText(
                  "Pairing link — scan to open on another device",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              />
            ) : null}
            <div className="min-w-0 space-y-2">
              <code
                aria-label={uiText("Pairing code", undefined, undefined, uiLocale)}
                className="block font-mono text-lg tracking-widest break-all select-all text-foreground"
              >
                {pairingLink.credential}
              </code>
              <p className="text-xs text-muted-foreground">
                {shareablePairingUrl
                  ? uiText(
                      "Scan the QR code, or enter the code on the other device.",
                      undefined,
                      undefined,
                      uiLocale,
                    )
                  : uiText(
                      "Copy the code and pair using this server''s network address.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {shareablePairingUrl ? (
                  <Group aria-label={uiText("Copy pairing link", undefined, undefined, uiLocale)}>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => copy("link", shareablePairingUrl)}
                    >
                      {copiedKey === "link" ? (
                        <CheckIcon aria-hidden className="size-3 text-success-foreground" />
                      ) : (
                        <CopyIcon aria-hidden className="size-3" />
                      )}
                      {uiText("Copy link", undefined, undefined, uiLocale)}
                    </Button>
                    <GroupSeparator />
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="outline"
                            aria-label={uiText(
                              "Choose endpoint to copy",
                              undefined,
                              undefined,
                              uiLocale,
                            )}
                          />
                        }
                      >
                        <ChevronDownIcon className="size-3.5" />
                      </MenuTrigger>
                      <MenuPopup align="end" className="min-w-60">
                        {endpointCopyOptions.length > 0 ? (
                          <>
                            <MenuGroup>
                              <MenuGroupLabel>
                                {uiText("Pairing URLs", undefined, undefined, uiLocale)}
                              </MenuGroupLabel>
                              {endpointCopyOptions.map((option) => (
                                <MenuItem
                                  key={option.key}
                                  onClick={() => copy(option.key, option.url)}
                                >
                                  <span className="block min-w-0 flex-1 truncate">
                                    {option.label}
                                  </span>
                                </MenuItem>
                              ))}
                            </MenuGroup>
                            <MenuSeparator />
                          </>
                        ) : null}
                        <MenuItem onClick={() => copy("code", pairingLink.credential)}>
                          {uiText("Copy code", undefined, undefined, uiLocale)}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  </Group>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => copy("code", pairingLink.credential)}
                  >
                    {copiedKey === "code" ? (
                      <CheckIcon aria-hidden className="size-3 text-success-foreground" />
                    ) : (
                      <CopyIcon aria-hidden className="size-3" />
                    )}
                    {uiText("Copy code", undefined, undefined, uiLocale)}
                  </Button>
                )}
                {copiedKey !== null ? (
                  <span aria-live="polite" className="text-2xs text-success-foreground">
                    {uiText("Copied", undefined, undefined, uiLocale)}
                  </span>
                ) : null}
              </div>
              {failedValue ? (
                <div className="space-y-1">
                  <p role="status" className="text-2xs text-destructive-foreground">
                    {uiText(
                      "Couldn't copy. Select it below and copy it manually.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </p>
                  <Input
                    readOnly
                    aria-label={uiText("Pairing value", undefined, undefined, uiLocale)}
                    value={failedValue}
                    className="font-mono text-xs"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </SettingsReveal>
    </div>
  );
});

type PairDeviceRowProps = {
  createPairingCredential: ReturnType<
    typeof createWorkspaceAuthApi
  >["createServerPairingCredential"];
  endpoints: ReadonlyArray<AdvertisedEndpoint>;
  defaultEndpointKey: string | null;
  onSetDefaultEndpoint: (endpoint: AdvertisedEndpoint) => void;
  onCreated: (id: string) => void;
  children: ReactNode;
};

/**
 * "Pair a device": an explicit inline form issues a one-time pairing code (no
 * code is minted just by opening the row), and outstanding codes are listed
 * beneath it. When more than one address is reachable, the owner chooses the
 * address pairing links use.
 */
function PairDeviceRow({
  createPairingCredential,
  endpoints,
  defaultEndpointKey,
  onSetDefaultEndpoint,
  onCreated,
  children,
}: PairDeviceRowProps) {
  const uiLocale = useUiLocale();
  const [formOpen, setFormOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [grantOwner, setGrantOwner] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<ConnectionFeedback | null>(null);
  const labelInputRef = useRef<HTMLInputElement | null>(null);
  const availableEndpoints = endpoints.filter((endpoint) => endpoint.status !== "unavailable");
  const selectedEndpoint = selectPairingEndpoint(availableEndpoints, defaultEndpointKey);

  useEffect(() => {
    if (formOpen) labelInputRef.current?.focus();
  }, [formOpen]);

  const closeForm = () => {
    setFormOpen(false);
    setLabel("");
    setGrantOwner(false);
    setError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (isCreating) return;
    setIsCreating(true);
    setError(null);
    try {
      const result = await createPairingCredential(
        label,
        grantOwner ? { role: "owner" } : undefined,
      );
      onCreated(result.id);
      closeForm();
    } catch (caughtError) {
      setError(connectionFeedback(caughtError, "pairing-create-failed"));
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <SettingsNestedRow
      title={uiText("Pair a device", undefined, undefined, uiLocale)}
      className="pb-2"
      control={
        <>
          {availableEndpoints.length > 1 && selectedEndpoint ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    className="max-w-48 text-muted-foreground"
                    aria-label={uiText(
                      "Address used in pairing links: {address}",
                      { address: selectedEndpoint.label },
                      undefined,
                      uiLocale,
                    )}
                  />
                }
              >
                <span className="truncate">{selectedEndpoint.label}</span>
                <ChevronDownIcon aria-hidden className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="end" className="min-w-56">
                <MenuGroup>
                  <MenuGroupLabel>
                    {uiText("Address used in pairing links", undefined, undefined, uiLocale)}
                  </MenuGroupLabel>
                  <MenuRadioGroup
                    value={endpointDefaultPreferenceKey(selectedEndpoint)}
                    onValueChange={(value) => {
                      const endpoint = availableEndpoints.find(
                        (candidate) => endpointDefaultPreferenceKey(candidate) === value,
                      );
                      if (endpoint) onSetDefaultEndpoint(endpoint);
                    }}
                  >
                    {availableEndpoints.map((endpoint) => (
                      <MenuRadioItem
                        key={endpoint.id}
                        value={endpointDefaultPreferenceKey(endpoint)}
                      >
                        <span className="min-w-0">
                          <span className="block truncate">{endpoint.label}</span>
                          <span className="block truncate font-mono text-2xs text-muted-foreground">
                            {endpoint.httpBaseUrl}
                          </span>
                        </span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>
              </MenuPopup>
            </Menu>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            aria-expanded={formOpen}
            disabled={formOpen}
            onClick={() => setFormOpen(true)}
          >
            <PlusIcon aria-hidden className="size-3" />
            {uiText("New code", undefined, undefined, uiLocale)}
          </Button>
        </>
      }
    >
      <SettingsReveal open={formOpen}>
        <form
          onSubmit={(event) => void submit(event)}
          className="mt-2 space-y-3 rounded-xl border border-border-subtle p-3"
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              ref={labelInputRef}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              aria-label={uiText("Device name (optional)", undefined, undefined, uiLocale)}
              placeholder={uiText("Device name (optional)", undefined, undefined, uiLocale)}
              disabled={isCreating}
              className="sm:max-w-64"
            />
            <label className="flex items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={grantOwner}
                onCheckedChange={setGrantOwner}
                disabled={isCreating}
              />
              {uiText("Grant owner access to this device", undefined, undefined, uiLocale)}
            </label>
          </div>
          {grantOwner ? (
            <p className="text-xs text-muted-foreground">
              {uiText(
                "Owner devices can manage server settings, issue pairing links, and manage other devices.",
                undefined,
                undefined,
                uiLocale,
              )}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {formatConnectionFeedback(error, uiLocale)}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isCreating}
              onClick={closeForm}
            >
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={isCreating}
              aria-busy={isCreating || undefined}
            >
              <BusyButtonLabel busy={isCreating}>
                {uiText("Create code", undefined, undefined, uiLocale)}
              </BusyButtonLabel>
            </Button>
          </div>
        </form>
      </SettingsReveal>
      {children}
    </SettingsNestedRow>
  );
}

function clientDeviceTypeLabel(
  deviceType: AuthClientSession["client"]["deviceType"],
): string | null {
  // The authenticated device enum remains unchanged; only its finite display
  // labels are translated. Received OS/browser names are never title-cased.
  switch (deviceType) {
    case "desktop":
      return uiText("Desktop");
    case "mobile":
      return uiText("Mobile");
    case "tablet":
      return uiText("Tablet");
    case "bot":
      return uiText("Bot");
    case "unknown":
      return null;
  }
}

function ClientDeviceIcon({
  deviceType,
}: {
  deviceType: AuthClientSession["client"]["deviceType"];
}) {
  const className = "size-4 shrink-0 text-muted-foreground";
  switch (deviceType) {
    case "desktop":
      return <MonitorIcon aria-hidden className={className} />;
    case "mobile":
      return <SmartphoneIcon aria-hidden className={className} />;
    case "tablet":
      return <TabletIcon aria-hidden className={className} />;
    case "bot":
      return <BotIcon aria-hidden className={className} />;
    case "unknown":
      return <MonitorSmartphoneIcon aria-hidden className={className} />;
  }
}

type ConnectedClientListRowProps = {
  clientSession: ServerClientSessionRecord;
  revokingClientSessionId: string | null;
  updatingRoleClientSessionId: string | null;
  onRevokeSession: (sessionId: ServerClientSessionRecord["sessionId"]) => void;
  onUpdateSessionRole: (
    sessionId: ServerClientSessionRecord["sessionId"],
    role: AuthSessionRole,
  ) => Promise<void>;
};

const ConnectedClientListRow = memo(function ConnectedClientListRow({
  clientSession,
  revokingClientSessionId,
  updatingRoleClientSessionId,
  onRevokeSession,
  onUpdateSessionRole,
}: ConnectedClientListRowProps) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const [confirmPromoteOpen, setConfirmPromoteOpen] = useState(false);

  const nowMs = useRelativeTimeTick(30_000);
  const isLive = clientSession.current || clientSession.connected;
  const lastConnectedAt = clientSession.lastConnectedAt;
  const activityLabel = isLive
    ? uiText("Active now", undefined, undefined, uiLocale)
    : lastConnectedAt
      ? uiPresentation.formatRelativeTimeLabel(lastConnectedAt)
      : uiText("Not connected yet", undefined, undefined, uiLocale);
  const activityTooltip = isLive
    ? lastConnectedAt
      ? uiText(
          "Connected for {value0}",
          { value0: uiPresentation.formatElapsedDurationLabel(lastConnectedAt, nowMs) },
          undefined,
          uiLocale,
        )
      : uiText("Connected", undefined, undefined, uiLocale)
    : lastConnectedAt
      ? uiText(
          "Last connected at {value0}",
          { value0: formatAccessTimestamp(lastConnectedAt) },
          undefined,
          uiLocale,
        )
      : null;
  const roleLabel =
    clientSession.role === "owner"
      ? uiText("Owner", undefined, undefined, uiLocale)
      : uiText("Client", undefined, undefined, uiLocale);
  const deviceDetails = [
    uiPresentation.clientDeviceTypeLabel(clientSession.client.deviceType),
    clientSession.client.os ?? null,
    clientSession.client.browser ?? null,
    clientSession.client.ipAddress ?? null,
  ].filter((value): value is string => value !== null);
  const primaryLabel =
    clientSession.client.label ??
    ([clientSession.client.os, clientSession.client.browser].filter(Boolean).join(" · ") ||
      clientSession.subject);

  // Internal bridge/provider sessions can be revoked but never change role.
  const isProtectedSession =
    clientSession.subject === "cafe-mcp-local-bridge" ||
    clientSession.subject.startsWith("provider:");
  const isUpdatingRole = updatingRoleClientSessionId === clientSession.sessionId;
  const isRevoking = revokingClientSessionId === clientSession.sessionId;
  const isSessionBusy = isRevoking || isUpdatingRole;

  return (
    <SettingsRow
      title={
        <>
          <ClientDeviceIcon deviceType={clientSession.client.deviceType} />
          <span className="truncate">{primaryLabel}</span>
          {clientSession.current ? (
            <Badge variant="secondary">
              {uiText("This device", undefined, undefined, uiLocale)}
            </Badge>
          ) : null}
        </>
      }
      description={
        <span className="inline-flex items-center gap-1.5">
          {isLive ? (
            <span aria-hidden className="inline-flex size-1.5 rounded-full bg-success" />
          ) : null}
          {activityTooltip ? (
            <Tooltip>
              <TooltipTrigger delay={400} render={<span className="tabular-nums" />}>
                {[roleLabel, activityLabel].join(" · ")}
              </TooltipTrigger>
              <TooltipPopup side="top">{activityTooltip}</TooltipPopup>
            </Tooltip>
          ) : (
            <span>{[roleLabel, activityLabel].join(" · ")}</span>
          )}
        </span>
      }
      status={deviceDetails.length > 0 ? deviceDetails.join(" · ") : null}
      control={
        !clientSession.current ? (
          <>
            {!isProtectedSession ? (
              clientSession.role === "client" ? (
                <>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={isSessionBusy}
                    aria-busy={isUpdatingRole || undefined}
                    onClick={() => setConfirmPromoteOpen(true)}
                  >
                    <BusyButtonLabel busy={isUpdatingRole}>
                      {uiText("Promote to owner", undefined, undefined, uiLocale)}
                    </BusyButtonLabel>
                  </Button>
                  <AlertDialog
                    open={confirmPromoteOpen}
                    onOpenChange={(open) => {
                      if (!isUpdatingRole) {
                        setConfirmPromoteOpen(open);
                      }
                    }}
                  >
                    <AlertDialogPopup>
                      <AlertDialogHeader>
                        <AlertDialogTitle>
                          {uiText("Promote device to owner?", undefined, undefined, uiLocale)}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                          {uiText(
                            "Owner devices can manage server settings, issue pairing links, and manage other devices.",
                            undefined,
                            undefined,
                            uiLocale,
                          )}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogClose
                          disabled={isUpdatingRole}
                          render={<Button variant="outline" disabled={isUpdatingRole} />}
                        >
                          {uiText("Cancel", undefined, undefined, uiLocale)}
                        </AlertDialogClose>
                        <Button
                          disabled={isUpdatingRole}
                          aria-busy={isUpdatingRole || undefined}
                          onClick={() =>
                            void onUpdateSessionRole(clientSession.sessionId, "owner")
                              .then(() => setConfirmPromoteOpen(false))
                              .catch(() => undefined)
                          }
                        >
                          <BusyButtonLabel busy={isUpdatingRole}>
                            {uiText("Promote", undefined, undefined, uiLocale)}
                          </BusyButtonLabel>
                        </Button>
                      </AlertDialogFooter>
                    </AlertDialogPopup>
                  </AlertDialog>
                </>
              ) : (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={isSessionBusy}
                  aria-busy={isUpdatingRole || undefined}
                  onClick={() =>
                    void onUpdateSessionRole(clientSession.sessionId, "client").catch(
                      () => undefined,
                    )
                  }
                >
                  <BusyButtonLabel busy={isUpdatingRole}>
                    {uiText("Demote to client", undefined, undefined, uiLocale)}
                  </BusyButtonLabel>
                </Button>
              )
            ) : null}
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={isSessionBusy}
              aria-busy={isRevoking || undefined}
              onClick={() => void onRevokeSession(clientSession.sessionId)}
            >
              <BusyButtonLabel busy={isRevoking}>
                {uiText("Revoke", undefined, undefined, uiLocale)}
              </BusyButtonLabel>
            </Button>
          </>
        ) : null
      }
    />
  );
});

type AdminPasswordManagementRowProps = {
  configured: boolean | null;
  isLoading: boolean;
  isSaving: boolean;
  error: string | null;
  onSetPassword: (password: string) => Promise<void>;
  onClearPassword: () => Promise<void>;
};

/**
 * Admin password with an inline editor. Turning the switch on (or choosing
 * Change) unfolds a password + confirmation editor beneath the row; turning it
 * off still asks for confirmation because it removes a sign-in method. The
 * typed passwords are cleared on save, cancel and close, and never retained.
 */
const AdminPasswordManagementRow = memo(function AdminPasswordManagementRow({
  configured,
  isLoading,
  isSaving,
  error,
  onSetPassword,
  onClearPassword,
}: AdminPasswordManagementRowProps) {
  const uiLocale = useUiLocale();

  const [editing, setEditing] = useState(false);
  const [disableDialogOpen, setDisableDialogOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [formError, setFormError] = useState<ConnectionFeedback | null>(null);
  const [disableError, setDisableError] = useState<ConnectionFeedback | null>(null);
  const [saved, flashSaved] = useSavedFlash();
  const passwordInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editing) passwordInputRef.current?.focus();
  }, [editing]);

  const closeEditor = useCallback(() => {
    setEditing(false);
    setPassword("");
    setConfirmPassword("");
    setFormError(null);
  }, []);
  const openEditor = useCallback(() => {
    setEditing(true);
    setFormError(null);
  }, []);

  const handleSavePassword = async (event: FormEvent) => {
    event.preventDefault();
    if (isSaving) return;
    const nextPassword = password.trim();
    if (!nextPassword) {
      setFormError(validationFeedback("password-empty"));
      return;
    }
    if (nextPassword.length < 8) {
      setFormError(validationFeedback("password-short"));
      return;
    }
    if (nextPassword !== confirmPassword.trim()) {
      setFormError(validationFeedback("password-mismatch"));
      return;
    }

    setFormError(null);
    try {
      await onSetPassword(nextPassword);
      closeEditor();
      flashSaved();
    } catch (caughtError) {
      setFormError(connectionFeedback(caughtError, "password-update-failed"));
    }
  };
  const handleClearPassword = async () => {
    try {
      await onClearPassword();
      setDisableDialogOpen(false);
      flashSaved();
    } catch (caughtError) {
      setDisableError(connectionFeedback(caughtError, "password-disable-failed"));
    }
  };

  const isConfigured = configured === true;
  const controlsDisabled = isLoading || isSaving || configured === null;
  const showLoadingSpinner = useDelayedFlag(isLoading);

  return (
    <>
      <SettingsRow
        searchId="connections.adminPassword"
        className="pb-3.5"
        title={uiText("Admin password", undefined, undefined, uiLocale)}
        description={uiText("Sign in from the pairing screen.", undefined, undefined, uiLocale)}
        status={
          error && !editing ? (
            <span className="block text-destructive-foreground">{error}</span>
          ) : null
        }
        control={
          <>
            <SettingsSavedIndicator show={saved} />
            {showLoadingSpinner ? (
              <Spinner
                aria-label={uiText("Loading password status", undefined, undefined, uiLocale)}
                className="size-3.5 text-muted-foreground"
              />
            ) : null}
            {isConfigured && !editing ? (
              <Button size="xs" variant="outline" disabled={controlsDisabled} onClick={openEditor}>
                {uiText("Change", undefined, undefined, uiLocale)}
              </Button>
            ) : null}
            <Switch
              checked={isConfigured}
              disabled={controlsDisabled}
              onCheckedChange={(checked) => {
                if (checked) {
                  openEditor();
                } else if (!isConfigured) {
                  closeEditor();
                } else {
                  closeEditor();
                  setDisableError(null);
                  setDisableDialogOpen(true);
                }
              }}
              aria-label={uiText("Enable password authentication", undefined, undefined, uiLocale)}
            />
          </>
        }
      >
        <SettingsReveal open={editing}>
          <form onSubmit={(event) => void handleSavePassword(event)} className="space-y-2 pt-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                ref={passwordInputRef}
                type="password"
                autoComplete="new-password"
                aria-label={uiText("Admin password", undefined, undefined, uiLocale)}
                placeholder={uiText("New password", undefined, undefined, uiLocale)}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={isSaving}
                className="sm:max-w-56"
              />
              <Input
                type="password"
                autoComplete="new-password"
                aria-label={uiText("Confirm password", undefined, undefined, uiLocale)}
                placeholder={uiText("Confirm password", undefined, undefined, uiLocale)}
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                disabled={isSaving}
                className="sm:max-w-56"
              />
              <div className="flex items-center gap-2">
                <Button
                  type="submit"
                  size="sm"
                  disabled={isSaving}
                  aria-busy={isSaving || undefined}
                >
                  <BusyButtonLabel busy={isSaving}>
                    {uiText("Save", undefined, undefined, uiLocale)}
                  </BusyButtonLabel>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={isSaving}
                  onClick={closeEditor}
                >
                  {uiText("Cancel", undefined, undefined, uiLocale)}
                </Button>
              </div>
            </div>
            {formError ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {formatConnectionFeedback(formError, uiLocale)}
              </p>
            ) : null}
          </form>
        </SettingsReveal>
      </SettingsRow>
      <AlertDialog
        open={disableDialogOpen}
        onOpenChange={(open) => {
          if (isSaving) return;
          setDisableDialogOpen(open);
          if (!open) {
            setDisableError(null);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {uiText("Disable password authentication?", undefined, undefined, uiLocale)}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {uiText(
                "This clears the saved admin password. Existing sessions stay active until revoked or expired.",
                undefined,
                undefined,
                uiLocale,
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {disableError ? (
            <div role="alert" className="px-6 pb-2 text-xs text-destructive-foreground">
              {formatConnectionFeedback(disableError, uiLocale)}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isSaving}
              render={<Button variant="outline" disabled={isSaving} />}
            >
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={isSaving}
              aria-busy={isSaving || undefined}
              onClick={() => void handleClearPassword()}
            >
              <BusyButtonLabel busy={isSaving}>
                {uiText("Disable", undefined, undefined, uiLocale)}
              </BusyButtonLabel>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
});

/** Layout-matching placeholder rows for the first paired-device read. */
function PairedDeviceRowsSkeleton() {
  return (
    <>
      {[0, 1].map((index) => (
        <div
          key={index}
          aria-hidden
          className="border-t border-border-subtle px-4 py-3.5 first:border-t-0 sm:px-5"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center gap-2">
                <Skeleton className="size-4 rounded-sm" />
                <Skeleton className="h-3.5 w-32" />
              </div>
              <Skeleton className="h-3 w-40" />
            </div>
            <Skeleton className="h-6 w-16 rounded-md" />
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * A restart takes long enough to deserve a "Restarting…" label (docs/style-guide.md
 * §9), so both labels share one grid cell: the button is as wide as the longer
 * one and never resizes when the state flips. Hidden labels stay out of the
 * accessible name.
 */
function RestartButtonLabel({
  restarting,
  children,
}: {
  restarting: boolean;
  children: ReactNode;
}) {
  return (
    <span className="grid justify-items-center">
      <span className={cn("col-start-1 row-start-1", restarting && "invisible")}>{children}</span>
      <span
        className={cn(
          "col-start-1 row-start-1 inline-flex items-center gap-1.5",
          !restarting && "invisible",
        )}
      >
        <UiMessage
          message={"<slot1></slot1>Restarting…"}
          slots={{ slot1: <Spinner className="size-3.5" /> }}
        />
      </span>
    </span>
  );
}

export function ConnectionsSettings() {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const environmentId = useWorkspaceEnvironmentId();
  const isPrimary =
    !environmentId || environmentId === readPrimaryEnvironmentDescriptor()?.environmentId;
  const auth = useMemo(() => createWorkspaceAuthApi(environmentId), [environmentId]);
  const {
    clearServerAdminPassword,
    createServerPairingCredential,
    fetchServerAdminPasswordStatus,
    fetchSessionState,
    revokeOtherServerClientSessions,
    revokeServerClientSession,
    revokeServerPairingLink,
    setServerAdminPassword,
    updateServerClientSessionRole,
  } = auth;
  const desktopBridge = isPrimary ? window.desktopBridge : undefined;
  const [currentSessionRole, setCurrentSessionRole] = useState<"owner" | "client" | null>(
    desktopBridge ? "owner" : null,
  );
  const [currentAuthPolicy, setCurrentAuthPolicy] = useState<
    "desktop-managed-local" | "loopback-browser" | "remote-reachable" | "unsafe-no-auth" | null
  >(null);

  const [desktopServerExposureState, setDesktopServerExposureState] =
    useState<DesktopServerExposureState | null>(null);
  const [desktopAdvertisedEndpoints, setDesktopAdvertisedEndpoints] = useState<
    ReadonlyArray<AdvertisedEndpoint>
  >([]);
  const [desktopServerExposureErrorCode, setDesktopServerExposureErrorCode] =
    useState<ConnectionFeedback | null>(null);
  const [desktopPairingLinks, setDesktopPairingLinks] = useState<
    ReadonlyArray<ServerPairingLinkRecord>
  >([]);
  const [desktopClientSessions, setDesktopClientSessions] = useState<
    ReadonlyArray<ServerClientSessionRecord>
  >([]);
  const [desktopAccessManagementErrorCode, setDesktopAccessManagementErrorCode] =
    useState<ConnectionFeedback | null>(null);
  const [isLoadingDesktopAccessManagement, setIsLoadingDesktopAccessManagement] = useState(false);
  const [adminPasswordConfigured, setAdminPasswordConfigured] = useState<boolean | null>(null);
  const [adminPasswordErrorCode, setAdminPasswordErrorCode] = useState<ConnectionFeedback | null>(
    null,
  );
  const [isLoadingAdminPassword, setIsLoadingAdminPassword] = useState(false);
  const [isSavingAdminPassword, setIsSavingAdminPassword] = useState(false);
  const [revokingDesktopPairingLinkId, setRevokingDesktopPairingLinkId] = useState<string | null>(
    null,
  );
  const [revokingDesktopClientSessionId, setRevokingDesktopClientSessionId] = useState<
    string | null
  >(null);
  const [updatingRoleDesktopClientSessionId, setUpdatingRoleDesktopClientSessionId] = useState<
    string | null
  >(null);
  const [isRevokingOtherDesktopClients, setIsRevokingOtherDesktopClients] = useState(false);
  const [isUpdatingDesktopServerExposure, setIsUpdatingDesktopServerExposure] = useState(false);
  const [isDesktopServerExposureDialogOpen, setIsDesktopServerExposureDialogOpen] = useState(false);
  const [pendingDesktopServerExposureMode, setPendingDesktopServerExposureMode] = useState<
    DesktopServerExposureState["mode"] | null
  >(null);
  const [isUpdatingDesktopServerHttps, setIsUpdatingDesktopServerHttps] = useState(false);
  const [isDesktopServerHttpsDialogOpen, setIsDesktopServerHttpsDialogOpen] = useState(false);
  const [pendingDesktopServerHttpsEnabled, setPendingDesktopServerHttpsEnabled] = useState<
    boolean | null
  >(null);
  // Codes the owner chose to show. A code created here starts revealed; any
  // other outstanding code stays hidden until explicitly shown.
  const [revealedPairingLinkIds, setRevealedPairingLinkIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const primaryServerConfig = useServerConfig();
  const primaryVersionMismatch =
    uiPresentation.resolveServerConfigVersionMismatch(primaryServerConfig);
  const defaultAdvertisedEndpointKey = useUiStateStore(
    (state) => state.defaultAdvertisedEndpointKey,
  );
  const setDefaultAdvertisedEndpointKey = useUiStateStore(
    (state) => state.setDefaultAdvertisedEndpointKey,
  );
  const canManageLocalBackend = currentSessionRole === "owner";
  const isLocalBackendNetworkAccessible = desktopBridge
    ? desktopServerExposureState?.mode === "network-accessible"
    : currentAuthPolicy === "remote-reachable";

  const handleDesktopServerExposureChange = useCallback(
    async (checked: boolean) => {
      if (!desktopBridge) return;
      setIsUpdatingDesktopServerExposure(true);
      setDesktopServerExposureErrorCode(null);
      try {
        const nextState = await desktopBridge.setServerExposureMode(
          checked ? "network-accessible" : "local-only",
        );
        setDesktopServerExposureState(nextState);
        setIsDesktopServerExposureDialogOpen(false);
        setIsUpdatingDesktopServerExposure(false);
      } catch (error) {
        setIsDesktopServerExposureDialogOpen(false);
        setDesktopServerExposureErrorCode(connectionFeedback(error, "exposure-update-failed"));
        setIsUpdatingDesktopServerExposure(false);
      }
    },
    [desktopBridge],
  );

  const handleConfirmDesktopServerExposureChange = useCallback(() => {
    if (pendingDesktopServerExposureMode === null) return;
    const checked = pendingDesktopServerExposureMode === "network-accessible";
    void handleDesktopServerExposureChange(checked);
  }, [handleDesktopServerExposureChange, pendingDesktopServerExposureMode]);

  const handleDesktopServerHttpsChange = useCallback(
    async (enabled: boolean) => {
      if (!desktopBridge) return;
      setIsUpdatingDesktopServerHttps(true);
      setDesktopServerExposureErrorCode(null);
      try {
        const nextState = await desktopBridge.setServerHttpsEnabled(enabled);
        setDesktopServerExposureState(nextState);
        setIsDesktopServerHttpsDialogOpen(false);
        setIsUpdatingDesktopServerHttps(false);
      } catch (error) {
        setIsDesktopServerHttpsDialogOpen(false);
        setDesktopServerExposureErrorCode(connectionFeedback(error, "https-update-failed"));
        setIsUpdatingDesktopServerHttps(false);
      }
    },
    [desktopBridge],
  );

  const handleConfirmDesktopServerHttpsChange = useCallback(() => {
    if (pendingDesktopServerHttpsEnabled === null) return;
    void handleDesktopServerHttpsChange(pendingDesktopServerHttpsEnabled);
  }, [handleDesktopServerHttpsChange, pendingDesktopServerHttpsEnabled]);

  const handleRevokeDesktopPairingLink = useCallback(
    async (id: string) => {
      setRevokingDesktopPairingLinkId(id);
      setDesktopAccessManagementErrorCode(null);
      try {
        await revokeServerPairingLink(id);
        setRevealedPairingLinkIds((current) => {
          if (!current.has(id)) return current;
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      } catch (error) {
        setDesktopAccessManagementErrorCode(connectionFeedback(error, "pairing-revoke-failed"));
      } finally {
        setRevokingDesktopPairingLinkId(null);
      }
    },
    [revokeServerPairingLink],
  );

  const handlePairingLinkRevealedChange = useCallback((id: string, revealed: boolean) => {
    setRevealedPairingLinkIds((current) => {
      if (current.has(id) === revealed) return current;
      const next = new Set(current);
      if (revealed) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handlePairingCodeCreated = useCallback(
    (id: string) => handlePairingLinkRevealedChange(id, true),
    [handlePairingLinkRevealedChange],
  );

  const handleRevokeDesktopClientSession = useCallback(
    async (sessionId: ServerClientSessionRecord["sessionId"]) => {
      setRevokingDesktopClientSessionId(sessionId);
      setDesktopAccessManagementErrorCode(null);
      try {
        await revokeServerClientSession(sessionId);
      } catch (error) {
        setDesktopAccessManagementErrorCode(connectionFeedback(error, "client-revoke-failed"));
      } finally {
        setRevokingDesktopClientSessionId(null);
      }
    },
    [revokeServerClientSession],
  );

  const handleUpdateDesktopClientSessionRole = useCallback(
    async (sessionId: ServerClientSessionRecord["sessionId"], role: AuthSessionRole) => {
      setUpdatingRoleDesktopClientSessionId(sessionId);
      setDesktopAccessManagementErrorCode(null);
      try {
        const result = await updateServerClientSessionRole(sessionId, role);
        if (result.updated && result.clientSession) {
          const updatedSession = result.clientSession;
          setDesktopClientSessions((current) =>
            upsertDesktopClientSession(current, updatedSession),
          );
        }
      } catch (error) {
        setDesktopAccessManagementErrorCode(connectionFeedback(error, "client-role-update-failed"));
        throw error;
      } finally {
        setUpdatingRoleDesktopClientSessionId(null);
      }
    },
    [updateServerClientSessionRole],
  );

  const handleRevokeOtherDesktopClients = useCallback(async () => {
    setIsRevokingOtherDesktopClients(true);
    setDesktopAccessManagementErrorCode(null);
    try {
      const revokedCount = await revokeOtherServerClientSessions();
      toastManager.add({
        type: "success",
        title:
          revokedCount === 1
            ? uiText("Revoked 1 other device", undefined, undefined, uiLocale)
            : uiText("Revoked {value0} devices", { value0: revokedCount }, undefined, uiLocale),
        description: uiText(
          "They need a new pairing link to reconnect.",
          undefined,
          undefined,
          uiLocale,
        ),
      });
    } catch (error) {
      setDesktopAccessManagementErrorCode(connectionFeedback(error, "other-clients-revoke-failed"));
    } finally {
      setIsRevokingOtherDesktopClients(false);
    }
  }, [revokeOtherServerClientSessions, uiLocale]);

  const handleSetAdminPassword = useCallback(
    async (password: string) => {
      setIsSavingAdminPassword(true);
      setAdminPasswordErrorCode(null);
      try {
        const result = await setServerAdminPassword(password);
        setAdminPasswordConfigured(result.configured);
      } finally {
        setIsSavingAdminPassword(false);
      }
    },
    [setServerAdminPassword],
  );

  const handleClearAdminPassword = useCallback(async () => {
    setIsSavingAdminPassword(true);
    setAdminPasswordErrorCode(null);
    try {
      const result = await clearServerAdminPassword();
      setAdminPasswordConfigured(result.configured);
    } finally {
      setIsSavingAdminPassword(false);
    }
  }, [clearServerAdminPassword]);

  useEffect(() => {
    if (desktopBridge) {
      setCurrentSessionRole("owner");
      return;
    }

    let cancelled = false;
    const unsubscribe = isPrimary
      ? subscribePrimarySessionRole(() => {
          if (cancelled) return;
          setCurrentSessionRole(getPrimarySessionRole());
        })
      : () => undefined;

    void fetchSessionState()
      .then((session) => {
        if (cancelled) return;
        setCurrentSessionRole(session.authenticated ? (session.role ?? null) : null);
        setCurrentAuthPolicy(session.auth.policy);
      })
      .catch(() => {
        if (cancelled) return;
        setCurrentSessionRole(null);
        setCurrentAuthPolicy(null);
      });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [desktopBridge, fetchSessionState, isPrimary]);

  useEffect(() => {
    if (!canManageLocalBackend) {
      setAdminPasswordConfigured(null);
      setAdminPasswordErrorCode(null);
      setIsLoadingAdminPassword(false);
      return;
    }

    let cancelled = false;
    setIsLoadingAdminPassword(true);
    setAdminPasswordErrorCode(null);
    void fetchServerAdminPasswordStatus()
      .then((status) => {
        if (cancelled) return;
        setAdminPasswordConfigured(status.configured);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setAdminPasswordConfigured(null);
        setAdminPasswordErrorCode(connectionFeedback(error, "password-load-failed"));
      })
      .finally(() => {
        if (cancelled) return;
        setIsLoadingAdminPassword(false);
      });

    return () => {
      cancelled = true;
    };
    // The settings page is keyed by environment, so the bound auth API cannot
    // change underneath this read.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [canManageLocalBackend]);

  useEffect(() => {
    if (!canManageLocalBackend) return;

    let cancelled = false;
    setIsLoadingDesktopAccessManagement(true);
    type AuthAccessEvent = Parameters<
      Parameters<WsRpcClient["server"]["subscribeAuthAccess"]>[0]
    >[0];
    const unsubscribeAuthAccess = (
      environmentId ? readEnvironmentConnection(environmentId) : getPrimaryEnvironmentConnection()
    )?.client.server.subscribeAuthAccess(
      (event: AuthAccessEvent) => {
        if (cancelled) {
          return;
        }

        switch (event.type) {
          case "snapshot":
            setDesktopPairingLinks(
              sortDesktopPairingLinks(
                event.payload.pairingLinks.map((pairingLink: AuthPairingLink) =>
                  toDesktopPairingLinkRecord(pairingLink),
                ),
              ),
            );
            setDesktopClientSessions(
              sortDesktopClientSessions(
                event.payload.clientSessions.map((clientSession: AuthClientSession) =>
                  toDesktopClientSessionRecord(clientSession),
                ),
              ),
            );
            break;
          case "pairingLinkUpserted":
            setDesktopPairingLinks((current) =>
              upsertDesktopPairingLink(current, toDesktopPairingLinkRecord(event.payload)),
            );
            break;
          case "pairingLinkRemoved":
            setDesktopPairingLinks((current) =>
              removeDesktopPairingLink(current, event.payload.id),
            );
            break;
          case "clientUpserted":
            setDesktopClientSessions((current) =>
              upsertDesktopClientSession(current, toDesktopClientSessionRecord(event.payload)),
            );
            break;
          case "clientRemoved":
            setDesktopClientSessions((current) =>
              removeDesktopClientSession(current, event.payload.sessionId),
            );
            break;
        }

        setDesktopAccessManagementErrorCode(null);
        setIsLoadingDesktopAccessManagement(false);
      },
      {
        onResubscribe: () => {
          if (!cancelled) {
            setIsLoadingDesktopAccessManagement(true);
          }
        },
      },
    );
    if (desktopBridge) {
      void desktopBridge
        .getServerExposureState()
        .then((state) => {
          if (cancelled) return;
          setDesktopServerExposureState(state);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setDesktopServerExposureErrorCode(connectionFeedback(error, "exposure-load-failed"));
        });
    } else {
      setDesktopServerExposureState(null);
      setDesktopAdvertisedEndpoints([]);
      setDesktopServerExposureErrorCode(null);
    }

    return () => {
      cancelled = true;
      unsubscribeAuthAccess?.();
    };
  }, [canManageLocalBackend, desktopBridge]);

  useEffect(() => {
    if (!canManageLocalBackend || !desktopBridge) return;
    let cancelled = false;
    let revision = 0;
    const refreshDisplayMetadata = () => {
      const requestRevision = ++revision;
      void desktopBridge
        .getAdvertisedEndpoints()
        .then((endpoints) => {
          if (cancelled || requestRevision !== revision) return;
          setDesktopAdvertisedEndpoints(endpoints);
        })
        .catch((error: unknown) => {
          if (cancelled || requestRevision !== revision) return;
          setDesktopServerExposureErrorCode(connectionFeedback(error, "endpoints-load-failed"));
        });
    };
    // Main publishes this finite event after admitting its saved language, so
    // the read cannot race a renderer-only optimistic language update. Keep
    // authentication subscriptions, password/exposure reads and actions in
    // their existing effects; a display refresh never recreates them.
    const unsubscribe = desktopBridge.onUiLocaleChanged?.(refreshDisplayMetadata);
    refreshDisplayMetadata();
    return () => {
      cancelled = true;
      revision++;
      unsubscribe?.();
    };
  }, [canManageLocalBackend, desktopBridge]);

  useEffect(() => {
    if (canManageLocalBackend) return;
    setIsLoadingDesktopAccessManagement(false);
    setDesktopPairingLinks([]);
    setDesktopClientSessions([]);
    setDesktopAccessManagementErrorCode(null);
    setDesktopServerExposureState(null);
    setDesktopAdvertisedEndpoints([]);
    setDesktopServerExposureErrorCode(null);
    setRevealedPairingLinkIds(new Set());
  }, [canManageLocalBackend]);
  const visibleDesktopPairingLinks = useMemo(
    () => desktopPairingLinks.filter((pairingLink) => pairingLink.subject !== "owner-bootstrap"),
    [desktopPairingLinks],
  );
  const visibleDesktopNetworkAdvertisedEndpoints = useMemo(
    () =>
      isLocalBackendNetworkAccessible
        ? desktopAdvertisedEndpoints.filter((endpoint) => endpoint.source === "desktop-core")
        : [],
    [desktopAdvertisedEndpoints, isLocalBackendNetworkAccessible],
  );
  const isLocalBackendRemotelyReachable = isLocalBackendNetworkAccessible;
  const defaultDesktopNetworkAdvertisedEndpoint = useMemo(
    () =>
      selectPairingEndpoint(visibleDesktopNetworkAdvertisedEndpoints, defaultAdvertisedEndpointKey),
    [defaultAdvertisedEndpointKey, visibleDesktopNetworkAdvertisedEndpoints],
  );
  const defaultDesktopAdvertisedEndpointKey = defaultDesktopNetworkAdvertisedEndpoint
    ? endpointDefaultPreferenceKey(defaultDesktopNetworkAdvertisedEndpoint)
    : null;
  const handleSetDefaultAdvertisedEndpoint = useCallback(
    (endpoint: AdvertisedEndpoint) => {
      setDefaultAdvertisedEndpointKey(endpointDefaultPreferenceKey(endpoint));
    },
    [setDefaultAdvertisedEndpointKey],
  );
  // Exposure state arrives over desktop IPC and is normally instant; only a
  // noticeable wait draws a skeleton line in place of the row descriptions.
  const showExposureSkeleton = useDelayedFlag(
    desktopBridge !== undefined &&
      canManageLocalBackend &&
      desktopServerExposureState === null &&
      desktopServerExposureErrorCode === null,
  );
  const exposureSkeleton = showExposureSkeleton ? (
    <Skeleton aria-hidden className="mt-0.5 h-3 w-40" />
  ) : null;
  const desktopAccessManagementErrorText = desktopAccessManagementErrorCode
    ? formatConnectionFeedback(desktopAccessManagementErrorCode, uiLocale)
    : null;
  const desktopServerExposureErrorText = desktopServerExposureErrorCode
    ? formatConnectionFeedback(desktopServerExposureErrorCode, uiLocale)
    : null;
  const pairingEndpointUrl = isPrimary
    ? desktopServerExposureState?.endpointUrl
    : environmentId
      ? getEnvironmentHttpBaseUrl(environmentId)
      : null;
  const renderPendingPairingCodes = () =>
    visibleDesktopPairingLinks.length > 0 ? (
      <div className="space-y-2 pt-2">
        {visibleDesktopPairingLinks.map((pairingLink) => (
          <PendingPairingCode
            key={pairingLink.id}
            pairingLink={pairingLink}
            endpointUrl={pairingEndpointUrl}
            endpoints={visibleDesktopNetworkAdvertisedEndpoints}
            defaultEndpointKey={defaultDesktopAdvertisedEndpointKey}
            revealed={revealedPairingLinkIds.has(pairingLink.id)}
            onRevealedChange={handlePairingLinkRevealedChange}
            revokingPairingLinkId={revokingDesktopPairingLinkId}
            onRevoke={handleRevokeDesktopPairingLink}
          />
        ))}
      </div>
    ) : null;
  const pairedDeviceSessions = desktopClientSessions;
  const showPairedDeviceSkeleton = useDelayedFlag(
    isLoadingDesktopAccessManagement && pairedDeviceSessions.length === 0,
  );
  // Outstanding codes stay revocable even after network access is turned off.
  const showPendingCodesInPairedDevices =
    !isLocalBackendRemotelyReachable && visibleDesktopPairingLinks.length > 0;
  const showPairedDevicesSection =
    isLocalBackendRemotelyReachable ||
    pairedDeviceSessions.some((clientSession) => !clientSession.current) ||
    visibleDesktopPairingLinks.length > 0;

  const networkAccessTitle = uiText(
    "Allow other devices to connect",
    undefined,
    undefined,
    uiLocale,
  );
  const networkAccessDescription = uiText(
    "Phones, tablets and other computers on your network.",
    undefined,
    undefined,
    uiLocale,
  );
  const renderNetworkAccessNested = () => (
    <SettingsNested open={isLocalBackendNetworkAccessible} className="mb-0">
      <ReachableAddressChips
        endpoints={visibleDesktopNetworkAdvertisedEndpoints}
        defaultEndpointKey={defaultDesktopAdvertisedEndpointKey}
        fallbackUrl={
          desktopBridge
            ? (desktopServerExposureState?.endpointUrl ?? null)
            : environmentId && !isPrimary
              ? getEnvironmentHttpBaseUrl(environmentId)
              : null
        }
      />
      {isLocalBackendRemotelyReachable ? (
        <PairDeviceRow
          createPairingCredential={createServerPairingCredential}
          endpoints={visibleDesktopNetworkAdvertisedEndpoints}
          defaultEndpointKey={defaultDesktopAdvertisedEndpointKey}
          onSetDefaultEndpoint={handleSetDefaultAdvertisedEndpoint}
          onCreated={handlePairingCodeCreated}
        >
          {renderPendingPairingCodes()}
        </PairDeviceRow>
      ) : null}
    </SettingsNested>
  );
  const renderNetworkAccessRow = () => (
    <SettingsRow
      searchId="connections.networkAccess"
      className="pb-3.5"
      title={networkAccessTitle}
      description={desktopServerExposureState ? networkAccessDescription : exposureSkeleton}
      status={
        desktopServerExposureErrorText ? (
          <span role="alert" className="block text-destructive-foreground">
            {desktopServerExposureErrorText}
          </span>
        ) : null
      }
      control={
        <Switch
          checked={desktopServerExposureState?.mode === "network-accessible"}
          disabled={!desktopServerExposureState || isUpdatingDesktopServerExposure}
          onCheckedChange={(checked) => {
            setPendingDesktopServerExposureMode(checked ? "network-accessible" : "local-only");
            setIsDesktopServerExposureDialogOpen(true);
          }}
          aria-label={uiText("Enable network access", undefined, undefined, uiLocale)}
        />
      }
    >
      {renderNetworkAccessNested()}
    </SettingsRow>
  );
  const renderDisabledNetworkAccessRow = () => (
    <SettingsRow
      searchId="connections.networkAccess"
      className="pb-3.5"
      title={
        <>
          {networkAccessTitle}
          <InfoTip label={uiText("About network access", undefined, undefined, uiLocale)}>
            {currentAuthPolicy === "remote-reachable"
              ? uiText("Change this where the server is started.", undefined, undefined, uiLocale)
              : uiText(
                  "Restart the server so other devices on your network can reach it.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
          </InfoTip>
        </>
      }
      description={networkAccessDescription}
      control={
        <Switch
          checked={isLocalBackendNetworkAccessible}
          disabled
          aria-label={uiText("Enable network access", undefined, undefined, uiLocale)}
        />
      }
    >
      {renderNetworkAccessNested()}
    </SettingsRow>
  );
  const renderHttpsRow = () => (
    <SettingsRow
      searchId="connections.https"
      title={uiText("HTTPS", undefined, undefined, uiLocale)}
      description={
        desktopServerExposureState ? (
          desktopServerExposureState.httpsEnabled ? (
            <span className="inline-flex items-center gap-1.5">
              <a
                href={CAFE_CODE_HTTPS_CERTIFICATE_PATH}
                download="cafe-code.crt"
                className="focus-ring inline-flex items-center gap-1 rounded-sm font-medium text-primary hover:underline"
              >
                <DownloadIcon className="size-3.5" />
                {uiText("Download certificate", undefined, undefined, uiLocale)}
              </a>
              <InfoTip label={uiText("About the certificate", undefined, undefined, uiLocale)}>
                {uiText(
                  "Other devices must install and trust this certificate before they can open the WebUI over HTTPS.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </InfoTip>
            </span>
          ) : null
        ) : (
          exposureSkeleton
        )
      }
      control={
        <Switch
          checked={desktopServerExposureState?.httpsEnabled ?? false}
          disabled={!desktopServerExposureState || isUpdatingDesktopServerHttps}
          onCheckedChange={(checked) => {
            setPendingDesktopServerHttpsEnabled(checked);
            setIsDesktopServerHttpsDialogOpen(true);
          }}
          aria-label={uiText("Enable HTTPS", undefined, undefined, uiLocale)}
        />
      }
    />
  );

  return (
    <SettingsPageContainer title={uiText("Remote access", undefined, undefined, uiLocale)}>
      <SavedEnvironmentsSettings />
      <AndroidRelayConnectionSettings />
      {canManageLocalBackend ? (
        <>
          <SettingsSection
            title={
              isPrimary
                ? uiText("This computer", undefined, undefined, uiLocale)
                : uiText("Selected server", undefined, undefined, uiLocale)
            }
          >
            {primaryVersionMismatch ? (
              <SettingsRow
                title={uiText("Version drift", undefined, undefined, uiLocale)}
                description={
                  <span className="flex items-center gap-1 text-warning-foreground">
                    <UiMessage
                      message={
                        "<slot1></slot1>Client <slot3></slot3> and server<slot5></slot5><slot7></slot7> differ; update both if connections fail."
                      }
                      slots={{
                        slot1: <TriangleAlertIcon className="size-3.5 shrink-0" />,
                        slot3: primaryVersionMismatch.clientVersion,
                        slot5: " ",
                        slot7: primaryVersionMismatch.serverVersion,
                      }}
                    />
                  </span>
                }
              />
            ) : null}
            {desktopBridge ? renderNetworkAccessRow() : renderDisabledNetworkAccessRow()}
            <RelayConnectionsSettings />
            {desktopBridge ? renderHttpsRow() : null}
          </SettingsSection>

          <SettingsSection title={uiText("Sign-in security", undefined, undefined, uiLocale)}>
            <AdminPasswordManagementRow
              configured={adminPasswordConfigured}
              isLoading={isLoadingAdminPassword}
              isSaving={isSavingAdminPassword}
              error={
                adminPasswordErrorCode
                  ? formatConnectionFeedback(adminPasswordErrorCode, uiLocale)
                  : null
              }
              onSetPassword={handleSetAdminPassword}
              onClearPassword={handleClearAdminPassword}
            />
            <TwoFactorManagementRow
              key={`two-factor:${environmentId ?? "primary"}`}
              environmentId={environmentId}
            />
            <HttpsCertificateNamesRow
              key={`https-certificate-names:${environmentId ?? "primary"}`}
              environmentId={environmentId}
            />
          </SettingsSection>

          {showPairedDevicesSection ? (
            <SettingsSection
              searchId="connections.pairedDevices"
              title={uiText("Paired devices", undefined, undefined, uiLocale)}
              headerAction={
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-destructive-foreground"
                  disabled={
                    isRevokingOtherDesktopClients ||
                    pairedDeviceSessions.every((clientSession) => clientSession.current)
                  }
                  aria-busy={isRevokingOtherDesktopClients || undefined}
                  onClick={() => void handleRevokeOtherDesktopClients()}
                >
                  <BusyButtonLabel busy={isRevokingOtherDesktopClients}>
                    {uiText("Revoke others", undefined, undefined, uiLocale)}
                  </BusyButtonLabel>
                </Button>
              }
            >
              {desktopAccessManagementErrorText ? (
                <p
                  role="alert"
                  className="border-b border-border-subtle px-4 py-3 text-xs text-destructive-foreground sm:px-5"
                >
                  {desktopAccessManagementErrorText}
                </p>
              ) : null}
              {showPendingCodesInPairedDevices ? (
                <div className="px-4 pb-3 sm:px-5">{renderPendingPairingCodes()}</div>
              ) : null}
              {showPairedDeviceSkeleton ? <PairedDeviceRowsSkeleton /> : null}
              {pairedDeviceSessions.map((clientSession) => (
                <ConnectedClientListRow
                  key={clientSession.sessionId}
                  clientSession={clientSession}
                  revokingClientSessionId={revokingDesktopClientSessionId}
                  updatingRoleClientSessionId={updatingRoleDesktopClientSessionId}
                  onRevokeSession={handleRevokeDesktopClientSession}
                  onUpdateSessionRole={handleUpdateDesktopClientSessionRole}
                />
              ))}
              {pairedDeviceSessions.length === 0 && !isLoadingDesktopAccessManagement ? (
                <p className="px-4 py-3.5 text-xs text-muted-foreground sm:px-5">
                  {uiText("No paired devices yet.", undefined, undefined, uiLocale)}
                </p>
              ) : null}
            </SettingsSection>
          ) : null}
          <AlertDialog
            open={isDesktopServerExposureDialogOpen}
            onOpenChange={(open) => {
              if (isUpdatingDesktopServerExposure) return;
              setIsDesktopServerExposureDialogOpen(open);
            }}
            onOpenChangeComplete={(open) => {
              if (!open) setPendingDesktopServerExposureMode(null);
            }}
          >
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {pendingDesktopServerExposureMode === "network-accessible"
                    ? uiText("Enable network access?", undefined, undefined, uiLocale)
                    : uiText("Disable network access?", undefined, undefined, uiLocale)}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {pendingDesktopServerExposureMode === "network-accessible"
                    ? uiText(
                        "Cafe Code will restart to expose this environment over the network.",
                        undefined,
                        undefined,
                        uiLocale,
                      )
                    : uiText(
                        "Cafe Code will restart and limit this environment back to this machine.",
                        undefined,
                        undefined,
                        uiLocale,
                      )}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  disabled={isUpdatingDesktopServerExposure}
                  render={<Button variant="outline" disabled={isUpdatingDesktopServerExposure} />}
                >
                  {uiText("Cancel", undefined, undefined, uiLocale)}
                </AlertDialogClose>
                <Button
                  variant={
                    pendingDesktopServerExposureMode === "local-only" ? "destructive" : "default"
                  }
                  onClick={handleConfirmDesktopServerExposureChange}
                  disabled={
                    pendingDesktopServerExposureMode === null || isUpdatingDesktopServerExposure
                  }
                >
                  <RestartButtonLabel restarting={isUpdatingDesktopServerExposure}>
                    {pendingDesktopServerExposureMode === "network-accessible"
                      ? uiText("Restart and enable", undefined, undefined, uiLocale)
                      : uiText("Restart and disable", undefined, undefined, uiLocale)}
                  </RestartButtonLabel>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
          <AlertDialog
            open={isDesktopServerHttpsDialogOpen}
            onOpenChange={(open) => {
              if (isUpdatingDesktopServerHttps) return;
              setIsDesktopServerHttpsDialogOpen(open);
            }}
            onOpenChangeComplete={(open) => {
              if (!open) setPendingDesktopServerHttpsEnabled(null);
            }}
          >
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {pendingDesktopServerHttpsEnabled
                    ? uiText("Enable HTTPS?", undefined, undefined, uiLocale)
                    : uiText("Disable HTTPS?", undefined, undefined, uiLocale)}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {uiText("Cafe Code will restart to apply this.", undefined, undefined, uiLocale)}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  disabled={isUpdatingDesktopServerHttps}
                  render={<Button variant="outline" disabled={isUpdatingDesktopServerHttps} />}
                >
                  {uiText("Cancel", undefined, undefined, uiLocale)}
                </AlertDialogClose>
                <Button
                  variant={pendingDesktopServerHttpsEnabled === false ? "destructive" : "default"}
                  onClick={handleConfirmDesktopServerHttpsChange}
                  disabled={
                    pendingDesktopServerHttpsEnabled === null || isUpdatingDesktopServerHttps
                  }
                >
                  <RestartButtonLabel restarting={isUpdatingDesktopServerHttps}>
                    {pendingDesktopServerHttpsEnabled
                      ? uiText("Restart and enable", undefined, undefined, uiLocale)
                      : uiText("Restart and disable", undefined, undefined, uiLocale)}
                  </RestartButtonLabel>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </>
      ) : (
        <p className="px-1 text-xs text-muted-foreground">
          {uiText(
            "Only the owner can manage pairing and paired devices.",
            undefined,
            undefined,
            uiLocale,
          )}
        </p>
      )}
    </SettingsPageContainer>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  clientDeviceTypeLabel,
  formatElapsedDurationLabel,
  formatExpiresInLabel,
  formatRelativeTimeLabel,
  resolveServerConfigVersionMismatch,
};
