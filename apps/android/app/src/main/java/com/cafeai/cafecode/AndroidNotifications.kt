package com.cafeai.cafecode

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import androidx.core.content.ContextCompat

internal class RecentAlertDeduplicator(
    private val dedupeWindowMs: Long = DEFAULT_DEDUPE_WINDOW_MS,
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val clockMs: () -> Long,
) {
    companion object {
        const val DEFAULT_DEDUPE_WINDOW_MS = 5_000L
        const val DEFAULT_MAX_ENTRIES = 128
    }

    init {
        require(dedupeWindowMs >= 0L) { "dedupeWindowMs must be non-negative" }
        require(maxEntries >= 1) { "maxEntries must be at least 1" }
    }

    private val lock = Any()
    private val recentAlertByTag = LinkedHashMap<String, Long>()

    fun post(
        tag: String,
        deliver: (shouldSilenceDuplicate: Boolean) -> Unit,
    ): Boolean {
        synchronized(lock) {
            val shouldSilenceDuplicate = isRecentLocked(tag, clockMs())
            try {
                deliver(shouldSilenceDuplicate)
            } catch (_: Exception) {
                return false
            }
            recordLocked(tag, clockMs())
            return true
        }
    }

    fun clearAfter(tag: String, action: () -> Unit) {
        synchronized(lock) {
            action()
            recentAlertByTag.remove(tag)
        }
    }

    private fun isRecentLocked(tag: String, nowMs: Long): Boolean {
        val previous = recentAlertByTag[tag] ?: return false
        return (nowMs - previous) in 0L..dedupeWindowMs
    }

    private fun recordLocked(tag: String, recordedAtMs: Long) {
        recentAlertByTag.remove(tag)
        recentAlertByTag[tag] = recordedAtMs
        if (recentAlertByTag.size > maxEntries) {
            val iterator = recentAlertByTag.entries.iterator()
            while (iterator.hasNext() && recentAlertByTag.size > maxEntries) {
                iterator.next()
                iterator.remove()
            }
        }
    }
}

object AndroidNotifications {
    const val NOTIFICATION_CHANNEL_ID = "cafe_chat_updates"
    const val EXTRA_NOTIFICATION_TAG = "com.cafeai.cafecode.EXTRA_NOTIFICATION_TAG"

    private val recentAlerts = RecentAlertDeduplicator(
        clockMs = { SystemClock.elapsedRealtime() },
    )

    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(NOTIFICATION_CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            NOTIFICATION_CHANNEL_ID,
            context.getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = context.getString(R.string.notification_channel_description)
        }
        manager.createNotificationChannel(channel)
    }

    fun hasNotificationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        val manager = context.getSystemService(NotificationManager::class.java) ?: return false
        return manager.areNotificationsEnabled()
    }

    fun postNotification(
        context: Context,
        title: String,
        body: String,
        tag: String,
    ): Boolean {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return false
        ensureChannel(context)
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_MAIN
            addCategory(Intent.CATEGORY_LAUNCHER)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_NOTIFICATION_TAG, tag)
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return recentAlerts.post(tag) { shouldSilenceDuplicate ->
            val notification = Notification.Builder(context, NOTIFICATION_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .apply {
                    if (body.isNotEmpty()) {
                        setContentText(body)
                        setStyle(Notification.BigTextStyle().bigText(body))
                    }
                }
                .setAutoCancel(true)
                .setOnlyAlertOnce(shouldSilenceDuplicate)
                .setContentIntent(pendingIntent)
                .build()
            manager.notify(tag, 0, notification)
        }
    }

    fun cancelNotification(context: Context, tag: String) {
        try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            recentAlerts.clearAfter(tag) {
                manager.cancel(tag, 0)
            }
        } catch (_: Exception) {
            // Best-effort dismissal only.
        }
    }

    fun reconcileActiveNotifications(context: Context, activeTags: Set<String>) {
        try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            for (statusBarNotification in manager.activeNotifications) {
                val existingTag = statusBarNotification.tag ?: continue
                if (!activeTags.contains(existingTag)) {
                    recentAlerts.clearAfter(existingTag) {
                        manager.cancel(existingTag, statusBarNotification.id)
                    }
                }
            }
        } catch (_: Exception) {
            // Best-effort reconciliation only.
        }
    }
}
