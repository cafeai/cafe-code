package com.cafeai.cafecode

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakeRelaySecretStore : RelaySecretStore {
    private val map = linkedMapOf<String, String>()
    private var activeId: String? = null

    override fun listIds(): List<String> = map.keys.sorted()

    override fun load(id: String): String? {
        RelayStoreRules.validateId(id)
        return map[id]
    }

    override fun save(id: String, payloadJson: String) {
        RelayStoreRules.validateId(id)
        require(payloadJson.toByteArray(Charsets.UTF_8).size <= RelayStoreRules.MAX_PAYLOAD_BYTES)
        if (!map.containsKey(id) && map.size >= RelayStoreRules.MAX_TARGETS) {
            error("Max targets reached")
        }
        map[id] = payloadJson
    }

    override fun remove(id: String) {
        RelayStoreRules.validateId(id)
        map.remove(id)
    }

    override fun getActiveId(): String? = activeId

    override fun setActiveId(id: String?) {
        if (id != null) RelayStoreRules.validateId(id)
        activeId = id
    }
}

class AndroidBridgeProtocolTest {

    private val validId = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

    private fun createHarness(
        pendingInvite: String? = null,
        qrResult: String? = null,
        clipboardText: String? = null,
        barUpdates: MutableList<Pair<String, Boolean>> = mutableListOf(),
        haptics: MutableList<String> = mutableListOf(),
        cancelledTags: MutableList<String> = mutableListOf(),
        reconciledTagSets: MutableList<Set<String>> = mutableListOf(),
        nativePushToken: String? = null,
    ): Triple<AndroidBridgeProtocol, FakeRelaySecretStore, MutableList<String>> {
        val store = FakeRelaySecretStore()
        val openedUrls = mutableListOf<String>()
        var nextInvite = pendingInvite
        val protocol = AndroidBridgeProtocol(
            store = store,
            host = object : BridgeHostActions {
                override fun requestQrScan(callback: (Result<String?>) -> Unit) {
                    callback(Result.success(qrResult))
                }

                override fun consumePendingInvitationUrl(): String? {
                    val value = nextInvite
                    nextInvite = null
                    return value
                }

                override fun readClipboardText(): String? = clipboardText

                override fun openExternal(url: String) {
                    openedUrls.add(url)
                }

                override fun showNotification(
                    title: String,
                    body: String,
                    tag: String,
                    callback: (String) -> Unit,
                ) {
                    callback("sent")
                }

                override fun cancelNotification(tag: String) {
                    cancelledTags.add(tag)
                }

                override fun reconcileActiveNotifications(activeTags: Set<String>) {
                    reconciledTagSets.add(activeTags)
                }

                override fun consumePendingNotificationTag(): String? = null

                override fun getNativePushToken(callback: (String?) -> Unit) {
                    callback(nativePushToken)
                }

                override fun setSystemBarAppearance(backgroundColor: String, isDark: Boolean) {
                    barUpdates.add(backgroundColor to isDark)
                }

                override fun performHaptic(kind: String) {
                    haptics.add(kind)
                }
            },
        )
        return Triple(protocol, store, openedUrls)
    }

    @Test
    fun rejectsSubframeAndUntrustedOrigins() {
        val (protocol, _, _) = createHarness(clipboardText = "https://relay.cafecode.sh/relay/pair#" + "x".repeat(1200))
        val replies = mutableListOf<String>()
        var registered = false

        protocol.onPostMessage(
            messageText = """{"id":"1","method":"handshake","params":{}}""",
            sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
            isMainFrame = false,
            reply = { replies.add(it) },
            registerReplyChannel = { registered = true },
        )
        assertTrue(replies.isEmpty())
        assertFalse(registered)

        protocol.onPostMessage(
            messageText = """{"id":"2","method":"listRelayTargetIds","params":{}}""",
            sourceOrigin = "https://evil.example",
            isMainFrame = true,
            reply = { replies.add(it) },
            registerReplyChannel = { registered = true },
        )
        assertTrue(replies.isEmpty())
        assertFalse(registered)

        protocol.onPostMessage(
            messageText = """{"id":"3","method":"readClipboardText","params":{}}""",
            sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
            isMainFrame = false,
            reply = { replies.add(it) },
            registerReplyChannel = { registered = true },
        )
        assertTrue(replies.isEmpty())

        protocol.onPostMessage(
            messageText = """{"id":"4","method":"readClipboardText","params":{}}""",
            sourceOrigin = "https://evil.example",
            isMainFrame = true,
            reply = { replies.add(it) },
            registerReplyChannel = { registered = true },
        )
        assertTrue(replies.isEmpty())
    }

