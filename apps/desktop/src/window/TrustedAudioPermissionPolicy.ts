import type * as Electron from "electron";

/**
 * Electron permission handlers belong to a Session, not to a BrowserWindow.
 * Installing the global-dictation panel's handler over the main window's
 * handler would silently revoke the composer microphone (and vice versa).
 * This registry installs one deny-by-default policy per Session and admits
 * only explicitly registered, still-live, top-level Cafe webContents at the
 * exact origin from which each was loaded.
 *
 * A surface may additionally be allowed to put its own content in fullscreen,
 * which the main window needs for the native video controls. Chromium asks for
 * that through the same handlers, so it cannot be a second policy.
 */
interface TrustedSurface {
  readonly origin: string;
  readonly fullscreen: boolean;
}
const trustedBySession = new WeakMap<Electron.Session, Map<Electron.WebContents, TrustedSurface>>();

function matchesOrigin(candidate: string | undefined, trustedOrigin: string): boolean {
  if (!candidate) return false;
  try {
    return new URL(candidate).origin === trustedOrigin;
  } catch {
    return false;
  }
}

function trustedSurfaceFor(
  session: Electron.Session,
  webContents: Electron.WebContents | null,
): TrustedSurface | null {
  if (!webContents) return null;
  // An unknown requester is denied before any method call on it. Apart from
  // keeping the policy fail-closed, this matters when Chromium hands us a
  // nonstandard/destroying requester during a permission race.
  const trusted = trustedBySession.get(session)?.get(webContents);
  if (!trusted || webContents.isDestroyed()) return null;
  return trusted;
}

function checkAudioPermission(
  session: Electron.Session,
  requestingWebContents: Electron.WebContents | null,
  permission: string,
  requestingOrigin: string,
  details: Electron.PermissionCheckHandlerHandlerDetails,
): boolean {
  const trustedOrigin = trustedSurfaceFor(session, requestingWebContents)?.origin;
  return (
    trustedOrigin !== undefined &&
    permission === "media" &&
    details.isMainFrame &&
    details.mediaType === "audio" &&
    matchesOrigin(requestingOrigin, trustedOrigin) &&
    (details.securityOrigin === undefined ||
      matchesOrigin(details.securityOrigin, trustedOrigin)) &&
    (details.requestingUrl === undefined || matchesOrigin(details.requestingUrl, trustedOrigin))
  );
}

function requestAudioPermission(
  session: Electron.Session,
  requestingWebContents: Electron.WebContents,
  permission: string,
  details: Electron.PermissionRequest,
): boolean {
  const trustedOrigin = trustedSurfaceFor(session, requestingWebContents)?.origin;
  const mediaDetails = details as Electron.MediaAccessPermissionRequest;
  return (
    trustedOrigin !== undefined &&
    permission === "media" &&
    details.isMainFrame &&
    mediaDetails.mediaTypes?.length === 1 &&
    mediaDetails.mediaTypes[0] === "audio" &&
    matchesOrigin(details.requestingUrl, trustedOrigin) &&
    (mediaDetails.securityOrigin === undefined ||
      matchesOrigin(mediaDetails.securityOrigin, trustedOrigin))
  );
}

/** Chromium still requires a user gesture and shows its own exit hint. Child
 * frames stay refused, including generated visualizations. */
function allowsFullscreen(
  session: Electron.Session,
  requestingWebContents: Electron.WebContents | null,
  permission: string,
  isMainFrame: boolean,
  requestingUrl: string | undefined,
): boolean {
  const trusted = trustedSurfaceFor(session, requestingWebContents);
  return (
    trusted?.fullscreen === true &&
    permission === "fullscreen" &&
    isMainFrame &&
    matchesOrigin(requestingUrl, trusted.origin)
  );
}

export function trustAudioWebContents(
  webContents: Electron.WebContents,
  trustedUrl: URL,
  options: { readonly fullscreen?: boolean } = {},
): void {
  const session = webContents.session;
  let trusted = trustedBySession.get(session);
  if (!trusted) {
    trusted = new Map();
    trustedBySession.set(session, trusted);

    // The current request and check handlers must stay paired. A missing
    // handler can make Chromium apply a broader default policy.
    session.setPermissionCheckHandler(
      (requester, permission, origin, details) =>
        checkAudioPermission(session, requester, permission, origin, details) ||
        allowsFullscreen(session, requester, permission, details.isMainFrame, origin),
    );
    session.setPermissionRequestHandler((requester, permission, callback, details) => {
      callback(
        requestAudioPermission(session, requester, permission, details) ||
          allowsFullscreen(
            session,
            requester,
            permission,
            details.isMainFrame,
            details.requestingUrl,
          ),
      );
    });
  }

  trusted.set(webContents, {
    origin: trustedUrl.origin,
    fullscreen: options.fullscreen === true,
  });
  webContents.once("destroyed", () => {
    trusted.delete(webContents);
  });
}

export function untrustAudioWebContents(webContents: Electron.WebContents): void {
  trustedBySession.get(webContents.session)?.delete(webContents);
}
