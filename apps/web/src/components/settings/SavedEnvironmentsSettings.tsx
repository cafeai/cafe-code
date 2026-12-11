import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { restrictToVerticalAxis, restrictToFirstScrollableAncestor } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import {
  ChevronDownIcon,
  GripVerticalIcon,
  PlusIcon,
  RefreshCcwIcon,
  TriangleAlertIcon,
  UnplugIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SecondFactorReason } from "~/environments/remote/secondFactor";
import { SecondFactorInput } from "../auth/SecondFactorInput";

import {
  type SavedEnvironmentRecord,
  type SavedEnvironmentRuntimeState,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime/catalog";
import { resolveServerConfigVersionMismatch } from "~/versionSkew";
import { remoteEnvironmentErrorMessage } from "~/environments/remote/api";
import {
  applySavedEnvironmentEdit,
  savedEnvironmentEditFields,
  type SavedEnvironmentEdit,
} from "~/environments/runtime/savedEnvironmentEdit";
import { cn } from "~/lib/utils";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SegmentedControl } from "../ui/segmented-control";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  BusyButtonLabel,
  SettingsReveal,
  SettingsSavedIndicator,
  SettingsSection,
  useSavedFlash,
} from "./settingsLayout";

export interface SavedEnvironmentActions {
  readonly add: typeof import("~/environments/runtime/service").addSavedEnvironment;
  readonly disconnect: typeof import("~/environments/runtime/service").disconnectSavedEnvironment;
  readonly reconnect: typeof import("~/environments/runtime/service").reconnectSavedEnvironment;
  readonly reviewCertificate: typeof import("~/environments/runtime/service").reviewSavedEnvironmentCertificate;
  readonly remove: typeof import("~/environments/runtime/service").removeSavedEnvironment;
  readonly update: typeof import("~/environments/runtime/service").updateSavedEnvironment;
}

const DEFAULT_SAVED_ENVIRONMENT_ACTIONS: SavedEnvironmentActions = {
  add: async (input) => (await import("~/environments/runtime/service")).addSavedEnvironment(input),
  disconnect: async (environmentId) =>
    (await import("~/environments/runtime/service")).disconnectSavedEnvironment(environmentId),
  reconnect: async (environmentId) =>
    (await import("~/environments/runtime/service")).reconnectSavedEnvironment(environmentId),
  reviewCertificate: async (environmentId) =>
    (await import("~/environments/runtime/service")).reviewSavedEnvironmentCertificate(
      environmentId,
    ),
  remove: async (environmentId) =>
    (await import("~/environments/runtime/service")).removeSavedEnvironment(environmentId),
  update: async (environmentId, input) =>
    (await import("~/environments/runtime/service")).updateSavedEnvironment(environmentId, input),
};

function safeSavedEnvironmentHost(httpBaseUrl: string): string {
  try {
    return new URL(httpBaseUrl).host || uiText("Invalid server address");
  } catch {
    return uiText("Invalid server address");
  }
}

function StatusDot({ className, connecting }: { className: string; connecting: boolean }) {
  return (
    <span aria-hidden className="relative flex size-3 shrink-0 items-center justify-center">
      {connecting ? (
        <span className={cn("absolute inline-flex size-2 animate-ping rounded-full", className)} />
      ) : null}
      <span className={cn("relative inline-flex size-2 rounded-full", className)} />
    </span>
  );
}

/**
 * One saved server: a compact row (status, name, address) that unfolds in
 * place to edit or remove it. Certificate warnings stay visible on the row
 * itself, because they block the connection until the owner reviews them.
 */