    @Test
    fun readsLongAndEmptyClipboardTextSafely() {
        val longLink = "https://relay.cafecode.sh/relay/pair#cafe-relay=" + "a".repeat(1200)
        val (protocolLong, _, _) = createHarness(clipboardText = longLink)
        val replies = mutableListOf<String>()
        protocolLong.onPostMessage(
            messageText = """{"id":"1","method":"readClipboardText","params":{}}""",
            sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
            isMainFrame = true,
            reply = { replies.add(it) },
            registerReplyChannel = {},
        )
        val longResult = JSONObject(replies.single())
        assertTrue(longResult.getBoolean("ok"))
        assertEquals(longLink, longResult.getString("result"))

        val (protocolEmpty, _, _) = createHarness(clipboardText = "   ")
        replies.clear()
        protocolEmpty.onPostMessage(
            messageText = """{"id":"2","method":"readClipboardText","params":{}}""",
            sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
            isMainFrame = true,
            reply = { replies.add(it) },
            registerReplyChannel = {},
        )
        val emptyResult = JSONObject(replies.single())
        assertTrue(emptyResult.getBoolean("ok"))
        assertTrue(emptyResult.isNull("result"))
    }

    @Test
    fun handlesStorageQrPendingInviteAndExternalUrls() {
        val (protocol, _, openedUrls) = createHarness(
            pendingInvite = "https://viewer.example/relay/pair#cafe-relay=abc",
            qrResult = "https://viewer.example/relay/pair#cafe-relay=scanned",
        )
        val replies = mutableListOf<String>()
        var registeredChannel: ((String) -> Unit)? = null

        fun call(id: String, method: String, params: JSONObject = JSONObject()): JSONObject {
            replies.clear()
            val payload = JSONObject()
                .put("id", id)
                .put("method", method)
                .put("params", params)
                .toString()
            protocol.onPostMessage(
                messageText = payload,
                sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
                isMainFrame = true,
                reply = { replies.add(it) },
                registerReplyChannel = { registeredChannel = it },
            )
            assertEquals(1, replies.size)
            return JSONObject(replies.single())
        }

        assertTrue(call("1", "handshake").getBoolean("ok"))
        assertTrue(registeredChannel != null)

        val saveRes = call(
            "2",
            "saveRelayTargetRaw",
            JSONObject().put("id", validId).put("payloadJson", """{"hello":"world"}"""),
        )
        assertTrue(saveRes.getBoolean("ok"))

        val listRes = call("3", "listRelayTargetIds")
        assertTrue(listRes.getBoolean("ok"))
        assertEquals(validId, listRes.getJSONArray("result").getString(0))

        val loadRes = call("4", "loadRelayTargetRaw", JSONObject().put("id", validId))
        assertTrue(loadRes.getBoolean("ok"))
        assertEquals("""{"hello":"world"}""", loadRes.getString("result"))

        val setActiveRes = call("5", "setActiveRelayTargetId", JSONObject().put("id", validId))
        assertTrue(setActiveRes.getBoolean("ok"))
        assertEquals(validId, call("6", "getActiveRelayTargetId").getString("result"))

        assertEquals(
            "https://viewer.example/relay/pair#cafe-relay=abc",
            call("7", "consumePendingInvitationUrl").getString("result"),
        )
        assertTrue(call("8", "consumePendingInvitationUrl").isNull("result"))

        assertEquals(
            "https://viewer.example/relay/pair#cafe-relay=scanned",
            call("9", "scanQrCode").getString("result"),
        )

        assertTrue(
            call("10", "openExternal", JSONObject().put("url", "https://cafe.example/docs"))
                .getBoolean("ok"),
        )
        assertEquals(listOf("https://cafe.example/docs"), openedUrls)

        val blocked = call("11", "openExternal", JSONObject().put("url", "javascript:alert(1)"))
        assertFalse(blocked.getBoolean("ok"))
        assertEquals("INVALID_URL", blocked.getString("error"))

        val blockedFile = call("12", "openExternal", JSONObject().put("url", "file:///etc/passwd"))
        assertFalse(blockedFile.getBoolean("ok"))

        assertTrue(call("13", "removeRelayTargetRaw", JSONObject().put("id", validId)).getBoolean("ok"))
        assertEquals("0", call("14", "listRelayTargetIds").getJSONArray("result").length().toString())

        val sentNotif = call(
            "15",
            "showNotification",
            JSONObject().put("title", "Cafe").put("body", "Done").put("tag", "thread-1"),
        )
        assertTrue(sentNotif.getBoolean("ok"))
        assertEquals("sent", sentNotif.getString("result"))

        val invalidNotif = call("16", "showNotification", JSONObject().put("title", "").put("tag", "t"))
        assertTrue(invalidNotif.getBoolean("ok"))
        assertEquals("failed", invalidNotif.getString("result"))

        assertTrue(call("17", "consumePendingNotificationTag").isNull("result"))
    }

