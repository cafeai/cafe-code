# Multi-Client State Boundaries & Notifications

Cafe Code separates state strictly by ownership tier so Desktop, Browser, Relay, and Android clients can connect to one or more Cafe servers without clobbering each other's settings, read state, or notifications.

## Settings & State Tiers

1. **Machine-local Desktop (`apps/desktop/src/settings/DesktopAppSettings.ts`)**
   - `defaultEditor`, `powerSaveBlockerMode`, `keepAwakeWithLidClosed`.
   - Stored on the local computer only (`desktop-settings.json`); never sent to remote servers.
   - `keepAwakeWithLidClosed` continues mirroring strictly to the local primary backend over same-machine transport to drive the private macOS closed-lid fd 5 protocol.
2. **Device-local Preferences & Keybindings (`device-preferences.json` / `localStorage`)**
   - Language, interface scale, notifications toggles, ambiance, sidebar search/stars, confirmation dialogs, chat click/copy behavior, Desk toggle, and keyboard shortcuts (`device-keybindings.json` on Desktop, `cafe-code:keybindings:v1` on Browser).
   - Never pushed to any server; notification opt-in defaults to `false` on new devices.
   - Unsent composer drafts remain strictly device-local.
3. **Server-owned Settings & Workspace State (SQLite Migration 115)**
   - **Server Owner-only (`server.updateSettings` / branding keys / `server.getSystemPrompt` / `server.setSystemPrompt`)**: enforced by active owner session on the server (`client` role receives an explicit forbidden error). Host-local RPCs (`shell.openInEditor`, `shell.openTerminal`, `server.openSystemPromptFile`) additionally require same-machine transport.
   - **Server-synced Workspace State (`workspace.*` atomic RPCs)**: project ordering, hidden projects, project grouping overrides, model favorites/hidden/order, pricing overrides, dismissed errors/provider updates, and **Desk structure** (groups, ordered server thread tabs, split layout, `nextId`, optimistic `revision`). Viewport-local Desk state (`activeGroupId`, `activeTabKey`, `focusedGroupId`, `previewTabKey`, `draft:` tabs, `sessionRailDocked`, `sidebarMode`, `closed` undo stack) stays device-local.

## Server Read Cursors & 15-Minute Desktop-Inactivity Notifications

- **Shared Read State (SQLite Migration 116 — `projection_thread_read_state`)**:
  - `orchestration.markThreadRead` updates each thread's monotonic `lastReadAt` cursor (clamped to server wall clock) out-of-band from `orchestration_events` and broadcasts `thread-read-updated` over `subscribeShell`.
  - Clients mark a thread read only when the pane is visible and the window is focused (`document.visibilityState === "visible" && document.hasFocus()`).
- **Presence & Notification Coordinator (SQLite Migration 117 — `pending_notifications`, `notification_presence_meta`)**:
  - Clients report focus, OS idle state (`powerMonitor.getSystemIdleTime() < 60s` on Desktop), and visible thread IDs via `client.reportPresence`.
  - Notifications are suppressed whenever any focused active device is viewing that thread.
  - Completion notifications are suppressed when an immediately runnable follow-up prompt is queued (or a newer turn has already started), and stale pending completion notifications are resolved when a new turn starts or during catch-up evaluation.
  - **Desktop clients** receive live notifications immediately over `subscribeNotifications`.
  - **Phone / Mobile clients** wait until Desktop has been inactive/unfocused for **15 minutes**, at which point the coordinator flushes coalesced catch-up notifications for still-unread/unresolved items from that window and notifies both Desktop and Mobile going forward.
  - **Cross-device clearing**:
    - Reading a thread or resolving an approval/user-input clears notifications across **all** connected devices (`dismiss` stream event -> Desktop `dismissNotification(tag)`, Android `cancelNotification(tag)`, Browser SW notification close).
    - When Desktop transitions from inactive back to active, any pending 15-minute catch-up timer is cancelled and previously phone-notified banners are dismissed on connected/reconnecting mobile devices (`reconcileActiveNotifications(activeTags)`).

## Background Push (Firebase FCM HTTP v1 + Android)

Server-side FCM HTTP v1 delivery, Android background wake/dismiss handling, and multi-environment token synchronization are wired end to end:

- Each entry in `native_push_subscriptions` belongs to an active client session. The server checks expiry and revocation before returning delivery targets and periodically removes stale entries. If the session lookup fails, the server skips delivery and keeps registrations for the next check. FCM responses of `UNREGISTERED` or `404` also remove the registration.
- **Authenticated HTTP endpoints**:
  - `GET /api/notifications/native-push/status`
  - `POST /api/notifications/native-push/register`
  - `POST` / `DELETE /api/notifications/native-push/unregister`
- **Server transport (`apps/server/src/notifications/FcmPushTransport.ts`)**:
  - Signs RS256 Google OAuth2 JWT assertions with `node:crypto`, caches bearer tokens behind a single-flight semaphore, and sends `HIGH`-priority Android data-only FCM HTTP v1 messages for both `type: "notify"` and `type: "dismiss"` (so background/killed devices can both wake and silently clear dismissed notifications).
  - Loads credentials from `CAFE_FCM_SERVICE_ACCOUNT_PATH` when set, otherwise `<config.baseDir>/fcm-service-account.json` (preserving strict Debug vs Production profile isolation — Debug builds read `~/.cafe-code/.debug/fcm-service-account.json` and Production builds read `~/.cafe-code/fcm-service-account.json`, never falling back across profiles).
  - If no service account file is present, reports `fcmConfigured: false` and stays cleanly disabled without affecting live WebSocket notifications.
- **Android client (`apps/android/`)**:
  - `CafeFirebaseMessagingService` handles `onNewToken` and data-only `notify` / `dismiss` payloads via the shared `AndroidNotifications` helper (channel `cafe_chat_updates`, identical tag format and tap-routing intent extra, 5-second duplicate-alert dedupe).
  - `apps/android/app/build.gradle.kts` applies `com.google.gms.google-services` only when `apps/android/app/google-services.json` is present so contributors and CI without Firebase credentials still build cleanly.
  - `DesktopNotificationWatcher` acquires and tracks the Android FCM token (`window.cafeAndroidBridge.getNativePushToken` + `"push-token"` native event) and syncs registration/unregistration across all connected environments whenever token, notification toggles, or UI locale change.

### Enabling FCM on a Host

1. Place your Firebase `google-services.json` (registering `com.cafeai.cafecode` and `com.cafeai.cafecode.debug`) at `apps/android/app/google-services.json` (gitignored) before building the Android APK.
2. Generate a Firebase Admin Service Account private key JSON and save it (`chmod 600`) to `~/.cafe-code/fcm-service-account.json` (Production) or `~/.cafe-code/.debug/fcm-service-account.json` (Debug), or set `CAFE_FCM_SERVICE_ACCOUNT_PATH`.
