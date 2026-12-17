package com.cafeai.cafecode

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidNotificationsTest {

    @Test
    fun failedNotificationDoesNotSilenceRetry() {
        var nowMs = 1_000L
        val deduplicator = RecentAlertDeduplicator(clockMs = { nowMs })
        val silenceFlags = mutableListOf<Boolean>()

        val firstAttempt = deduplicator.post("thread-1") { shouldSilence ->
            silenceFlags.add(shouldSilence)
            throw SecurityException("notify failed")
        }
        assertFalse(firstAttempt)

        nowMs = 1_500L
        val retryAttempt = deduplicator.post("thread-1") { shouldSilence ->
            silenceFlags.add(shouldSilence)
        }
        assertTrue(retryAttempt)
        assertEquals(listOf(false, false), silenceFlags)
    }

    @Test
    fun successfulNotificationDedupesWithinWindowAndAlertsAfterExpiry() {
        var nowMs = 1_000L
        val deduplicator = RecentAlertDeduplicator(
            dedupeWindowMs = 5_000L,
            clockMs = { nowMs },
        )
        val silenceFlags = mutableListOf<Boolean>()

        assertTrue(deduplicator.post("thread-1") { silenceFlags.add(it) })

        nowMs = 3_000L
        assertTrue(deduplicator.post("thread-1") { silenceFlags.add(it) })

        nowMs = 8_000L
        assertTrue(deduplicator.post("thread-1") { silenceFlags.add(it) })

        nowMs = 13_001L
        assertTrue(deduplicator.post("thread-1") { silenceFlags.add(it) })

        assertEquals(listOf(false, true, true, false), silenceFlags)
    }

    @Test
    fun failedPostDoesNotExtendPreviousWindowOrEvictEntries() {
        var nowMs = 1_000L
        val deduplicator = RecentAlertDeduplicator(
            dedupeWindowMs = 5_000L,
            maxEntries = 2,
            clockMs = { nowMs },
        )

        assertTrue(deduplicator.post("tag-1") {})
        nowMs = 2_000L
        assertTrue(deduplicator.post("tag-2") {})

        nowMs = 4_000L
        var failedDuplicateFlag: Boolean? = null
        assertFalse(
            deduplicator.post("tag-1") { shouldSilence ->
                failedDuplicateFlag = shouldSilence
                throw IllegalStateException("transient failure")
            },
        )
        assertEquals(true, failedDuplicateFlag)

        nowMs = 4_500L
        assertFalse(
            deduplicator.post("tag-3") {
                throw IllegalStateException("transient failure")
            },
        )

        nowMs = 5_500L
        var tag2Silenced: Boolean? = null
        assertTrue(deduplicator.post("tag-2") { tag2Silenced = it })
        assertEquals(true, tag2Silenced)

        nowMs = 6_500L
        var tag1SilencedAfterOriginalWindow: Boolean? = null
        assertTrue(deduplicator.post("tag-1") { tag1SilencedAfterOriginalWindow = it })
        assertEquals(false, tag1SilencedAfterOriginalWindow)
    }

    @Test
    fun clearAfterRemovesDedupeStateOnlyWhenCancelSucceeds() {
        var nowMs = 1_000L
        val deduplicator = RecentAlertDeduplicator(clockMs = { nowMs })

        assertTrue(deduplicator.post("thread-1") {})

        nowMs = 1_500L
        var cancelThrew = false
        try {
            deduplicator.clearAfter("thread-1") {
                throw RuntimeException("cancel failed")
            }
        } catch (_: RuntimeException) {
            cancelThrew = true
        }
        assertTrue(cancelThrew)

        nowMs = 2_000L
        var silencedAfterFailedCancel: Boolean? = null
        assertTrue(deduplicator.post("thread-1") { silencedAfterFailedCancel = it })
        assertEquals(true, silencedAfterFailedCancel)

        nowMs = 2_500L
        deduplicator.clearAfter("thread-1") {}

        nowMs = 3_000L
        var silencedAfterCancel: Boolean? = null
        assertTrue(deduplicator.post("thread-1") { silencedAfterCancel = it })
        assertEquals(false, silencedAfterCancel)
    }

    @Test
    fun evictsLeastRecentlyPostedTagWhenBoundedCapacityExceeded() {
        var nowMs = 1_000L
        val deduplicator = RecentAlertDeduplicator(
            dedupeWindowMs = 10_000L,
            maxEntries = 2,
            clockMs = { nowMs },
        )

        assertTrue(deduplicator.post("tag-1") {})
        nowMs = 2_000L
        assertTrue(deduplicator.post("tag-2") {})
        nowMs = 3_000L
        assertTrue(deduplicator.post("tag-1") {})
        nowMs = 4_000L
        assertTrue(deduplicator.post("tag-3") {})

        nowMs = 4_500L
        var tag1Silenced: Boolean? = null
        var tag2Silenced: Boolean? = null
        assertTrue(deduplicator.post("tag-1") { tag1Silenced = it })
        assertTrue(deduplicator.post("tag-2") { tag2Silenced = it })
        assertEquals(true, tag1Silenced)
        assertEquals(false, tag2Silenced)
    }
}
