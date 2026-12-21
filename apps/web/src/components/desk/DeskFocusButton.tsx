import type { ScopedThreadRef } from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { Focus, Minimize2 } from "lucide-react";
import { useDeskStore } from "~/deskStore";
import { useUiLocale } from "~/i18n";
import { Button } from "../ui/button";

/** Lives outside the tab strip so even a collapsed sidebar and hidden tabs
 * leave an explicit way back. The button inherits the chat's theme tokens. */
export function DeskFocusButton({ threadRef }: { threadRef: ScopedThreadRef }) {
  const locale = useUiLocale();
  const active = useDeskStore((state) => state.focusedThread !== null);
  const title = active
    ? uiText("Exit Focus", undefined, undefined, locale)
    : uiText("Focus this chat", undefined, undefined, locale);
  const Icon = active ? Minimize2 : Focus;
  return (
    <Button
      type="button"
      data-desk-focus=""
      data-cafe-window-no-drag="true"
      variant={active ? "outline" : "ghost"}
      size="xs"
      aria-label={title}
      title={title}
      className="no-drag mx-1 shrink-0"
      onClick={() => useDeskStore.getState().focusThread(active ? null : threadRef)}
    >
      <Icon aria-hidden="true" />
      {active ? (
        title
      ) : (
        <span className="hidden sm:inline">{uiText("Focus", undefined, undefined, locale)}</span>
      )}
    </Button>
  );
}
