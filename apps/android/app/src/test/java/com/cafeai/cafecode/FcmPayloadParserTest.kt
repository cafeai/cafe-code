package com.cafeai.cafecode

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FcmPayloadParserTest {

    @Test
    fun parsesValidNotifyPayloadAndBoundsLengths() {
        val longTitle = "T".repeat(300)
        val longBody = "B".repeat(600)
        val action = FcmPayloadParser.parse(
            mapOf(
                "type" to "notify",
                "title" to "  $longTitle  ",
                "body" to longBody,
                "tag" to "cafe-code-thread:4:env1:t42",
            ),
        )
        assertEquals(
            FcmAction.Notify(
                title = "T".repeat(256),
                body = "B".repeat(512),
                tag = "cafe-code-thread:4:env1:t42",
            ),
            action,
        )
    }

    @Test
    fun rejectsNotifyWithoutTitleOrTag() {
        assertNull(FcmPayloadParser.parse(mapOf("type" to "notify", "title" to "", "tag" to "t")))
        assertNull(FcmPayloadParser.parse(mapOf("type" to "notify", "title" to "Hi", "tag" to "  ")))
        assertNull(FcmPayloadParser.parse(mapOf("type" to "unknown", "title" to "Hi", "tag" to "t")))
    }

    @Test
    fun parsesDismissTagsDeduplicatedAndBounded() {
        val action = FcmPayloadParser.parse(
            mapOf(
                "type" to "dismiss",
                "tags" to """["tag-1","tag-2","tag-1","  ",null]""",
                "reason" to "desktop-active",
            ),
        )
        assertEquals(
            FcmAction.Dismiss(tags = listOf("tag-1", "tag-2")),
            action,
        )
        assertNull(FcmPayloadParser.parse(mapOf("type" to "dismiss", "tags" to "not-json")))
        assertNull(FcmPayloadParser.parse(mapOf("type" to "dismiss", "tags" to "[]")))
    }
}
