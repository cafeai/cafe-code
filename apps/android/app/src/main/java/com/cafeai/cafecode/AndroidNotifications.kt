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

object AndroidNotifications {
    const val NOTIFICATION_CHANNEL_ID = "cafe_chat_updates"
    const val EXTRA_NOTIFICATION_TAG = "com.cafeai.cafecode.EXTRA_NOTIFICATION_TAG"

    private const val RECENT_ALERT_DEDUPE_MS = 5_000L
    private const val MAX_RECENT_ALERT_ENTRIES = 128

    private val recentAlertLock = Any()
    private val recentAlertByTag = LinkedHashMap<String, Long>()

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
        val shouldSilenceDuplicate = recordAndCheckRecentAlert(tag)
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
        return try {
            manager.notify(tag, 0, notification)
            true
        } catch (_: Exception) {
            false
        }
    }

    fun cancelNotification(context: Context, tag: String) {
        try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            manager.cancel(tag, 0)
            synchronized(recentAlertLock) {
                recentAlertByTag.remove(tag)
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
                    manager.cancel(existingTag, statusBarNotification.id)
                    synchronized(recentAlertLock) {
                        recentAlertByTag.remove(existingTag)
                    }
                }
            }
        } catch (_: Exception) {
            // Best-effort reconciliation only.
        }
    }

    private fun recordAndCheckRecentAlert(tag: String): Boolean {
        val nowMs = SystemClock.elapsedRealtime()
        synchronized(recentAlertLock) {
            val previous = recentAlertByTag[tag]
            recentAlertByTag[tag] = nowMs
            if (recentAlertByTag.size > MAX_RECENT_ALERT_ENTRIES) {
                val iterator = recentAlertByTag.entries.iterator()
                while (iterator.hasNext() && recentAlertByTag.size > MAX_RECENT_ALERT_ENTRIES) {
                    iterator.next()
                    iterator.remove()
                }
            }
            return previous != null && (nowMs - previous) in 0L..RECENT_ALERT_DEDUPE_MS
        }
    }
}
