import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { UiMessage } from "~/i18n";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { readQuickStorage, storageHealth } from "./storageOverview";

// Recheck visible long-running sessions at most twice an hour. The authenticated
// renderer may also be showing a remote chat, so explicitly name this
// computer. Never walk folders, hash archives or initiate work from a toast.
export function StorageWarning() {
  const navigate = useNavigate();
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge?.getStorageOverview) return;
    let retired = false;
    let toastId: ReturnType<typeof toastManager.add> | undefined;
    let warning: "space" | "growth" | null = null;
    let checking = false;
    const check = () => {
      if (retired || checking || document.hidden) return;
      checking = true;
      void readQuickStorage(bridge)
        .then((overview) => {
          if (retired || !overview) return;
          const health = storageHealth(overview);
          // Once dismissed, the same condition stays quiet until it clears.
          // Low disk space supersedes a previous database growth advisory.
          const next = health.lowSpace ? "space" : health.databaseGrowth ? "growth" : null;
          if (next === warning) return;
          warning = next;
          if (toastId !== undefined) toastManager.close(toastId);
          toastId = undefined;
          if (!warning) return;
          toastId = toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: health.lowSpace ? (
                <UiMessage message="Low disk space on this computer" />
              ) : (
                <UiMessage message="Local database growing quickly" />
              ),
              description: <UiMessage message="Review local storage in Settings." />,
              actionProps: {
                children: <UiMessage message="Storage" />,
                onClick: () => {
                  if (retired) return;
                  if (toastId !== undefined) toastManager.close(toastId);
                  void navigate({ to: "/settings/storage" });
                },
              },
              data: { hideCopyButton: true },
            }),
          );
        })
        .catch(() => {
          // An unavailable advisory never blocks startup or discloses native
          // errors. Settings offers an explicit retry on a failed read.
        })
        .finally(() => {
          checking = false;
        });
    };
    check();
    const timer = window.setInterval(check, 30 * 60_000);
    return () => {
      retired = true;
      window.clearInterval(timer);
      if (toastId !== undefined) toastManager.close(toastId);
    };
  }, [navigate]);
  return null;
}
