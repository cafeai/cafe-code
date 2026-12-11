package com.cafeai.cafecode

object AndroidBridgeBootstrapScript {
    val SOURCE = """
        (() => {
          if (window !== window.top) return;
          if (window.location.origin !== "${AndroidBridgeProtocol.APP_ORIGIN}") return;
          const host = window.cafeAndroidHost;
          if (!host || typeof host.postMessage !== "function") return;
          if (window.cafeAndroidBridge) return;

          let seq = 0;
          const pending = new Map();
          const listeners = new Set();

          host.onmessage = (event) => {
            let msg;
            try {
              msg = typeof event.data === "string" ? JSON.parse(event.data) : null;
            } catch {
              return;
            }
            if (!msg || typeof msg !== "object") return;
            if (msg.type === "event" && msg.event && typeof msg.event === "object") {
              for (const listener of listeners) {
                try {
                  listener(msg.event);
                } catch {
                  // Listener defects must not break host dispatch.
                }
              }
              return;
            }
            if (typeof msg.id === "string" && pending.has(msg.id)) {
              const entry = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.ok) {
                entry.resolve(msg.result);
              } else {
                entry.reject(new Error(typeof msg.error === "string" ? msg.error : "BRIDGE_ERROR"));
              }
            }
          };

          const call = (method, params) =>
            new Promise((resolve, reject) => {
              const id = String(++seq);
              pending.set(id, { resolve, reject });
              try {
                host.postMessage(JSON.stringify({ id, method, params: params ?? {} }));
              } catch (error) {
                pending.delete(id);
                reject(error);
              }
            });

          const bridge = Object.freeze({
            platform: "android",
            listRelayTargetIds: () => call("listRelayTargetIds"),
            loadRelayTargetRaw: (id) => call("loadRelayTargetRaw", { id }),
            saveRelayTargetRaw: (id, payloadJson) => call("saveRelayTargetRaw", { id, payloadJson }),
            removeRelayTargetRaw: (id) => call("removeRelayTargetRaw", { id }),
            getActiveRelayTargetId: () => call("getActiveRelayTargetId"),
            setActiveRelayTargetId: (id) => call("setActiveRelayTargetId", { id }),
            scanQrCode: () => call("scanQrCode"),
            consumePendingInvitationUrl: () => call("consumePendingInvitationUrl"),
            readClipboardText: () => call("readClipboardText"),
            openExternal: (url) => call("openExternal", { url }),
            showNotification: (input) => call("showNotification", input),
            cancelNotification: (tag) => call("cancelNotification", { tag }),
            reconcileActiveNotifications: (activeTags) =>
              call("reconcileActiveNotifications", { activeTags }),
            consumePendingNotificationTag: () => call("consumePendingNotificationTag"),
            getNativePushToken: () => call("getNativePushToken"),
            setSystemBarAppearance: (input) => call("setSystemBarAppearance", input),
            haptic: (kind) => call("haptic", { kind }),
            onNativeEvent: (listener) => {
              if (typeof listener !== "function") return () => {};
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
          });

          Object.defineProperty(window, "cafeAndroidBridge", {
            value: bridge,
            enumerable: true,
            configurable: false,
            writable: false,
          });

          try {
            host.postMessage(JSON.stringify({ id: "0", method: "handshake", params: {} }));
          } catch {
            // Handshake will still bind on first RPC if deferred.
          }
        })();
    """.trimIndent()
}