    @Test
    fun encodesNativeEvents() {
        val resume = JSONObject(AndroidBridgeProtocol.encodeNativeEvent("resume"))
        assertEquals("event", resume.getString("type"))
        assertEquals("resume", resume.getJSONObject("event").getString("type"))
        assertFalse(resume.getJSONObject("event").has("url"))

        val invite = JSONObject(
            AndroidBridgeProtocol.encodeNativeEvent("invitation", "https://viewer.example/relay/pair#x"),
        )
        assertEquals("invitation", invite.getJSONObject("event").getString("type"))
        assertEquals(
            "https://viewer.example/relay/pair#x",
            invite.getJSONObject("event").getString("url"),
        )

        val notifClick = JSONObject(
            AndroidBridgeProtocol.encodeNativeEvent("notification-click", tag = "thread-tag"),
        )
        assertEquals("notification-click", notifClick.getJSONObject("event").getString("type"))
        assertEquals("thread-tag", notifClick.getJSONObject("event").getString("tag"))

        val pushTokenEvent = JSONObject(
            AndroidBridgeProtocol.encodeNativeEvent("push-token", token = "fcm-token-123"),
        )
        assertEquals("push-token", pushTokenEvent.getJSONObject("event").getString("type"))
        assertEquals("fcm-token-123", pushTokenEvent.getJSONObject("event").getString("token"))
        assertNull(AndroidBridgeProtocol.APP_ENTRY_URL.takeIf { !it.startsWith("https://") })
    }

    @Test
    fun validatesAndForwardsSystemBarAppearance() {
        val updates = mutableListOf<Pair<String, Boolean>>()
        val (protocol, _, _) = createHarness(barUpdates = updates)

        fun call(id: String, params: JSONObject): JSONObject {
            var response: JSONObject? = null
            protocol.onPostMessage(
                messageText = JSONObject().put("id", id).put("method", "setSystemBarAppearance").put("params", params).toString(),
                sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
                isMainFrame = true,
                reply = { response = JSONObject(it) },
                registerReplyChannel = {},
            )
            return requireNotNull(response)
        }

        val ok = call("1", JSONObject().put("backgroundColor", "#101613").put("isDark", true))
        assertTrue(ok.getBoolean("ok"))
        assertEquals(listOf("#101613" to true), updates)

        for (badColor in listOf("red", "#123", "", "rgb(1, 2, 3)", "#101613ff")) {
            val bad = call("bad-$badColor", JSONObject().put("backgroundColor", badColor).put("isDark", false))
            assertFalse(bad.getBoolean("ok"))
            assertEquals("INVALID_COLOR", bad.getString("error"))
        }
        assertEquals(1, updates.size)
    }

