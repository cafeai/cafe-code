package com.cafeai.cafecode

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.concurrent.Executor

interface BridgeHostActions {
    fun requestQrScan(callback: (Result<String?>) -> Unit)
    fun consumePendingInvitationUrl(): String?
    fun readClipboardText(): String?
    fun openExternal(url: String)
    fun showNotification(title: String, body: String, tag: String, callback: (String) -> Unit)
    fun cancelNotification(tag: String)
    fun reconcileActiveNotifications(activeTags: Set<String>)
    fun consumePendingNotificationTag(): String?
    fun getNativePushToken(callback: (String?) -> Unit)
    fun setSystemBarAppearance(backgroundColor: String, isDark: Boolean)
    fun performHaptic(kind: String)
}

class AndroidBridgeProtocol(
    private val store: RelaySecretStore,
    private val host: BridgeHostActions,
    private val ioExecutor: Executor = Executor { it.run() },
    private val mainExecutor: Executor = Executor { it.run() },
) {
    companion object {
        const val APP_ORIGIN = "https://appassets.androidplatform.net"
        const val APP_ENTRY_URL = "$APP_ORIGIN/relay/connect"

        fun encodeNativeEvent(
            type: String,
            url: String? = null,
            tag: String? = null,
            token: String? = null,
        ): String {
            val event = JSONObject().put("type", type)
            if (url != null) {
                event.put("url", url)
            }
            if (tag != null) {
                event.put("tag", tag)
            }
            if (token != null) {
                event.put("token", token)
            }
            return JSONObject()
                .put("type", "event")
                .put("event", event)
                .toString()
        }

        private fun optNonNullString(obj: JSONObject, key: String): String =
            if (obj.has(key) && !obj.isNull(key)) obj.optString(key, "") else ""

        fun isAllowedExternalUrl(rawUrl: String): Boolean {
            return try {
                val uri = URI(rawUrl)
                val scheme = uri.scheme?.lowercase()
                (scheme == "https" || scheme == "http") && !uri.host.isNullOrBlank()
            } catch (_: Exception) {
                false
            }
        }

        private val HEX_COLOR_REGEX = Regex("^#[0-9a-fA-F]{6}$")

        fun isValidHexColor(color: String): Boolean = HEX_COLOR_REGEX.matches(color)

        val ALLOWED_HAPTIC_KINDS = setOf("tick", "confirm", "reject", "longPress", "gestureThreshold")
    }

    private fun sendOk(reply: (String) -> Unit, id: String, result: Any?) {
        val response = JSONObject()
            .put("id", id)
            .put("ok", true)
            .put("result", result ?: JSONObject.NULL)
            .toString()
        mainExecutor.execute { reply(response) }
    }

    private fun sendError(reply: (String) -> Unit, id: String, code: String) {
        val response = JSONObject()
            .put("id", id)
            .put("ok", false)
            .put("error", code)
            .toString()
        mainExecutor.execute { reply(response) }
    }

    fun onPostMessage(
        messageText: String,
        sourceOrigin: String,
        isMainFrame: Boolean,
        reply: (String) -> Unit,
        registerReplyChannel: ((String) -> Unit) -> Unit,
    ) {
        if (!isMainFrame || sourceOrigin != APP_ORIGIN) {
            return
        }
        val request = try {
            JSONObject(messageText)
        } catch (_: Exception) {
            return
        }
        val id = request.optString("id", "")
        val method = request.optString("method", "")
        if (id.isEmpty() || method.isEmpty()) {
            return
        }
        val params = request.optJSONObject("params") ?: JSONObject()

        when (method) {
            "handshake" -> {
                registerReplyChannel(reply)
                sendOk(reply, id, null)
            }

            "listRelayTargetIds" -> ioExecutor.execute {
                try {
                    val ids = store.listIds()
                    sendOk(reply, id, JSONArray(ids))
                } catch (_: Exception) {
                    sendError(reply, id, "UNAVAILABLE")
                }
            }

            "loadRelayTargetRaw" -> {
                val targetId = params.optString("id", "")
                ioExecutor.execute {
                    try {
                        val raw = store.load(targetId)
                        sendOk(reply, id, raw)
                    } catch (_: Exception) {
                        sendError(reply, id, "AUTH_REQUIRED")
                    }
                }
            }

            "saveRelayTargetRaw" -> {
                val targetId = params.optString("id", "")
                val payloadJson = if (params.has("payloadJson") && !params.isNull("payloadJson")) {
                    params.optString("payloadJson", "")
                } else {
                    ""
                }
                ioExecutor.execute {
                    try {
                        store.save(targetId, payloadJson)
                        sendOk(reply, id, null)
                    } catch (_: Exception) {
                        sendError(reply, id, "UNAVAILABLE")
                    }
                }
            }

            "removeRelayTargetRaw" -> {
                val targetId = params.optString("id", "")
                ioExecutor.execute {
                    try {
                        store.remove(targetId)
                        sendOk(reply, id, null)
                    } catch (_: Exception) {
                        sendError(reply, id, "UNAVAILABLE")
                    }
                }
            }

            "getActiveRelayTargetId" -> ioExecutor.execute {
                try {
                    sendOk(reply, id, store.getActiveId())
                } catch (_: Exception) {
                    sendError(reply, id, "UNAVAILABLE")
                }
            }

            "setActiveRelayTargetId" -> {
                val targetId = if (params.isNull("id")) null else params.optString("id", "")
                ioExecutor.execute {
                    try {
                        store.setActiveId(targetId)
                        sendOk(reply, id, null)
                    } catch (_: Exception) {
                        sendError(reply, id, "UNAVAILABLE")
                    }
                }
            }

            "scanQrCode" -> host.requestQrScan { result ->
                result.fold(
                    onSuccess = { scanned -> sendOk(reply, id, scanned) },
                    onFailure = { sendError(reply, id, "SCAN_FAILED") },
                )
            }

            "consumePendingInvitationUrl" -> {
                val pending = host.consumePendingInvitationUrl()
                sendOk(reply, id, pending)
            }

            "readClipboardText" -> {
                val text = try {
                    host.readClipboardText()?.takeIf { it.isNotBlank() }?.take(4096)
                } catch (_: Exception) {
                    null
                }
                sendOk(reply, id, text)
            }

            "openExternal" -> {
                val url = optNonNullString(params, "url")
                if (!isAllowedExternalUrl(url)) {
                    sendError(reply, id, "INVALID_URL")
                    return
                }
                try {
                    host.openExternal(url)
                    sendOk(reply, id, null)
                } catch (_: Exception) {
                    sendError(reply, id, "UNAVAILABLE")
                }
            }

            "showNotification" -> {
                val title = optNonNullString(params, "title").trim().take(256)
                val body = optNonNullString(params, "body").take(512)
                val tag = optNonNullString(params, "tag").trim().take(256)
                if (title.isEmpty() || tag.isEmpty()) {
                    sendOk(reply, id, "failed")
                    return
                }
                host.showNotification(title, body, tag) { status ->
                    sendOk(reply, id, status)
                }
            }

            "cancelNotification" -> {
                val tag = optNonNullString(params, "tag").trim().take(256)
                if (tag.isNotEmpty()) {
                    host.cancelNotification(tag)
                }
                sendOk(reply, id, null)
            }

            "reconcileActiveNotifications" -> {
                val rawTags = params.optJSONArray("activeTags")
                val activeTags = linkedSetOf<String>()
                if (rawTags != null) {
                    val limit = minOf(rawTags.length(), 512)
                    for (index in 0 until limit) {
                        val tag = rawTags.optString(index, "").trim().take(256)
                        if (tag.isNotEmpty()) {
                            activeTags.add(tag)
                        }
                    }
                }
                host.reconcileActiveNotifications(activeTags)
                sendOk(reply, id, null)
            }

            "consumePendingNotificationTag" -> {
                val pendingTag = host.consumePendingNotificationTag()
                sendOk(reply, id, pendingTag)
            }

            "getNativePushToken" -> host.getNativePushToken { token ->
                val normalized = token?.trim()?.takeIf { it.isNotEmpty() && it.length <= 4096 }
                sendOk(reply, id, normalized)
            }

            "setSystemBarAppearance" -> {
                val backgroundColor = optNonNullString(params, "backgroundColor").trim()
                if (!isValidHexColor(backgroundColor)) {
                    sendError(reply, id, "INVALID_COLOR")
                    return
                }
                val isDark = params.optBoolean("isDark", true)
                host.setSystemBarAppearance(backgroundColor, isDark)
                sendOk(reply, id, null)
            }

            "haptic" -> {
                val kind = optNonNullString(params, "kind").trim()
                if (!ALLOWED_HAPTIC_KINDS.contains(kind)) {
                    sendError(reply, id, "INVALID_HAPTIC")
                    return
                }
                host.performHaptic(kind)
                sendOk(reply, id, null)
            }

            else -> sendError(reply, id, "UNKNOWN_METHOD")
        }
    }
}
