import type { CafeMcpStatus } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { ArrowUpRightIcon, CircleCheckIcon, MonitorCogIcon } from "lucide-react";
import { useId, useState } from "react";
import { useUiLocale } from "~/i18n";
import { ensureLocalApi } from "~/localApi";
import { Button } from "../ui/button";
import { InfoTip } from "../ui/info-tip";
import { Switch } from "../ui/switch";
import { BusyButtonLabel, SettingsRow } from "./settingsLayout";

export function ComputerUseSettings({
  status,
  pending,
  refreshing,
  failed,
  onChange,
  onRefresh,
}: {
  readonly status: NonNullable<CafeMcpStatus["computerUse"]>;
  readonly pending: boolean;
  readonly refreshing: boolean;
  readonly failed: boolean;
  readonly onChange: (enabled: boolean) => void;
  readonly onRefresh: () => void;
}) {
  const locale = useUiLocale();
  const descriptionId = useId();
  const [linkFailed, setLinkFailed] = useState(false);
  const title = uiText("Computer Use with Codex", undefined, undefined, locale);
  const installed = status.installation === "installed";
  const download = status.installation === "missing-app" || status.installation === "incompatible";
  const openHelp = async () => {
    setLinkFailed(false);
    try {
      await ensureLocalApi().shell.openExternal(
        download ? "https://chatgpt.com/download/" : "https://learn.chatgpt.com/docs/computer-use",
      );
    } catch {
      setLinkFailed(true);
    }
  };
  return (
    <SettingsRow
      searchId="mcp.computerUse"
      title={
        <>
          {title}
          <InfoTip label={uiText("About Computer Use", undefined, undefined, locale)}>
            {uiText(
              "Cafe connects OpenAI’s Computer Use tools when it starts a session for any Codex account. Running sessions keep their tools. Turning this off leaves your own Codex settings in place. macOS requires Screen Recording and Accessibility for Codex Computer Use.",
              undefined,
              undefined,
              locale,
            )}
          </InfoTip>
        </>
      }
      description={
        <span id={descriptionId}>
          {uiText(
            "Let Codex see and control apps on the Mac running Cafe. Full access may allow actions without another prompt.",
            undefined,
            undefined,
            locale,
          )}
        </span>
      }
      control={
        <Switch
          aria-label={title}
          aria-describedby={descriptionId}
          checked={status.enabled}
          disabled={pending || (!status.enabled && (!installed || refreshing))}
          onCheckedChange={onChange}
        />
      }
      status={
        <div aria-live="polite" className="space-y-1">
          {installed ? (
            <div className="flex items-center gap-1.5">
              <CircleCheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
              {uiText(
                "Helper installed. Changes apply to new sessions.",
                undefined,
                undefined,
                locale,
              )}
            </div>
          ) : null}
          {failed || linkFailed ? (
            <span role="alert" className="text-destructive-foreground">
              {failed
                ? uiText(
                    "Could not change Computer Use. Refresh and try again.",
                    undefined,
                    undefined,
                    locale,
                  )
                : uiText("Could not open the link. Try again.", undefined, undefined, locale)}
            </span>
          ) : null}
        </div>
      }
    >
      {!installed ? (
        <div className="my-3.5 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted px-3 py-2.5">
          <div className="flex min-w-0 flex-1 basis-56 items-start gap-2 text-xs text-muted-foreground">
            <MonitorCogIcon aria-hidden className="size-4 shrink-0 text-foreground" />
            <span>
              {status.installation === "missing-app"
                ? uiText(
                    "Install ChatGPT for macOS, then enable Any App in Settings → Computer Use.",
                    undefined,
                    undefined,
                    locale,
                  )
                : status.installation === "missing-helper"
                  ? uiText(
                      "In ChatGPT, open Settings → Computer Use and install Any App. Allow Screen Recording and Accessibility when prompted.",
                      undefined,
                      undefined,
                      locale,
                    )
                  : uiText(
                      "Cafe couldn’t verify OpenAI’s Computer Use tools. Update ChatGPT and reinstall Any App.",
                      undefined,
                      undefined,
                      locale,
                    )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="xs" variant="outline" onClick={() => void openHelp()}>
              {download
                ? uiText("Download ChatGPT", undefined, undefined, locale)
                : uiText("Setup guide", undefined, undefined, locale)}
              <ArrowUpRightIcon aria-hidden />
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={refreshing || pending}
              aria-busy={refreshing}
              onClick={onRefresh}
            >
              <BusyButtonLabel busy={refreshing}>
                {uiText("Check again", undefined, undefined, locale)}
              </BusyButtonLabel>
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsRow>
  );
}
