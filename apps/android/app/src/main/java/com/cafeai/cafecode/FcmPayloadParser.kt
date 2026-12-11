package com.cafeai.cafecode

import org.json.JSONArray

sealed class FcmAction {
    data class Notify(
        val title: String,
        val body: String,
        val tag: String,
    ) : FcmAction()

    data class Dismiss(
        val tags: List<String>,
    ) : FcmAction()
}

object FcmPayloadParser {
    private const val MAX_TITLE_CHARS = 256
    private const val MAX_BODY_CHARS = 512
    private const val MAX_TAG_CHARS = 256
    private const val MAX_DISMISS_TAGS = 64

    fun parse(data: Map<String, String>): FcmAction? {
        return when (data["type"]?.trim()) {
            "notify" -> parseNotify(data)
            "dismiss" -> parseDismiss(data)
            else -> null
        }
    }

    private fun parseNotify(data: Map<String, String>): FcmAction.Notify? {
        val title = data["title"]?.trim()?.take(MAX_TITLE_CHARS).orEmpty()
        val tag = data["tag"]?.trim()?.take(MAX_TAG_CHARS).orEmpty()
        if (title.isEmpty() || tag.isEmpty()) {
            return null
        }
        val body = data["body"]?.take(MAX_BODY_CHARS).orEmpty()
        return FcmAction.Notify(title = title, body = body, tag = tag)
    }

    private fun parseDismiss(data: Map<String, String>): FcmAction.Dismiss? {
        val rawTags = data["tags"]?.trim().orEmpty()
        if (rawTags.isEmpty()) {
            return null
        }
        val array = try {
            JSONArray(rawTags)
        } catch (_: Exception) {
            return null
        }
        val limit = minOf(array.length(), MAX_DISMISS_TAGS)
        val tags = LinkedHashSet<String>(limit)
        for (index in 0 until limit) {
            if (array.isNull(index)) continue
            val value = array.optString(index, "").trim().take(MAX_TAG_CHARS)
            if (value.isNotEmpty()) {
                tags.add(value)
            }
        }
        if (tags.isEmpty()) {
            return null
        }
        return FcmAction.Dismiss(tags = tags.toList())
    }
}
