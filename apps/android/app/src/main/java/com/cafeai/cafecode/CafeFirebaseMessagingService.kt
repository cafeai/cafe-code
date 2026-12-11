package com.cafeai.cafecode

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.concurrent.CopyOnWriteArraySet

object CafePushTokenProvider {
    private const val MAX_TOKEN_CHARS = 4096

    @Volatile
    private var latestToken: String? = null

    private val tokenListeners = CopyOnWriteArraySet<(String) -> Unit>()

    fun addTokenListener(listener: (String) -> Unit): () -> Unit {
        tokenListeners.add(listener)
        return { tokenListeners.remove(listener) }
    }

    internal fun onTokenRefreshed(rawToken: String) {
        val normalized = normalizeToken(rawToken) ?: return
        latestToken = normalized
        for (listener in tokenListeners) {
            try {
                listener(normalized)
            } catch (_: Exception) {
                // Listener defects must not break FCM callbacks.
            }
        }
    }

    fun fetchToken(context: Context, callback: (String?) -> Unit) {
        val appContext = context.applicationContext
        val firebaseReady = try {
            FirebaseApp.getApps(appContext).isNotEmpty() || FirebaseApp.initializeApp(appContext) != null
        } catch (_: Exception) {
            false
        }
        if (!firebaseReady) {
            callback(null)
            return
        }
        try {
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                if (!task.isSuccessful) {
                    callback(latestToken)
                    return@addOnCompleteListener
                }
                val normalized = normalizeToken(task.result)
                if (normalized != null) {
                    latestToken = normalized
                }
                callback(normalized ?: latestToken)
            }
        } catch (_: Exception) {
            callback(latestToken)
        }
    }

    private fun normalizeToken(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.length > MAX_TOKEN_CHARS) {
            return null
        }
        return trimmed
    }
}

class CafeFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        CafePushTokenProvider.onTokenRefreshed(token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        when (val action = FcmPayloadParser.parse(message.data)) {
            is FcmAction.Notify -> {
                if (!AndroidNotifications.hasNotificationPermission(applicationContext)) {
                    return
                }
                AndroidNotifications.postNotification(
                    context = applicationContext,
                    title = action.title,
                    body = action.body,
                    tag = action.tag,
                )
            }

            is FcmAction.Dismiss -> {
                for (tag in action.tags) {
                    AndroidNotifications.cancelNotification(applicationContext, tag)
                }
            }

            null -> Unit
        }
    }
}
