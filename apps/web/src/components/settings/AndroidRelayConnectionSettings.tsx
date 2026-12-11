import { ArrowRightLeftIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "~/i18n";
import { readAndroidBridge } from "../../environments/android/bridge";
import { readPrimaryEnvironmentDescriptor } from "../../environments/primary";
import { closePrimaryRelay } from "../../environments/relay/active";
import {
  formatRelayTargetLabel,
  RELAY_ACTIVE_SESSION_KEY,
  readActiveRelayIdFromSession,
  readRelayTargetLabel,
  removeRelayTargetLabel,
  removeRelayTargetLastPath,
  saveRelayTargetLabel,
  setRelayEntryMode,
} from "../../environments/relay/androidMetadata";
import { listRelayTargetIds, removeRelayTarget } from "../../environments/relay/storage";
import { Button } from "../ui/button";
import { SwipeableRow } from "../ui/SwipeableRow";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function AndroidRelayConnectionSettings() {
  const uiLocale = useUiLocale();
  const android = readAndroidBridge();
  const [savedIds, setSavedIds] = useState<readonly string[]>([]);
  const [activeId, setActiveId] = useState<string | null>(() => readActiveRelayIdFromSession());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!android) return;
    let mounted = true;
    const primaryDescriptor = readPrimaryEnvironmentDescriptor();
    const sessionActiveId = readActiveRelayIdFromSession();
    if (sessionActiveId && primaryDescriptor?.label) {
      saveRelayTargetLabel(sessionActiveId, primaryDescriptor.label);
    }
    void Promise.all([
      listRelayTargetIds().catch(() => [] as readonly string[]),
      android.getActiveRelayTargetId().catch(() => null),
    ]).then(([ids, storedActive]) => {
      if (!mounted) return;
      const effectiveActive = sessionActiveId ?? storedActive ?? ids[0] ?? null;
      if (effectiveActive && primaryDescriptor?.label) {
        saveRelayTargetLabel(effectiveActive, primaryDescriptor.label);
      }
      setSavedIds(ids);
      setActiveId(effectiveActive);
    });
    return () => {
      mounted = false;
    };
  }, [android]);

  if (!android) {
    return null;
  }

  const primaryDescriptor = readPrimaryEnvironmentDescriptor();
  const currentLabel = activeId
    ? (readRelayTargetLabel(activeId) ??
      primaryDescriptor?.label ??
      formatRelayTargetLabel(activeId))
    : (primaryDescriptor?.label ?? uiText("Paired Cafe computer", undefined, undefined, uiLocale));

  const leaveToRelayEntry = async (mode: "choose" | "pair" | null, nextTargetId?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      if (nextTargetId !== undefined) {
        await android.setActiveRelayTargetId(nextTargetId);
      }
      await closePrimaryRelay().catch(() => {});
      try {
        sessionStorage.removeItem(RELAY_ACTIVE_SESSION_KEY);
      } catch {
        // Ignore unavailable session storage.
      }
      if (mode) {
        setRelayEntryMode(mode);
      }
      window.location.replace("/relay/connect");
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveOther = async (targetId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await removeRelayTarget(targetId);
      removeRelayTargetLabel(targetId);
      removeRelayTargetLastPath(targetId);
      setSavedIds((current) => current.filter((id) => id !== targetId));
    } finally {
      setBusy(false);
    }
  };

  const otherTargets = savedIds.filter((id) => id !== activeId);

  return (
    <SettingsSection title={uiText("Android remote connection", undefined, undefined, uiLocale)}>
      <SettingsRow
        searchId="connections.androidCurrent"
        title={uiText("Connected computer", undefined, undefined, uiLocale)}
        description={
          activeId
            ? uiText(
                "{label} ({id})",
                { label: currentLabel, id: activeId.slice(0, 8) },
                undefined,
                uiLocale,
              )
            : currentLabel
        }
        control={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void leaveToRelayEntry("choose")}
          >
            {uiText("Disconnect", undefined, undefined, uiLocale)}
          </Button>
        }
      />
      {otherTargets.map((id) => (
        <SwipeableRow
          key={id}
          disabled={busy}
          leftAction={{
            label: uiText("Switch", undefined, undefined, uiLocale),
            icon: ArrowRightLeftIcon,
            tone: "primary",
            onTrigger: () => void leaveToRelayEntry(null, id),
          }}
          rightAction={{
            label: uiText("Remove", undefined, undefined, uiLocale),
            icon: Trash2Icon,
            tone: "destructive",
            onTrigger: () => void handleRemoveOther(id),
          }}
        >
          <SettingsRow
            title={formatRelayTargetLabel(id)}
            description={uiText("Saved paired computer", undefined, undefined, uiLocale)}
            control={
              <div className="flex items-center gap-2 [@media(hover:none)_and_(pointer:coarse)]:hidden">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void leaveToRelayEntry(null, id)}
                >
                  {uiText("Switch", undefined, undefined, uiLocale)}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleRemoveOther(id)}
                >
                  {uiText("Remove", undefined, undefined, uiLocale)}
                </Button>
              </div>
            }
          />
        </SwipeableRow>
      ))}
      <SettingsRow
        searchId="connections.androidPairNew"
        title={uiText("Pair another computer", undefined, undefined, uiLocale)}
        description={uiText(
          "Scan a QR code or paste an invitation link to add another Cafe host.",
          undefined,
          undefined,
          uiLocale,
        )}
        control={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void leaveToRelayEntry("pair")}
          >
            {uiText("Pair another computer", undefined, undefined, uiLocale)}
          </Button>
        }
      />
    </SettingsSection>
  );
}
