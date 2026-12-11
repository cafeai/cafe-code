package com.cafeai.cafecode

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Rect
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.HapticFeedbackConstants
import android.view.ViewGroup
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private data class PendingNotificationRequest(
        val title: String,
        val body: String,
        val tag: String,
        val callback: (String) -> Unit,
    )

    private lateinit var rootView: FrameLayout
    private lateinit var webView: WebView
    private lateinit var ioExecutor: ExecutorService
    private lateinit var protocol: AndroidBridgeProtocol

    private var syncedBarColor: Int? = null
    private var syncedBarIsDark: Boolean? = null

    private var activeReplyChannel: ((String) -> Unit)? = null
    private var pendingInvitationUrl: String? = null
    private var pendingNotificationTag: String? = null
    private var pendingNotificationRequest: PendingNotificationRequest? = null
    private var pendingAudioPermissionRequest: PermissionRequest? = null
    private var pendingQrCallback: ((Result<String?>) -> Unit)? = null
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var networkCallbackRegistered = false
    private var connectivityManager: ConnectivityManager? = null
    private var removePushTokenListener: (() -> Unit)? = null

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val pending = pendingNotificationRequest
            pendingNotificationRequest = null
            if (pending == null) return@registerForActivityResult
            if (granted) {
                val posted = AndroidNotifications.postNotification(
                    context = this@MainActivity,
                    title = pending.title,
                    body = pending.body,
                    tag = pending.tag,
                )
                pending.callback(if (posted) "sent" else "failed")
            } else {
                pending.callback("cancelled")
            }
        }

    private val audioPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val request = pendingAudioPermissionRequest
            pendingAudioPermissionRequest = null
            if (request == null) return@registerForActivityResult
            if (granted) {
                request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
            } else {
                request.deny()
            }
        }

    private val qrLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = pendingQrCallback
            pendingQrCallback = null
            if (callback == null) return@registerForActivityResult
            if (result.resultCode == RESULT_OK) {
                val scanned = result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_VALUE)
                callback(Result.success(scanned))
            } else {
                callback(Result.success(null))
            }
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            val callback = pendingFileCallback
            pendingFileCallback = null
            callback?.onReceiveValue(uris.toTypedArray())
        }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            runOnUiThread {
                pushNativeEvent("network-available")
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        AndroidNotifications.ensureChannel(this)
        removePushTokenListener = CafePushTokenProvider.addTokenListener { token ->
            runOnUiThread {
                pushNativeEvent("push-token", token = token)
            }
        }

        captureInvitationFromIntent(intent)
        captureNotificationTagFromIntent(intent)

        ioExecutor = Executors.newSingleThreadExecutor()
        val store = KeystoreRelayStore(applicationContext)
        protocol = AndroidBridgeProtocol(
            store = store,
            host = object : BridgeHostActions {
                override fun requestQrScan(callback: (Result<String?>) -> Unit) {
                    runOnUiThread {
                        if (pendingQrCallback != null) {
                            callback(Result.failure(IllegalStateException("Scanner busy")))
                            return@runOnUiThread
                        }
                        pendingQrCallback = callback
                        qrLauncher.launch(Intent(this@MainActivity, QrScannerActivity::class.java))
                    }
                }

                override fun consumePendingInvitationUrl(): String? {
                    val value = pendingInvitationUrl
                    pendingInvitationUrl = null
                    return value
                }

                override fun readClipboardText(): String? {
                    val manager = getSystemService(ClipboardManager::class.java) ?: return null
                    val clip = manager.primaryClip ?: return null
                    if (clip.itemCount <= 0) return null
                    val text = clip.getItemAt(0).coerceToText(this@MainActivity)?.toString()
                        ?: return null
                    if (text.isBlank()) return null
                    return text.take(4096)
                }

                override fun openExternal(url: String) {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                }

                override fun showNotification(
                    title: String,
                    body: String,
                    tag: String,
                    callback: (String) -> Unit,
                ) {
                    runOnUiThread {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            val granted = ContextCompat.checkSelfPermission(
                                this@MainActivity,
                                Manifest.permission.POST_NOTIFICATIONS,
                            ) == PackageManager.PERMISSION_GRANTED
                            if (!granted) {
                                pendingNotificationRequest?.callback?.invoke("cancelled")
                                pendingNotificationRequest =
                                    PendingNotificationRequest(title, body, tag, callback)
                                notificationPermissionLauncher.launch(
                                    Manifest.permission.POST_NOTIFICATIONS,
                                )
                                return@runOnUiThread
                            }
                        }
                        val manager = getSystemService(NotificationManager::class.java)
                        if (manager != null && !manager.areNotificationsEnabled()) {
                            callback("failed")
                            return@runOnUiThread
                        }
                        val posted = AndroidNotifications.postNotification(
                            context = this@MainActivity,
                            title = title,
                            body = body,
                            tag = tag,
                        )
                        callback(if (posted) "sent" else "failed")
                    }
                }

                override fun cancelNotification(tag: String) {
                    runOnUiThread {
                        AndroidNotifications.cancelNotification(this@MainActivity, tag)
                    }
                }

                override fun reconcileActiveNotifications(activeTags: Set<String>) {
                    runOnUiThread {
                        AndroidNotifications.reconcileActiveNotifications(this@MainActivity, activeTags)
                    }
                }

                override fun consumePendingNotificationTag(): String? {
                    val value = pendingNotificationTag
                    pendingNotificationTag = null
                    return value
                }

                override fun getNativePushToken(callback: (String?) -> Unit) {
                    CafePushTokenProvider.fetchToken(applicationContext, callback)
                }

                override fun setSystemBarAppearance(backgroundColor: String, isDark: Boolean) {
                    val parsedColor = try {
                        Color.parseColor(backgroundColor)
                    } catch (_: Exception) {
                        return
                    }
                    runOnUiThread {
                        if (isDestroyed || isFinishing) return@runOnUiThread
                        syncedBarColor = parsedColor
                        syncedBarIsDark = isDark
                        if (::rootView.isInitialized) {
                            rootView.setBackgroundColor(parsedColor)
                        }
                        window.decorView.setBackgroundColor(parsedColor)
                        if (::webView.isInitialized) {
                            webView.setBackgroundColor(parsedColor)
                        }
                        syncSystemBarsAppearance()
                        if (BuildConfig.DEBUG) {
                            val navContrast = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                window.isNavigationBarContrastEnforced
                            } else {
                                false
                            }
                            Log.d(
                                "CafeSystemBars",
                                "synced color=$backgroundColor isDark=$isDark navContrast=$navContrast",
                            )
                        }
                    }
                }

                override fun performHaptic(kind: String) {
                    val constant = when (kind) {
                        "tick" -> HapticFeedbackConstants.CLOCK_TICK
                        "confirm" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            HapticFeedbackConstants.CONFIRM
                        } else {
                            HapticFeedbackConstants.VIRTUAL_KEY
                        }
                        "reject" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            HapticFeedbackConstants.REJECT
                        } else {
                            HapticFeedbackConstants.LONG_PRESS
                        }
                        "longPress" -> HapticFeedbackConstants.LONG_PRESS
                        "gestureThreshold" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                            HapticFeedbackConstants.GESTURE_THRESHOLD_ACTIVATE
                        } else {
                            HapticFeedbackConstants.CLOCK_TICK
                        }
                        else -> return
                    }
                    runOnUiThread {
                        if (isDestroyed || isFinishing || !::webView.isInitialized) return@runOnUiThread
                        webView.performHapticFeedback(constant)
                    }
                }
            },
            ioExecutor = ioExecutor,
            mainExecutor = ContextCompat.getMainExecutor(this),
        )

        val initialBgColor = ContextCompat.getColor(this, R.color.cafe_window_bg)
        rootView = FrameLayout(this).apply {
            setBackgroundColor(initialBgColor)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        window.decorView.setBackgroundColor(initialBgColor)
        webView = createConfiguredWebView().apply {
            setBackgroundColor(initialBgColor)
        }
        installSystemGestureExclusion(webView)
        rootView.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        ViewCompat.setOnApplyWindowInsetsListener(rootView) { view, insets ->
            val area = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.ime() or
                    WindowInsetsCompat.Type.displayCutout(),
            )
            view.setPadding(area.left, area.top, area.right, area.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(rootView)
        syncSystemBarsAppearance()

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (!::webView.isInitialized) {
                        moveTaskToBack(true)
                        return
                    }
                    val currentUrl = webView.url ?: ""
                    val origin = try {
                        val uri = Uri.parse(currentUrl)
                        if (uri.scheme != null && uri.authority != null) {
                            "${uri.scheme}://${uri.authority}"
                        } else {
                            ""
                        }
                    } catch (_: Exception) {
                        ""
                    }
                    if (origin == AndroidBridgeProtocol.APP_ORIGIN) {
                        webView.evaluateJavascript(
                            "(function(){try{if(typeof window.__cafeAndroidHandleBack!=='function')return 'uninstalled';return window.__cafeAndroidHandleBack()?'handled':'root';}catch(_){return 'uninstalled';}})()",
                        ) { result ->
                            when (result) {
                                "\"handled\"" -> Unit
                                "\"root\"" -> moveTaskToBack(true)
                                else -> if (webView.canGoBack()) {
                                    webView.goBack()
                                } else {
                                    moveTaskToBack(true)
                                }
                            }
                        }
                    } else if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        moveTaskToBack(true)
                    }
                }
            },
        )

        connectivityManager = getSystemService(ConnectivityManager::class.java)
        webView.loadUrl(AndroidBridgeProtocol.APP_ENTRY_URL)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(): WebView {
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/", WebBundlePathHandler(applicationContext))
            .build()

        return WebView(this).apply {
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                mediaPlaybackRequiresUserGesture = true
                setSupportMultipleWindows(false)
                javaScriptCanOpenWindowsAutomatically = false
            }

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val uri = request.url
                    if ("${uri.scheme}://${uri.authority}" != AndroidBridgeProtocol.APP_ORIGIN) {
                        return null
                    }
                    return assetLoader.shouldInterceptRequest(uri)
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    val uri = request.url
                    val origin = "${uri.scheme}://${uri.authority}"
                    if (origin == AndroidBridgeProtocol.APP_ORIGIN) {
                        return false
                    }
                    if (!request.isForMainFrame) {
                        return true
                    }
                    val urlString = uri.toString()
                    if (AndroidBridgeProtocol.isAllowedExternalUrl(urlString)) {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, uri))
                        } catch (_: Exception) {
                            // Ignore missing external handler.
                        }
                    }
                    return true
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    val origin = request.origin?.toString()?.trimEnd('/')
                    val wantsAudio =
                        request.resources?.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) == true
                    if (origin != AndroidBridgeProtocol.APP_ORIGIN || !wantsAudio) {
                        request.deny()
                        return
                    }
                    runOnUiThread {
                        val granted = ContextCompat.checkSelfPermission(
                            this@MainActivity,
                            Manifest.permission.RECORD_AUDIO,
                        ) == PackageManager.PERMISSION_GRANTED
                        if (granted) {
                            request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                        } else {
                            pendingAudioPermissionRequest?.deny()
                            pendingAudioPermissionRequest = request
                            audioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                        }
                    }
                }

                override fun onPermissionRequestCanceled(request: PermissionRequest) {
                    if (pendingAudioPermissionRequest === request) {
                        pendingAudioPermissionRequest = null
                    }
                }

                override fun onShowFileChooser(
                    webView: WebView,
                    filePathCallback: ValueCallback<Array<Uri>>,
                    fileChooserParams: FileChooserParams,
                ): Boolean {
                    pendingFileCallback?.onReceiveValue(null)
                    pendingFileCallback = filePathCallback
                    val acceptTypes = fileChooserParams.acceptTypes
                        .filter { it.isNotBlank() }
                        .ifEmpty { listOf("*/*") }
                        .toTypedArray()
                    return try {
                        fileChooserLauncher.launch(acceptTypes)
                        true
                    } catch (_: Exception) {
                        pendingFileCallback = null
                        false
                    }
                }
            }

            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebViewCompat.addWebMessageListener(
                    this,
                    "cafeAndroidHost",
                    setOf(AndroidBridgeProtocol.APP_ORIGIN),
                ) { _, message, sourceOrigin, isMainFrame, replyProxy ->
                    val text = message.data ?: return@addWebMessageListener
                    val replyFn: (String) -> Unit = { payload ->
                        postToReplyProxy(replyProxy, payload)
                    }
                    protocol.onPostMessage(
                        messageText = text,
                        sourceOrigin = sourceOrigin.toString(),
                        isMainFrame = isMainFrame,
                        reply = replyFn,
                        registerReplyChannel = { channel -> activeReplyChannel = channel },
                    )
                }
            }

            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                WebViewCompat.addDocumentStartJavaScript(
                    this,
                    AndroidBridgeBootstrapScript.SOURCE,
                    setOf(AndroidBridgeProtocol.APP_ORIGIN),
                )
            }
        }
    }

    private fun postToReplyProxy(replyProxy: JavaScriptReplyProxy, payload: String) {
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                replyProxy.postMessage(payload)
            }
        } catch (_: Exception) {
            // Document may already have navigated or torn down.
        }
    }

    private fun pushNativeEvent(
        type: String,
        url: String? = null,
        tag: String? = null,
        token: String? = null,
    ) {
        val channel = activeReplyChannel ?: return
        channel(AndroidBridgeProtocol.encodeNativeEvent(type, url, tag, token))
    }

    private fun captureNotificationTagFromIntent(intent: Intent?) {
        val tag = intent?.getStringExtra(AndroidNotifications.EXTRA_NOTIFICATION_TAG)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: return
        intent.removeExtra(AndroidNotifications.EXTRA_NOTIFICATION_TAG)
        val channel = activeReplyChannel
        if (channel != null) {
            channel(AndroidBridgeProtocol.encodeNativeEvent("notification-click", tag = tag))
        } else {
            pendingNotificationTag = tag
        }
    }

    private fun captureInvitationFromIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val data = intent.data ?: return
        if (data.scheme != "https" || data.path != "/relay/pair") return
        val url = data.toString()
        intent.data = null
        val channel = activeReplyChannel
        if (channel != null) {
            channel(AndroidBridgeProtocol.encodeNativeEvent("invitation", url))
        } else {
            pendingInvitationUrl = url
        }
    }

    private fun installSystemGestureExclusion(targetWebView: WebView) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        var lastWidth = -1
        var lastHeight = -1
        targetWebView.addOnLayoutChangeListener { view, _, _, _, _, _, _, _, _ ->
            val width = view.width
            val height = view.height
            if (width <= 0 || height <= 0 || (width == lastWidth && height == lastHeight)) {
                return@addOnLayoutChangeListener
            }
            lastWidth = width
            lastHeight = height
            val density = resources.displayMetrics.density
            val stripWidthPx = (24f * density).toInt().coerceAtLeast(1)
            val maxStripHeightPx = (180f * density).toInt()
            val stripHeightPx = minOf(maxStripHeightPx, (height * 0.35f).toInt()).coerceAtLeast(1)
            val bottom = (height * 0.85f).toInt()
            val top = (bottom - stripHeightPx).coerceAtLeast(0)
            ViewCompat.setSystemGestureExclusionRects(
                view,
                listOf(Rect(0, top, minOf(stripWidthPx, width), bottom)),
            )
        }
    }

    private fun syncSystemBarsAppearance() {
        val isDark = syncedBarIsDark
            ?: ((resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            window.isStatusBarContrastEnforced = false
        }
        @Suppress("DEPRECATION")
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                window.navigationBarDividerColor = Color.TRANSPARENT
            }
        }
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = !isDark
            isAppearanceLightNavigationBars = !isDark
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureInvitationFromIntent(intent)
        captureNotificationTagFromIntent(intent)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        syncSystemBarsAppearance()
    }

    override fun onStart() {
        super.onStart()
        val manager = connectivityManager ?: return
        if (networkCallbackRegistered) return
        try {
            val request = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            manager.registerNetworkCallback(request, networkCallback)
            networkCallbackRegistered = true
        } catch (_: Exception) {
            networkCallbackRegistered = false
        }
    }

    override fun onResume() {
        super.onResume()
        syncSystemBarsAppearance()
        pushNativeEvent("resume")
    }

    override fun onStop() {
        if (networkCallbackRegistered) {
            try {
                connectivityManager?.unregisterNetworkCallback(networkCallback)
            } catch (_: Exception) {
                // Ignore if already unregistered.
            }
            networkCallbackRegistered = false
        }
        super.onStop()
    }

    override fun onDestroy() {
        removePushTokenListener?.invoke()
        removePushTokenListener = null
        pendingFileCallback?.onReceiveValue(null)
        pendingFileCallback = null
        pendingAudioPermissionRequest?.deny()
        pendingAudioPermissionRequest = null
        pendingNotificationRequest?.callback?.invoke("cancelled")
        pendingNotificationRequest = null
        activeReplyChannel = null
        if (::webView.isInitialized) {
            webView.destroy()
        }
        if (::ioExecutor.isInitialized) {
            ioExecutor.shutdown()
        }
        super.onDestroy()
    }
}
