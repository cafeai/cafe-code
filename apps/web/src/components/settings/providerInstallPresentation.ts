import type { ServerProvider, ServerProviderInstallState } from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";

const INSTALL_PHASE_STEPS = [
  "preflight",
  "downloading",
  "verifying",
  "extracting",
  "probing",
  "activating",
] as const;

export const INSTALL_PHASE_STEP_COUNT = INSTALL_PHASE_STEPS.length;

export function isProviderInstallActive(provider: ServerProvider | undefined): boolean {
  const status = provider?.installState?.status;
  return status === "queued" || status === "running";
}

export function getProviderInstallStepIndex(state: ServerProviderInstallState | undefined): number {
  if (!state) return 0;
  if (state.status === "succeeded") return INSTALL_PHASE_STEP_COUNT;
  if (state.status === "queued") return 0;
  const index = state.phase
    ? INSTALL_PHASE_STEPS.indexOf(state.phase as (typeof INSTALL_PHASE_STEPS)[number])
    : -1;
  return index >= 0 ? index + 1 : 1;
}

export function getProviderInstallStatusLabel(
  state: ServerProviderInstallState | undefined,
  locale?: UiLocale,
): string {
  if (!state) {
    return uiText("Installing…", undefined, undefined, locale);
  }
  if (state.status === "queued") {
    return uiText("Waiting for another install…", undefined, undefined, locale);
  }
  if (state.status === "succeeded") {
    return state.targetVersion
      ? uiText("Installed v{version}", { version: state.targetVersion }, undefined, locale)
      : uiText("Installed", undefined, undefined, locale);
  }
  if (state.status === "failed") {
    switch (state.diagnostics?.category) {
      case "unsupported_provider":
      case "unsupported_platform":
        return uiText(
          "Automatic install is unavailable on this computer.",
          undefined,
          undefined,
          locale,
        );
      case "registry_unavailable":
        return uiText("Could not reach the official release server.", undefined, undefined, locale);
      case "native_package_unavailable":
        return uiText(
          "The latest release is not published for this platform yet.",
          undefined,
          undefined,
          locale,
        );
      case "integrity_failed":
        return uiText("The downloaded package failed verification.", undefined, undefined, locale);
      case "download_failed":
        return uiText(
          "Download failed. Check your connection and try again.",
          undefined,
          undefined,
          locale,
        );
      case "extraction_failed":
        return uiText("Could not unpack the downloaded package.", undefined, undefined, locale);
      case "probe_failed":
        return uiText("The installed CLI failed its version check.", undefined, undefined, locale);
      case "activation_failed":
        return uiText("Could not activate the installed CLI.", undefined, undefined, locale);
      case "interrupted":
        return uiText("Installation was cancelled.", undefined, undefined, locale);
      default:
        return uiText(
          "Installation failed. Try again or install manually.",
          undefined,
          undefined,
          locale,
        );
    }
  }
  switch (state.phase) {
    case "preflight":
      return uiText("Checking release…", undefined, undefined, locale);
    case "downloading":
      return state.targetVersion
        ? uiText("Downloading v{version}…", { version: state.targetVersion }, undefined, locale)
        : uiText("Downloading…", undefined, undefined, locale);
    case "verifying":
      return uiText("Verifying integrity…", undefined, undefined, locale);
    case "extracting":
      return uiText("Unpacking…", undefined, undefined, locale);
    case "probing":
      return uiText("Checking CLI…", undefined, undefined, locale);
    case "activating":
      return uiText("Activating…", undefined, undefined, locale);
    default:
      return uiText("Installing…", undefined, undefined, locale);
  }
}
