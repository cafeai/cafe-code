export type AndroidBackHandler = () => boolean;

const handlers: AndroidBackHandler[] = [];

export interface AndroidBackRouter {
  navigate(input: { to: "/" }): unknown;
}

/** Register an overlay back handler (last-in, first-out). */
export function registerAndroidBackHandler(handler: AndroidBackHandler): () => void {
  handlers.push(handler);
  return () => {
    const index = handlers.lastIndexOf(handler);
    if (index >= 0) {
      handlers.splice(index, 1);
    }
  };
}

function findVisibleDialogElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  for (let index = dialogs.length - 1; index >= 0; index -= 1) {
    const element = dialogs[index];
    if (
      !element ||
      element.hasAttribute("hidden") ||
      element.getAttribute("aria-hidden") === "true"
    ) {
      continue;
    }
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      continue;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return element;
    }
  }
  return null;
}

export function handleAndroidBackPress(router?: AndroidBackRouter): boolean {
  for (let index = handlers.length - 1; index >= 0; index -= 1) {
    const handler = handlers[index];
    if (handler && handler()) {
      return true;
    }
  }

  const visibleDialog = findVisibleDialogElement();
  if (visibleDialog && typeof KeyboardEvent === "function") {
    const target =
      document.activeElement instanceof HTMLElement &&
      visibleDialog.contains(document.activeElement)
        ? document.activeElement
        : visibleDialog;
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    return true;
  }

  if (typeof window !== "undefined") {
    const state = window.history.state as { __TSR_index?: unknown } | null;
    if (typeof state?.__TSR_index === "number" && state.__TSR_index > 0) {
      window.history.back();
      return true;
    }
    const pathname = window.location.pathname;
    if (pathname === "/settings" || pathname.startsWith("/settings/")) {
      void router?.navigate({ to: "/" });
      return true;
    }
  }

  return false;
}

/** Expose the synchronized SPA back handler for Android's OnBackPressedCallback. */
export function installAndroidBackHandler(router?: AndroidBackRouter): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const listener = () => handleAndroidBackPress(router);
  window.__cafeAndroidHandleBack = listener;
  return () => {
    if (window.__cafeAndroidHandleBack === listener) {
      delete window.__cafeAndroidHandleBack;
    }
  };
}
