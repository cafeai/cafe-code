import * as Electron from "electron";
import type { DesktopIpcInvokeEvent } from "./DesktopIpc.ts";

// Native file dialogs are exclusive to the initiating window and document.
// Neither a renderer reload nor a second request can adopt a pending choice.
const pendingDialogs = new WeakSet<object>();

export async function withFileDialog<T>(
  event: DesktopIpcInvokeEvent,
  run: (owner: Electron.BrowserWindow, isCurrent: () => boolean, signal: AbortSignal) => Promise<T>,
): Promise<T | "cancelled" | "failed"> {
  let owner: Electron.BrowserWindow | null = null;
  let ownsSlot = false;
  let releaseDocumentListeners: (() => void) | undefined;
  try {
    // Bind the native modal and its pending publication to the validated
    // request sender, not whichever Cafe window happens to be focused later.
    const sender = event.sender;
    if (!sender) return "cancelled";
    owner = Electron.BrowserWindow.fromWebContents(sender as Electron.WebContents);
    if (!owner) return "cancelled";
    if (owner.isDestroyed() || owner.webContents.isDestroyed()) return "cancelled";
    if (pendingDialogs.has(owner)) return "failed";
    pendingDialogs.add(owner);
    ownsSlot = true;
    const requestingOwner = owner;
    const contents = requestingOwner.webContents;
    const frame = event.senderFrame;
    if (
      !frame ||
      frame.detached !== false ||
      typeof frame.frameToken !== "string" ||
      frame.frameToken.length === 0 ||
      !Number.isInteger(frame.processId) ||
      !Number.isInteger(frame.routingId)
    )
      return "cancelled";
    const documentIdentity = {
      url: frame.url,
      frameToken: frame.frameToken,
      processId: frame.processId,
      routingId: frame.routingId,
    };
    const document = new AbortController();
    const onNavigation = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) => {
      if (details.isMainFrame) document.abort();
    };
    const onRendererExit = () => {
      document.abort();
    };
    contents.on("did-start-navigation", onNavigation);
    releaseDocumentListeners = () => {
      contents.removeListener("did-start-navigation", onNavigation);
      contents.removeListener("render-process-gone", onRendererExit);
      contents.removeListener("destroyed", onRendererExit);
    };
    contents.on("render-process-gone", onRendererExit);
    contents.on("destroyed", onRendererExit);
    const isCurrent = () => {
      try {
        if (document.signal.aborted || requestingOwner.isDestroyed() || contents.isDestroyed())
          return false;
        const main = contents.mainFrame;
        return (
          contents === sender &&
          frame.detached === false &&
          main.detached === false &&
          frame.url === documentIdentity.url &&
          contents.getURL() === documentIdentity.url &&
          main.frameToken === documentIdentity.frameToken &&
          main.processId === documentIdentity.processId &&
          main.routingId === documentIdentity.routingId
        );
      } catch {
        return false;
      }
    };
    // A same-URL reload may retain a BrowserWindow/webContents and even a
    // frame wrapper. Navigation-start revocation supplements native frame
    // identity/URL checks so a new document never adopts this old picker.
    if (!isCurrent()) return "cancelled";
    return await run(requestingOwner, isCurrent, document.signal);
  } catch {
    // Native errors can include private paths. Cancellation/failure are
    // deliberately finite results; the renderer supplies fixed feedback.
    return "failed";
  } finally {
    try {
      releaseDocumentListeners?.();
    } catch {
      /* No native detail crosses IPC. */
    }
    if (owner && ownsSlot) pendingDialogs.delete(owner);
  }
}