function SavedEnvironmentRow({
  record,
  runtime,
  actions,
}: {
  record: SavedEnvironmentRecord;
  runtime: SavedEnvironmentRuntimeState | undefined;
  actions: SavedEnvironmentActions;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const [pendingAction, setPendingAction] = useState<
    "reconnect" | "disconnect" | "remove" | "update" | "certificate" | null
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isRemoveDialogOpen, setIsRemoveDialogOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [edit, setEdit] = useState<SavedEnvironmentEdit>({ label: "", host: "", port: "" });
  const [saved, flashSaved] = useSavedFlash();
  const editId = useId();
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: record.environmentId,
    disabled: pendingAction !== null || expanded,
  });

  useEffect(() => {
    if (expanded) nameInputRef.current?.focus();
  }, [expanded]);

  const certificateStatus = runtime?.certificateStatus;
  const isRetrying =
    runtime?.reconnectPhase === "attempting" || runtime?.reconnectPhase === "waiting";
  const isConnecting =
    !certificateStatus && (runtime?.connectionState === "connecting" || isRetrying);
  const isConnected = !certificateStatus && runtime?.connectionState === "connected";
  const isError = runtime?.connectionState === "error" || runtime?.reconnectPhase === "exhausted";
  const requiresAuth = runtime?.authState === "requires-auth";
  const versionMismatch = uiPresentation.resolveServerConfigVersionMismatch(runtime?.serverConfig);
  // Local editing and removal remain available during connection retries.
  const actionsDisabled = pendingAction !== null;
  const displayLabel =
    record.label.trim() || uiText("Unnamed environment", undefined, undefined, uiLocale);
  const hostLabel =
    record.transport === "relay"
      ? uiText("Relay connection", undefined, undefined, uiLocale)
      : uiPresentation.safeSavedEnvironmentHost(record.httpBaseUrl);

  let statusText = uiText("Disconnected", undefined, undefined, uiLocale);
  let dotColor = "bg-muted-foreground";
  if (certificateStatus) {
    statusText =
      certificateStatus === "changed"
        ? uiText("Certificate changed", undefined, undefined, uiLocale)
        : certificateStatus === "untrusted"
          ? uiText("Certificate approval required", undefined, undefined, uiLocale)
          : uiText("Invalid certificate", undefined, undefined, uiLocale);
    dotColor = "bg-destructive";
  } else if (requiresAuth) {
    statusText = uiText("Pairing required", undefined, undefined, uiLocale);
    dotColor = "bg-destructive";
  } else if (isConnecting) {
    statusText = runtime?.connectedAt
      ? uiText("Reconnecting", undefined, undefined, uiLocale)
      : uiText("Connecting", undefined, undefined, uiLocale);
    dotColor = "bg-warning";
  } else if (isConnected) {
    statusText = uiText("Connected", undefined, undefined, uiLocale);
    dotColor = "bg-success";
  } else if (isError) {
    statusText = uiText("Connection failed", undefined, undefined, uiLocale);
    dotColor = "bg-destructive";
  }

  const runAction = async (action: "reconnect" | "disconnect" | "remove" | "certificate") => {
    if (actionsDisabled || (action !== "remove" && action !== "certificate" && isConnecting))
      return;

    setPendingAction(action);
    setActionError(null);
    try {
      if (action === "certificate") {
        await actions.reviewCertificate(record.environmentId);
      } else if (action === "reconnect") {
        await actions.reconnect(record.environmentId);
      } else if (action === "disconnect") {
        await actions.disconnect(record.environmentId);
      } else {
        await actions.remove(record.environmentId);
        setIsRemoveDialogOpen(false);
        setExpanded(false);
      }
    } catch (error) {
      setActionError(
        action === "certificate"
          ? uiPresentation.remoteEnvironmentErrorMessage(
              error,
              uiText(
                "Could not review this certificate. Check the server and try again.",
                undefined,
                undefined,
                uiLocale,
              ),
            )
          : action === "remove"
            ? uiText(
                "Could not remove this saved environment. Try again.",
                undefined,
                undefined,
                uiLocale,
              )
            : uiText(
                "Could not update this connection. Check that the server is reachable and try again.",
                undefined,
                undefined,
                uiLocale,
              ),
      );
    } finally {
      setPendingAction(null);
    }
  };

  const toggleExpanded = () => {
    if (actionsDisabled) return;
    setActionError(null);
    if (expanded) {
      setExpanded(false);
      return;
    }
    try {
      setEdit(savedEnvironmentEditFields(record));
    } catch {
      setEdit({ label: record.label, host: "", port: "" });
    }
    setExpanded(true);
  };

  const saveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (actionsDisabled) return;
    setActionError(null);
    try {
      applySavedEnvironmentEdit(record, edit);
    } catch {
      setActionError(
        uiText(
          "Enter a name, a valid IP address or hostname, and a port between 1 and 65535.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    setPendingAction("update");
    try {
      await actions.update(record.environmentId, edit);
      setExpanded(false);
      flashSaved();
    } catch {
      setActionError(
        uiText("Could not save this environment. Try again.", undefined, undefined, uiLocale),
      );
    } finally {
      setPendingAction(null);
    }
  };

  const runtimeError = certificateStatus
    ? null
    : requiresAuth
      ? uiText(
          "The saved credential is missing or expired. Pair this server again.",
          undefined,
          undefined,
          uiLocale,
        )
      : isError
        ? uiText(
            "The server could not be reached or rejected the saved session.",
            undefined,
            undefined,
            uiLocale,
          )
        : null;

  const detailsId = `${editId}-details`;
  const nameId = `${editId}-label`;
  const summaryId = `${editId}-summary`;

  return (
    <li
      ref={setNodeRef}
      data-environment-id={record.environmentId}
      className={cn(
        "relative border-t border-border-subtle px-2 py-2 first:border-t-0 sm:px-3",
        isDragging && "z-10 bg-muted",
      )}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <div className="flex items-center gap-1">
        <Button
          ref={setActivatorNodeRef}
          variant="ghost"
          size="icon-sm"
          className="shrink-0 cursor-grab touch-none text-muted-foreground active:cursor-grabbing"
          disabled={actionsDisabled || expanded}
          {...attributes}
          {...listeners}
          aria-label={uiText("Reorder {value0}", { value0: displayLabel }, undefined, uiLocale)}
        >
          <GripVerticalIcon className="size-4" />
        </Button>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-labelledby={nameId}
          aria-describedby={summaryId}
          disabled={actionsDisabled}
          onClick={toggleExpanded}
          className="focus-ring flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors duration-(--duration-fast) hover:bg-accent/40 disabled:cursor-default disabled:hover:bg-transparent"
        >
          <StatusDot className={dotColor} connecting={isConnecting} />
          <span className="min-w-0 flex-1">
            <span id={nameId} className="block truncate text-ui font-medium text-foreground">
              {displayLabel}
            </span>
            <span id={summaryId} className="block truncate text-xs text-muted-foreground">
              <span className="break-all">{hostLabel}</span>
              {" · "}
              <span data-slot="saved-environment-status">{statusText}</span>
            </span>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-(--duration-base) motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
          />
        </button>
        <SettingsSavedIndicator show={saved} />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-muted-foreground"
                disabled={
                  actionsDisabled ||
                  isConnecting ||
                  certificateStatus === "changed" ||
                  certificateStatus === "untrusted"
                }
                aria-label={
                  isConnected
                    ? uiText("Disconnect {value0}", { value0: displayLabel }, undefined, uiLocale)
                    : uiText("Reconnect {value0}", { value0: displayLabel }, undefined, uiLocale)
                }
                onClick={() => void runAction(isConnected ? "disconnect" : "reconnect")}
              />
            }
          >
            {pendingAction === "reconnect" || pendingAction === "disconnect" || isConnecting ? (
              <Spinner className="size-4" />
            ) : isConnected ? (
              <UnplugIcon className="size-4" />
            ) : (
              <RefreshCcwIcon className="size-4" />
            )}
          </TooltipTrigger>
          <TooltipPopup>
            {isConnected
              ? uiText("Disconnect", undefined, undefined, uiLocale)
              : uiText("Reconnect", undefined, undefined, uiLocale)}
          </TooltipPopup>
        </Tooltip>
      </div>

      {!expanded && (runtimeError || actionError) ? (
        <div className="space-y-1 pt-1 pr-2 pb-1 pl-17">
          {runtimeError ? (
            <p className="text-xs text-destructive-foreground">{runtimeError}</p>
          ) : null}
          {actionError ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {actionError}
            </p>
          ) : null}
        </div>
      ) : null}

      {certificateStatus ? (
        <div
          role="alert"
          className="mx-2 mt-2 mb-1 space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive-foreground"
        >
          <p className="flex items-start gap-2 font-medium">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
            {certificateStatus === "changed"
              ? uiText(
                  "Security warning: this server's certificate has changed.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : certificateStatus === "untrusted"
                ? uiText(
                    "Security warning: this server's certificate is not trusted.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "Connection blocked: the server's certificate is invalid.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
          </p>
          <p>
            {certificateStatus === "invalid-certificate"
              ? uiText(
                  "The certificate is expired, invalid, or for another address. Fix the server certificate or edit this connection's address, then try reconnecting.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : uiText(
                  "An unexpected certificate can mean a different computer is answering or someone is intercepting your connection. Continue only if you expected the change and can verify the new fingerprint directly on the server.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
          </p>
          {certificateStatus !== "invalid-certificate" ? (
            <>
              <p>
                {uiText(
                  "Accepting the new certificate allows Cafe Code to send your saved sign-in credential to this server. Review both fingerprints carefully before trusting it.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </p>
              <Button
                variant="outline"
                disabled={actionsDisabled}
                aria-busy={pendingAction === "certificate" || undefined}
                onClick={() => void runAction("certificate")}
              >
                <BusyButtonLabel busy={pendingAction === "certificate"}>
                  {uiText("Review certificate", undefined, undefined, uiLocale)}
                </BusyButtonLabel>
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      <div id={detailsId}>
        <SettingsReveal open={expanded}>
          {expanded ? (
            <form
              onSubmit={(event) => void saveEdit(event)}
              aria-label={uiText("Edit {value0}", { value0: displayLabel }, undefined, uiLocale)}
              className="space-y-3 px-2 pt-2 pb-2 sm:pl-12"
            >
              {versionMismatch ? (
                <p className="flex items-start gap-1.5 text-xs text-warning-foreground">
                  <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span className="break-all">
                    <UiMessage
                      message="Client <slot1></slot1>, server <slot3></slot3>"
                      slots={{
                        slot1: versionMismatch.clientVersion,
                        slot3: versionMismatch.serverVersion,
                      }}
                    />
                  </span>
                </p>
              ) : null}
              {runtimeError ? (
                <p className="text-xs text-destructive-foreground">{runtimeError}</p>
              ) : null}
              <div className="flex flex-col gap-3 sm:flex-row">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <label htmlFor={`${editId}-name`} className="text-xs font-medium">
                    {uiText("Name", undefined, undefined, uiLocale)}
                  </label>
                  <Input
                    ref={nameInputRef}
                    id={`${editId}-name`}
                    value={edit.label}
                    onChange={(event) => setEdit({ ...edit, label: event.target.value })}
                    required
                    disabled={actionsDisabled}
                  />
                </div>
                {record.transport !== "relay" ? (
                  <div className="flex min-w-0 flex-[1.4] gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <label htmlFor={`${editId}-host`} className="text-xs font-medium">
                        {uiText("IP address or hostname", undefined, undefined, uiLocale)}
                      </label>
                      <Input
                        id={`${editId}-host`}
                        value={edit.host}
                        onChange={(event) => setEdit({ ...edit, host: event.target.value })}
                        autoCapitalize="none"
                        spellCheck={false}
                        required
                        disabled={actionsDisabled}
                      />
                    </div>
                    <div className="w-24 space-y-1.5">
                      <label htmlFor={`${editId}-port`} className="text-xs font-medium">
                        {uiText("Port", undefined, undefined, uiLocale)}
                      </label>
                      <Input
                        id={`${editId}-port`}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={65535}
                        step={1}
                        value={edit.port}
                        onChange={(event) => setEdit({ ...edit, port: event.target.value })}
                        required
                        disabled={actionsDisabled}
                      />
                    </div>
                  </div>
                ) : null}
              </div>
              {actionError ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {actionError}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="destructive-outline"
                  className="mr-auto"
                  disabled={actionsDisabled}
                  onClick={() => {
                    setActionError(null);
                    setIsRemoveDialogOpen(true);
                  }}
                >
                  {uiText("Remove", undefined, undefined, uiLocale)}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={actionsDisabled}
                  onClick={toggleExpanded}
                >
                  {uiText("Cancel", undefined, undefined, uiLocale)}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={actionsDisabled}
                  aria-busy={pendingAction === "update" || undefined}
                >
                  <BusyButtonLabel busy={pendingAction === "update"}>
                    {uiText("Save", undefined, undefined, uiLocale)}
                  </BusyButtonLabel>
                </Button>
              </div>
            </form>
          ) : null}
        </SettingsReveal>
      </div>

      <AlertDialog
        open={isRemoveDialogOpen}
        onOpenChange={(open) => {
          if (pendingAction !== "remove") setIsRemoveDialogOpen(open);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {uiText("Remove saved environment?", undefined, undefined, uiLocale)}
            </AlertDialogTitle>
            <AlertDialogDescription>
              <UiMessage
                message="This removes <slot1></slot1> and its saved credential from this client."
                slots={{ slot1: displayLabel }}
              />
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && pendingAction === null ? (
            <p role="alert" className="px-6 text-xs text-destructive-foreground">
              {actionError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" disabled={pendingAction !== null} />}
            >
              {uiText("Cancel", undefined, undefined, uiLocale)}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={pendingAction !== null}
              aria-busy={pendingAction === "remove" || undefined}
              onClick={() => void runAction("remove")}
            >
              <BusyButtonLabel busy={pendingAction === "remove"}>
                {uiText("Remove", undefined, undefined, uiLocale)}
              </BusyButtonLabel>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </li>
  );
}

/**
 * Inline "Add server" form. It is mounted only while open, so the one-time
 * pairing URL, pairing code, admin password and second-factor code live in
 * this component's state alone: they are cleared before the request is
 * awaited, when the method changes, and discarded with the component when the
 * form closes. Unmounting aborts any pending attempt and its second-factor
 * prompt. Nothing here is persisted or retried automatically.
 */
function AddServerForm({
  actions,
  onClose,
}: {
  actions: SavedEnvironmentActions;
  onClose: () => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const [tab, setTab] = useState<"url" | "code" | "login">("url");
  const [connectionType, setConnectionType] = useState<"direct" | "relay">("direct");
  const [label, setLabel] = useState("");
  const [pairingUrl, setPairingUrl] = useState("");
  const [host, setHost] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [password, setPassword] = useState("");
  const [secondFactor, setSecondFactor] = useState("");
  const [factorReason, setFactorReason] = useState<SecondFactorReason | null>(null);
  const pendingFactor = useRef<((code: string | undefined) => void) | undefined>(undefined);
  const attempt = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstFieldRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mounted.current = true;
    firstFieldRef.current?.focus();
    return () => {
      mounted.current = false;
      const held = attempt.current;
      attempt.current = undefined;
      held?.abort();
      pendingFactor.current?.(undefined);
    };
  }, []);

  const changeTab = (next: typeof tab) => {
    setTab(next);
    // Discard bootstrap secrets when their inputs leave the screen as well as
    // on submission/close. A retry always requires fresh, explicit input.
    setPairingUrl("");
    setPairingCode("");
    setPassword("");
    setSecondFactor("");
    setError(null);
  };

  const requestClose = () => {
    if (isSubmitting) {
      // An in-flight exchange can only be abandoned while it waits for a
      // second factor; otherwise its result must be observed first.
      if (!pendingFactor.current) return;
      const held = attempt.current;
      attempt.current = undefined;
      held?.abort();
      pendingFactor.current?.(undefined);
      setIsSubmitting(false);
    }
    setPairingUrl("");
    setPairingCode("");
    setPassword("");
    setSecondFactor("");
    onClose();
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (attempt.current) {
      if (pendingFactor.current && secondFactor.trim()) {
        const code = secondFactor.trim();
        setSecondFactor("");
        pendingFactor.current(code);
      }
      return;
    }

    const held = new AbortController();
    attempt.current = held;
    setIsSubmitting(true);
    setError(null);
    const submittedLabel = label;
    const submittedUrl = pairingUrl;
    const submittedHost = host;
    const submittedCode = pairingCode;
    const submittedPassword = password;
    const factor = {
      signal: held.signal,
      requestSecondFactor: ({
        reason,
        signal,
      }: {
        reason: SecondFactorReason;
        signal: AbortSignal;
      }) =>
        new Promise<string | undefined>((resolve) => {
          if (attempt.current !== held || signal.aborted) {
            resolve(undefined);
            return;
          }
          const settle = (code: string | undefined) => {
            signal.removeEventListener("abort", abort);
            if (pendingFactor.current === settle) pendingFactor.current = undefined;
            if (attempt.current === held && mounted.current) setFactorReason(null);
            resolve(code);
          };
          const abort = () => settle(undefined);
          pendingFactor.current = settle;
          signal.addEventListener("abort", abort, { once: true });
          setSecondFactor("");
          setFactorReason(reason);
        }),
    };
    const submittedTab = tab;
    const submittedConnectionType = connectionType;

    setPairingUrl("");
    setPairingCode("");
    setPassword("");
    setSecondFactor("");
    try {
      if (submittedConnectionType === "relay") {
        await actions.add({ label: submittedLabel, relayInvitation: submittedUrl, ...factor });
      } else if (submittedTab === "url") {
        await actions.add({ label: submittedLabel, pairingUrl: submittedUrl, ...factor });
      } else if (submittedTab === "code") {
        await actions.add({
          label: submittedLabel,
          host: submittedHost,
          pairingCode: submittedCode,
          ...factor,
        });
      } else {
        await actions.add({
          label: submittedLabel,
          host: submittedHost,
          password: submittedPassword,
          ...factor,
        });
      }
      if (attempt.current === held) {
        attempt.current = undefined;
        onClose();
      }
    } catch (error) {
      if (attempt.current !== held) return;
      setError(
        uiPresentation.remoteEnvironmentErrorMessage(
          error,
          submittedTab === "login"
            ? uiText(
                "Could not sign in. Check the server address and admin password, then try again.",
                undefined,
                undefined,
                uiLocale,
              )
            : uiText(
                "Could not add this environment. Check the server address and pairing credential, then try again.",
                undefined,
                undefined,
                uiLocale,
              ),
        ),
      );
    } finally {
      if (attempt.current === held) {
        attempt.current = undefined;
        pendingFactor.current?.(undefined);
        if (mounted.current) {
          setFactorReason(null);
          setIsSubmitting(false);
        }
      }
    }
  };

  const fieldsLocked = isSubmitting;
  const submitBusy = isSubmitting && factorReason === null;

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      aria-label={uiText("Add server", undefined, undefined, uiLocale)}
      className="space-y-4 border-b border-border-subtle px-4 py-4 sm:px-5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          aria-label={uiText("Connection type", undefined, undefined, uiLocale)}
          value={connectionType}
          onValueChange={(value) => {
            setConnectionType(value);
            changeTab("url");
          }}
          options={[
            {
              value: "direct",
              label: uiText("Direct", undefined, undefined, uiLocale),
              disabled: fieldsLocked,
            },
            {
              value: "relay",
              label: uiText("Relay host", undefined, undefined, uiLocale),
              disabled: fieldsLocked,
            },
          ]}
        />
        {connectionType === "direct" ? (
          <SegmentedControl
            aria-label={uiText("Connection method", undefined, undefined, uiLocale)}
            value={tab}
            onValueChange={changeTab}
            options={[
              {
                value: "url",
                label: uiText("Pairing URL", undefined, undefined, uiLocale),
                disabled: fieldsLocked,
              },
              {
                value: "code",
                label: uiText("Host + code", undefined, undefined, uiLocale),
                disabled: fieldsLocked,
              },
              {
                value: "login",
                label: uiText("Host + password", undefined, undefined, uiLocale),
                disabled: fieldsLocked,
              },
            ]}
          />
        ) : null}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {connectionType === "relay" || tab === "url" ? (
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <label htmlFor="env-url" className="text-xs font-medium">
              {connectionType === "relay"
                ? uiText("Relay invitation link", undefined, undefined, uiLocale)
                : uiText("Pairing URL", undefined, undefined, uiLocale)}
            </label>
            <Input
              ref={firstFieldRef}
              id="env-url"
              value={pairingUrl}
              onChange={(event) => setPairingUrl(event.target.value)}
              placeholder={
                connectionType === "relay"
                  ? "https://relay.cafecode.sh/relay/connect#..."
                  : "https://server.example/pair#token=..."
              }
              required
              disabled={fieldsLocked}
              autoComplete="off"
            />
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="env-host" className="text-xs font-medium">
                {uiText("Host", undefined, undefined, uiLocale)}
              </label>
              <Input
                ref={firstFieldRef}
                id="env-host"
                value={host}
                onChange={(event) => setHost(event.target.value)}
                placeholder={uiText("server.example:3000", undefined, undefined, uiLocale)}
                required
                disabled={fieldsLocked}
              />
            </div>
            {tab === "login" ? (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="env-password" className="text-xs font-medium">
                  {uiText("Admin password", undefined, undefined, uiLocale)}
                </label>
                <Input
                  id="env-password"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete="current-password"
                  required
                  disabled={fieldsLocked}
                />
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="env-code" className="text-xs font-medium">
                  {uiText("Pairing code", undefined, undefined, uiLocale)}
                </label>
                <Input
                  id="env-code"
                  value={pairingCode}
                  onChange={(event) => setPairingCode(event.target.value)}
                  placeholder={uiText("Pairing code", undefined, undefined, uiLocale)}
                  required
                  disabled={fieldsLocked}
                  autoComplete="off"
                />
              </div>
            )}
          </>
        )}
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <label htmlFor="env-label" className="text-xs font-medium">
            {uiText("Name (optional)", undefined, undefined, uiLocale)}
          </label>
          <Input
            id="env-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder={uiText("Production server", undefined, undefined, uiLocale)}
            disabled={fieldsLocked}
          />
        </div>
      </div>

      {connectionType === "relay" ? (
        <p className="text-xs text-muted-foreground">
          {uiText(
            "Paste the private invitation link created under Relay in the host's Remote access settings.",
            undefined,
            undefined,
            uiLocale,
          )}
        </p>
      ) : null}
      {factorReason !== null ? (
        <div className="space-y-1.5">
          <SecondFactorInput
            id="env-second-factor"
            value={secondFactor}
            onChange={setSecondFactor}
            autoFocus
            required
          />
          <p
            role={factorReason === "required" ? "status" : "alert"}
            data-tone={factorReason === "required" ? "info" : "error"}
            className={
              factorReason === "required"
                ? "text-xs text-muted-foreground"
                : "text-xs text-destructive-foreground"
            }
          >
            {factorReason === "locked"
              ? uiText(
                  "Authenticator codes are locked. Use an unused recovery code.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : factorReason === "invalid"
                ? uiText(
                    "That code was not accepted. Enter a new authenticator code or an unused recovery code.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "This server requires two-factor authentication. Enter an authenticator code or an unused recovery code.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
          </p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={requestClose}
          disabled={submitBusy}
        >
          {uiText("Cancel", undefined, undefined, uiLocale)}
        </Button>
        <Button type="submit" size="sm" disabled={submitBusy} aria-busy={submitBusy || undefined}>
          <BusyButtonLabel busy={submitBusy}>
            {factorReason !== null
              ? uiText("Verify and connect", undefined, undefined, uiLocale)
              : uiText("Connect", undefined, undefined, uiLocale)}
          </BusyButtonLabel>
        </Button>
      </div>
    </form>
  );
}

export function SavedEnvironmentsSettings({
  actions = DEFAULT_SAVED_ENVIRONMENT_ACTIONS,
}: {
  actions?: SavedEnvironmentActions;
} = {}) {
  const uiLocale = useUiLocale();

  const registryById = useSavedEnvironmentRegistryStore((state) => state.byId);
  const runtimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const reorder = useSavedEnvironmentRegistryStore((state) => state.reorder);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const records = useMemo(() => Object.values(registryById), [registryById]);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasAddOpen = useRef(false);

  // Return focus to "Add server" after the inline form closes.
  useEffect(() => {
    if (wasAddOpen.current && !isAddOpen) addButtonRef.current?.focus();
    wasAddOpen.current = isAddOpen;
  }, [isAddOpen]);

  return (
    <SettingsSection
      searchId="connections.savedEnvironments"
      title={uiText("Servers you connect to", undefined, undefined, uiLocale)}
      headerAction={
        <Button
          ref={addButtonRef}
          size="xs"
          variant="ghost"
          aria-expanded={isAddOpen}
          onClick={() => setIsAddOpen(true)}
        >
          <PlusIcon aria-hidden className="size-3.5" />
          {uiText("Add server", undefined, undefined, uiLocale)}
        </Button>
      }
    >
      <SettingsReveal open={isAddOpen}>
        {isAddOpen ? <AddServerForm actions={actions} onClose={() => setIsAddOpen(false)} /> : null}
      </SettingsReveal>
      {records.length === 0 ? (
        isAddOpen ? null : (
          <p className="px-4 py-3.5 text-xs text-muted-foreground sm:px-5">
            {uiText("No remote servers paired.", undefined, undefined, uiLocale)}
          </p>
        )
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
          onDragEnd={({ active, over }) => {
            const from = records.find((record) => record.environmentId === active.id);
            const to = records.find((record) => record.environmentId === over?.id);
            if (from && to) reorder(from.environmentId, to.environmentId);
          }}
        >
          <SortableContext
            items={records.map((record) => record.environmentId)}
            strategy={verticalListSortingStrategy}
          >
            <ol aria-label={uiText("Saved environment order", undefined, undefined, uiLocale)}>
              {records.map((record) => (
                <SavedEnvironmentRow
                  key={record.environmentId}
                  record={record}
                  runtime={runtimeById[record.environmentId]}
                  actions={actions}
                />
              ))}
            </ol>
          </SortableContext>
        </DndContext>
      )}
    </SettingsSection>
  );
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  remoteEnvironmentErrorMessage,
  resolveServerConfigVersionMismatch,
  safeSavedEnvironmentHost,
};
