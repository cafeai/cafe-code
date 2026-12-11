import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";

import { useWorkspaceEnvironmentId } from "../../environments/workspace";
import { useServerConfig } from "../../rpc/serverState";
import { InfoTip } from "../ui/info-tip";
import { SettingsRow, settingsSearchAnchorProps } from "./settingsLayout";

/** Owner-authenticated server metadata, scoped to the selected environment.
 * A Debug desktop connected to a Production remote must say Production here;
 * neither a desktop badge nor an old server's missing fields prove isolation. */
export function DataProfileSettings() {
  const uiLocale = useUiLocale();
  const environmentId = useWorkspaceEnvironmentId();
  const serverConfig = useServerConfig(environmentId);
  const profile = serverConfig?.dataProfile;
  const profileLabel =
    profile === "debug"
      ? uiText("Debug", undefined, undefined, uiLocale)
      : profile === "production"
        ? uiText("Production", undefined, undefined, uiLocale)
        : uiText("Unavailable", undefined, undefined, uiLocale);

  // Rows for the About section: one fact per row, no explanatory paragraph.
  return (
    <SettingsRow
      searchId="general.dataDirectory"
      title={
        <>
          {uiText("Data folder", undefined, undefined, uiLocale)}
          <InfoTip>
            {uiText(
              "The selected server's data, not necessarily the desktop app's local profile.",
              undefined,
              undefined,
              uiLocale,
            )}
          </InfoTip>
        </>
      }
      description={serverConfig?.environment.label}
      control={
        <div
          className="flex min-w-0 items-center gap-2"
          {...settingsSearchAnchorProps("general.activeEnvironment", "row")}
        >
          <code className="min-w-0 break-all text-xs text-muted-foreground">
            {serverConfig?.dataDirectoryPath ??
              uiText("Unavailable", undefined, undefined, uiLocale)}
          </code>
          <span className="shrink-0 rounded-md border px-2 py-0.5 text-2xs font-medium">
            {profileLabel}
          </span>
        </div>
      }
    />
  );
}
