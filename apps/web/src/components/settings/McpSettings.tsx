import { useUiLocale } from "~/i18n";
import type { CafeMcpStatus } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCwIcon } from "lucide-react";
import { useWorkspaceEnvironmentId } from "~/environments/workspace";
import { requireEnvironmentConnection } from "~/environments/runtime";
import { applySettingsUpdated, useServerSettings } from "~/rpc/serverState";
import { patchWorkspaceServerConfig } from "~/environments/workspaceApi";
import { readPrimaryEnvironmentDescriptor } from "~/environments/primary";
import { useDelayedFlag } from "~/hooks/useDelayedFlag";
import { Button } from "../ui/button";
import { InfoTip } from "../ui/info-tip";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { ComputerUseSettings } from "./ComputerUseSettings";

type AccessSetting = "mcpEnabled" | "codexComputerUseEnabled";

/**
 * "Agent access" on the Agents page: the owner-only switch for the management
 * MCP that Cafe connects when it launches an agent. (The old standalone
 * /settings/mcp page redirects to Agents.)
 */
export function AgentAccessSettingsSection() {
  const uiLocale = useUiLocale();
  const environmentId = useWorkspaceEnvironmentId();
  const queryClient = useQueryClient();
  const settings = useServerSettings();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<AccessSetting | null>(null);
  const queryKey = ["cafe-mcp", environmentId] as const;
  const status = useQuery({
    queryKey,
    queryFn: () => {
      if (!environmentId) throw new Error("No Cafe environment.");
      return requireEnvironmentConnection(environmentId).client.server.getMcpStatus();
    },
    enabled: environmentId !== null,
    retry: false,
  });
  const showLoading = useDelayedFlag(status.isPending);
  const updateEnabled = async (key: AccessSetting, enabled: boolean) => {
    if (!environmentId || pending || !status.data?.canManage) return;
    if (
      key === "codexComputerUseEnabled" &&
      enabled &&
      status.data.computerUse?.installation !== "installed"
    )
      return;
    setPending(true);
    setFailed(null);
    try {
      const next = await requireEnvironmentConnection(environmentId).client.server.updateSettings({
        [key]: enabled,
      });
      if (environmentId === readPrimaryEnvironmentDescriptor()?.environmentId)
        applySettingsUpdated(next);
      else patchWorkspaceServerConfig(environmentId, { settings: next });
      // Show the server's acknowledged setting while the installation is
      // rechecked. Never infer that a live provider adopted the change.
      queryClient.setQueryData<CafeMcpStatus>(
        queryKey,
        (previous) =>
          previous && {
            ...previous,
            enabled: next.mcpEnabled,
            ...(previous.computerUse
              ? {
                  computerUse: { ...previous.computerUse, enabled: next.codexComputerUseEnabled },
                }
              : {}),
          },
      );
      await queryClient.invalidateQueries({ queryKey });
    } catch {
      setFailed(key);
    } finally {
      setPending(false);
    }
  };
  return (
    <SettingsSection
      title={uiText("Agent access", undefined, undefined, uiLocale)}
      headerAction={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={uiText("Refresh agent access status", undefined, undefined, uiLocale)}
          disabled={status.isFetching || pending}
          onClick={() => void status.refetch()}
        >
          <RefreshCwIcon />
        </Button>
      }
    >
      {status.isPending ? (
        showLoading ? (
          <div className="p-5">
            <Skeleton className="h-8 w-full" />
          </div>
        ) : null
      ) : (
        <SettingsRow
          searchId="mcp.managementTools"
          title={
            <span className="inline-flex items-center gap-1.5">
              {uiText("Let agents manage Cafe", undefined, undefined, uiLocale)}
              <InfoTip
                label={uiText("About letting agents manage Cafe", undefined, undefined, uiLocale)}
              >
                {uiText(
                  "These tools have owner access to Cafe. Turning them off blocks new requests; it doesn't undo work already started. Chat scheduling stays available separately and still requires approval in Tasks. Cafe connects them automatically when it starts Codex, Claude, Grok or a local OpenCode chat, without changing agent configuration files. AstreaAI and external OpenCode servers do not support this connection.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </InfoTip>
            </span>
          }
          description={uiText(
            "Let agents manage projects, chats, providers and settings.",
            undefined,
            undefined,
            uiLocale,
          )}
          status={
            failed === "mcpEnabled" ? (
              <span role="alert" className="text-destructive-foreground">
                {uiText(
                  "Could not change Cafe management access. Refresh and try again.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </span>
            ) : status.isError ? (
              <span role="alert" className="text-destructive-foreground">
                {uiText(
                  "Could not load agent access status. Refresh to try again.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
              </span>
            ) : !status.data?.canManage ? (
              uiText(
                "Only an owner connection can change this setting.",
                undefined,
                undefined,
                uiLocale,
              )
            ) : undefined
          }
          control={
            <Switch
              checked={status.data?.enabled ?? settings?.mcpEnabled ?? false}
              disabled={pending || !status.data?.canManage || status.isError}
              onCheckedChange={(checked) => void updateEnabled("mcpEnabled", checked)}
              aria-label={uiText("Let agents manage Cafe", undefined, undefined, uiLocale)}
            />
          }
        />
      )}
      {status.data?.canManage && status.data.computerUse ? (
        <ComputerUseSettings
          key={environmentId}
          status={status.data.computerUse}
          pending={pending || status.isError}
          refreshing={status.isFetching}
          failed={failed === "codexComputerUseEnabled"}
          onChange={(checked) => void updateEnabled("codexComputerUseEnabled", checked)}
          onRefresh={() => void status.refetch()}
        />
      ) : null}
    </SettingsSection>
  );
}
