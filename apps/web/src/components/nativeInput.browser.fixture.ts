/** Map fixture CSS coordinates to native CDP coordinates without moving or focusing anything. */
export function browserInputPoint(point: { x: number; y: number }) {
  let { x, y } = point;
  let frame = window.frameElement;
  while (frame) {
    // The containing element belongs to another window's realm, so its
    // HTMLElement constructor is intentionally not this iframe's constructor.
    const frameElement = frame as HTMLElement;
    const rect = frameElement.getBoundingClientRect();
    // Vitest scales its test iframe to fit the runner's viewport. CDP uses
    // top-level coordinates, while DOM rectangles below use iframe CSS pixels.
    // Carry both offset and scale through every frame rather than landing a
    // nominal pane-center drag on a pane edge at a reduced runner scale.
    x = rect.left + (x + frameElement.clientLeft) * (rect.width / frameElement.offsetWidth);
    y = rect.top + (y + frameElement.clientTop) * (rect.height / frameElement.offsetHeight);
    frame = frame.ownerDocument.defaultView?.frameElement ?? null;
  }
  return { x, y };
}

/** Lightweight lifecycle handle for native-browser input fixture tests. */
export function observeNativeInput(
  _label: "mermaid-family" | "markdown-table" | "quota-panel" | "scroll-control",
  _readOwner: () => HTMLElement | null,
) {
  let retired = false;
  return {
    mark(
      _phase:
        | "before-activation"
        | "after-activation"
        | "ready"
        | "before-input"
        | "after-input"
        | "before-exit"
        | "after-exit",
    ) {},
    assertActive() {
      if (retired) throw new Error("Native input fixture has retired.");
    },
    complete() {},
    fail() {},
    retire() {
      retired = true;
    },
  };
}
