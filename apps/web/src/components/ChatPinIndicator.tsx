import { scopedThreadKey } from "@cafecode/client-runtime";
import type { ScopedThreadRef } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { PinIcon } from "lucide-react";
import { useUiLocale } from "~/i18n";
import { useUiStateStore } from "../uiStateStore";

export function ChatPinIndicator({ threadRef }: { threadRef: ScopedThreadRef }) {
  const locale = useUiLocale();
  const key = scopedThreadKey(threadRef);
  const pinned = useUiStateStore((s) => s.pinnedThreadKeys.has(key));
  if (!pinned) return null;
  const label = uiText("Pinned", undefined, undefined, locale);
  return (
    <PinIcon
      role="img"
      aria-label={label}
      data-sidebar-tooltip={label}
      className="size-3.5 shrink-0 fill-primary/20 text-primary"
    />
  );
}