    @Test
    fun validatesAndForwardsHapticFeedback() {
        val haptics = mutableListOf<String>()
        val (protocol, _, _) = createHarness(haptics = haptics)

        fun call(id: String, kind: String, sourceOrigin: String = AndroidBridgeProtocol.APP_ORIGIN, isMainFrame: Boolean = true): JSONObject? {
            var response: JSONObject? = null
            protocol.onPostMessage(
                messageText = JSONObject().put("id", id).put("method", "haptic").put("params", JSONObject().put("kind", kind)).toString(),
                sourceOrigin = sourceOrigin,
                isMainFrame = isMainFrame,
                reply = { response = JSONObject(it) },
                registerReplyChannel = {},
            )
            return response
        }

        val allowed = listOf("tick", "confirm", "reject", "longPress", "gestureThreshold")
        for ((index, kind) in allowed.withIndex()) {
            val res = requireNotNull(call("ok-$index", kind))
            assertTrue(res.getBoolean("ok"))
        }
        assertEquals(allowed, haptics)

        for (badKind in listOf("", "unknown", "vibrate", "TICK")) {
            val res = requireNotNull(call("bad-$badKind", badKind))
            assertFalse(res.getBoolean("ok"))
            assertEquals("INVALID_HAPTIC", res.getString("error"))
        }
        assertEquals(allowed.size, haptics.size)

        assertNull(call("subframe", "tick", isMainFrame = false))
        assertNull(call("untrusted", "tick", sourceOrigin = "https://evil.example"))
        assertEquals(allowed.size, haptics.size)
    }

    @Test
    fun forwardsNotificationCancelAndReconcile() {
        val cancelled = mutableListOf<String>()
        val reconciled = mutableListOf<Set<String>>()
        val (protocol, _, _) = createHarness(
            cancelledTags = cancelled,
            reconciledTagSets = reconciled,
        )

        fun call(id: String, method: String, params: JSONObject): JSONObject {
            var response: JSONObject? = null
            protocol.onPostMessage(
                messageText = JSONObject().put("id", id).put("method", method).put("params", params).toString(),
                sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
                isMainFrame = true,
                reply = { response = JSONObject(it) },
                registerReplyChannel = {},
            )
            return requireNotNull(response)
        }

        val cancelRes = call("1", "cancelNotification", JSONObject().put("tag", "cafe-code-thread:3:env:t1"))
        assertTrue(cancelRes.getBoolean("ok"))
        assertEquals(listOf("cafe-code-thread:3:env:t1"), cancelled)

        val reconcileRes = call(
            "2",
            "reconcileActiveNotifications",
            JSONObject().put("activeTags", org.json.JSONArray(listOf("tag-a", "tag-b", ""))),
        )
        assertTrue(reconcileRes.getBoolean("ok"))
        assertEquals(listOf(setOf("tag-a", "tag-b")), reconciled)
    }

    @Test
    fun returnsNormalizedNativePushTokenOrNull() {
        val (protocolWithToken, _, _) = createHarness(nativePushToken = "  fcm-token-abc  ")
        var withTokenResponse: JSONObject? = null
        protocolWithToken.onPostMessage(
            messageText = """{"id":"1","method":"getNativePushToken","params":{}}""",
            sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
            isMainFrame = true,
            reply = { withTokenResponse = JSONObject(it) },
            registerReplyChannel = {},
        )
        assertTrue(requireNotNull(withTokenResponse).getBoolean("ok"))
        assertEquals("fcm-token-abc", withTokenResponse!!.getString("result"))

        val (protocolBlank, _, _) = createHarness(nativePushToken = "   ")
        var blankResponse: JSONObject? = null
        protocolBlank.onPostMessage(
            messageText = """{"id":"2","method":"getNativePushToken","params":{}}""",
            sourceOrigin = AndroidBridgeProtocol.APP_ORIGIN,
            isMainFrame = true,
            reply = { blankResponse = JSONObject(it) },
            registerReplyChannel = {},
        )
        assertTrue(requireNotNull(blankResponse).getBoolean("ok"))
        assertTrue(blankResponse!!.isNull("result"))
    }
}
