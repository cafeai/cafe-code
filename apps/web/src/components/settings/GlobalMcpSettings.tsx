import {
  GLOBAL_MCP_PROVIDER_KINDS,
  GlobalMcpServerName,
  isReservedGlobalMcpServerName,
  isValidGlobalMcpRemoteUrl,
  type GlobalMcpEnvEntry,
  type GlobalMcpHeaderEntry,
  type GlobalMcpProbeResult,
  type GlobalMcpProviderKind,
  type GlobalMcpRemoteAuthMode,
  type GlobalMcpSaveInput,
  type GlobalMcpServerSummary,
  type GlobalMcpStartOAuthResult,
  type GlobalMcpTestResult,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  GlobeIcon,
  KeyRoundIcon,
  LogOutIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useUiLocale } from "~/i18n";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { getEnvironmentHttpBaseUrl, requireEnvironmentConnection } from "~/environments/runtime";
import { ensureLocalApi } from "~/localApi";
import { useDelayedFlag } from "~/hooks/useDelayedFlag";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { InfoTip } from "../ui/info-tip";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  ConnectorList,
  ConnectorTabs,
  currentConnectorTest,
  type ConnectorContext,
  type ConnectorTab,
} from "./ConnectorList";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  looksSensitiveKey,
  parseSmartGlobalMcpInput,
  type ParsedGlobalMcpDraft,
} from "./globalMcpJsonImport";

const isValidServerName = Schema.is(GlobalMcpServerName);

function providerDisplayLabel(kind: GlobalMcpProviderKind, locale: UiLocale): string {
  switch (kind) {
    case "claudeAgent":
      return uiText("Claude", undefined, undefined, locale);
    case "codex":
      return uiText("Codex", undefined, undefined, locale);
    case "gemini":
      return uiText("Gemini", undefined, undefined, locale);
    case "grok":
      return uiText("Grok", undefined, undefined, locale);
    case "opencode":
      return uiText("Local OpenCode", undefined, undefined, locale);
  }
}

interface KeyValueDraft {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean | undefined;
}

interface EditorDraft {
  readonly id?: GlobalMcpServerSummary["id"] | undefined;
  readonly name: string;
  readonly enabled: boolean;
  readonly transport: "http" | "stdio";
  readonly url: string;
  readonly authMode: GlobalMcpRemoteAuthMode;
  readonly headers: ReadonlyArray<KeyValueDraft>;
  readonly oauthClientId: string;
  readonly oauthClientSecret: string;
  readonly oauthClientSecretConfigured: boolean;
  readonly oauthClientSecretCleared: boolean;
  readonly oauthScope: string;
  readonly command: string;
  readonly argsText: string;
  readonly env: ReadonlyArray<KeyValueDraft>;
  readonly disabledProviders: ReadonlyArray<GlobalMcpProviderKind>;
}

function emptyDraft(transport: "http" | "stdio" = "http"): EditorDraft {
  return {
    name: "",
    enabled: true,
    transport,
    url: "",
    authMode: "oauth",
    headers: [],
    oauthClientId: "",
    oauthClientSecret: "",
    oauthClientSecretConfigured: false,
    oauthClientSecretCleared: false,
    oauthScope: "",
    command: "",
    argsText: "",
    env: [],
    disabledProviders: [],
  };
}

function draftFromServer(server: GlobalMcpServerSummary): EditorDraft {
  if (server.transport === "http") {
    return {
      id: server.id,
      name: server.name,
      enabled: server.enabled,
      transport: "http",
      url: server.url,
      authMode: server.authMode,
      headers: server.headers.map((entry, idx) => ({
        id: `h-${idx}-${entry.name}`,
        name: entry.name,
        value: entry.value,
        sensitive: entry.sensitive,
        valueRedacted: entry.valueRedacted,
      })),
      oauthClientId: server.oauthClientId ?? "",
      oauthClientSecret: "",
      oauthClientSecretConfigured: Boolean(server.oauthClientSecretConfigured),
      oauthClientSecretCleared: false,
      oauthScope: server.oauthScope ?? "",
      command: "",
      argsText: "",
      env: [],
      disabledProviders: [...server.disabledProviders],
    };
  }
  return {
    id: server.id,
    name: server.name,
    enabled: server.enabled,
    transport: "stdio",
    url: "",
    authMode: "oauth",
    headers: [],
    oauthClientId: "",
    oauthClientSecret: "",
    oauthClientSecretConfigured: false,
    oauthClientSecretCleared: false,
    oauthScope: "",
    command: server.command,
    argsText: editableArgs(server.args),
    env: server.env.map((entry, idx) => ({
      id: `e-${idx}-${entry.name}`,
      name: entry.name,
      value: entry.value,
      sensitive: entry.sensitive,
      valueRedacted: entry.valueRedacted,
    })),
    disabledProviders: [...server.disabledProviders],
  };
}

// Preserve empty, whitespace-sensitive and array-looking arguments in pasted
// launchers. The editor also accepts the ordinary one-per-line form.
function editableArgs(args: readonly string[]) {
  return args.some((arg) => !arg || arg !== arg.trim() || /[\r\n]/.test(arg)) ||
    args[0]?.startsWith("[")
    ? JSON.stringify(args)
    : args.join("\n");
}

function parseArgsLines(text: string): ReadonlyArray<string> {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return parsed;
      }
    } catch {
      // Fall through to newline parsing.
    }
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim().length > 0 && msg.length <= 240) {
      return msg.trim();
    }
  }
  return fallback;
}

function oauthStatusBadge(server: GlobalMcpServerSummary, locale: UiLocale) {
  if (server.transport !== "http") {
    return (
      <Badge variant="outline" size="sm">
        <TerminalIcon className="size-3" />
        {uiText("Local stdio", undefined, undefined, locale)}
      </Badge>
    );
  }
  if (server.authMode === "oauth") {
    switch (server.oauthStatus) {
      case "connected":
        return (
          <Badge variant="success" size="sm">
            <CheckCircle2Icon className="size-3" />
            {uiText("Connected (OAuth)", undefined, undefined, locale)}
          </Badge>
        );
      case "pending":
        return (
          <Badge variant="warning" size="sm">
            {uiText("Waiting for sign-in", undefined, undefined, locale)}
          </Badge>
        );
      case "expired":
      case "error":
        return (
          <Badge variant="error" size="sm">
            {uiText("Reconnect required", undefined, undefined, locale)}
          </Badge>
        );
      default:
        return (
          <Badge variant="warning" size="sm">
            <KeyRoundIcon className="size-3" />
            {uiText("Sign in required", undefined, undefined, locale)}
          </Badge>
        );
    }
  }
  if (server.authMode === "headers") {
    return (
      <Badge variant="secondary" size="sm">
        <KeyRoundIcon className="size-3" />
        {uiText("Remote HTTP (Headers)", undefined, undefined, locale)}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" size="sm">
      <GlobeIcon className="size-3" />
      {uiText("Remote HTTP", undefined, undefined, locale)}
    </Badge>
  );
}

export function GlobalMcpSettings({ picker }: { picker?: ConnectorContext } = {}) {
  const workspace = useWorkspaceEnvironmentId();
  const environmentId = picker?.environmentId ?? workspace;
  // A host or chat switch must discard unsaved credentials and stale results.
  return (
    <McpWorkspace
      key={JSON.stringify([environmentId, picker?.session, picker?.provider])}
      environmentId={environmentId}
      picker={picker}
    />
  );
}

function McpWorkspace({
  picker,
  environmentId,
}: {
  picker: ConnectorContext | undefined;
  environmentId: ConnectorContext["environmentId"] | null;
}) {
  const uiLocale = useUiLocale();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<ConnectorTab>("chat");
  const [importStatus, setImportStatus] = useState<readonly ("saved" | "unconfirmed")[]>([]);
  const session = picker?.session;
  const scopeKey = useMemo(() => ["global-mcp", environmentId] as const, [environmentId]);
  const queryKey = session ? ([...scopeKey, session] as const) : scopeKey;

  const listQuery = useQuery({
    queryKey,
    queryFn: () => {
      if (!environmentId) throw new Error("No Cafe environment.");
      return requireEnvironmentConnection(environmentId).client.server.listGlobalMcp(
        session ? { session } : {},
      );
    },
    enabled: environmentId !== null,
    retry: false,
    ...(picker ? { gcTime: 0 } : {}),
  });
  const showLoading = useDelayedFlag(listQuery.isPending);

  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<EditorDraft>(() => emptyDraft("http"));
  const [smartInput, setSmartInput] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [nameEdited, setNameEdited] = useState(false);
  const [authEdited, setAuthEdited] = useState(false);
  const [probeState, setProbeState] = useState<
    | { readonly status: "idle" }
    | { readonly status: "probing"; readonly url: string }
    | { readonly status: "done"; readonly url: string; readonly result: GlobalMcpProbeResult }
  >({ status: "idle" });
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [busyServerId, setBusyServerId] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, GlobalMcpTestResult>>({});
  const [oauthDialog, setOAuthDialog] = useState<{
    readonly serverId: GlobalMcpServerSummary["id"];
    readonly serverName: string;
    readonly flow: GlobalMcpStartOAuthResult;
  } | null>(null);
  const [manualCallback, setManualCallback] = useState("");
  const [oauthSubmitting, setOAuthSubmitting] = useState(false);
  const [oauthDialogError, setOAuthDialogError] = useState<string | null>(null);

  const refetchList = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: scopeKey });
  }, [queryClient, scopeKey]);

  // Poll while the OAuth browser sign-in dialog is open so the UI closes
  // automatically as soon as the browser hits /api/mcp/oauth/callback.
  useEffect(() => {
    if (!oauthDialog || !environmentId) return;
    let active = true;
    const poll = async () => {
      try {
        const result =
          await requireEnvironmentConnection(environmentId).client.server.listGlobalMcp();
        if (!active) return;
        queryClient.setQueryData(scopeKey, result);
        const match = result.servers.find((entry) => entry.id === oauthDialog.serverId);
        if (match?.transport === "http" && match.oauthStatus === "connected") {
          setOAuthDialog(null);
          setManualCallback("");
          void refetchList();
          setOAuthDialogError(null);
        }
      } catch {
        // Ignore transient poll errors while waiting on browser callback.
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 1_500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [oauthDialog, environmentId, queryClient, scopeKey, refetchList]);

  const smartParsed = !draft.id ? parseSmartGlobalMcpInput(smartInput) : null;
  const probeTargetUrl =
    editorOpen && !draft.id && smartParsed?.kind === "http" ? smartParsed.url : null;

  // Automatically probe a pasted/typed remote MCP URL to detect whether it needs
  // no auth, OAuth 2.1 sign-in, or an API key / header.
  useEffect(() => {
    if (!probeTargetUrl || !environmentId) {
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      setProbeState({ status: "probing", url: probeTargetUrl });
      void requireEnvironmentConnection(environmentId)
        .client.server.probeGlobalMcp({ url: probeTargetUrl })
        .then((result) => {
          if (!active) return;
          setProbeState({ status: "done", url: probeTargetUrl, result });
          if (
            !authEdited &&
            result.reachable &&
            result.authMode === "oauth" &&
            result.oauthDynamicRegistrationSupported === false
          ) {
            setShowAdvanced(true);
          }
          setDraft((prev) => {
            if (prev.id || prev.transport !== "http" || prev.url !== probeTargetUrl) return prev;
            const nextName = !nameEdited && result.suggestedName ? result.suggestedName : prev.name;
            if (authEdited || !result.reachable) {
              return nextName === prev.name ? prev : { ...prev, name: nextName };
            }
            const nextHeaders =
              result.authMode === "headers" && prev.headers.length === 0
                ? [
                    {
                      id: "h-auto-auth",
                      name: "Authorization",
                      value: "",
                      sensitive: true,
                    },
                  ]
                : prev.headers;
            return {
              ...prev,
              name: nextName,
              authMode: result.authMode,
              headers: nextHeaders,
            };
          });
        })
        .catch(() => {
          if (!active) return;
          setProbeState({
            status: "done",
            url: probeTargetUrl,
            result: {
              reachable: false,
              authMode: "oauth",
              oauthDetected: false,
              suggestedName: null,
            },
          });
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [probeTargetUrl, environmentId, authEdited, nameEdited]);

  const applyParsedDraftToEditor = (item: ParsedGlobalMcpDraft, preserveEditedName: boolean) => {
    setDraft((prev) => ({
      ...emptyDraft(item.transport),
      name: preserveEditedName && prev.name.trim() ? prev.name : item.name,
      transport: item.transport,
      url: item.url,
      authMode: item.authMode,
      headers: item.headers.map((entry, idx) => ({
        id: `h-json-${idx}-${entry.name}`,
        name: entry.name,
        value: entry.value,
        sensitive: entry.sensitive,
      })),
      oauthClientId: item.oauthClientId ?? "",
      oauthClientSecret: item.oauthClientSecret ?? "",
      oauthClientSecretConfigured: false,
      oauthClientSecretCleared: false,
      oauthScope: item.oauthScope ?? "",
      command: item.command,
      argsText: editableArgs(item.args),
      env: item.env.map((entry, idx) => ({
        id: `e-json-${idx}-${entry.name}`,
        name: entry.name,
        value: entry.value,
        sensitive: entry.sensitive,
      })),
      disabledProviders: prev.disabledProviders,
    }));
  };

  const handleSmartInputChange = (nextValue: string) => {
    setImportStatus([]);
    setAuthEdited(false);
    setProbeState({ status: "idle" });
    setSmartInput(nextValue);
    setEditorError(null);
    const parsed = parseSmartGlobalMcpInput(nextValue);
    if (parsed.kind === "http") {
      setDraft((prev) => ({
        // A replacement URL must never inherit another site's credentials.
        ...emptyDraft("http"),
        disabledProviders: prev.disabledProviders,
        url: parsed.url,
        name: nameEdited ? prev.name : parsed.suggestedName,
      }));
    } else if (parsed.kind === "stdio") {
      setDraft((prev) => ({
        ...prev,
        transport: "stdio",
        command: parsed.command,
        argsText: editableArgs(parsed.args),
        env: parsed.env.map((entry, idx) => ({
          id: `e-cmd-${idx}-${entry.name}`,
          name: entry.name,
          value: entry.value,
          sensitive: entry.sensitive,
        })),
        name: nameEdited ? prev.name : parsed.suggestedName,
      }));
    } else if (parsed.kind === "json" && parsed.drafts.length === 1) {
      applyParsedDraftToEditor(parsed.drafts[0]!, nameEdited);
    } else if (parsed.kind === "empty" && !nameEdited) {
      setDraft((prev) => ({ ...prev, name: "" }));
    }
  };

  const openAddDialog = (transport: "http" | "stdio" = "http", url = "") => {
    const parsed = parseSmartGlobalMcpInput(url);
    setImportStatus([]);
    setDraft({
      ...emptyDraft(transport),
      ...(parsed.kind === "http" ? { url, name: parsed.suggestedName } : {}),
      // A composer add is scoped to the selected provider unless the user
      // explicitly checks others. Existing Settings defaults are preserved.
      disabledProviders: picker
        ? GLOBAL_MCP_PROVIDER_KINDS.filter((kind) => kind !== picker.provider)
        : [],
    });
    setSmartInput(url);
    setShowAdvanced(false);
    setNameEdited(false);
    setAuthEdited(false);
    setProbeState({ status: "idle" });
    setEditorError(null);
    setEditorOpen(true);
  };

  const openEditDialog = (server: GlobalMcpServerSummary) => {
    setImportStatus([]);
    setDraft(draftFromServer(server));
    setSmartInput("");
    setShowAdvanced(false);
    setNameEdited(true);
    setAuthEdited(true);
    setProbeState({ status: "idle" });
    setEditorError(null);
    setEditorOpen(true);
  };

  const handleSave = async () => {
    if (!environmentId || saving || importStatus.length || !listQuery.data?.canManage) return;
    setEditorError(null);

    if (!draft.id) {
      if (!smartParsed || smartParsed.kind === "empty") {
        setEditorError(
          uiText(
            "Enter a remote https:// URL, a local command, or paste MCP JSON.",
            undefined,
            undefined,
            uiLocale,
          ),
        );
        return;
      }
      if (smartParsed.kind === "invalid") {
        setEditorError(smartParsed.error);
        return;
      }
      if (smartParsed.kind === "json" && smartParsed.drafts.length > 1) {
        if (
          smartParsed.drafts.some((item) =>
            listQuery.data.servers.some((s) => s.name.toLowerCase() === item.name.toLowerCase()),
          )
        ) {
          setEditorError(
            uiText(
              "A server with this name already exists. Rename it before importing.",
              undefined,
              undefined,
              uiLocale,
            ),
          );
          return;
        }
        const completed: Array<"saved" | "unconfirmed"> = [];
        setSaving(true);
        try {
          const client = requireEnvironmentConnection(environmentId).client.server;
          for (const item of smartParsed.drafts) {
            const payload: GlobalMcpSaveInput =
              item.transport === "http"
                ? {
                    name: GlobalMcpServerName.make(item.name),
                    enabled: true,
                    disabledProviders: [...draft.disabledProviders],
                    transport: "http",
                    url: item.url,
                    authMode: item.authMode,
                    headers: item.headers,
                    ...(item.authMode === "oauth"
                      ? {
                          ...(item.oauthClientId ? { oauthClientId: item.oauthClientId } : {}),
                          ...(item.oauthClientSecret
                            ? { oauthClientSecret: item.oauthClientSecret }
                            : {}),
                          ...(item.oauthScope ? { oauthScope: item.oauthScope } : {}),
                        }
                      : {}),
                  }
                : {
                    name: GlobalMcpServerName.make(item.name),
                    enabled: true,
                    disabledProviders: [...draft.disabledProviders],
                    transport: "stdio",
                    command: item.command,
                    args: item.args,
                    env: item.env,
                  };
            await client.saveGlobalMcp(payload);
            completed.push("saved");
            setImportStatus([...completed]);
          }
        } catch {
          // Stop at the first uncertain result. Replaying a batch can duplicate
          // already committed work. Leave the exact outcome next to every row.
          setImportStatus([...completed, "unconfirmed"]);
          setEditorError(
            uiText(
              "Import stopped. Review saved servers before trying the remaining entries.",
              undefined,
              undefined,
              uiLocale,
            ),
          );
        } finally {
          await refetchList();
          setSaving(false);
        }
        return;
      }
    }

    const name = draft.name.trim();
    if (!isValidServerName(name)) {
      setEditorError(
        isReservedGlobalMcpServerName(name)
          ? uiText(
              "That server name is reserved for Cafe Code built-in tools.",
              undefined,
              undefined,
              uiLocale,
            )
          : uiText(
              "Name must start with a letter or number and use only letters, numbers, hyphens, or underscores.",
              undefined,
              undefined,
              uiLocale,
            ),
      );
      return;
    }

    let payload: GlobalMcpSaveInput;
    if (draft.transport === "http") {
      const url = draft.url.trim();
      if (!isValidGlobalMcpRemoteUrl(url)) {
        setEditorError(
          uiText(
            "Enter a valid https:// URL (or http:// on localhost / 127.0.0.1).",
            undefined,
            undefined,
            uiLocale,
          ),
        );
        return;
      }
      const headers: Array<GlobalMcpHeaderEntry> = draft.headers
        .map((row) => ({
          name: row.name.trim(),
          value: row.value,
          sensitive: row.sensitive,
          ...(row.valueRedacted ? { valueRedacted: true } : {}),
        }))
        .filter((row) => row.name.length > 0);
      payload = {
        ...(draft.id ? { id: draft.id } : {}),
        name: GlobalMcpServerName.make(name),
        enabled: draft.enabled,
        disabledProviders: [...draft.disabledProviders],
        transport: "http",
        url,
        authMode: draft.authMode,
        headers,
        ...(draft.authMode === "oauth"
          ? {
              oauthClientId: draft.oauthClientId.trim() || null,
              ...(draft.oauthClientSecret.trim()
                ? { oauthClientSecret: draft.oauthClientSecret.trim() }
                : draft.oauthClientSecretCleared
                  ? { oauthClientSecret: null }
                  : {}),
              oauthScope: draft.oauthScope.trim() || null,
            }
          : {}),
      };
    } else {
      const command = draft.command.trim();
      if (!command) {
        setEditorError(
          uiText("Command is required for local stdio servers.", undefined, undefined, uiLocale),
        );
        return;
      }
      const env: Array<GlobalMcpEnvEntry> = draft.env
        .map((row) => ({
          name: row.name.trim(),
          value: row.value,
          sensitive: row.sensitive,
          ...(row.valueRedacted ? { valueRedacted: true } : {}),
        }))
        .filter((row) => row.name.length > 0);
      payload = {
        ...(draft.id ? { id: draft.id } : {}),
        name: GlobalMcpServerName.make(name),
        enabled: draft.enabled,
        disabledProviders: [...draft.disabledProviders],
        transport: "stdio",
        command,
        args: parseArgsLines(draft.argsText),
        env,
      };
    }

    const shouldAutoStartOAuth =
      !draft.id &&
      payload.transport === "http" &&
      payload.authMode === "oauth" &&
      probeState.status === "done" &&
      probeState.url === payload.url &&
      probeState.result.oauthDetected &&
      (probeState.result.oauthDynamicRegistrationSupported !== false ||
        Boolean(draft.oauthClientId.trim()));

    setSaving(true);
    try {
      const saved =
        await requireEnvironmentConnection(environmentId).client.server.saveGlobalMcp(payload);
      await refetchList();
      setEditorOpen(false);
      setSmartInput("");
      setDraft(emptyDraft("http"));
      if (picker) setTab("chat");
      if (shouldAutoStartOAuth) {
        void handleStartOAuth(saved);
      }
    } catch (error) {
      setEditorError(extractErrorMessage(error, "Could not save this MCP server."));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (server: GlobalMcpServerSummary, enabled: boolean) => {
    if (!environmentId || busyServerId) return;
    setBusyServerId(server.id);
    setPageError(null);
    try {
      await requireEnvironmentConnection(environmentId).client.server.setGlobalMcpEnabled({
        id: server.id,
        enabled,
      });
      await refetchList();
    } catch (error) {
      setPageError(extractErrorMessage(error, "Could not update MCP server status."));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleDelete = async (server: GlobalMcpServerSummary) => {
    if (!environmentId || busyServerId) return;
    setBusyServerId(server.id);
    setPageError(null);
    try {
      await requireEnvironmentConnection(environmentId).client.server.deleteGlobalMcp({
        id: server.id,
      });
      setTestResults((previous) => {
        const next = { ...previous };
        delete next[server.id];
        return next;
      });
      await refetchList();
    } catch (error) {
      setPageError(extractErrorMessage(error, "Could not delete this MCP server."));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleTest = async (server: GlobalMcpServerSummary) => {
    if (!environmentId || busyServerId) return;
    setBusyServerId(server.id);
    setPageError(null);
    setTestResults((previous) => {
      const next = { ...previous };
      delete next[server.id];
      return next;
    });
    try {
      const result = await requireEnvironmentConnection(environmentId).client.server.testGlobalMcp({
        id: server.id,
      });
      setTestResults((previous) => ({ ...previous, [server.id]: result }));
      await refetchList();
    } catch (error) {
      setPageError(extractErrorMessage(error, "Could not test this MCP server."));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleStartOAuth = async (server: GlobalMcpServerSummary) => {
    if (!environmentId || busyServerId) return;
    setBusyServerId(server.id);
    setPageError(null);
    setOAuthDialogError(null);
    try {
      const resolveCallbackOrigin = (): string | undefined => {
        const envHttpBaseUrl = getEnvironmentHttpBaseUrl(environmentId);
        if (envHttpBaseUrl) {
          try {
            const parsed = new URL(envHttpBaseUrl);
            if (
              !parsed.hostname.endsWith(".cafecode-relay.invalid") &&
              isValidGlobalMcpRemoteUrl(parsed.origin)
            ) {
              return parsed.origin;
            }
          } catch {
            // Ignore malformed environment URLs and fall back below.
          }
        }
        if (typeof window !== "undefined" && isValidGlobalMcpRemoteUrl(window.location.origin)) {
          return window.location.origin;
        }
        return undefined;
      };
      const callbackOrigin = resolveCallbackOrigin();
      const flow = await requireEnvironmentConnection(
        environmentId,
      ).client.server.startGlobalMcpOAuth({
        id: server.id,
        ...(callbackOrigin ? { callbackOrigin } : {}),
      });
      setOAuthDialog({ serverId: server.id, serverName: server.name, flow });
      setManualCallback("");
      await refetchList();
      await ensureLocalApi()
        .shell.openExternal(flow.authorizationUrl)
        .catch(() => undefined);
    } catch (error) {
      setPageError(extractErrorMessage(error, "Could not start OAuth sign-in."));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleCompleteManualOAuth = async () => {
    if (!environmentId || !oauthDialog || !manualCallback.trim() || oauthSubmitting) return;
    setOAuthSubmitting(true);
    setOAuthDialogError(null);
    try {
      await requireEnvironmentConnection(environmentId).client.server.completeGlobalMcpOAuth({
        id: oauthDialog.serverId,
        callbackInput: manualCallback.trim(),
      });
      setOAuthDialog(null);
      setManualCallback("");
      await refetchList();
    } catch (error) {
      setOAuthDialogError(extractErrorMessage(error, "Could not complete OAuth sign-in."));
    } finally {
      setOAuthSubmitting(false);
    }
  };

  const handleDisconnectOAuth = async (server: GlobalMcpServerSummary) => {
    if (!environmentId || busyServerId) return;
    setBusyServerId(server.id);
    setPageError(null);
    try {
      await requireEnvironmentConnection(environmentId).client.server.disconnectGlobalMcpOAuth({
        id: server.id,
      });
      await refetchList();
    } catch (error) {
      setPageError(extractErrorMessage(error, "Could not disconnect OAuth sign-in."));
    } finally {
      setBusyServerId(null);
    }
  };

  const canManage = listQuery.data?.canManage ?? false;
  const servers = listQuery.data?.servers ?? [];

  const selectTab = (next: ConnectorTab) => {
    if (saving || busyServerId) return;
    if (next === "paste") {
      if (!smartInput || draft.id || importStatus.length) openAddDialog();
      else setEditorOpen(true);
    } else {
      setEditorOpen(false);
      setTab(next);
      setPageError(null);
    }
  };
  const currentTab = editorOpen ? "paste" : tab;
  const hasImportResults = importStatus.length > 0 && !saving;
  const closeEditor = () => {
    if (saving) return;
    if (picker && !editorOpen) picker.close();
    setEditorOpen(false);
    setSmartInput("");
    setImportStatus([]);
    setDraft(emptyDraft("http"));
  };
  return (
    <>
      {!picker ? (
        <SettingsPageContainer
          title={uiText("MCP servers", undefined, undefined, uiLocale)}
          description={uiText(
            "Share local or remote MCP servers with Claude, Codex, Gemini, Grok and local OpenCode. Changes apply to new sessions.",
            undefined,
            undefined,
            uiLocale,
          )}
        >
          {pageError ? (
            <div
              role="alert"
              className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive-foreground"
            >
              {pageError}
            </div>
          ) : null}

          <SettingsSection
            searchId="mcp.globalServers"
            title={uiText("Configured servers", undefined, undefined, uiLocale)}
            headerAction={
              <div className="flex items-center gap-1.5">
                {canManage ? (
                  <>
                    <Button size="xs" variant="outline" onClick={() => openAddDialog("http")}>
                      <PlusIcon className="size-3" />
                      {uiText("Add server", undefined, undefined, uiLocale)}
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                      aria-label={uiText("Refresh MCP servers", undefined, undefined, uiLocale)}
                      disabled={listQuery.isFetching || busyServerId !== null}
                      onClick={() => void listQuery.refetch()}
                    >
                      <RefreshCwIcon className="size-3" />
                    </Button>
                  </>
                ) : null}
                <InfoTip
                  label={uiText("How global MCP servers work", undefined, undefined, uiLocale)}
                >
                  {uiText(
                    "Cafe Code injects enabled servers into new or reopened Claude, Codex, Gemini, Grok, and local OpenCode sessions without modifying provider config files. Remote OAuth tokens and sensitive credentials stay in Cafe Code's private encrypted store and are proxied over loopback. AstreaAI and external OpenCode servers are not automatically attached. Running chats keep their existing MCP connections until stopped and resumed.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                </InfoTip>
              </div>
            }
          >
            {listQuery.isPending ? (
              showLoading ? (
                <div className="space-y-3 p-5">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : null
            ) : listQuery.isError ? (
              <div role="alert" className="p-5 text-xs text-destructive-foreground">
                {uiText(
                  "Could not load global MCP servers. Refresh and try again.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </div>
            ) : !canManage ? (
              <div className="p-5 text-xs text-muted-foreground">
                {uiText(
                  "Only an owner connection over a secure transport can view or manage global MCP servers.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </div>
            ) : servers.length === 0 ? (
              <p className="px-4 py-3.5 text-xs text-muted-foreground sm:px-5">
                {uiText("No MCP servers added yet.", undefined, undefined, uiLocale)}
              </p>
            ) : (
              <div className="divide-y divide-border-subtle">
                {servers.map((server) => {
                  const busy = busyServerId === server.id;
                  const testResult = currentConnectorTest(server, testResults[server.id]);
                  const targetSummary =
                    server.transport === "http"
                      ? server.url
                      : [server.command, ...server.args].join(" ");
                  const enabledProviderSummary =
                    server.disabledProviders.length === 0
                      ? uiText("All supported providers", undefined, undefined, uiLocale)
                      : GLOBAL_MCP_PROVIDER_KINDS.filter(
                          (kind) => !server.disabledProviders.includes(kind),
                        )
                          .map((kind) => providerDisplayLabel(kind, uiLocale))
                          .join(", ");

                  return (
                    <SettingsRow
                      key={server.id}
                      title={
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{server.name}</span>
                          {oauthStatusBadge(server, uiLocale)}
                        </span>
                      }
                      description={
                        <span className="flex flex-col gap-0.5">
                          <span className="truncate font-mono text-2xs text-muted-foreground">
                            {targetSummary}
                          </span>
                          <span className="text-2xs text-subtle-foreground">
                            {enabledProviderSummary}
                          </span>
                        </span>
                      }
                      status={
                        server.transport === "http" && server.oauthLastError ? (
                          <span className="text-destructive-foreground">
                            {server.oauthLastError}
                          </span>
                        ) : undefined
                      }
                      control={
                        <div className="flex flex-wrap items-center gap-1.5">
                          {server.transport === "http" && server.authMode === "oauth" ? (
                            server.oauthStatus === "connected" ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() => void handleDisconnectOAuth(server)}
                              >
                                <LogOutIcon className="size-3" />
                                {uiText("Sign out", undefined, undefined, uiLocale)}
                              </Button>
                            ) : (
                              <Button
                                size="xs"
                                variant="default"
                                disabled={busy}
                                onClick={() => void handleStartOAuth(server)}
                              >
                                <KeyRoundIcon className="size-3" />
                                {uiText("Sign in", undefined, undefined, uiLocale)}
                              </Button>
                            )
                          ) : null}
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void handleTest(server)}
                          >
                            {busy ? (
                              <Spinner className="size-3" />
                            ) : (
                              <WrenchIcon className="size-3" />
                            )}
                            {uiText("Test", undefined, undefined, uiLocale)}
                          </Button>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={uiText(
                              "Edit {name}",
                              { name: server.name },
                              undefined,
                              uiLocale,
                            )}
                            disabled={busy}
                            onClick={() => openEditDialog(server)}
                          >
                            <PencilIcon className="size-3.5" />
                          </Button>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={uiText(
                              "Delete {name}",
                              { name: server.name },
                              undefined,
                              uiLocale,
                            )}
                            disabled={busy}
                            onClick={() => void handleDelete(server)}
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                          <Switch
                            checked={server.enabled}
                            disabled={busy}
                            aria-label={uiText(
                              "Enable {name}",
                              { name: server.name },
                              undefined,
                              uiLocale,
                            )}
                            onCheckedChange={(checked) => void handleToggleEnabled(server, checked)}
                          />
                        </div>
                      }
                    >
                      {testResult ? (
                        <div className="mt-2 rounded-lg border border-border-subtle bg-muted/30 px-3 py-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span
                              className={
                                testResult.status === "connected"
                                  ? "font-medium text-status-done-foreground"
                                  : "font-medium text-destructive-foreground"
                              }
                            >
                              {testResult.status === "connected"
                                ? uiText(
                                    "Connected ({count} tools)",
                                    { count: testResult.tools.length },
                                    undefined,
                                    uiLocale,
                                  )
                                : (testResult.error ??
                                  uiText("Connection failed.", undefined, undefined, uiLocale))}
                            </span>
                            {testResult.status === "needs_auth" &&
                            testResult.oauthDetected &&
                            server.transport === "http" ? (
                              <Button
                                size="xs"
                                variant="default"
                                onClick={() => {
                                  if (server.authMode === "oauth") {
                                    void handleStartOAuth(server);
                                  } else {
                                    openEditDialog({ ...server, authMode: "oauth" });
                                  }
                                }}
                              >
                                <KeyRoundIcon className="size-3" />
                                {uiText("Sign in with OAuth", undefined, undefined, uiLocale)}
                              </Button>
                            ) : null}
                          </div>
                          {testResult.tools.length > 0 ? (
                            <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto pr-1">
                              {testResult.tools.map((tool) => (
                                <li key={tool.name} className="flex items-baseline gap-2 text-2xs">
                                  <code className="shrink-0 font-mono text-foreground">
                                    {tool.name}
                                  </code>
                                  {tool.description ? (
                                    <span className="truncate text-muted-foreground">
                                      {tool.description}
                                    </span>
                                  ) : null}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                    </SettingsRow>
                  );
                })}
              </div>
            )}
          </SettingsSection>
        </SettingsPageContainer>
      ) : null}

      {/* The same editor owns validation, OAuth and save in both entry points. */}
      <Dialog
        open={Boolean(picker) || editorOpen}
        onOpenChange={(open) => {
          if (!open) closeEditor();
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {picker && !draft.id
                ? uiText("Connectors", undefined, undefined, uiLocale)
                : draft.id
                  ? uiText("Edit MCP server", undefined, undefined, uiLocale)
                  : uiText("Add MCP server", undefined, undefined, uiLocale)}
            </DialogTitle>
            <DialogDescription>
              {picker && !editorOpen
                ? uiText(
                    "MCP servers · {provider}",
                    { provider: picker.displayName },
                    undefined,
                    uiLocale,
                  )
                : draft.id
                  ? uiText(
                      "Shared across new and reopened Claude, Codex, Gemini, Grok, and local OpenCode chats.",
                      undefined,
                      undefined,
                      uiLocale,
                    )
                  : uiText(
                      "Paste a remote URL, a local command, or an MCP JSON snippet.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
            </DialogDescription>
            {picker && canManage && !draft.id ? (
              <ConnectorTabs
                tab={currentTab}
                select={selectTab}
                disabled={saving || busyServerId !== null}
              />
            ) : null}
          </DialogHeader>
          {picker && !editorOpen ? (
            <DialogPanel>
              {pageError ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {pageError}
                </p>
              ) : null}
              <ConnectorList
                key={tab}
                context={picker}
                tab={tab}
                servers={servers}
                selection={listQuery.data?.sessionSelection}
                results={testResults}
                busy={busyServerId}
                open={(url) => (url ? openAddDialog("http", url) : selectTab("browse"))}
                edit={openEditDialog}
                signIn={(server) => void handleStartOAuth(server)}
                test={(server) => void handleTest(server)}
                refresh={() => void listQuery.refetch()}
                loading={listQuery.isPending}
                error={listQuery.isError}
                canManage={canManage}
              />
            </DialogPanel>
          ) : (
            <>
              <DialogPanel className="space-y-4">
                <fieldset className="min-w-0 space-y-4" disabled={saving || hasImportResults}>
                  {!draft.id ? (
                    <div className="space-y-3">
                      <div className="space-y-1.5">
                        <label
                          className="text-xs font-medium text-foreground"
                          htmlFor="mcp-smart-input"
                        >
                          {uiText("URL, command, or JSON", undefined, undefined, uiLocale)}
                        </label>
                        <Textarea
                          id="mcp-smart-input"
                          rows={smartInput.trim().startsWith("{") ? 6 : 2}
                          className="font-mono text-xs"
                          placeholder={uiText(
                            "https://mcp.example.com/mcp or npx -y ...",
                            undefined,
                            undefined,
                            uiLocale,
                          )}
                          value={smartInput}
                          onChange={(event) => handleSmartInputChange(event.target.value)}
                        />
                        {smartParsed && smartParsed.kind !== "empty" ? (
                          <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                            {smartParsed.kind === "invalid" ? (
                              <span className="text-destructive-foreground">
                                {smartParsed.error}
                              </span>
                            ) : smartParsed.kind === "http" ? (
                              probeState.status === "probing" &&
                              probeState.url === smartParsed.url ? (
                                <>
                                  <Spinner className="size-3" />
                                  <span>
                                    {uiText("Detecting server...", undefined, undefined, uiLocale)}
                                  </span>
                                </>
                              ) : probeState.status === "done" &&
                                probeState.url === smartParsed.url ? (
                                probeState.result.oauthDetected ? (
                                  <>
                                    <GlobeIcon className="size-3 text-status-done-foreground" />
                                    <span>
                                      {probeState.result.oauthDynamicRegistrationSupported === false
                                        ? uiText(
                                            "Remote HTTP · OAuth 2.1 detected (client ID & secret required)",
                                            undefined,
                                            undefined,
                                            uiLocale,
                                          )
                                        : uiText(
                                            "Remote HTTP · OAuth 2.1 sign-in detected",
                                            undefined,
                                            undefined,
                                            uiLocale,
                                          )}
                                    </span>
                                  </>
                                ) : probeState.result.reachable &&
                                  probeState.result.authMode === "none" ? (
                                  <>
                                    <GlobeIcon className="size-3 text-status-done-foreground" />
                                    <span>
                                      {uiText(
                                        "Remote HTTP · Ready (no sign-in required)",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                    </span>
                                  </>
                                ) : probeState.result.reachable &&
                                  probeState.result.authMode === "headers" ? (
                                  <>
                                    <KeyRoundIcon className="size-3" />
                                    <span>
                                      {uiText(
                                        "Remote HTTP · API key or header required",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <GlobeIcon className="size-3" />
                                    <span>
                                      {uiText(
                                        "Remote HTTP · Could not reach server yet",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                    </span>
                                  </>
                                )
                              ) : (
                                <>
                                  <GlobeIcon className="size-3" />
                                  <span>
                                    {uiText("Remote HTTP", undefined, undefined, uiLocale)}
                                  </span>
                                </>
                              )
                            ) : smartParsed.kind === "stdio" ? (
                              <>
                                <TerminalIcon className="size-3" />
                                <span>
                                  {smartParsed.env.length > 0
                                    ? uiText(
                                        "Local stdio · {count} env vars detected",
                                        { count: smartParsed.env.length },
                                        undefined,
                                        uiLocale,
                                      )
                                    : uiText("Local stdio", undefined, undefined, uiLocale)}
                                </span>
                              </>
                            ) : (
                              <span>
                                {uiText(
                                  "Setup · {count, plural, one {# server} other {# servers}} detected",
                                  { count: smartParsed.drafts.length },
                                  undefined,
                                  uiLocale,
                                )}
                              </span>
                            )}
                          </div>
                        ) : null}
                      </div>

                      {smartParsed?.kind === "json" && smartParsed.drafts.length === 1 ? (
                        <div className="rounded-lg bg-muted/45 px-3 py-2 text-xs break-all text-muted-foreground">
                          {draft.transport === "http" ? (
                            <>
                              <GlobeIcon className="mr-2 inline size-3.5" />
                              {new URL(draft.url).host}
                            </>
                          ) : (
                            <>
                              <TerminalIcon className="mr-2 inline size-3.5" />
                              {draft.command}
                            </>
                          )}
                        </div>
                      ) : null}
                      {smartParsed?.kind === "json" && smartParsed.drafts.length > 1 ? (
                        <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-muted/30">
                          {smartParsed.drafts.map((item, index) => (
                            <li
                              key={item.name}
                              className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                            >
                              <span className="font-medium text-foreground">{item.name}</span>
                              <span className="truncate font-mono text-2xs text-muted-foreground">
                                {importStatus[index] === "saved"
                                  ? uiText("Saved", undefined, undefined, uiLocale)
                                  : importStatus[index] === "unconfirmed"
                                    ? uiText("Unconfirmed", undefined, undefined, uiLocale)
                                    : hasImportResults
                                      ? uiText("Not attempted", undefined, undefined, uiLocale)
                                      : item.transport === "http"
                                        ? new URL(item.url).host
                                        : item.command}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      {smartParsed &&
                      (smartParsed.kind === "http" ||
                        smartParsed.kind === "stdio" ||
                        (smartParsed.kind === "json" && smartParsed.drafts.length === 1)) ? (
                        <div className="space-y-1.5">
                          <label className="text-xs font-medium text-foreground" htmlFor="mcp-name">
                            {uiText("Server name", undefined, undefined, uiLocale)}
                          </label>
                          <Input
                            id="mcp-name"
                            placeholder={uiText(
                              "my-server",
                              undefined,
                              "example MCP server name",
                              uiLocale,
                            )}
                            value={draft.name}
                            onChange={(event) => {
                              setNameEdited(true);
                              setDraft((prev) => ({ ...prev, name: event.target.value }));
                            }}
                          />
                        </div>
                      ) : null}

                      {!showAdvanced &&
                      smartParsed?.kind === "http" &&
                      draft.authMode === "headers" &&
                      draft.headers.length > 0 ? (
                        <div className="space-y-1.5">
                          <label
                            className="text-xs font-medium text-foreground"
                            htmlFor="mcp-quick-auth"
                          >
                            {uiText("Authorization header", undefined, undefined, uiLocale)}
                          </label>
                          <Input
                            id="mcp-quick-auth"
                            type="password"
                            className="font-mono text-xs"
                            placeholder={uiText(
                              "Bearer ...",
                              undefined,
                              "HTTP header value",
                              uiLocale,
                            )}
                            value={draft.headers[0]?.value ?? ""}
                            onChange={(event) => {
                              const nextValue = event.target.value;
                              setDraft((prev) => ({
                                ...prev,
                                headers: prev.headers.map((item, i) =>
                                  i === 0 ? { ...item, value: nextValue } : item,
                                ),
                              }));
                            }}
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-foreground" htmlFor="mcp-name">
                          {uiText("Server name", undefined, undefined, uiLocale)}
                        </label>
                        <Input
                          id="mcp-name"
                          placeholder={uiText(
                            "my-server",
                            undefined,
                            "example MCP server name",
                            uiLocale,
                          )}
                          value={draft.name}
                          onChange={(event) =>
                            setDraft((prev) => ({ ...prev, name: event.target.value }))
                          }
                        />
                      </div>
                      {draft.transport === "http" ? (
                        <div className="space-y-1.5">
                          <label className="text-xs font-medium text-foreground" htmlFor="mcp-url">
                            {uiText("Endpoint URL", undefined, undefined, uiLocale)}
                          </label>
                          <Input
                            id="mcp-url"
                            placeholder="https://mcp.example.com/mcp"
                            value={draft.url}
                            onChange={(event) =>
                              setDraft((prev) => ({ ...prev, url: event.target.value }))
                            }
                          />
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <div className="space-y-1.5">
                            <label
                              className="text-xs font-medium text-foreground"
                              htmlFor="mcp-command"
                            >
                              {uiText("Command", undefined, undefined, uiLocale)}
                            </label>
                            <Input
                              id="mcp-command"
                              placeholder={uiText("npx", undefined, "example command", uiLocale)}
                              className="font-mono text-xs"
                              value={draft.command}
                              onChange={(event) =>
                                setDraft((prev) => ({ ...prev, command: event.target.value }))
                              }
                            />
                          </div>
                          <div className="space-y-1.5">
                            <label
                              className="text-xs font-medium text-foreground"
                              htmlFor="mcp-args"
                            >
                              {uiText(
                                "Arguments (one per line or JSON array)",
                                undefined,
                                undefined,
                                uiLocale,
                              )}
                            </label>
                            <Textarea
                              id="mcp-args"
                              rows={3}
                              className="font-mono text-xs"
                              placeholder={uiText(
                                "-y\n@modelcontextprotocol/server-filesystem",
                                undefined,
                                "example stdio args",
                                uiLocale,
                              )}
                              value={draft.argsText}
                              onChange={(event) =>
                                setDraft((prev) => ({ ...prev, argsText: event.target.value }))
                              }
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="space-y-1.5 border-t border-border-subtle pt-3">
                    <span className="text-xs font-medium text-foreground">
                      {uiText("Enabled providers", undefined, undefined, uiLocale)}
                    </span>
                    {draft.id && (
                      <label className="flex items-center justify-between gap-3 py-1.5 text-xs">
                        {uiText(
                          "Enable this server for all chats on the selected providers",
                          undefined,
                          undefined,
                          uiLocale,
                        )}
                        <Switch
                          checked={draft.enabled}
                          disabled={saving}
                          onCheckedChange={(enabled) => setDraft((prev) => ({ ...prev, enabled }))}
                        />
                      </label>
                    )}
                    <div className="flex flex-wrap gap-1.5">
                      {GLOBAL_MCP_PROVIDER_KINDS.map((kind) => {
                        const checked = !draft.disabledProviders.includes(kind);
                        return (
                          <label
                            key={kind}
                            className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border-subtle px-2 py-1.5 text-xs text-muted-foreground has-checked:border-primary/40 has-checked:bg-primary/10 has-checked:text-foreground"
                          >
                            <input
                              type="checkbox"
                              className="size-3 accent-primary"
                              checked={checked}
                              onChange={(event) => {
                                const nextChecked = event.target.checked;
                                setDraft((prev) => ({
                                  ...prev,
                                  disabledProviders: nextChecked
                                    ? prev.disabledProviders.filter((entry) => entry !== kind)
                                    : [...prev.disabledProviders, kind],
                                }));
                              }}
                            />
                            {providerDisplayLabel(kind, uiLocale)}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {uiText(
                      "Applies to new sessions across all chats on the selected providers.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </p>
                  {/* Collapsible Advanced options */}
                  <div className="border-t border-border-subtle pt-2.5">
                    <button
                      type="button"
                      className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                      aria-expanded={showAdvanced}
                      onClick={() => setShowAdvanced((prev) => !prev)}
                    >
                      {showAdvanced ? (
                        <ChevronDownIcon className="size-3.5" />
                      ) : (
                        <ChevronRightIcon className="size-3.5" />
                      )}
                      {uiText("Advanced", undefined, undefined, uiLocale)}
                    </button>

                    {showAdvanced ? (
                      <div className="mt-3 space-y-4">
                        {!(smartParsed?.kind === "json" && smartParsed.drafts.length > 1) ? (
                          draft.transport === "http" ? (
                            <div className="space-y-3">
                              <div className="space-y-1.5">
                                <span className="text-xs font-medium text-foreground">
                                  {uiText("Authentication", undefined, undefined, uiLocale)}
                                </span>
                                <div className="inline-flex w-full rounded-lg bg-muted p-0.5">
                                  {(
                                    [
                                      [
                                        "oauth",
                                        uiText("OAuth 2.1", undefined, undefined, uiLocale),
                                      ],
                                      [
                                        "headers",
                                        uiText("API key / Headers", undefined, undefined, uiLocale),
                                      ],
                                      ["none", uiText("None", undefined, undefined, uiLocale)],
                                    ] as const
                                  ).map(([mode, label]) => (
                                    <button
                                      key={mode}
                                      type="button"
                                      className={
                                        draft.authMode === mode
                                          ? "flex-1 rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-xs"
                                          : "flex-1 rounded-md px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                                      }
                                      onClick={() => {
                                        setAuthEdited(true);
                                        setDraft((prev) => ({ ...prev, authMode: mode }));
                                      }}
                                    >
                                      {label}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              {draft.authMode === "oauth" ? (
                                <div className="space-y-3">
                                  {probeState.status === "done" &&
                                  probeState.url === draft.url.trim() &&
                                  probeState.result.oauthDetected &&
                                  probeState.result.oauthDynamicRegistrationSupported === false ? (
                                    <p className="text-xs text-muted-foreground">
                                      {uiText(
                                        "This server does not support dynamic client registration. Enter your OAuth client ID and client secret.",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                    </p>
                                  ) : null}
                                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                    <div className="space-y-1">
                                      <label
                                        className="text-xs text-muted-foreground"
                                        htmlFor="mcp-oauth-client-id"
                                      >
                                        {uiText(
                                          "OAuth client ID (optional)",
                                          undefined,
                                          undefined,
                                          uiLocale,
                                        )}
                                      </label>
                                      <Input
                                        id="mcp-oauth-client-id"
                                        placeholder={uiText(
                                          "Auto (Dynamic registration)",
                                          undefined,
                                          undefined,
                                          uiLocale,
                                        )}
                                        value={draft.oauthClientId}
                                        onChange={(event) =>
                                          setDraft((prev) => ({
                                            ...prev,
                                            oauthClientId: event.target.value,
                                          }))
                                        }
                                      />
                                    </div>
                                    <div className="space-y-1">
                                      <div className="flex items-center justify-between gap-2">
                                        <label
                                          className="text-xs text-muted-foreground"
                                          htmlFor="mcp-oauth-client-secret"
                                        >
                                          {uiText(
                                            "OAuth client secret (optional)",
                                            undefined,
                                            undefined,
                                            uiLocale,
                                          )}
                                        </label>
                                        {draft.oauthClientSecretConfigured &&
                                        !draft.oauthClientSecretCleared ? (
                                          <button
                                            type="button"
                                            className="text-2xs text-muted-foreground underline hover:text-foreground"
                                            onClick={() =>
                                              setDraft((prev) => ({
                                                ...prev,
                                                oauthClientSecret: "",
                                                oauthClientSecretCleared: true,
                                              }))
                                            }
                                          >
                                            {uiText("Clear", undefined, undefined, uiLocale)}
                                          </button>
                                        ) : null}
                                      </div>
                                      <Input
                                        id="mcp-oauth-client-secret"
                                        type="password"
                                        autoComplete="off"
                                        placeholder={
                                          draft.oauthClientSecretConfigured &&
                                          !draft.oauthClientSecretCleared
                                            ? uiText(
                                                "Saved (leave blank to keep)",
                                                undefined,
                                                undefined,
                                                uiLocale,
                                              )
                                            : uiText(
                                                "Optional (for confidential clients)",
                                                undefined,
                                                undefined,
                                                uiLocale,
                                              )
                                        }
                                        value={draft.oauthClientSecret}
                                        onChange={(event) =>
                                          setDraft((prev) => ({
                                            ...prev,
                                            oauthClientSecret: event.target.value,
                                            oauthClientSecretCleared: false,
                                          }))
                                        }
                                      />
                                    </div>
                                  </div>
                                  <div className="space-y-1">
                                    <label
                                      className="text-xs text-muted-foreground"
                                      htmlFor="mcp-oauth-scope"
                                    >
                                      {uiText(
                                        "OAuth scope (optional)",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                    </label>
                                    <Input
                                      id="mcp-oauth-scope"
                                      placeholder={uiText(
                                        "Auto-discovered",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                      value={draft.oauthScope}
                                      onChange={(event) =>
                                        setDraft((prev) => ({
                                          ...prev,
                                          oauthScope: event.target.value,
                                        }))
                                      }
                                    />
                                  </div>
                                </div>
                              ) : null}

                              <div className="space-y-2">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs font-medium text-foreground">
                                    {uiText("HTTP headers", undefined, undefined, uiLocale)}
                                  </span>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    onClick={() =>
                                      setDraft((prev) => ({
                                        ...prev,
                                        headers: [
                                          ...prev.headers,
                                          {
                                            id: `h-${Date.now()}-${prev.headers.length}`,
                                            name:
                                              prev.headers.length === 0 &&
                                              prev.authMode === "headers"
                                                ? "Authorization"
                                                : "",
                                            value: "",
                                            sensitive: true,
                                          },
                                        ],
                                      }))
                                    }
                                  >
                                    <PlusIcon className="size-3" />
                                    {uiText("Add header", undefined, undefined, uiLocale)}
                                  </Button>
                                </div>
                                {draft.headers.map((row, idx) => (
                                  <div key={row.id} className="flex items-center gap-1.5">
                                    <Input
                                      placeholder={uiText(
                                        "Authorization",
                                        undefined,
                                        "HTTP header name",
                                        uiLocale,
                                      )}
                                      className="w-36 font-mono text-xs"
                                      value={row.name}
                                      onChange={(event) => {
                                        const nextName = event.target.value;
                                        setDraft((prev) => ({
                                          ...prev,
                                          headers: prev.headers.map((item, i) =>
                                            i === idx
                                              ? {
                                                  ...item,
                                                  name: nextName,
                                                  sensitive: item.valueRedacted
                                                    ? true
                                                    : looksSensitiveKey(nextName) || item.sensitive,
                                                }
                                              : item,
                                          ),
                                        }));
                                      }}
                                    />
                                    <Input
                                      type={row.sensitive ? "password" : "text"}
                                      placeholder={
                                        row.valueRedacted
                                          ? uiText(
                                              "Saved (leave blank to keep)",
                                              undefined,
                                              undefined,
                                              uiLocale,
                                            )
                                          : uiText(
                                              "Bearer ...",
                                              undefined,
                                              "HTTP header value",
                                              uiLocale,
                                            )
                                      }
                                      className="flex-1 font-mono text-xs"
                                      value={row.value}
                                      onChange={(event) => {
                                        const nextValue = event.target.value;
                                        setDraft((prev) => ({
                                          ...prev,
                                          headers: prev.headers.map((item, i) =>
                                            i === idx ? { ...item, value: nextValue } : item,
                                          ),
                                        }));
                                      }}
                                    />
                                    <label className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                                      <input
                                        type="checkbox"
                                        checked={row.sensitive}
                                        onChange={(event) => {
                                          const checked = event.target.checked;
                                          setDraft((prev) => ({
                                            ...prev,
                                            headers: prev.headers.map((item, i) =>
                                              i === idx
                                                ? {
                                                    ...item,
                                                    sensitive: checked,
                                                    ...(checked ? {} : { valueRedacted: false }),
                                                  }
                                                : item,
                                            ),
                                          }));
                                        }}
                                      />
                                      {uiText("Secret", undefined, undefined, uiLocale)}
                                    </label>
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      aria-label={uiText(
                                        "Remove header",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                      onClick={() =>
                                        setDraft((prev) => ({
                                          ...prev,
                                          headers: prev.headers.filter((_, i) => i !== idx),
                                        }))
                                      }
                                    >
                                      <Trash2Icon className="size-3.5" />
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-3">
                              {!draft.id ? (
                                <div className="space-y-1.5">
                                  <label
                                    className="text-xs font-medium text-foreground"
                                    htmlFor="mcp-args"
                                  >
                                    {uiText(
                                      "Arguments (one per line or JSON array)",
                                      undefined,
                                      undefined,
                                      uiLocale,
                                    )}
                                  </label>
                                  <Textarea
                                    id="mcp-args"
                                    rows={3}
                                    className="font-mono text-xs"
                                    value={draft.argsText}
                                    onChange={(event) =>
                                      setDraft((prev) => ({
                                        ...prev,
                                        argsText: event.target.value,
                                      }))
                                    }
                                  />
                                </div>
                              ) : null}
                              <div className="space-y-2">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs font-medium text-foreground">
                                    {uiText(
                                      "Environment variables",
                                      undefined,
                                      undefined,
                                      uiLocale,
                                    )}
                                  </span>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    onClick={() =>
                                      setDraft((prev) => ({
                                        ...prev,
                                        env: [
                                          ...prev.env,
                                          {
                                            id: `e-${Date.now()}-${prev.env.length}`,
                                            name: "",
                                            value: "",
                                            sensitive: true,
                                          },
                                        ],
                                      }))
                                    }
                                  >
                                    <PlusIcon className="size-3" />
                                    {uiText("Add variable", undefined, undefined, uiLocale)}
                                  </Button>
                                </div>
                                {draft.env.map((row, idx) => (
                                  <div key={row.id} className="flex items-center gap-1.5">
                                    <Input
                                      placeholder={uiText(
                                        "API_TOKEN",
                                        undefined,
                                        "example env var",
                                        uiLocale,
                                      )}
                                      className="w-36 font-mono text-xs"
                                      value={row.name}
                                      onChange={(event) => {
                                        const nextName = event.target.value;
                                        setDraft((prev) => ({
                                          ...prev,
                                          env: prev.env.map((item, i) =>
                                            i === idx
                                              ? {
                                                  ...item,
                                                  name: nextName,
                                                  sensitive: item.valueRedacted
                                                    ? true
                                                    : looksSensitiveKey(nextName) || item.sensitive,
                                                }
                                              : item,
                                          ),
                                        }));
                                      }}
                                    />
                                    <Input
                                      type={row.sensitive ? "password" : "text"}
                                      placeholder={
                                        row.valueRedacted
                                          ? uiText(
                                              "Saved (leave blank to keep)",
                                              undefined,
                                              undefined,
                                              uiLocale,
                                            )
                                          : uiText("Value", undefined, undefined, uiLocale)
                                      }
                                      className="flex-1 font-mono text-xs"
                                      value={row.value}
                                      onChange={(event) => {
                                        const nextValue = event.target.value;
                                        setDraft((prev) => ({
                                          ...prev,
                                          env: prev.env.map((item, i) =>
                                            i === idx ? { ...item, value: nextValue } : item,
                                          ),
                                        }));
                                      }}
                                    />
                                    <label className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                                      <input
                                        type="checkbox"
                                        checked={row.sensitive}
                                        onChange={(event) => {
                                          const checked = event.target.checked;
                                          setDraft((prev) => ({
                                            ...prev,
                                            env: prev.env.map((item, i) =>
                                              i === idx
                                                ? {
                                                    ...item,
                                                    sensitive: checked,
                                                    ...(checked ? {} : { valueRedacted: false }),
                                                  }
                                                : item,
                                            ),
                                          }));
                                        }}
                                      />
                                      {uiText("Secret", undefined, undefined, uiLocale)}
                                    </label>
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      aria-label={uiText(
                                        "Remove variable",
                                        undefined,
                                        undefined,
                                        uiLocale,
                                      )}
                                      onClick={() =>
                                        setDraft((prev) => ({
                                          ...prev,
                                          env: prev.env.filter((_, i) => i !== idx),
                                        }))
                                      }
                                    >
                                      <Trash2Icon className="size-3.5" />
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </fieldset>
                {editorError ? (
                  <p role="alert" className="text-xs text-destructive-foreground">
                    {editorError}
                  </p>
                ) : null}
              </DialogPanel>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={saving} onClick={closeEditor}>
                  {hasImportResults
                    ? uiText("Done", undefined, undefined, uiLocale)
                    : uiText("Cancel", undefined, undefined, uiLocale)}
                </Button>
                {!hasImportResults ? (
                  <Button
                    type="button"
                    disabled={
                      saving ||
                      !canManage ||
                      (!draft.id &&
                        (smartParsed?.kind === "empty" || smartParsed?.kind === "invalid"))
                    }
                    onClick={() => void handleSave()}
                  >
                    {saving ? <Spinner className="size-3.5" /> : <PlugIcon className="size-3.5" />}
                    {draft.id
                      ? uiText("Save", undefined, undefined, uiLocale)
                      : smartParsed?.kind === "json" && smartParsed.drafts.length > 1
                        ? uiText(
                            "Import {count} servers",
                            { count: smartParsed.drafts.length },
                            undefined,
                            uiLocale,
                          )
                        : smartParsed?.kind === "http" &&
                            draft.authMode === "oauth" &&
                            probeState.status === "done" &&
                            probeState.url === smartParsed.url &&
                            probeState.result.oauthDetected &&
                            (probeState.result.oauthDynamicRegistrationSupported !== false ||
                              Boolean(draft.oauthClientId.trim()))
                          ? uiText("Add & sign in", undefined, undefined, uiLocale)
                          : uiText("Add server", undefined, undefined, uiLocale)}
                  </Button>
                ) : null}
              </DialogFooter>
            </>
          )}
        </DialogPopup>
      </Dialog>

      {/* OAuth Browser Sign-In Dialog */}
      <Dialog
        open={oauthDialog !== null}
        onOpenChange={(open) => {
          if (!open) {
            setOAuthDialog(null);
            setManualCallback("");
            setOAuthDialogError(null);
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {uiText(
                "Sign in to {name}",
                { name: oauthDialog?.serverName ?? "" },
                undefined,
                uiLocale,
              )}
            </DialogTitle>
            <DialogDescription>
              {uiText(
                "Complete sign-in in your browser. Cafe Code will connect automatically once redirected, or paste the callback URL below if connecting to a remote server.",
                undefined,
                undefined,
                uiLocale,
              )}
            </DialogDescription>
          </DialogHeader>
          {oauthDialog ? (
            <DialogPanel className="space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() =>
                    void ensureLocalApi().shell.openExternal(oauthDialog.flow.authorizationUrl)
                  }
                >
                  <ExternalLinkIcon className="size-3.5" />
                  {uiText("Open sign-in link", undefined, undefined, uiLocale)}
                </Button>
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Spinner className="size-3" />
                  {uiText("Waiting for callback...", undefined, undefined, uiLocale)}
                </span>
              </div>
              <div className="space-y-1.5 border-t border-border-subtle pt-3">
                <label className="text-xs font-medium text-foreground" htmlFor="mcp-oauth-callback">
                  {uiText("Manual callback URL or code (optional)", undefined, undefined, uiLocale)}
                </label>
                <div className="flex gap-2">
                  <Input
                    id="mcp-oauth-callback"
                    placeholder={oauthDialog.flow.callbackUrl}
                    className="flex-1 font-mono text-xs"
                    value={manualCallback}
                    onChange={(event) => setManualCallback(event.target.value)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!manualCallback.trim() || oauthSubmitting}
                    onClick={() => void handleCompleteManualOAuth()}
                  >
                    {uiText("Complete", undefined, undefined, uiLocale)}
                  </Button>
                </div>
              </div>
              {oauthDialogError ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {oauthDialogError}
                </p>
              ) : null}
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setOAuthDialog(null);
                setManualCallback("");
                setOAuthDialogError(null);
              }}
            >
              {uiText("Close", undefined, undefined, uiLocale)}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
